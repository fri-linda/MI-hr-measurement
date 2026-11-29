/* The receiving side of the hospital system: reading FHIR and HL7 v2 messages, the checks and
 * the answers. Shared by the page nis.html (when it works on its own in the browser) and by the
 * hospital server (server/worker.js), so both check every message in exactly the same way.
 */
"use strict";

const NIS = (() => {
  const pad = (x, n = 2) => String(x).padStart(n, "0");

  // ----- Reading the two formats into the same fields -----

  const tzOf = iso => { const m = /([+-])(\d{2}):(\d{2})$/.exec(iso); return m ? (m[1] === "-" ? -1 : 1) * (60 * +m[2] + +m[3]) : 0; };

  function parseFHIR(text) {
    const p = { format: "FHIR (JSON)" };
    let o;
    try { o = JSON.parse(text); } catch (e) { p.syntaxError = "Not valid JSON: " + e.message; return p; }
    if (!o || typeof o !== "object") { p.syntaxError = "Not a FHIR resource (a JSON object is expected)."; return p; }
    p.type = o.resourceType;
    p.typeOk = o.resourceType === "Observation";
    p.id = String((o.identifier && o.identifier[0] && o.identifier[0].value) || o.id || "");
    p.patient = String((o.subject && ((o.subject.identifier && o.subject.identifier.value) || o.subject.reference)) || "");
    const coding = (o.code && o.code.coding) || [];
    const c = coding.find(x => x.system === "http://loinc.org") || coding[0] || {};
    p.codeOk = c.system === "http://loinc.org" && c.code === "8867-4";
    p.codeText = c.code ? `${c.code} (${c.system || "no system"})` : "missing";
    const q = o.valueQuantity || {};
    p.value = q.value; p.valueIsNumber = typeof q.value === "number";
    p.unit = q.code !== undefined ? q.code : q.unit; p.unitOk = q.system === "http://unitsofmeasure.org" && q.code === "/min";
    p.time = String(o.effectiveDateTime || (o.effectivePeriod && o.effectivePeriod.start) || "");
    p.timeHasTz = /T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(p.time) || /^\d{4}(-\d{2}(-\d{2})?)?$/.test(p.time);
    p.timeMs = p.timeHasTz ? Date.parse(p.time) : NaN;
    p.tz = tzOf(p.time);
    const sd = (o.component || []).find(x => x.code && (x.code.coding || []).some(k => k.code === "80404-7"));
    p.sdnn = sd && sd.valueQuantity && typeof sd.valueQuantity.value === "number" ? sd.valueQuantity.value : null;
    const per = o.effectivePeriod;
    p.dur = per && per.start && per.end ? Math.round((Date.parse(per.end) - Date.parse(per.start)) / 1000) || 0 : 0;
    p.note = (o.note || []).map(n => n && n.text).filter(Boolean).join(" ");
    return p;
  }

  function parseHL7(text) {
    const p = { format: "HL7 v2" };
    const segs = text.trim().split(/\r\n|\r|\n/).map(s => s.trim()).filter(Boolean);
    const msh = segs.find(s => s.startsWith("MSH|"));
    if (!msh) { p.syntaxError = "No MSH segment: this is not an HL7 v2 message."; return p; }
    const F = s => s.split("|");
    const m = F(msh);                    // MSH-n is m[n-1], because MSH-1 is the separator itself
    p.sendApp = m[2] || ""; p.sendFac = m[3] || "";
    p.type = m[8] || ""; p.typeOk = /^ORU\^R01/.test(p.type);
    p.id = m[9] || "";
    const pid = segs.find(s => s.startsWith("PID|"));
    p.patient = pid ? (F(pid)[3] || "").split("^")[0] : "";
    const obxs = segs.filter(s => s.startsWith("OBX|")).map(F);
    const hr = obxs.find(f => (f[3] || "").split("^")[0] === "8867-4") || obxs[0] || [];
    const code = (hr[3] || "").split("^");
    p.codeOk = code[0] === "8867-4" && code[2] === "LN";
    p.codeText = code[0] ? `${code[0]} (${code[2] || "no coding system"})` : "missing";
    p.value = hr[5]; p.valueIsNumber = hr[2] === "NM" && /^[+-]?\d+(\.\d+)?$/.test(hr[5] || "");
    const unit = (hr[6] || "").split("^");
    p.unit = unit[0]; p.unitOk = unit[0] === "/min" && unit[2] === "UCUM";
    p.time = hr[14] || "";
    p.timeHasTz = /[+-]\d{4}$/.test(p.time);
    const t = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?(?:\.\d+)?([+-]\d{4})?$/.exec(p.time);
    if (t) {
      p.tz = t[7] ? (t[7][0] === "-" ? -1 : 1) * (60 * +t[7].slice(1, 3) + +t[7].slice(3, 5)) : -new Date().getTimezoneOffset();
      p.timeMs = Date.UTC(+t[1], +t[2] - 1, +t[3], +t[4], +t[5], +(t[6] || 0)) - p.tz * 60000;
    } else p.timeMs = NaN;
    const sd = obxs.find(f => (f[3] || "").split("^")[0] === "80404-7");
    p.sdnn = sd && /^[+-]?\d+(\.\d+)?$/.test(sd[5] || "") ? Number(sd[5]) : null;
    p.dur = 0;
    p.note = segs.filter(s => s.startsWith("NTE|")).map(s => F(s)[3] || "").join(" ");
    return p;
  }

  // Either format, recognised by its first character
  function parse(text) {
    text = text.trim();
    return /^MSH\|/m.test(text) ? parseHL7(text)
         : text.startsWith("{") ? parseFHIR(text)
         : { format: "unknown", syntaxError: "Neither FHIR JSON (starts with {) nor HL7 v2 (starts with MSH|)." };
  }

  // ----- The checks of a receiving system -----
  // dup: a message with the same identifier is already stored

  function check(p, dup) {
    const C = [];
    const add = (label, status, detail, hl7, fhir) => C.push({ label, status, detail, hl7, fhir });
    if (p.syntaxError) { add("Readable message", "error", p.syntaxError, ["", "100", "Segment sequence error"], ["structure", p.syntaxError]); return C; }
    add("Readable message", "ok", p.format);
    add("Message type", p.typeOk ? "ok" : "error",
        p.typeOk ? (p.format === "HL7 v2" ? "ORU^R01 (observation result)" : "Observation") : `"${p.type || "missing"}" is not an observation result`,
        ["MSH^1^9", "200", "Unsupported message type"], ["not-supported", "Only Observation resources are accepted"]);
    add("Message identifier", p.id ? "ok" : "warn", p.id ? p.id : "missing: a repeated message cannot be recognised");
    add("Patient identifier", p.patient ? "ok" : "error",
        p.patient ? p.patient : "missing: the measurement must not be assigned to anyone by name, it goes to manual processing",
        ["PID^1^3", "101", "Required field missing"], ["required", "Observation.subject: patient identifier is missing"]);
    add("Code of the measurement", p.codeOk ? "ok" : "error",
        p.codeOk ? "LOINC 8867-4, heart rate" : `${p.codeText}: not LOINC 8867-4 (heart rate)`,
        ["OBX^1^3", "103", "Table value not found"], ["code-invalid", "Observation.code: expected LOINC 8867-4"]);
    add("Value is a number", p.valueIsNumber ? "ok" : "error",
        p.valueIsNumber ? String(p.value) : `"${p.value === undefined ? "missing" : p.value}" is not a number`,
        ["OBX^1^5", "102", "Data type error"], ["value", "Observation.valueQuantity.value must be a number"]);
    add("Unit", p.unitOk ? "ok" : "error",
        p.unitOk ? "/min (UCUM)" : `"${p.unit || "missing"}" is not the UCUM unit /min (beats per minute)`,
        ["OBX^1^6", "103", "Table value not found"], ["code-invalid", "Observation.valueQuantity: expected UCUM /min"]);
    const v = Number(p.value), plausible = p.valueIsNumber && v >= 20 && v <= 250;
    if (p.valueIsNumber) add("Plausible value", plausible ? "ok" : "error",
        plausible ? (v < 60 || v > 100 ? `${v} /min, outside 60 to 100, stored and flagged` : `${v} /min`)
                  : `${v} /min is not possible for a human heart`,
        ["OBX^1^5", "207", "Application internal error"], ["business-rule", `Heart rate ${v} /min is not plausible`]);
    if (!p.time) add("Time of measurement", "error", "missing", ["OBX^1^14", "101", "Required field missing"], ["required", "Observation.effective is missing"]);
    else if (p.format !== "HL7 v2" && !p.timeHasTz)
      add("Time of measurement", "error", `${p.time}: a time without a time zone is not valid in FHIR`, null, ["invalid", "Observation.effective: dateTime with a time must have a time zone"]);
    else if (p.format === "HL7 v2" && !p.timeHasTz)
      add("Time of measurement", "warn", `${p.time}: no time zone, the NIS assumes its own local time`);
    else if (!isFinite(p.timeMs)) add("Time of measurement", "error", `${p.time}: not a valid time`, ["OBX^1^14", "102", "Data type error"], ["invalid", "Observation.effective: invalid date"]);
    else if (p.timeMs > Date.now() + 5 * 60000) add("Time of measurement", "error", `${p.time} is in the future`, ["OBX^1^14", "207", "Application internal error"], ["business-rule", "Time of measurement is in the future"]);
    else add("Time of measurement", "ok", p.time);
    if (p.id && dup)
      add("Not received before", "dup", `a message with identifier ${p.id} is already stored: not stored again, but confirmed as received`);
    else if (p.id) add("Not received before", "ok", "new message");
    return C;
  }

  // ----- The answers -----

  function hl7Ts(d = new Date()) {
    const tz = -d.getTimezoneOffset();
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}` +
           `${tz >= 0 ? "+" : "-"}${pad(Math.floor(Math.abs(tz) / 60))}${pad(Math.abs(tz) % 60)}`;
  }

  // HL7 v2 ACK: AA accepted, AE error (not stored), AR rejected (could not be read)
  function ack(p, checks, accepted) {
    const seg = [`MSH|^~\\&|NIS|NEMOCNICA|${p.sendApp || ""}|${p.sendFac || ""}|${hl7Ts()}||ACK^R01^ACK|ACK${Date.now() % 100000}|P|2.5.1`,
                 `MSA|${p.syntaxError ? "AR" : accepted ? "AA" : "AE"}|${p.id || ""}`];
    checks.filter(c => c.status === "error" && c.hl7).forEach(c => seg.push(`ERR||${c.hl7[0]}|${c.hl7[1]}^${c.hl7[2]}^HL70357|E`));
    return seg.join("\r");
  }
  function ackMeaning(p, accepted, dup) {
    return p.syntaxError ? "AR = rejected, the message could not be read"
         : accepted ? (dup ? "AA = accepted (already stored before, not stored again)" : "AA = accepted and stored")
         : "AE = error, the message was not stored";
  }

  // FHIR OperationOutcome with the errors
  function outcome(checks) {
    return { resourceType: "OperationOutcome",
             issue: checks.filter(c => c.status === "error")
                          .map(c => ({ severity: "error", code: c.fhir ? c.fhir[0] : "invalid", diagnostics: c.fhir ? c.fhir[1] : c.detail })) };
  }

  // The answer as text, for the page when it works on its own (no server)
  function answerText(p, checks, accepted, dup, storedN) {
    if (p.format === "HL7 v2" || (p.syntaxError && /HL7|MSH/.test(p.syntaxError)))
      return ack(p, checks, accepted).replace(/\r/g, "\n") + "\n\n(" + ackMeaning(p, accepted, dup) + ")";
    if (accepted) return dup ? "HTTP/1.1 200 OK\n\n(already stored before, the same identifier: not created again)"
                             : `HTTP/1.1 201 Created\nLocation: Observation/${storedN}/_history/1`;
    return "HTTP/1.1 400 Bad Request\nContent-Type: application/fhir+json\n\n" + JSON.stringify(outcome(checks), null, 2);
  }

  return { parse, parseFHIR, parseHL7, check, ack, ackMeaning, outcome, answerText, hl7Ts };
})();

if (typeof module !== "undefined") module.exports = NIS;
