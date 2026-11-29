-- One row per accepted measurement. Only the values are kept, not the received message.
CREATE TABLE IF NOT EXISTS measurement (
  n        INTEGER PRIMARY KEY AUTOINCREMENT,  -- Observation/<n> in FHIR
  grp      TEXT    NOT NULL,                   -- group (ward), e.g. UT-0900
  msg_id   TEXT    NOT NULL,                   -- identifier of the message, for duplicates
  patient  TEXT    NOT NULL,
  bpm      REAL    NOT NULL,
  sdnn     REAL,
  time_ms  INTEGER NOT NULL,                   -- start of the measurement, ms since 1970 UTC
  tz       INTEGER NOT NULL,                   -- minutes east of UTC
  dur      INTEGER NOT NULL,                   -- seconds
  format   TEXT    NOT NULL,                   -- FHIR (JSON) or HL7 v2
  via      TEXT    NOT NULL,
  received INTEGER NOT NULL,
  UNIQUE (grp, msg_id)
);
CREATE INDEX IF NOT EXISTS measurement_grp ON measurement (grp, received);
CREATE INDEX IF NOT EXISTS measurement_received ON measurement (received);
