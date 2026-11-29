# Camera Pulse and the hospital system

Teaching material for the course Medical Informatics, FRI UNIZA. Not a medical device.

- **Camera Pulse** (`index.html`): heart rate from a video of a fingertip (photoplethysmography, PPG).
  The video is evaluated in the browser and never uploaded.
  https://fri-linda.github.io/MI-hr-measurement/
- **Hospital system, NIS** (`nis.html`): receives the measurement as FHIR or HL7 v2, checks it and
  answers with an HL7 ACK or a FHIR response.
  https://fri-linda.github.io/MI-hr-measurement/nis.html

## Two ways to send a measurement

1. **Without a server:** a transfer code, a link or a QR code. The message travels inside the link
   after `#`, which browsers never send to a server. The NIS keeps it only in the local storage of
   the browser where it was received.
2. **Over the network** to the hospital server (`server/`, a Cloudflare Worker with a D1 database
   in the EU jurisdiction): https://mi-nis.mi-nis-server.workers.dev

   Students log in with their LDAP login and UPN number. The accounts are imported from a list
   (never commit it, it contains logins and UPN numbers):

   ```
   cd server
   node import-students.js ../../mi-materialy-26/students/students.csv --key-file ../../nis-ucitelsky-kluc.txt [--group UT-0900]
   ```

   The CSV has the columns `ldap;upn;group` (header optional, `;` `,` or tab; without a group column use
   `--group`). Importing again updates the password and group and keeps the pseudonym and measurements.
   `POST /login` returns a token, which is then sent as `Authorization: Bearer <token>`. In messages and
   records every student appears under a generated pseudonym (e.g. `sova-37`); only `admin.html` shows
   which login it belongs to. After 10 wrong passwords the account is locked for 15 minutes.

   For anyone not on the list, `admin.html` (teacher key) generates extra accounts with printed slips:
   a pseudonym, an access code and a QR code that opens Camera Pulse logged in (the code travels after `#`).
   The server keeps only salted hashes of passwords and SHA-256 hashes of access codes.

   | Request | Answer |
   |---|---|
   | `POST /fhir/Observation` (FHIR JSON) | `201 Created` + Observation, `200 OK` for a duplicate, `400` + OperationOutcome |
   | `POST /hl7` (HL7 v2 ORU^R01) | ACK with `MSA\|AA` or `AE` (with ERR segments) |
   | `POST /login {"username", "password"}`, `POST /logout` | a token / ends the session |
   | no or unknown token | `401 Unauthorized` |
   | a message about another patient | `403 Forbidden` |
   | `GET /me` | own account, consents |
   | `GET /fhir/Observation[?patient=P]`, `GET /fhir/Observation/N` | FHIR Bundle / one Observation |
   | `GET /measurements`, `DELETE /measurements/N` | the same as simple JSON, deleting own measurement |
   | `POST /consent {"patient": "P"}`, `DELETE /consent/P` | P may (no longer) see my measurements |
   | `/admin/accounts/import`, `/admin/accounts` (teacher key) | import students, generate slips, list, new code, delete |

   A student sees only their own measurements and those of classmates who shared theirs.
   The situation of a measurement (at rest, after 20 squats, 2 minutes later) travels as a note
   (FHIR `Observation.note`, HL7 `NTE`). Only the values of accepted measurements are stored, never the
   video. Measurements are deleted 7 days after they arrived, accounts on 14. 2. 2027.

The checks are in `nis-core.js`, shared by the page and the server, so both check every message
in the same way.

## Server maintenance

```
cd server
npm install
npx wrangler login
npx wrangler deploy                                        # after a change of worker.js, nis-core.js or messages.js
npx wrangler secret put TEACHER_KEY                        # set or change the teacher key
npx wrangler d1 execute mi-nis --remote --command "SELECT grp, COUNT(*) FROM account GROUP BY grp"
npx wrangler d1 execute mi-nis --remote --command "DELETE FROM measurement"   # delete all measurements
npx wrangler dev                                           # local test server on http://localhost:8787
```

For the local test server put `TEACHER_KEY=...` into `server/.dev.vars` (not committed).

`?server=http://localhost:8787` in the address of either page switches it to the local test server.
