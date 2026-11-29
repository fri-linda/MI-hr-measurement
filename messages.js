/* Shared by Camera Pulse (index.html), the hospital system (nis.html, admin.html) and the server.
 *
 * A measurement m = { id, patient, bpm, sdnn, start (ms since 1970), dur (s), tz (minutes east of UTC) }
 * is sent to the hospital server as a FHIR Observation or an HL7 v2 ORU^R01 message.
 */
"use strict";

const MI = (() => {
  const pad = (x, n = 2) => String(x).padStart(n, "0");
  const UCUM = "http://unitsofmeasure.org", LOINC = "http://loinc.org";

  // Date parts in the time zone of the measurement (tz minutes east of UTC)
  function parts(ms, tz) {
    const d = new Date(ms + tz * 60000);
    return { y: d.getUTCFullYear(), mo: pad(d.getUTCMonth() + 1), d: pad(d.getUTCDate()),
             h: pad(d.getUTCHours()), mi: pad(d.getUTCMinutes()), s: pad(d.getUTCSeconds()),
             sign: tz >= 0 ? "+" : "-", oh: pad(Math.floor(Math.abs(tz) / 60)), om: pad(Math.abs(tz) % 60) };
  }
  const isoTime = (ms, tz) => { const p = parts(ms, tz); return `${p.y}-${p.mo}-${p.d}T${p.h}:${p.mi}:${p.s}${p.sign}${p.oh}:${p.om}`; };
  const hl7Time = (ms, tz) => { const p = parts(ms, tz); return `${p.y}${p.mo}${p.d}${p.h}${p.mi}${p.s}${p.sign}${p.oh}${p.om}`; };

  // FHIR R4 Observation (heart rate with heart rate variability as a component)
  function buildFHIR(m, pretty) {
    const obs = {
      resourceType: "Observation",
      identifier: [{ system: "urn:fri:mi:camera-pulse", value: m.id }],
      status: "final",
      category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/observation-category", code: "vital-signs" }] }],
      code: { coding: [{ system: LOINC, code: "8867-4", display: "Heart rate" }] },
      subject: { identifier: { system: "urn:fri:mi:patient", value: m.patient } },
      ...(m.dur ? { effectivePeriod: { start: isoTime(m.start, m.tz), end: isoTime(m.start + m.dur * 1000, m.tz) } }
                : { effectiveDateTime: isoTime(m.start, m.tz) }),
      valueQuantity: { value: m.bpm, unit: "beats/minute", system: UCUM, code: "/min" },
      device: { display: "Camera Pulse (phone camera, PPG)" },
      component: [{
        code: { coding: [{ system: LOINC, code: "80404-7", display: "R-R interval.standard deviation (Heart rate variability)" }] },
        valueQuantity: { value: m.sdnn, unit: "ms", system: UCUM, code: "ms" }
      }]
    };
    return pretty ? JSON.stringify(obs, null, 2) : JSON.stringify(obs);
  }

  // HL7 v2.5.1 ORU^R01, segments separated by carriage return
  function buildHL7(m) {
    const t = hl7Time(m.start, m.tz), sent = hl7Time(m.start + m.dur * 1000, m.tz);
    const flag = m.bpm > 100 ? "H" : m.bpm < 50 ? "L" : "N";
    return [
      `MSH|^~\\&|CAMERAPULSE|FRI_UNIZA|NIS|NEMOCNICA|${sent}||ORU^R01^ORU_R01|${m.id}|P|2.5.1`,
      `PID|1||${m.patient}^^^FRI^PI`,
      `OBR|1||${m.id}|8867-4^Heart rate^LN|||${t}`,
      `OBX|1|NM|8867-4^Heart rate^LN||${m.bpm}|/min^beats per minute^UCUM|50-100|${flag}|||F|||${t}`,
      `OBX|2|NM|80404-7^R-R interval.standard deviation^LN||${m.sdnn}|ms^millisecond^UCUM||||F|||${t}`,
    ].join("\r");
  }

  // Identifier of the message, computed from the measurement itself (patient, values, minute, duration),
  // so sending the same measurement again is recognised as a duplicate.
  const ALPHA = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";      // Crockford base 32
  function messageId(m) {
    const s = [m.patient, m.bpm, m.sdnn, Math.floor(m.start / 60000), m.tz, m.dur].join("|");
    let h1 = 0x811c9dc5, h2 = 0x01000193;                // two FNV-1a style hashes, 64 bits together
    for (let i = 0; i < s.length; i++) {
      h1 = Math.imul(h1 ^ s.charCodeAt(i), 16777619) >>> 0;
      h2 = Math.imul(h2 ^ s.charCodeAt(i), 2246822519) >>> 0;
    }
    let out = "", v = BigInt(h1) << 32n | BigInt(h2);
    for (let i = 0; i < 12; i++) { out += ALPHA[Number(v & 31n)]; v >>= 5n; }
    return "CP-" + out;
  }

  // ----- The hospital server (server/worker.js) -----
  // ?server=URL in the address of a page switches to another server (e.g. http://localhost:8787 for testing)
  const SERVER = "https://mi-nis.mi-nis-server.workers.dev";
  function server() {
    if (typeof location === "undefined") return SERVER;
    const q = new URLSearchParams(location.search).get("server");
    return (q || SERVER).replace(/\/+$/, "");
  }
  const validGroup = g => /^[A-Za-z0-9_-]{1,24}$/.test(g);
  const normKey = k => String(k || "").toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  const REASON = { 200: "OK", 201: "Created", 204: "No Content", 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden",
                   404: "Not Found", 409: "Conflict", 413: "Payload Too Large", 429: "Too Many Requests", 500: "Internal Server Error" };

  // A JSON request to the server, with the token (or the teacher key) as a bearer token
  async function api(path, { method = "GET", key, body } = {}) {
    const headers = {};
    if (key) headers.Authorization = "Bearer " + key;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const r = await fetch(server() + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
    const error = r.ok ? null : (data && data.issue ? data.issue.map(i => i.diagnostics).join(" ") : `${r.status} ${REASON[r.status] || ""}`);
    return { status: r.status, ok: r.ok, data, error };
  }

  // POST a FHIR or HL7 v2 message with the token. Returns the HTTP answer and the server's checks.
  async function send(text, key, via) {
    const hl7 = /^\s*MSH\|/.test(text);
    const url = `${server()}/${hl7 ? "hl7" : "fhir/Observation"}`;
    const type = hl7 ? "x-application/hl7-v2+er7" : "application/fhir+json";
    const headers = { "Content-Type": type, "X-NIS-Via": via };
    if (key) headers.Authorization = "Bearer " + key;
    const r = await fetch(url, { method: "POST", headers, body: text.replace(/\n/g, hl7 ? "\r" : "\n") });
    const body = await r.text();
    let checks = [];
    try { checks = JSON.parse(decodeURIComponent(r.headers.get("X-NIS-Checks") || "[]")); } catch (e) { /* not from our server */ }
    const head = [`HTTP/1.1 ${r.status} ${r.statusText || REASON[r.status] || ""}`.trim(), `Content-Type: ${r.headers.get("Content-Type") || ""}`];
    if (r.headers.get("Location")) head.push(`Location: ${r.headers.get("Location")}`);
    const ackCode = (/^MSA\|(\w+)/m.exec(body.replace(/\r/g, "\n")) || [])[1];
    const accepted = r.ok && (hl7 ? ackCode === "AA" : true);
    const dup = checks.some(c => c.status === "dup");
    const shownKey = key ? "Bearer ****" + normKey(key).slice(-4) : "(none)";
    return { url, status: r.status, accepted, dup, checks, ackCode,
             request: `POST ${url}\nContent-Type: ${type}\nAuthorization: ${shownKey}`,
             answer: head.join("\n") + "\n\n" + body.replace(/\r/g, "\n") };
  }

  // A message as coloured HTML: JSON keys, strings, numbers, true/false/null, and HTTP lines
  function highlight(text) {
    const esc = s => s.replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
    const TOKEN = /"(?:\\.|[^"\\])*"(\s*:)?|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\b(?:true|false|null)\b/g;
    const json = line => {
      let out = "", last = 0;
      line.replace(TOKEN, (m, colon, i) => {
        const cls = m[0] === '"' ? (colon ? "j-key" : "j-str") : /^[tfn]/.test(m) ? "j-lit" : "j-num";
        const body = colon ? m.slice(0, m.length - colon.length) : m;
        out += esc(line.slice(last, i)) + `<span class="${cls}">${esc(body)}</span>` + (colon ? esc(colon) : "");
        last = i + m.length;
        return m;
      });
      return out + esc(line.slice(last));
    };
    return text.split("\n").map(line =>
      /^(POST|GET|PUT|DELETE) |^HTTP\/\d/.test(line) ? `<span class="h-line">${esc(line)}</span>`
      : /^[A-Za-z-]+: /.test(line) ? line.replace(/^([A-Za-z-]+:)(.*)$/, (m, k, v) => `<span class="h-name">${esc(k)}</span>${esc(v)}`)
      : json(line)).join("\n");
  }

  return { buildFHIR, buildHL7, messageId, highlight, isoTime, hl7Time, server, validGroup, normKey, api, send };
})();

if (typeof module !== "undefined") module.exports = MI;
