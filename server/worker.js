/* Hospital server for the exercise (Cloudflare Worker + D1 database).
 *
 * Accounts are imported from the list of students (username = LDAP login, password = UPN number) or
 * generated with an access code for a printed slip. POST /login returns a token; every other request
 * carries "Authorization: Bearer <token or access code>". Only salted hashes are stored. In messages
 * and records a student appears under a random patient identifier (e.g. 48271936), not the login.
 * A student sees only their own measurements and those of classmates who shared theirs.
 *
 * Student (access code):
 *   POST   /fhir/Observation        FHIR Observation (JSON)  -> 201 Created / 200 OK (duplicate) / 400 + OperationOutcome
 *   POST   /hl7                     HL7 v2 ORU^R01           -> ACK (MSA|AA or AE)
 *   GET    /me                      who am I, with whom I share and who shares with me
 *   GET    /measurements[?patient=P]                         -> JSON for the hospital system page
 *   DELETE /measurements/N                                    -> delete one own measurement
 *   GET    /fhir/Observation[?patient=P]                     -> FHIR Bundle (searchset)
 *   GET    /fhir/Observation/N
 *   POST   /consent  {"patient": "30571942"}                 -> 30571942 may see my measurements
 *   DELETE /consent/P                                         -> take it back
 * Teacher (TEACHER_KEY, a Cloudflare secret):
 *   POST   /admin/accounts/import {"accounts": [{"username", "password", "group"}]}  (at most 25 at once)
 *   POST   /admin/accounts {"group": "UT-0900", "count": 25} -> new slip accounts with their access codes
 *   GET    /admin/accounts[?group=G]
 *   POST   /admin/accounts/P/key                             -> a new access code (the old one stops working)
 *   DELETE /admin/accounts/P   or   /admin/accounts?group=G
 *   GET    /measurements?group=G, /fhir/Observation?group=G  -> the whole group
 *
 * Measurements are deleted 7 days after they arrived, accounts on ACCOUNTS_UNTIL.
 */
import MI from "../messages.js";
import NIS from "../nis-core.js";

const KEEP_MS = 7 * 24 * 3600 * 1000;               // how long a measurement is kept
const ACCOUNTS_UNTIL = Date.UTC(2027, 1, 14, 23, 0); // accounts end on 14. 2. 2027
const MAX_BODY = 16 * 1024;                         // bytes
const MAX_PER_ACCOUNT = 300;                        // measurements in 7 days

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-NIS-Via",
  "Access-Control-Expose-Headers": "Location, X-NIS-Checks, WWW-Authenticate",
  "Access-Control-Max-Age": "86400",
};
const FHIR_JSON = "application/fhir+json; charset=utf-8";
const HL7_ER7 = "x-application/hl7-v2+er7; charset=utf-8";

const respond = (body, status = 200, type = "application/json; charset=utf-8", extra = {}) =>
  new Response(body === null ? null : typeof body === "string" ? body : JSON.stringify(body, null, 2),
               { status, headers: { ...(body === null ? {} : { "Content-Type": type }), ...CORS, ...extra } });
const problem = (status, code, text, extra = {}) =>
  respond({ resourceType: "OperationOutcome", issue: [{ severity: "error", code, diagnostics: text }] }, status, FHIR_JSON, extra);
const unauthorized = text => problem(401, "login", text, { "WWW-Authenticate": 'Bearer realm="NIS"' });

// ----- Access codes -----

const ALPHA = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";      // Crockford base 32, as the transfer code
function newKey() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  const s = [...b].map(x => ALPHA[x & 31]).join("");   // 16 characters, 80 bits
  return s.match(/.{4}/g).join("-");
}
async function sha256(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map(x => x.toString(16).padStart(2, "0")).join("");
}
// Patient identifier as hospitals use them: 7 random digits and a Luhn check digit (catches a mistyped digit)
function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = +digits[digits.length - 1 - i];
    if (i % 2 === 0) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return String((10 - sum % 10) % 10);
}
function newPatient() {
  const r = crypto.getRandomValues(new Uint32Array(1))[0];
  const body = String(1000000 + r % 9000000);          // 7 digits, no leading zero
  return body + luhn(body);
}

function sameKey(a, b) {             // comparison without an early exit
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// Who sends the request: { teacher: true }, { account [, session] }, or { error }
// The bearer token is a session token from POST /login, an access code from a slip, or the teacher key.
async function who(request, env) {
  const m = /^Bearer\s+(.+)$/i.exec(request.headers.get("Authorization") || "");
  if (!m) return { error: "Log in: the request has no token (header Authorization: Bearer <token>)." };
  const key = m[1].trim(), now = Date.now();
  if (env.TEACHER_KEY && sameKey(key, env.TEACHER_KEY)) return { teacher: true };
  const h = await sha256(MI.normKey(key));
  const s = await env.DB.prepare(`SELECT a.* FROM session s JOIN account a ON a.id = s.account
                                  WHERE s.token_hash = ? AND s.expires > ? AND a.expires > ?`).bind(h, now, now).first();
  if (s) return { account: s, session: h };
  const account = await env.DB.prepare("SELECT * FROM account WHERE key_hash = ? AND expires > ?").bind(h, now).first();
  return account ? { account } : { error: "Unknown or expired login: log in again." };
}

// ----- Username and password (imported accounts) -----

const SESSION_MS = 30 * 24 * 3600 * 1000;
const passHash = (salt, password) => sha256(salt + ":" + String(password).trim());
const newSalt = () => [...crypto.getRandomValues(new Uint8Array(12))].map(x => x.toString(16).padStart(2, "0")).join("");
function newToken() {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return [...b].map(x => ALPHA[x & 31]).join("");      // 160 bits
}

async function login(env, body) {
  const username = String(body.username || "").trim().toLowerCase(), now = Date.now();
  const a = await env.DB.prepare("SELECT * FROM account WHERE username = ? AND expires > ?").bind(username, now).first();
  if (!a || !a.pass_hash) return unauthorized("Wrong username or password.");
  if (a.locked_until > now)
    return problem(429, "throttled", `Too many wrong passwords. Try again in ${Math.ceil((a.locked_until - now) / 60000)} min.`);
  if (!sameKey(await passHash(a.pass_salt, body.password || ""), a.pass_hash)) {
    const fails = a.fails + 1;
    await env.DB.prepare("UPDATE account SET fails = ?, locked_until = ? WHERE id = ?")
                .bind(fails >= 10 ? 0 : fails, fails >= 10 ? now + 15 * 60000 : 0, a.id).run();
    return unauthorized("Wrong username or password.");
  }
  const token = newToken(), expires = Math.min(now + SESSION_MS, a.expires);
  await env.DB.batch([
    env.DB.prepare("UPDATE account SET fails = 0, locked_until = 0 WHERE id = ?").bind(a.id),
    env.DB.prepare("INSERT INTO session (token_hash, account, expires) VALUES (?, ?, ?)").bind(await sha256(token), a.id, expires),
  ]);
  return respond({ token, username: a.username, patient: a.patient, group: a.grp, expires });
}

// Teacher: accounts from the list of students (create new ones, update the password and group of existing ones)
async function importAccounts(env, body) {
  const list = Array.isArray(body.accounts) ? body.accounts : [];
  if (!list.length || list.length > 25) return problem(400, "invalid", "accounts: 1 to 25 students in one request.");
  const now = Date.now(), out = [];
  for (const s of list) {
    const username = String(s.username || "").trim().toLowerCase(), password = String(s.password || "").trim(), group = String(s.group || "").trim();
    if (!/^[a-z0-9._-]{1,40}$/.test(username) || !password || password.length > 64 || !MI.validGroup(group)) {
      out.push({ username, error: "invalid username, password or group" }); continue;
    }
    const salt = newSalt(), hash = await passHash(salt, password);
    const old = await env.DB.prepare("SELECT id, patient FROM account WHERE username = ?").bind(username).first();
    if (old) {
      await env.DB.prepare("UPDATE account SET grp = ?, pass_salt = ?, pass_hash = ?, fails = 0, locked_until = 0, expires = ? WHERE id = ?")
                  .bind(group, salt, hash, ACCOUNTS_UNTIL, old.id).run();
      out.push({ username, patient: old.patient, group, status: "updated" }); continue;
    }
    for (let attempt = 0; attempt < 20; attempt++) {
      const patient = newPatient();
      const r = await env.DB.prepare(`INSERT OR IGNORE INTO account (grp, patient, username, pass_salt, pass_hash, created, expires)
                                      VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(group, patient, username, salt, hash, now, ACCOUNTS_UNTIL).run();
      if (r.meta.changes) { out.push({ username, patient, group, status: "created" }); break; }
    }
  }
  return respond({ accounts: out });
}

// ----- Measurements -----

const SELECT_M = `SELECT m.*, a.patient, a.grp FROM measurement m JOIN account a ON a.id = m.account`;

function toObservation(row) {
  const o = JSON.parse(MI.buildFHIR({ id: row.msg_id, patient: row.patient, bpm: row.bpm, sdnn: row.sdnn ?? 0,
                                      start: row.time_ms, dur: row.dur, tz: row.tz }));
  if (row.sdnn === null) delete o.component;
  return { resourceType: "Observation", id: String(row.n), meta: { lastUpdated: new Date(row.received).toISOString() }, ...o };
}
const item = r => ({ n: r.n, id: r.msg_id, patient: r.patient, group: r.grp, bpm: r.bpm, sdnn: r.sdnn, timeMs: r.time_ms,
                     tz: r.tz, dur: r.dur, format: r.format, via: r.via, received: r.received });

// Accounts whose measurements the user may see: own + those who shared with them; the teacher sees a group
async function visible(env, user, url) {
  const since = Date.now() - KEEP_MS, patient = url.searchParams.get("patient");
  let where, args;
  if (user.teacher) {
    const g = url.searchParams.get("group");
    where = g ? "a.grp = ?" : "1 = 1"; args = g ? [g] : [];
  } else {
    where = "(m.account = ? OR m.account IN (SELECT owner FROM consent WHERE grantee = ?))";
    args = [user.account.id, user.account.id];
  }
  if (patient) { where += " AND a.patient = ?"; args.push(patient); }
  const { results } = await env.DB.prepare(`${SELECT_M} WHERE ${where} AND m.received > ? ORDER BY m.time_ms DESC LIMIT 2000`)
                                  .bind(...args, since).all();
  return results;
}
async function mayRead(env, user, row) {
  if (user.teacher || row.account === user.account.id) return true;
  return !!await env.DB.prepare("SELECT 1 FROM consent WHERE owner = ? AND grantee = ?").bind(row.account, user.account.id).first();
}

async function receive(request, env, url, user, kind) {
  const len = Number(request.headers.get("Content-Length") || 0);
  if (len > MAX_BODY) return problem(413, "too-costly", `The message is larger than ${MAX_BODY} bytes.`);
  const text = (await request.text()).trim();
  if (text.length > MAX_BODY) return problem(413, "too-costly", `The message is larger than ${MAX_BODY} bytes.`);
  const via = (request.headers.get("X-NIS-Via") || "over HTTP").replace(/[^\w ,.()-]/g, "").slice(0, 40);
  const now = Date.now(), since = now - KEEP_MS;

  const p = kind === "hl7" ? NIS.parseHL7(text) : NIS.parseFHIR(text);
  if (!p.syntaxError && (p.patient.length > 64 || p.id.length > 100))
    p.syntaxError = "The patient identifier (at most 64 characters) or the message identifier (at most 100) is too long.";

  // The access code decides whose record this is: a student may send only for themselves
  let account = user.account;
  if (!p.syntaxError && p.patient) {
    if (user.teacher) {
      account = await env.DB.prepare("SELECT * FROM account WHERE patient = ?").bind(p.patient).first();
      if (!account) return problem(404, "not-found", `There is no patient ${p.patient}.`);
    } else if (p.patient !== account.patient) {
      const text403 = `This access code belongs to ${account.patient}, the message is about ${p.patient}. ` +
                      `You may send only your own measurements.`;
      if (kind === "hl7")
        return respond([`MSH|^~\\&|NIS|NEMOCNICA|${p.sendApp || ""}|${p.sendFac || ""}|${NIS.hl7Ts()}||ACK^R01^ACK|ACK${now % 100000}|P|2.5.1`,
                        `MSA|AR|${p.id || ""}|${text403}`, `ERR||PID^1^3|204^Unknown key identifier^HL70357|E`].join("\r"), 403, HL7_ER7);
      return problem(403, "forbidden", text403);
    }
  }

  const old = p.id && account ? await env.DB.prepare("SELECT * FROM measurement WHERE account = ? AND msg_id = ? AND received > ?")
                                            .bind(account.id, p.id, since).first() : null;
  const checks = NIS.check(p, !!old);
  const accepted = !checks.some(c => c.status === "error");
  let row = old;
  if (accepted && !old) {
    const { count } = await env.DB.prepare("SELECT COUNT(*) AS count FROM measurement WHERE account = ? AND received > ?").bind(account.id, since).first();
    if (count >= MAX_PER_ACCOUNT) return problem(429, "throttled", `${account.patient} already has ${MAX_PER_ACCOUNT} measurements in 7 days.`);
    row = await env.DB.prepare(
      `INSERT INTO measurement (account, msg_id, bpm, sdnn, time_ms, tz, dur, format, via, received)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (account, msg_id) DO UPDATE SET received = received RETURNING *`)
      .bind(account.id, p.id || "NIS-" + crypto.randomUUID(), Number(p.value), p.sdnn, p.timeMs, p.tz || 0,
            p.dur || 0, p.format, via, now).first();
  }

  // The checks travel in a header, so the answer itself stays a normal FHIR or HL7 answer
  const extra = { "X-NIS-Checks": encodeURIComponent(JSON.stringify(checks.map(({ label, status, detail }) => ({ label, status, detail })))) };
  if (kind === "hl7") return respond(NIS.ack(p, checks, accepted), 200, HL7_ER7, extra);
  if (!accepted) return respond(NIS.outcome(checks), 400, FHIR_JSON, extra);
  extra.Location = `${url.origin}/fhir/Observation/${row.n}`;
  return respond(toObservation({ ...row, patient: account.patient }), old ? 200 : 201, FHIR_JSON, extra);
}

// ----- Teacher: accounts -----

async function createAccounts(env, body) {
  const group = String(body.group || ""), count = Number(body.count);
  if (!MI.validGroup(group)) return problem(400, "invalid", "group: 1 to 24 letters, digits, - or _ (e.g. UT-0900).");
  if (!(count >= 1 && count <= 60)) return problem(400, "invalid", "count: 1 to 60 accounts at once.");
  const now = Date.now(), out = [];
  for (let i = 0; i < count; i++) {
    for (let attempt = 0; attempt < 20; attempt++) {
      const patient = newPatient(), key = newKey();   // a slip account: no username, only the access code
      const r = await env.DB.prepare("INSERT OR IGNORE INTO account (grp, patient, key_hash, created, expires) VALUES (?, ?, ?, ?, ?)")
                            .bind(group, patient, await sha256(MI.normKey(key)), now, ACCOUNTS_UNTIL).run();
      if (r.meta.changes) { out.push({ patient, key, group, expires: ACCOUNTS_UNTIL }); break; }
    }
  }
  return respond({ accounts: out }, 201);
}

async function listAccounts(env, url) {
  const g = url.searchParams.get("group");
  const { results } = await env.DB.prepare(
    `SELECT a.patient, a.username, a.grp AS "group", a.created, a.expires,
            (SELECT COUNT(*) FROM measurement m WHERE m.account = a.id AND m.received > ?) AS measurements,
            (SELECT MAX(received) FROM measurement m WHERE m.account = a.id) AS lastReceived
     FROM account a ${g ? "WHERE a.grp = ?" : ""} ORDER BY a.grp, a.username, a.patient`)
    .bind(...[Date.now() - KEEP_MS, g].filter(x => x !== null)).all();
  return respond({ accounts: results });
}

async function deleteAccounts(env, where, args) {
  const ids = (await env.DB.prepare(`SELECT id FROM account WHERE ${where}`).bind(...args).all()).results.map(r => r.id);
  for (const id of ids) await env.DB.batch([
    env.DB.prepare("DELETE FROM consent WHERE owner = ? OR grantee = ?").bind(id, id),
    env.DB.prepare("DELETE FROM session WHERE account = ?").bind(id),
    env.DB.prepare("DELETE FROM measurement WHERE account = ?").bind(id),
    env.DB.prepare("DELETE FROM account WHERE id = ?").bind(id)]);
  return ids.length;
}

// ----- Routing -----

const HELP = [
  "Hospital server for the exercise (Medical Informatics, FRI UNIZA)", "",
  "POST   /login                      {\"username\": \"...\", \"password\": \"...\"} -> {\"token\": ...}",
  "POST   /logout", "",
  "Every other request needs the header  Authorization: Bearer <token or access code>", "",
  "POST   /fhir/Observation           send a FHIR Observation (JSON)",
  "POST   /hl7                        send an HL7 v2 ORU^R01 message",
  "GET    /me                         your account",
  "GET    /fhir/Observation           FHIR Bundle of the measurements you may see (optionally ?patient=P)",
  "GET    /fhir/Observation/N         one Observation",
  "GET    /measurements               the same as simple JSON",
  "DELETE /measurements/N             delete one of your measurements",
  "POST   /consent                    {\"patient\": \"P\"}: P may see your measurements",
  "DELETE /consent/P                  P may no longer see them", "",
  "Measurements are deleted 7 days after they arrive, accounts on 14. 2. 2027.",
].join("\n");

export default {
  async fetch(request, env) {
    const url = new URL(request.url), path = url.pathname.replace(/\/+$/, "") || "/", method = request.method;
    if (method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (path === "/" && method === "GET") return respond(HELP, 200, "text/plain; charset=utf-8");

    try {
      const json = async () => { try { return await request.json(); } catch (e) { return {}; } };
      if (path === "/login" && method === "POST") return await login(env, await json());
      const user = await who(request, env);
      if (user.error) return unauthorized(user.error);
      let m;

      if (path === "/logout" && method === "POST") {
        if (user.session) await env.DB.prepare("DELETE FROM session WHERE token_hash = ?").bind(user.session).run();
        return respond(null, 204);
      }

      if (path === "/fhir/Observation" && method === "POST") return await receive(request, env, url, user, "fhir");
      if (path === "/hl7" && method === "POST") return await receive(request, env, url, user, "hl7");

      if (path === "/me" && method === "GET") {
        if (user.teacher) {
          const { results } = await env.DB.prepare(`SELECT grp AS "group", COUNT(*) AS accounts FROM account GROUP BY grp ORDER BY grp`).all();
          return respond({ teacher: true, groups: results, keptDays: KEEP_MS / 86400000 });
        }
        const a = user.account;
        const mine = await env.DB.prepare("SELECT a.patient FROM consent c JOIN account a ON a.id = c.grantee WHERE c.owner = ? ORDER BY a.patient").bind(a.id).all();
        const theirs = await env.DB.prepare("SELECT a.patient FROM consent c JOIN account a ON a.id = c.owner WHERE c.grantee = ? ORDER BY a.patient").bind(a.id).all();
        return respond({ username: a.username, patient: a.patient, group: a.grp, expires: a.expires, keptDays: KEEP_MS / 86400000,
                         sharedWith: mine.results.map(r => r.patient), sharedWithMe: theirs.results.map(r => r.patient) });
      }

      if (path === "/measurements" && method === "GET")
        return respond({ measurements: (await visible(env, user, url)).map(item) });
      if ((m = /^\/measurements\/(\d+)$/.exec(path)) && method === "DELETE") {
        const row = await env.DB.prepare("SELECT * FROM measurement WHERE n = ?").bind(Number(m[1])).first();
        if (!row) return problem(404, "not-found", `Measurement ${m[1]} does not exist.`);
        if (!user.teacher && row.account !== user.account.id) return problem(403, "forbidden", "You may delete only your own measurements.");
        await env.DB.prepare("DELETE FROM measurement WHERE n = ?").bind(row.n).run();
        return respond(null, 204);
      }

      if (path === "/fhir/Observation" && method === "GET") {
        const rows = await visible(env, user, url);
        return respond({ resourceType: "Bundle", type: "searchset", total: rows.length,
                         entry: rows.map(r => ({ fullUrl: `${url.origin}/fhir/Observation/${r.n}`, resource: toObservation(r) })) }, 200, FHIR_JSON);
      }
      if ((m = /^\/fhir\/Observation\/(\d+)$/.exec(path)) && method === "GET") {
        const row = await env.DB.prepare(`${SELECT_M} WHERE m.n = ? AND m.received > ?`).bind(Number(m[1]), Date.now() - KEEP_MS).first();
        if (!row) return problem(404, "not-found", `Observation/${m[1]} does not exist (or was deleted after 7 days).`);
        if (!await mayRead(env, user, row)) return problem(403, "forbidden", `Observation/${m[1]} belongs to a patient who did not share it with you.`);
        return respond(toObservation(row), 200, FHIR_JSON);
      }

      if (path === "/consent" && method === "POST") {
        if (user.teacher) return problem(403, "forbidden", "Only a patient can share their own measurements.");
        const patient = String((await json()).patient || "").trim();
        const g = await env.DB.prepare("SELECT * FROM account WHERE patient = ? AND expires > ?").bind(patient, Date.now()).first();
        if (!g) return problem(404, "not-found", `There is no patient "${patient}".`);
        if (g.id === user.account.id) return problem(400, "invalid", "You see your own measurements anyway.");
        await env.DB.prepare("INSERT OR IGNORE INTO consent (owner, grantee, created) VALUES (?, ?, ?)").bind(user.account.id, g.id, Date.now()).run();
        return respond({ owner: user.account.patient, sharedWith: g.patient }, 201);
      }
      if ((m = /^\/consent\/([^/]+)$/.exec(path)) && method === "DELETE") {
        if (user.teacher) return problem(403, "forbidden", "Only a patient can change their consent.");
        const g = await env.DB.prepare("SELECT id FROM account WHERE patient = ?").bind(decodeURIComponent(m[1])).first();
        if (g) await env.DB.prepare("DELETE FROM consent WHERE owner = ? AND grantee = ?").bind(user.account.id, g.id).run();
        return respond(null, 204);
      }

      if (path.startsWith("/admin/")) {
        if (!user.teacher) return problem(403, "forbidden", "Only the teacher may manage accounts.");
        if (path === "/admin/accounts" && method === "POST") return await createAccounts(env, await json());
        if (path === "/admin/accounts/import" && method === "POST") return await importAccounts(env, await json());
        if (path === "/admin/accounts" && method === "GET") return await listAccounts(env, url);
        if (path === "/admin/accounts" && method === "DELETE") {
          const g = url.searchParams.get("group");
          if (!g) return problem(400, "required", "group: which group should be deleted?");
          return respond({ deleted: await deleteAccounts(env, "grp = ?", [g]) });
        }
        if ((m = /^\/admin\/accounts\/([^/]+)\/key$/.exec(path)) && method === "POST") {
          const key = newKey(), patient = decodeURIComponent(m[1]);
          const r = await env.DB.prepare("UPDATE account SET key_hash = ? WHERE patient = ?").bind(await sha256(MI.normKey(key)), patient).run();
          return r.meta.changes ? respond({ patient, key }) : problem(404, "not-found", `There is no patient ${patient}.`);
        }
        if ((m = /^\/admin\/accounts\/([^/]+)$/.exec(path)) && method === "DELETE")
          return respond({ deleted: await deleteAccounts(env, "patient = ?", [decodeURIComponent(m[1])]) });
      }

      return problem(404, "not-supported", `${method} ${path} is not supported. See GET / for the list.`);
    } catch (e) {
      return problem(500, "exception", "Server error: " + e.message);
    }
  },

  // Every hour: delete measurements older than 7 days and expired accounts
  async scheduled(event, env) {
    await env.DB.prepare("DELETE FROM measurement WHERE received < ?").bind(Date.now() - KEEP_MS).run();
    await env.DB.prepare("DELETE FROM session WHERE expires < ?").bind(Date.now()).run();
    await deleteAccounts(env, "expires < ?", [Date.now()]);
  },
};
