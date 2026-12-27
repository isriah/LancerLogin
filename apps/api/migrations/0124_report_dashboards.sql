-- Reports dashboards: the layout an Admin or Operator saved for themself, and the team default an Admin set (the row with no
-- owner). Someone without a row of their own follows the team default, and without one of those the built-in layout.
-- layout_json holds the widgets (packages/shared/src/report-dashboard.ts). A saved report a widget names is not a foreign key
-- on purpose: deleting the report leaves a card that says so.
-- Additive: the previously deployed Worker never reads or writes this table.
CREATE TABLE IF NOT EXISTS report_dashboards (
  installation_id TEXT NOT NULL REFERENCES installations(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  owner_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  layout_json TEXT NOT NULL CHECK (json_valid(layout_json)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (installation_id, id),
  CHECK (id = CASE WHEN owner_user_id IS NULL THEN 'team' ELSE 'user:' || owner_user_id END)
);
