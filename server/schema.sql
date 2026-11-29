-- Hospital server database (Cloudflare D1, SQLite). Safe to run again: it only creates what is missing.
--   npx wrangler d1 execute mi-nis --remote --file=schema.sql

-- An account is either imported (username = LDAP login, password = UPN number) or generated with
-- an access code for a printed slip. Only salted hashes of passwords and codes are stored.
-- The patient pseudonym (e.g. sova-37) is what appears in the messages and in the records.
CREATE TABLE IF NOT EXISTS account (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  grp          TEXT    NOT NULL,                 -- group, e.g. UT-0900
  patient      TEXT    NOT NULL UNIQUE,          -- pseudonym
  username     TEXT    UNIQUE,                   -- LDAP login (imported accounts)
  pass_salt    TEXT,
  pass_hash    TEXT,                             -- SHA-256 of salt + ":" + password
  key_hash     TEXT    UNIQUE,                   -- SHA-256 of the access code (slip accounts)
  fails        INTEGER NOT NULL DEFAULT 0,       -- wrong passwords in a row
  locked_until INTEGER NOT NULL DEFAULT 0,
  created      INTEGER NOT NULL,
  expires      INTEGER NOT NULL                  -- the account and all its data are deleted then
);

-- Logged-in sessions: the token is the bearer token of the pages
CREATE TABLE IF NOT EXISTS session (
  token_hash TEXT    PRIMARY KEY,
  account    INTEGER NOT NULL REFERENCES account (id) ON DELETE CASCADE,
  expires    INTEGER NOT NULL
);

-- One row per accepted measurement. Only the values are kept, not the received message.
CREATE TABLE IF NOT EXISTS measurement (
  n         INTEGER PRIMARY KEY AUTOINCREMENT, -- Observation/<n> in FHIR
  account   INTEGER NOT NULL REFERENCES account (id) ON DELETE CASCADE,
  msg_id    TEXT    NOT NULL,                  -- identifier of the message, for duplicates
  bpm       REAL    NOT NULL,
  sdnn      REAL,
  time_ms   INTEGER NOT NULL,                  -- start of the measurement, ms since 1970 UTC
  tz        INTEGER NOT NULL,                  -- minutes east of UTC
  dur       INTEGER NOT NULL,                  -- seconds
  situation TEXT,                              -- rest, exercise, recovery or NULL
  format    TEXT    NOT NULL,                  -- FHIR (JSON) or HL7 v2
  via       TEXT    NOT NULL,
  received  INTEGER NOT NULL,
  UNIQUE (account, msg_id)
);
CREATE INDEX IF NOT EXISTS measurement_received ON measurement (received);

-- The owner allows the grantee to see the owner's measurements
CREATE TABLE IF NOT EXISTS consent (
  owner   INTEGER NOT NULL REFERENCES account (id) ON DELETE CASCADE,
  grantee INTEGER NOT NULL REFERENCES account (id) ON DELETE CASCADE,
  created INTEGER NOT NULL,
  PRIMARY KEY (owner, grantee)
);
