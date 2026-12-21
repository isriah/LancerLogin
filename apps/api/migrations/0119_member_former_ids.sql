-- The IDs a member had before an Admin changed their member ID (ledger N34). The Worker still accepts a former ID
-- wherever a member ID arrives from outside: a scan a kiosk saved before it synced the roster, a PIN try, /pair, a
-- roster file written before the change. It always resolves to the member's record, never to the ID text.
--
-- The previous Worker is unaffected: it never reads or writes this table, and members.external_id keeps its meaning.
--
-- A former ID is unique ignoring case, as member IDs are, so one former ID names one member. It stays reserved for
-- that member until an Admin gives it to someone else on purpose, which deletes the row.
--
-- The table is left out of backups (apps/api/src/worker/backup.ts): it describes changes made to the roster a restore
-- replaces, so an entire-installation or roster restore clears it, and so do Delete installation and deleting the
-- member. It has no foreign key for the same reason the scan check tables have none: a restore replaces the members
-- underneath it, and the Worker deletes the rows itself.
CREATE TABLE member_former_ids (
  installation_id TEXT NOT NULL DEFAULT 'primary',
  external_id TEXT NOT NULL COLLATE NOCASE CHECK (length(external_id) BETWEEN 1 AND 200),
  member_id TEXT NOT NULL,
  changed_at TEXT NOT NULL,
  changed_by TEXT,
  PRIMARY KEY (installation_id, external_id)
);
CREATE INDEX member_former_ids_member ON member_former_ids(installation_id, member_id);
