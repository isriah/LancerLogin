-- Require check-out: whether a check-in alone counts as present. The organization default stays on (1) for new and existing
-- installations, so attendance reads as before until an Admin turns it off. Each meeting may choose for itself; NULL uses
-- the organization default. Changing the default writes the old value onto meetings whose attendance has already closed,
-- so finished meetings keep their results.
-- Additive: the previously deployed Worker never reads these columns, and its inserts and updates leave them at their values.
ALTER TABLE organization_settings ADD COLUMN require_check_out INTEGER NOT NULL DEFAULT 1 CHECK (require_check_out IN (0, 1));
ALTER TABLE meetings ADD COLUMN require_check_out INTEGER CHECK (require_check_out IS NULL OR require_check_out IN (0, 1));
