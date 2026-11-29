/* Hospital server for the exercise (Cloudflare Worker + D1 database).
 *
 *   POST   /fhir/Observation?group=G    FHIR Observation (JSON)  -> 201 Created / 200 OK (duplicate) / 400 + OperationOutcome
 *   POST   /hl7?group=G                 HL7 v2 ORU^R01           -> ACK (MSA|AA, AE or AR)
 *   GET    /fhir/Observation?group=G[&patient=P]                 -> FHIR Bundle (searchset)
 *   GET    /fhir/Observation/N                                    -> one Observation
 *   GET    /ward?group=G                                          -> the ward list as simple JSON
 *   DELETE /ward?group=G&patient=P                                -> deletes the measurements of one patient
 *
 * The checks are the same as on the page nis.html (../nis-core.js). Only the values of an accepted
 * measurement are stored, not the message itself, and everything is deleted 24 hours after it arrived.
 */
import MI from "../messages.js";
import NIS from "../nis-core.js";

const KEEP_MS = 24 * 3600 * 1000;      // how long a measurement is kept
const MAX_BODY = 16 * 1024;            // bytes
const MAX_PER_GROUP = 1000;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-NIS-Via",
  "Access-Control-Expose-Headers": "Location, X-NIS-Checks",
  "Access-Control-Max-Age": "86400",
};
const FHIR_JSON = "application/fhir+json; charset=utf-8";
const HL7_ER7 = "x-application/hl7-v2+er7; charset=utf-8";

const respond = (body, status = 200, type = "application/json; charset=utf-8", extra = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body, null, 2),
               { status, headers: { "Content-Type": type, ...CORS, ...extra } });
const problem = (status, code, text) =>
  respond({ resourceType: "OperationOutcome", issue: [{ severity: "error", code, diagnostics: text }] }, status, FHIR_JSON);

// The stored row as a FHIR Observation, with the id given by this server
function toObservation(row) {
  const o = JSON.parse(MI.buildFHIR({ id: row.msg_id, patient: row.patient, bpm: row.bpm, sdnn: row.sdnn ?? 0,
                                      start: row.time_ms, dur: row.dur, tz: row.tz }));
  if (row.sdnn === null) delete o.component;
  return { resourceType: "Observation", id: String(row.n), meta: { lastUpdated: new Date(row.received).toISOString() }, ...o };
}
const wardItem = r => ({ n: r.n, id: r.msg_id, patient: r.patient, bpm: r.bpm, sdnn: r.sdnn, timeMs: r.time_ms,
                         tz: r.tz, dur: r.dur, format: r.format, via: r.via, received: r.received });

async function receive(request, env, url, group, kind) {
  const len = Number(request.headers.get("Content-Length") || 0);
  if (len > MAX_BODY) return problem(413, "too-costly", `The message is larger than ${MAX_BODY} bytes.`);
  const text = (await request.text()).trim();
  if (text.length > MAX_BODY) return problem(413, "too-costly", `The message is larger than ${MAX_BODY} bytes.`);
  const via = (request.headers.get("X-NIS-Via") || "over HTTP").replace(/[^\w ,.()-]/g, "").slice(0, 40);
  const now = Date.now(), since = now - KEEP_MS;

  const p = kind === "hl7" ? NIS.parseHL7(text) : NIS.parseFHIR(text);
  if (!p.syntaxError && (p.patient.length > 64 || p.id.length > 100))
    p.syntaxError = "The patient identifier (at most 64 characters) or the message identifier (at most 100) is too long.";

  const old = p.id ? await env.DB.prepare("SELECT * FROM measurement WHERE grp = ? AND msg_id = ? AND received > ?")
                                .bind(group, p.id, since).first() : null;
  const checks = NIS.check(p, !!old);
  const accepted = !checks.some(c => c.status === "error");
  let row = old;
  if (accepted && !old) {
    const { count } = await env.DB.prepare("SELECT COUNT(*) AS count FROM measurement WHERE grp = ? AND received > ?").bind(group, since).first();
    if (count >= MAX_PER_GROUP) return problem(429, "throttled", `The ward ${group} is full (${MAX_PER_GROUP} measurements in 24 hours).`);
    row = await env.DB.prepare(
      `INSERT INTO measurement (grp, msg_id, patient, bpm, sdnn, time_ms, tz, dur, format, via, received)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (grp, msg_id) DO UPDATE SET received = received RETURNING *`)
      .bind(group, p.id || "NIS-" + crypto.randomUUID(), p.patient, Number(p.value), p.sdnn, p.timeMs, p.tz || 0,
            p.dur || 0, p.format, via, now).first();
  }

  // The checks travel in a header, so the answer itself stays a normal FHIR or HL7 answer
  const extra = { "X-NIS-Checks": encodeURIComponent(JSON.stringify(checks.map(({ label, status, detail }) => ({ label, status, detail })))) };
  if (kind === "hl7") return respond(NIS.ack(p, checks, accepted), 200, HL7_ER7, extra);
  if (!accepted) return respond(NIS.outcome(checks), 400, FHIR_JSON, extra);
  extra.Location = `${url.origin}/fhir/Observation/${row.n}`;
  return respond(toObservation(row), old ? 200 : 201, FHIR_JSON, extra);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url), path = url.pathname.replace(/\/+$/, "") || "/";
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    const group = url.searchParams.get("group") || "demo";
    if (!/^[A-Za-z0-9_-]{1,24}$/.test(group))
      return problem(400, "invalid", "group: 1 to 24 letters, digits, - or _ (e.g. UT-0900).");
    const since = Date.now() - KEEP_MS;

    try {
      if (path === "/fhir/Observation" && request.method === "POST") return await receive(request, env, url, group, "fhir");
      if (path === "/hl7" && request.method === "POST") return await receive(request, env, url, group, "hl7");

      if (path === "/fhir/Observation" && request.method === "GET") {
        const patient = url.searchParams.get("patient");
        const { results } = await env.DB.prepare(
          `SELECT * FROM measurement WHERE grp = ? AND received > ? ${patient ? "AND patient = ?" : ""} ORDER BY time_ms DESC LIMIT 500`)
          .bind(...[group, since, patient].filter(x => x !== null)).all();
        return respond({ resourceType: "Bundle", type: "searchset", total: results.length,
                         entry: results.map(r => ({ fullUrl: `${url.origin}/fhir/Observation/${r.n}`, resource: toObservation(r) })) },
                       200, FHIR_JSON);
      }
      const one = /^\/fhir\/Observation\/(\d+)$/.exec(path);
      if (one && request.method === "GET") {
        const r = await env.DB.prepare("SELECT * FROM measurement WHERE n = ? AND received > ?").bind(Number(one[1]), since).first();
        return r ? respond(toObservation(r), 200, FHIR_JSON) : problem(404, "not-found", `Observation/${one[1]} does not exist (or was deleted after 24 hours).`);
      }

      if (path === "/ward" && request.method === "GET") {
        const { results } = await env.DB.prepare("SELECT * FROM measurement WHERE grp = ? AND received > ? ORDER BY received DESC LIMIT 500")
                                        .bind(group, since).all();
        return respond({ group, keptHours: KEEP_MS / 3600000, measurements: results.map(wardItem) });
      }
      if (path === "/ward" && request.method === "DELETE") {
        const patient = url.searchParams.get("patient");
        if (!patient) return problem(400, "required", "patient: whose measurements should be deleted?");
        const r = await env.DB.prepare("DELETE FROM measurement WHERE grp = ? AND patient = ?").bind(group, patient).run();
        return respond({ group, patient, deleted: r.meta.changes });
      }

      if (path === "/" && request.method === "GET")
        return respond([
          "Hospital server for the exercise (Medical Informatics, FRI UNIZA)", "",
          "POST   /fhir/Observation?group=G     FHIR Observation (JSON)",
          "POST   /hl7?group=G                  HL7 v2 ORU^R01",
          "GET    /fhir/Observation?group=G     FHIR Bundle of the ward (optionally &patient=P)",
          "GET    /fhir/Observation/N           one Observation",
          "GET    /ward?group=G                 the ward as simple JSON",
          "DELETE /ward?group=G&patient=P       delete the measurements of one patient", "",
          "Measurements are deleted 24 hours after they arrive. Use nicknames, not real names.",
        ].join("\n"), 200, "text/plain; charset=utf-8");

      return problem(404, "not-supported", `${request.method} ${path} is not supported. See GET / for the list.`);
    } catch (e) {
      return problem(500, "exception", "Server error: " + e.message);
    }
  },

  // Every hour: delete what is older than 24 hours
  async scheduled(event, env) {
    await env.DB.prepare("DELETE FROM measurement WHERE received < ?").bind(Date.now() - KEEP_MS).run();
  },
};
