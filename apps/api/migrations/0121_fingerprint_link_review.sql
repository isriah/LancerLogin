-- Fingerprint links held for review (ledger N30). A Raspberry Pi kiosk stops using a reader slot whose member link no
-- longer fits the roster: the member's ID now belongs to someone else, or the member left the roster. Kiosks report
-- those links in their heartbeat, kept in kiosks.fingerprint_link_review, and an Admin can ask the kiosk to remove one.
--
-- `remove_fingerprint_link` joins the constrained command list and is the first command with arguments: the slot and
-- the member it is expected to be linked to, as JSON in command_arguments. Only that command carries arguments. The
-- table is rebuilt with its history kept, through a scratch table as 0095 does (in D1, ALTER TABLE ... RENAME rechecks
-- every trigger and fails on the kiosk roster revision triggers); both of its indexes (0085's pending index and 0104's
-- retention index) are created again.
--
-- Forward compatible: the previously deployed Worker reads and writes the same columns, never queues the new type and
-- never reads the new columns. kiosks.fingerprint_link_review is kiosk health like reader_templates and
-- storage_diagnostics, so like them it is left out of backups; a restore leaves it NULL until the next heartbeat.
PRAGMA foreign_keys = OFF;

CREATE TABLE kiosk_commands_before_link_review AS SELECT id, installation_id, kiosk_id, command_type, created_by, created_at, completed_at,
  success, result_message, requested_release_version, release_version_before, resolution_status, resolved_release_version, resolved_at,
  update_channel, requested_release_sha FROM kiosk_commands;

DROP TABLE kiosk_commands;

CREATE TABLE kiosk_commands (
  id TEXT PRIMARY KEY,
  installation_id TEXT NOT NULL REFERENCES installations(id) ON DELETE CASCADE,
  kiosk_id TEXT NOT NULL REFERENCES kiosks(id) ON DELETE CASCADE,
  command_type TEXT NOT NULL CHECK (command_type IN ('reload_display', 'restart_service', 'reboot', 'reset_network_pin', 'install_latest', 'erase_unlinked_fingerprints', 'remove_fingerprint_link')),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  completed_at TEXT,
  success INTEGER CHECK (success IN (0, 1)),
  result_message TEXT,
  requested_release_version TEXT,
  release_version_before TEXT,
  resolution_status TEXT CHECK (resolution_status IN ('succeeded', 'unchanged', 'mismatch')),
  resolved_release_version TEXT,
  resolved_at TEXT,
  update_channel TEXT NOT NULL DEFAULT 'stable' CHECK (update_channel IN ('stable', 'beta')),
  requested_release_sha TEXT,
  command_arguments TEXT CHECK (command_arguments IS NULL OR json_valid(command_arguments) AND length(command_arguments) <= 1024),
  CHECK ((command_type = 'remove_fingerprint_link') = (command_arguments IS NOT NULL))
);

INSERT INTO kiosk_commands (id, installation_id, kiosk_id, command_type, created_by, created_at, completed_at, success, result_message,
  requested_release_version, release_version_before, resolution_status, resolved_release_version, resolved_at, update_channel, requested_release_sha)
SELECT id, installation_id, kiosk_id, command_type, created_by, created_at, completed_at, success, result_message,
  requested_release_version, release_version_before, resolution_status, resolved_release_version, resolved_at, update_channel, requested_release_sha
FROM kiosk_commands_before_link_review;

DROP TABLE kiosk_commands_before_link_review;

CREATE INDEX idx_kiosk_commands_pending
  ON kiosk_commands(kiosk_id, completed_at, created_at);
CREATE INDEX idx_kiosk_commands_created ON kiosk_commands (installation_id, created_at);

PRAGMA foreign_keys = ON;

-- The links the kiosk last reported as held, as a JSON array of at most 50 { slot, memberId, rosterId, reason }. NULL
-- for kiosks that report none, including every kiosk before this release.
ALTER TABLE kiosks ADD COLUMN fingerprint_link_review TEXT;
