# Camera Pulse and the hospital system

Teaching material for the course Medical Informatics, FRI UNIZA. Not a medical device.

- **Camera Pulse** (`index.html`): heart rate from a video of a fingertip (photoplethysmography, PPG).
  The video is evaluated in the browser and never uploaded.
  https://fri-linda.github.io/MI-hr-measurement/
- **Hospital system, NIS** (`nis.html`): the patient record with vital signs over the last 24 hours, 3 or
  7 days (heart rate from Camera Pulse and the simulator; blood pressure, oxygen saturation, temperature and
  respiratory rate from a simulated home monitor: chart,
  statistics, values outside the usual range, export) and a device simulator (normal, high, low heart rate
  or an invalid message) with the checks and the answer of the server.
  https://fri-linda.github.io/MI-hr-measurement/nis.html

## The hospital server

`server/` is a Cloudflare Worker with a D1 database in the EU jurisdiction:
https://mi-nis.mi-nis-server.workers.dev. Camera Pulse sends the result there as a FHIR Observation, the NIS
page shows the patient record from there. The pages use only FHIR; the server also accepts HL7 v2 ORU^R01
at `/hl7`, e.g. for students' own programs. One login (stored in the browser) works on both pages;
the shared look is in `style.css`, the login in `login.js`.

Students log in with their LDAP login and UPN number. The accounts are imported from a list
(never commit it, it contains logins and UPN numbers):

```
cd server
node import-students.js ../../mi-materialy-26/students/students.csv --key-file ../../nis-ucitelsky-kluc.txt [--group UT-0900]
```

The CSV has the columns `ldap;upn;group` (header optional, `;` `,` or tab; without a group column use
`--group`). Importing again updates the password and group and keeps the patient ID and measurements.
`POST /login` returns a token, which is then sent as `Authorization: Bearer <token>`. In messages and
records every student appears under a random patient ID (8 digits, the last a Luhn check digit);
only `admin.html` shows which login it belongs to. After 10 wrong passwords the account is locked
for 15 minutes.

For anyone not on the list, `admin.html` (teacher key) generates extra accounts with printed slips:
a patient ID, an access code and a QR code that opens Camera Pulse logged in (the code travels after `#`).
The server keeps only salted hashes of passwords and SHA-256 hashes of access codes.

| Request | Answer |
|---|---|
| `POST /fhir/Observation` (FHIR JSON) | `201 Created` + Observation, `200 OK` for a duplicate, `400` + OperationOutcome |
| `POST /hl7` (HL7 v2 ORU^R01) | ACK with `MSA\|AA` or `AE` (with ERR segments) |
| `POST /login {"username", "password"}`, `POST /logout` | a token / ends the session |
| no or unknown token | `401 Unauthorized` |
| a message about another patient | `403 Forbidden` |
| `GET /me` | own account |
| `GET /vitals?days=7` | the simulated home monitor of the patient (`vitals.js`) |
| `GET /fhir/Observation[?patient=P]`, `GET /fhir/Observation/N` | FHIR Bundle / one Observation |
| `GET /measurements`, `DELETE /measurements/N` | the same as simple JSON, deleting own measurement |
| `/admin/accounts/import`, `/admin/accounts` (teacher key) | import students, generate slips, list, new code, delete |

A student sees only their own measurements, the teacher (teacher key) those of a whole group.
Only the values of accepted measurements are stored, never the video. Heart rate comes only from the
student's own measurements. The other vital signs are not stored: `vitals.js` computes them from the patient ID and the time (every 4 hours, own baseline, daily
rhythm, now and then a fever day or a day of high blood pressure), so they are always the same and
always cover the last 7 days. The usual resting heart rate range is 50 to 100 /min. Measurements are deleted
7 days after they arrived, accounts on 14. 2. 2027. The checks of a received message are in `nis-core.js`.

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

## Reading an uploaded video

Camera Pulse decodes every frame of an uploaded MP4/MOV video one after another (WebCodecs, container
read with `vendor/mp4box.all.min.js`). The same video therefore always gives the same frames and the same
result, however busy the phone is, and the analysis is faster than real time. Only where this is not
possible (an older browser, WebM or another format) the video is played and the frames handed over during
playback are read; then the result can differ slightly between two readings of the same video.

An HDR video (iPhone: HEVC 10-bit, Dolby Vision/HLG, BT.2020 colours) shows the fingertip in a red outside
the ordinary colour range, so an ordinary canvas gives green and blue exactly 0. Such videos are read
through a canvas with an extended range (float16) and converted back to BT.2020 colours, so all three
channels are available. If the browser cannot decode the format at all (typically HEVC/H.265 on a
computer or in Firefox), or if playing it gives no frames, no fingertip or only a part of the
recording, the video is decoded by FFmpeg compiled to WebAssembly (`ffmpeg-worker.js`,
`vendor/ffmpeg/`, about 32 MB, downloaded only in this case). Every wait has a time limit, so a
browser that stops handing over frames (seen on iPhones) no longer keeps the page waiting for ever.
Order: WebCodecs, then playback, then FFmpeg. Only if all of them fail does the page show how to
record the video in H.264 instead.

## Sample videos

For students who do not record their own finger, `samples/` has four videos (25 s, 360 × 640, 30 frames/s),
offered on the Camera Pulse page. They show a real fingertip (frames of a real recording averaged over
2 s, which cancels its own pulse) whose brightness follows a synthetic pulse wave, so the heart rate is known:

| File | Heart rate | Camera Pulse result |
|---|---|---|
| `sample-rest.mp4` | 62 /min | 62 /min, 96 % of beats accepted |
| `sample-exercise.mp4` | 104 /min | 104 /min, 98 % |
| `sample-slow.mp4` | 48 /min | 48 /min, 95 % |
| `sample-movement.mp4` | 75 /min, the finger moves twice | 73 /min, 78 %, higher SDNN from the movement |

Every beat has its own height and shape, breathing is irregular (13 to 18 a minute) and changes both
the heart rate and the height of the beats, the brightness wanders slowly and the whole image is noisy.

`node tools/make-sample-videos.js <a recording>.mp4 samples` makes them again (needs ffmpeg).
