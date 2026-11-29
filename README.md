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

   | Request | Answer |
   |---|---|
   | `POST /fhir/Observation?group=G` (FHIR JSON) | `201 Created` + Observation, `200 OK` for a duplicate, `400` + OperationOutcome |
   | `POST /hl7?group=G` (HL7 v2 ORU^R01) | ACK with `MSA\|AA`, `AE` (with ERR segments) or `AR` |
   | `GET /fhir/Observation?group=G[&patient=P]` | FHIR Bundle |
   | `GET /fhir/Observation/N` | one Observation |
   | `GET /ward?group=G` | the ward list as simple JSON |
   | `DELETE /ward?group=G&patient=P` | deletes the measurements of one patient |

   The group (ward) is any code of 1 to 24 letters, digits, `-` or `_`, e.g. `UT-0900`.
   Only the values of accepted measurements are stored, never the video, and they are deleted
   24 hours after they arrived. `nis.html?group=UT-0900` opens the ward of that group directly.

The checks are in `nis-core.js`, shared by the page and the server, so both check every message
in the same way.

## Server maintenance

```
cd server
npm install
npx wrangler login
npx wrangler deploy                                        # after a change of worker.js or nis-core.js
npx wrangler d1 execute mi-nis --remote --command "SELECT grp, COUNT(*) FROM measurement GROUP BY grp"
npx wrangler d1 execute mi-nis --remote --command "DELETE FROM measurement"   # delete everything
npx wrangler dev                                           # local test server on http://localhost:8787
```

`?server=http://localhost:8787` in the address of either page switches it to the local test server.
