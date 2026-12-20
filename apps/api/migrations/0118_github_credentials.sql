-- The GitHub token an Admin pastes into Settings > Updates, encrypted with INTEGRATION_KEY like the other integration
-- secrets. It starts dashboard updates and commits the module selection in the private deployment repository.
--
-- Unlike those secrets it is operational state of this deployment, not application data: the table is left out of
-- backups and restores (apps/api/src/worker/backup.ts), so a backup file never carries it and restoring one never
-- changes which token this installation uses. It has no foreign key for the same reason: a restore replaces the
-- installation and its users underneath it.
--
-- purpose 'github' is the pasted token, used for both purposes. 'dispatch' and 'selection' are copies of the earlier
-- Worker secrets WEB_UPDATE_TOKEN and MODULE_SELECTION_TOKEN, made by the Worker on first use (updated_by NULL).
-- A row without ciphertext is a marker that outlives the value: for 'github', an Admin removed the pasted token; for
-- 'dispatch' or 'selection', that earlier secret was removed (or its installation deleted) and is never used or copied
-- again, although the Worker secret itself may still be set.
CREATE TABLE installation_github_credentials (
  installation_id TEXT NOT NULL DEFAULT 'primary',
  purpose TEXT NOT NULL CHECK (purpose IN ('github', 'dispatch', 'selection')),
  ciphertext TEXT CHECK (ciphertext IS NULL OR length(ciphertext) BETWEEN 1 AND 2048),
  iv TEXT CHECK (iv IS NULL OR length(iv) BETWEEN 1 AND 64),
  key_version INTEGER NOT NULL DEFAULT 1,
  expires_at TEXT CHECK (expires_at IS NULL OR length(expires_at) <= 64),
  verified_at TEXT CHECK (verified_at IS NULL OR length(verified_at) <= 64),
  updated_at TEXT NOT NULL,
  updated_by TEXT,
  PRIMARY KEY (installation_id, purpose),
  CHECK ((ciphertext IS NULL) = (iv IS NULL))
);
-- An Admin's save or removal is audited. The entry names the purpose and expiry, never the value or its ciphertext.
-- The Worker's own writes have no actor or leave updated_at alone, and are not Admin actions: its copy of an earlier
-- secret, a marker for one, and re-sealing a saved token after GitHub's answer about it changed.
CREATE TRIGGER github_credential_insert_audit AFTER INSERT ON installation_github_credentials
WHEN NEW.updated_by IS NOT NULL AND EXISTS (SELECT 1 FROM installations WHERE id = NEW.installation_id)
BEGIN
  INSERT INTO audit_log(id, installation_id, actor_user_id, action, target_type, target_id, metadata_json, created_at)
  VALUES ('github-credential:' || lower(hex(randomblob(16))), NEW.installation_id, (SELECT id FROM users WHERE id = NEW.updated_by),
    CASE WHEN NEW.ciphertext IS NULL THEN 'web_update.credential_removed' ELSE 'web_update.credential_saved' END,
    'github_credential', NEW.purpose, json_object('expiresAt', NEW.expires_at), NEW.updated_at);
END;
CREATE TRIGGER github_credential_update_audit AFTER UPDATE ON installation_github_credentials
WHEN NEW.updated_by IS NOT NULL AND EXISTS (SELECT 1 FROM installations WHERE id = NEW.installation_id)
  AND NEW.updated_at IS NOT OLD.updated_at
BEGIN
  INSERT INTO audit_log(id, installation_id, actor_user_id, action, target_type, target_id, metadata_json, created_at)
  VALUES ('github-credential:' || lower(hex(randomblob(16))), NEW.installation_id, (SELECT id FROM users WHERE id = NEW.updated_by),
    CASE WHEN NEW.ciphertext IS NULL THEN 'web_update.credential_removed' ELSE 'web_update.credential_saved' END,
    'github_credential', NEW.purpose, json_object('expiresAt', NEW.expires_at), NEW.updated_at);
END;
