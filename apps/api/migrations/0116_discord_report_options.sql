-- The private attendance report (formerly the anomaly report): which sections it carries, whether it groups members by
-- chosen labels, and how much each line says, as a JSON object (discord-attendance-report.ts). '{}' is today's report,
-- anomalies only, for new and existing installations. discord_anomaly_reports.message_id now keeps every posted part's
-- message ID, comma-separated, so a report in several messages resumes where it stopped.
-- Additive: the previously deployed Worker never reads this column, and its writes leave it at its value.
ALTER TABLE organization_settings ADD COLUMN discord_report_options TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(discord_report_options) AND json_type(discord_report_options) = 'object');
-- The report's parts as first built, so a retry posts exactly the parts still missing even if attendance or the options
-- changed in between. Operational, like message_id's progress: it never travels in backups.
ALTER TABLE discord_anomaly_reports ADD COLUMN parts_json TEXT;
