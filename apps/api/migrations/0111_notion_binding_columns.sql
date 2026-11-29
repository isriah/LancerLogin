-- Which column of the chosen Notion database each column a module declared is (SDK 1.12.0): JSON
-- {"dataSourceId": "...", "matches": {"<column id>": {"propertyId", "name", "type", "options"?}}}, written when an Admin
-- saves the matches on the module's setup page, or by Core when every required column matches by its exact name. NULL
-- until then, and for bindings whose module declared no columns.
-- The data source ID inside makes the matches belong to one database: a binding moved to another database (including by
-- the previously deployed Worker, which does not know this column) leaves matches Core ignores.
-- Additive: the previously deployed Worker never reads it. Not in backups: after a restore, columns whose names still
-- match exactly are matched again on the next check, and an Admin confirms the rest.
ALTER TABLE notion_bindings ADD COLUMN columns_json TEXT CHECK (columns_json IS NULL OR (json_valid(columns_json) AND length(columns_json) <= 60000));
