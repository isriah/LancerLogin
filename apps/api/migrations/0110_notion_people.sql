-- People matching: which roster member is which Notion account. Core keeps a Notion "People" database in step with
-- the active roster through its own Notion bindings (notion_bindings rows with module_id 'core': 'people' and the
-- optional 'task'), and any module reads the matches from Core's local copy (listNotionPeopleAccounts, SDK 1.10.0).
-- Additive: the previously deployed Worker never reads these tables. Instants ending in _ms are epoch milliseconds.
-- Only the settings an Admin chose travel in entire-installation backups (schema 55): enabled, dry_run, sync_hour,
-- needs_account_view_url, revision and updated_at. The checked layout, the copy of People and the sync's place are
-- rebuilt from Notion, and a restore always comes back in dry-run.

-- One row per installation, created by an Admin's first save or verification. People matching starts turned off and in
-- dry-run, so nothing is written to Notion until an Admin turns it on and then turns dry-run off. schema_json is the
-- layout of the bound databases as last checked (per binding: the data source it was checked against and the property
-- IDs and types); it counts only while each binding still points at the data source it names. rejection_code is what
-- Notion last refused (401, 403 or 404), shown until a call works again or the databases are verified again.
CREATE TABLE notion_people_settings (
  installation_id TEXT NOT NULL PRIMARY KEY REFERENCES installations(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  dry_run INTEGER NOT NULL DEFAULT 1 CHECK (dry_run IN (0, 1)),
  -- The local hour the daily sync runs.
  sync_hour INTEGER NOT NULL DEFAULT 2 CHECK (typeof(sync_hour) = 'integer' AND sync_hour BETWEEN 0 AND 23),
  schema_json TEXT CHECK (schema_json IS NULL OR (length(schema_json) <= 8000 AND json_valid(schema_json))),
  verified_ms INTEGER CHECK (verified_ms IS NULL OR typeof(verified_ms) = 'integer'),
  rejection_code TEXT CHECK (rejection_code IS NULL OR length(rejection_code) <= 40),
  rejected_ms INTEGER CHECK (rejected_ms IS NULL OR typeof(rejected_ms) = 'integer'),
  -- The People database's "Needs a Notion account" view, linked from the panel.
  needs_account_view_url TEXT CHECK (needs_account_view_url IS NULL OR length(needs_account_view_url) BETWEEN 1 AND 2000),
  -- Every saved change moves this forward by one, so a stale page cannot overwrite a newer save.
  revision INTEGER NOT NULL DEFAULT 0 CHECK (typeof(revision) = 'integer' AND revision >= 0 AND revision < 9007199254740991),
  updated_at TEXT NOT NULL
);

-- A copy of the Notion People database, one row per People page, written by the sync. external_id is the row's
-- "LancerLogin member ID" (the ID members type, the roster's external ID), trimmed. member_id is the active member that
-- ID resolved to at the last sync, cleared when the member is removed. A row is 'matched' when its member ID is an
-- active member's, no other row carries it, Active is ticked and Notion account holds exactly one person;
-- 'ambiguous' when another row carries the same member ID. notion_user_id is set only when Notion account holds exactly
-- one person. suggested_user_id is a suggestion, never a match ('*' when a person suggested several).
CREATE TABLE notion_people (
  installation_id TEXT NOT NULL REFERENCES installations(id) ON DELETE CASCADE,
  page_id TEXT NOT NULL CHECK (length(page_id) = 36),
  external_id TEXT NOT NULL CHECK (length(external_id) <= 200),
  member_id TEXT REFERENCES members(id) ON DELETE SET NULL,
  name TEXT NOT NULL CHECK (length(name) <= 400),
  active INTEGER NOT NULL CHECK (active IN (0, 1)),
  account_count INTEGER NOT NULL CHECK (typeof(account_count) = 'integer' AND account_count >= 0),
  notion_user_id TEXT CHECK (notion_user_id IS NULL OR length(notion_user_id) = 36),
  suggested_user_id TEXT CHECK (suggested_user_id IS NULL OR length(suggested_user_id) <= 36),
  match_state TEXT NOT NULL CHECK (match_state IN ('matched', 'unmatched', 'ambiguous')),
  scan_generation INTEGER NOT NULL CHECK (typeof(scan_generation) = 'integer'),
  seen_ms INTEGER NOT NULL CHECK (typeof(seen_ms) = 'integer'),
  PRIMARY KEY (installation_id, page_id)
);
CREATE INDEX notion_people_external ON notion_people(installation_id, external_id);
CREATE INDEX notion_people_member ON notion_people(member_id);

-- Where the sync has got to, so it can do one step per scheduler slice. cursor is Notion's own paging cursor (opaque,
-- up to 2,000 characters). data_json holds the names found in the task database and which task data source they and
-- the cursor came from. stepped_ms is when the run last took a step: a run found in a write phase long after it reads
-- People again before writing. skipped_json lists the writes Notion rejected for one row in this run (page or member
-- IDs), which the run does not plan again. requested_ms is set by "Sync people now" until the run it asked for starts. pending_write is set just before a Notion write and cleared with the local
-- record of it: found set, the write may have happened without being recorded, so the sync reads People again rather
-- than send it twice. last_error is a code, never Notion's text; failures counts failed runs in a row and lengthens the
-- wait before the next try.
CREATE TABLE notion_people_sync (
  installation_id TEXT NOT NULL PRIMARY KEY REFERENCES installations(id) ON DELETE CASCADE,
  phase TEXT NOT NULL DEFAULT 'idle' CHECK (phase IN ('idle', 'read', 'write', 'scan', 'suggest')),
  cursor TEXT CHECK (cursor IS NULL OR length(cursor) <= 2000),
  pages INTEGER NOT NULL DEFAULT 0 CHECK (typeof(pages) = 'integer' AND pages >= 0),
  generation INTEGER NOT NULL DEFAULT 0 CHECK (typeof(generation) = 'integer' AND generation >= 0),
  data_json TEXT,
  summary_json TEXT,
  next_due_ms INTEGER NOT NULL DEFAULT 0 CHECK (typeof(next_due_ms) = 'integer'),
  lease_until_ms INTEGER NOT NULL DEFAULT 0 CHECK (typeof(lease_until_ms) = 'integer'),
  -- The runner holding the lease. Only that runner releases it.
  lease_token TEXT,
  pending_write TEXT,
  stepped_ms INTEGER CHECK (stepped_ms IS NULL OR typeof(stepped_ms) = 'integer'),
  skipped_json TEXT CHECK (skipped_json IS NULL OR length(skipped_json) <= 2000),
  requested_ms INTEGER CHECK (requested_ms IS NULL OR typeof(requested_ms) = 'integer'),
  started_ms INTEGER CHECK (started_ms IS NULL OR typeof(started_ms) = 'integer'),
  finished_ms INTEGER CHECK (finished_ms IS NULL OR typeof(finished_ms) = 'integer'),
  last_error TEXT CHECK (last_error IS NULL OR length(last_error) <= 60),
  failed_ms INTEGER CHECK (failed_ms IS NULL OR typeof(failed_ms) = 'integer'),
  failures INTEGER NOT NULL DEFAULT 0 CHECK (typeof(failures) = 'integer' AND failures >= 0)
);
