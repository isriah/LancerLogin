-- Official plugins follow their own releases. Preparing a web update resolves, for each official plugin the
-- installation does not pin itself, the newest stable release that the target LancerLogin can run, and records it here
-- as a JSON list of { id, source, commit, tag }. The controller verifies each entry against the plugin's published
-- release and composes exactly these commits, as it deploys exactly the pinned LancerLogin commit. NULL (requests
-- prepared by an older release, or when the lookup was unavailable) composes the commits the release ships with.
ALTER TABLE web_update_requests ADD COLUMN official_pins_json TEXT CHECK (official_pins_json IS NULL OR (json_valid(official_pins_json) AND length(official_pins_json) <= 4000));
