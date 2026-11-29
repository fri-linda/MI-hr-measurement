/* Simulated history of vital signs of a patient (as from a home monitor), every 4 hours.
 *
 * The values are computed from the patient ID and the time, so the history of a patient is always the
 * same and always covers the last days, without being stored anywhere. Each patient has their own
 * baseline, a daily rhythm (lower at night) and now and then an episode: a fever day, a day of high
 * blood pressure, a moment after physical activity.
 * Used by the server (server/worker.js), which also returns it as FHIR Observations.
 */
"use strict";

const VITALS = (() => {
  const STEP = 4 * 3600 * 1000, DAY = 24 * 3600 * 1000;
  const LOINC = "http://loinc.org", UCUM = "http://unitsofmeasure.org";

  // Usual adult ranges (rest); weight has none
  const PARAMS = {
    hr:     { name: "Heart rate",         unit: "/min", ucum: "/min",   loinc: "8867-4",  lo: 50, hi: 100, dec: 0 },
    bp:     { name: "Blood pressure",     unit: "mmHg", ucum: "mm[Hg]", loinc: "85354-9", lo: 90, hi: 139, lo2: 60, hi2: 89, dec: 0,
              parts: [["8480-6", "Systolic blood pressure"], ["8462-4", "Diastolic blood pressure"]] },
    spo2:   { name: "Oxygen saturation",  unit: "%",    ucum: "%",      loinc: "59408-5", lo: 95, hi: 100, dec: 0 },
    temp:   { name: "Body temperature",   unit: "°C",   ucum: "Cel",    loinc: "8310-5",  lo: 36.0, hi: 37.5, dec: 1 },
    rr:     { name: "Respiratory rate",   unit: "/min", ucum: "/min",   loinc: "9279-1",  lo: 12, hi: 20, dec: 0 },
    weight: { name: "Body weight",        unit: "kg",   ucum: "kg",     loinc: "29463-7", dec: 1 },
  };

  // A number from 0 to 1, always the same for the same inputs
  function rnd(...parts) {
    const s = parts.join("|");
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
    h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d) >>> 0; h ^= h >>> 12; h = Math.imul(h, 0x297a2d39) >>> 0; h ^= h >>> 15;
    return (h >>> 0) / 4294967296;
  }
  const noise = (...p) => rnd(...p, 1) + rnd(...p, 2) + rnd(...p, 3) - 1.5;   // about -1.5 to 1.5, mostly near 0
  const round = (x, dec) => Math.round(x * 10 ** dec) / 10 ** dec;

  // All values of one patient from `from` to `to` (ms since 1970)
  function history(patient, from, to) {
    const b = k => rnd(patient, "base", k);
    const hr0 = 58 + 16 * b("hr"), sys0 = 112 + 20 * b("sys"), dia0 = 70 + 12 * b("dia");
    const spo0 = 96.6 + 2 * b("spo2"), temp0 = 36.4 + 0.4 * b("temp"), rr0 = 13 + 4 * b("rr"), w0 = 55 + 35 * b("w");
    const out = [];
    for (let t = Math.ceil(from / STEP) * STEP; t <= to; t += STEP) {
      const day = Math.floor(t / DAY), hour = (new Date(t).getUTCHours() + 1) % 24;   // Central European time
      const night = hour < 6 ? 1 : 0;
      const fever = rnd(patient, "fever", day) < 0.08 ? 1 : 0;
      const highBp = rnd(patient, "bp", day) < 0.12 ? 1 : 0;
      const active = !night && rnd(patient, "active", t) < 0.07 ? 1 : 0;
      const n = k => noise(patient, k, t);
      out.push({ p: "hr", t, v: round(hr0 - 7 * night + 18 * fever + 38 * active + 4 * n("hr"), 0) });
      out.push({ p: "bp", t, v: round(sys0 - 8 * night + 26 * highBp + 12 * active + 6 * n("sys"), 0),
                             v2: round(dia0 - 5 * night + 13 * highBp + 3 * active + 4 * n("dia"), 0) });
      out.push({ p: "spo2", t, v: Math.min(100, round(spo0 - 2.5 * fever + 0.8 * n("spo2"), 0)) });
      out.push({ p: "temp", t, v: round(temp0 - 0.2 * night + 1.7 * fever + 0.15 * n("temp"), 1) });
      out.push({ p: "rr", t, v: round(rr0 - night + 5 * fever + 4 * active + 1.5 * n("rr"), 0) });
      if (hour === 5) out.push({ p: "weight", t, v: round(w0 + 0.6 * Math.sin(day / 2.3) + 0.25 * n("w"), 1) });
    }
    return out;
  }

  const outOfRange = x => {
    const q = PARAMS[x.p];
    if (q.lo === undefined) return false;
    return x.v < q.lo || x.v > q.hi || (x.v2 !== undefined && (x.v2 < q.lo2 || x.v2 > q.hi2));
  };

  // One value as a FHIR R4 Observation (vital signs)
  function toFHIR(patient, x, iso) {
    const q = PARAMS[x.p];
    const qty = v => ({ value: v, unit: q.unit, system: UCUM, code: q.ucum });
    const o = {
      resourceType: "Observation",
      identifier: [{ system: "urn:fri:mi:home-monitor", value: `HM-${patient}-${x.p}-${x.t}` }],
      status: "final",
      category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/observation-category", code: "vital-signs" }] }],
      code: { coding: [{ system: LOINC, code: q.loinc, display: q.name }] },
      subject: { identifier: { system: "urn:fri:mi:patient", value: patient } },
      effectiveDateTime: iso(x.t),
      device: { display: "Home monitor (simulated)" },
    };
    if (q.parts) o.component = q.parts.map(([code, display], i) => ({ code: { coding: [{ system: LOINC, code, display }] }, valueQuantity: qty(i ? x.v2 : x.v) }));
    else o.valueQuantity = qty(x.v);
    return o;
  }

  return { PARAMS, history, outOfRange, toFHIR, STEP };
})();

if (typeof module !== "undefined") module.exports = VITALS;
