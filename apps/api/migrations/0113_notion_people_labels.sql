-- People matching's optional "LancerLogin labels" column (multi-select): the sync keeps it equal to each active member's
-- labels in effect on the run's local date, archived labels left out, and overwrites edits made in Notion.
-- notion_people.labels_json is the column's value as last read from Notion or last written: a JSON array of option
-- names, sorted. NULL when the People database has no column matched to it, or for a row stored before this migration;
-- the sync then writes the labels of every such row once. Only rows whose labels differ from it are written.
-- notion_people_sync.labels_date is the installation-local date (YYYY-MM-DD) a run reads labels on, fixed when the run
-- starts so each step plans from the same labels without reading the time zone again.
-- Additive: the previously deployed Worker never reads either column, and a row it writes keeps or leaves NULL here,
-- which only makes the next sync read and compare again. Not in backups, like the rest of notion_people and
-- notion_people_sync: both are a copy of Notion and the sync's place, rebuilt by the next sync after a restore.
ALTER TABLE notion_people ADD COLUMN labels_json TEXT CHECK (labels_json IS NULL OR (length(labels_json) <= 20000 AND json_valid(labels_json)));
ALTER TABLE notion_people_sync ADD COLUMN labels_date TEXT CHECK (labels_date IS NULL OR length(labels_date) = 10);
