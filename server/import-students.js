#!/usr/bin/env node
/* Creates (or updates) student accounts on the hospital server from a list of students.
 *
 *   node import-students.js <file.csv> --key-file <teacher key file> [--group UT-0900] [--server URL]
 *
 * The file is CSV (separated by ; , or tab), with or without a header:
 *   ldap;upn;group            username = LDAP login, password = UPN number, group (optional)
 *   novak12;123456;UT-0900
 * Header names are recognised loosely (ldap/login/username, upn/password/heslo, group/skupina).
 * Without a group column, --group is used for everybody. An existing username keeps its pseudonym
 * and measurements; only its password and group are updated.
 *
 * The teacher key comes from --key-file (the first line that looks like a key) or $NIS_TEACHER_KEY.
 * Keep the student file out of git: it contains logins and UPN numbers.
 */
"use strict";
const fs = require("fs");

const args = process.argv.slice(2);
const opt = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const file = args.find((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--")));
const SERVER = (opt("--server") || "https://mi-nis.mi-nis-server.workers.dev").replace(/\/+$/, "");
let key = process.env.NIS_TEACHER_KEY || "";
if (opt("--key-file")) key = fs.readFileSync(opt("--key-file"), "utf8").split(/\r?\n/).map(s => s.trim()).find(s => /^T-[0-9A-Z-]+$/.test(s)) || "";
if (!file || !key) {
  console.error("Usage: node import-students.js <file.csv> --key-file <teacher key file> [--group UT-0900] [--server URL]");
  process.exit(1);
}

// ----- Reading the file -----
const text = fs.readFileSync(file, "utf8").replace(/^﻿/, "");
const lines = text.split(/\r?\n/).filter(l => l.trim());
const sep = [";", "\t", ","].find(s => lines[0].includes(s)) || ";";
const cells = l => l.split(sep).map(c => c.trim().replace(/^"(.*)"$/, "$1").trim());
let head = cells(lines[0]).map(c => c.toLowerCase());
const col = re => head.findIndex(h => re.test(h));
let iU = col(/ldap|login|user|meno/), iP = col(/upn|pass|heslo/), iG = col(/group|skup|kruz|krúž/);
let rows = lines.slice(1);
if (iU < 0 || iP < 0) { iU = 0; iP = 1; iG = cells(lines[0]).length > 2 ? 2 : -1; rows = lines; }   // no header
const students = rows.map(cells).map(c => ({ username: c[iU], password: c[iP], group: (iG >= 0 && c[iG]) || opt("--group") || "" }))
                     .filter(s => s.username);
const noGroup = students.filter(s => !s.group);
if (noGroup.length) { console.error(`${noGroup.length} student(s) have no group: add a group column or use --group.`); process.exit(1); }
console.log(`${students.length} student(s) in ${file}, groups: ${[...new Set(students.map(s => s.group))].join(", ")}`);

// ----- Sending in batches of 25 -----
(async () => {
  const done = [];
  for (let i = 0; i < students.length; i += 25) {
    const r = await fetch(SERVER + "/admin/accounts/import", {
      method: "POST", headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify({ accounts: students.slice(i, i + 25) }) });
    const d = await r.json();
    if (!r.ok) { console.error("Server:", r.status, JSON.stringify(d)); process.exit(1); }
    done.push(...d.accounts);
  }
  for (const a of done) console.log(a.error ? `  ${a.username}: ${a.error}` : `  ${a.username.padEnd(16)} ${a.patient.padEnd(14)} ${a.group}  ${a.status}`);
  const n = s => done.filter(a => a.status === s).length;
  console.log(`Created ${n("created")}, updated ${n("updated")}, failed ${done.filter(a => a.error).length}.`);
})();
