-- Discord check-in: paired members run /checkin and /checkout in the team's Discord server while a meeting's attendance is
-- open. The organization default is off for new and existing installations; each meeting may choose for itself (NULL uses
-- the default). 'code' also asks for the meeting's current check-in code, which the meeting page shows while attendance
-- is open.
-- attendance_events.via marks events recorded through Discord, so the meeting page and reports can tell them apart. Kiosk
-- and dashboard events leave it NULL. A new column, because changing attendance_events.source's CHECK needs a table rebuild.
-- discord_check_in_codes holds each meeting's current code. Codes are short-lived and operational: they never travel in
-- backups and are deleted with their meeting.
-- Additive: the previously deployed Worker never reads these columns or the table, and its writes leave them at their values.
ALTER TABLE organization_settings ADD COLUMN discord_check_in TEXT NOT NULL DEFAULT 'off' CHECK (discord_check_in IN ('off', 'on', 'code'));
ALTER TABLE meetings ADD COLUMN discord_check_in TEXT CHECK (discord_check_in IS NULL OR discord_check_in IN ('off', 'on', 'code'));
ALTER TABLE attendance_events ADD COLUMN via TEXT CHECK (via IS NULL OR via = 'discord');

CREATE TABLE IF NOT EXISTS discord_check_in_codes (
  installation_id TEXT NOT NULL REFERENCES installations(id) ON DELETE CASCADE,
  meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  code TEXT NOT NULL CHECK (length(code) = 4),
  created_at TEXT NOT NULL,
  created_by TEXT,
  PRIMARY KEY (installation_id, meeting_id)
);

-- Wrong codes each member typed for a meeting; after five, code check-in is refused for them until the host makes a new
-- code, which clears the meeting's counts. Operational, like the codes.
CREATE TABLE IF NOT EXISTS discord_check_in_failures (
  installation_id TEXT NOT NULL REFERENCES installations(id) ON DELETE CASCADE,
  meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  failures INTEGER NOT NULL CHECK (failures >= 1),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (installation_id, meeting_id, member_id)
);
