-- Changing a member's ID no longer revokes their fingerprint data (ledger N34).
--
-- Migrations 0055, 0057 and 0059 created three triggers on members that fire when a member is deactivated OR their
-- member ID (external_id) changes: they delete the member's relay deliveries and their fingerprint vault templates,
-- and mark their review slots changed. When those were written a member ID could not be edited, so a changed ID meant
-- a different person behind the record. Since migration 0119 an Admin can change a member's ID, and the record
-- (members.id) stays the same person. The vault binds a template to members.id, never to the typed ID
-- (apps/api/src/fingerprint-vault.ts), so the stored copy is still theirs after the change, and deleting it left
-- kiosks that had not imported it yet without it for good.
--
-- The three triggers are recreated to fire on deactivation only, exactly as before for that case. The comparison they
-- used was case-sensitive, so a change of capitals alone also wiped the data; that goes away too.
--
-- Kiosks cache the vault's catalog per catalog revision, and the catalog names each template's member by their
-- current ID. Deleting the templates used to advance the revision (migration 0071); now that they stay, a fourth
-- trigger advances it when a member's ID changes, so a kiosk that has not imported a template yet reads the catalog
-- again and finds it under the new ID.
--
-- The previous Worker keeps working: deactivation behaves as it did, and where it changes a member's ID (v2.1.0-beta.23
-- carries the Admin edit) the templates now stay and the catalog revision advances, which it handles as any other
-- catalog change.
DROP TRIGGER IF EXISTS fingerprint_member_revoked;
CREATE TRIGGER fingerprint_member_revoked AFTER UPDATE OF active ON members
WHEN NEW.active=0
BEGIN DELETE FROM kiosk_fingerprint_deliveries WHERE member_id=OLD.id; END;

DROP TRIGGER IF EXISTS fingerprint_vault_member_revoked;
CREATE TRIGGER fingerprint_vault_member_revoked AFTER UPDATE OF active ON members
WHEN NEW.active=0
BEGIN DELETE FROM kiosk_fingerprint_vault_templates WHERE member_id=OLD.id; END;

DROP TRIGGER IF EXISTS fingerprint_review_member_revoked;
CREATE TRIGGER fingerprint_review_member_revoked AFTER UPDATE OF active ON members
WHEN NEW.active=0
BEGIN UPDATE kiosk_fingerprint_review_slots SET status='changed',grant_id=NULL WHERE roster_id=OLD.id; END;

CREATE TRIGGER fingerprint_catalog_member_id_changed AFTER UPDATE OF external_id ON members
WHEN NEW.external_id IS NOT OLD.external_id
BEGIN UPDATE kiosk_fingerprint_vault_settings SET catalog_revision=catalog_revision+1 WHERE installation_id=NEW.installation_id; END;
