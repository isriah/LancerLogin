import type { D1Database, D1Statement } from "./d1-usage.ts";
import { HttpError } from "./http-error.ts";

/**
 * One entry a module adds to the installation's audit log (SDK 1.20.0). `actorUserId` is the signed-in user
 * (`principal.userId`), or null for work no person started, such as a job. `metadata` holds IDs, counts and settings only:
 * never a name, an email address, message text or a secret, because the log outlives the data it describes.
 */
export type AuditEntry = {
  readonly actorUserId: string | null;
  /** What happened, starting with the module's ID, such as `rsvps.settings.update`. */
  readonly action: string;
  readonly targetType: string;
  readonly targetId?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>>;
  /** Add the entry only when the statement just before it in the same batch changed exactly one row. */
  readonly onlyIfChanged?: boolean;
};

const codePattern = /^[a-z][a-z0-9_.-]{0,99}$/;
const metadataLimit = 4000;

/**
 * The statement that adds an audit entry. It is returned rather than run so that a module puts it in the same batch as the
 * change it records, and neither is saved without the other.
 */
export function auditEntryStatement(db: D1Database, installationId: string, entry: AuditEntry): D1Statement {
  if (!codePattern.test(entry.action) || !codePattern.test(entry.targetType)) throw new HttpError(500, "An audit entry's action and target type must be lowercase codes");
  const metadata = JSON.stringify(entry.metadata ?? {});
  if (metadata.length > metadataLimit) throw new HttpError(500, "An audit entry's metadata is too long");
  return db.prepare(`INSERT INTO audit_log(id,installation_id,actor_user_id,action,target_type,target_id,metadata_json,created_at) SELECT ?,?,?,?,?,?,?,?${entry.onlyIfChanged ? " WHERE changes()=1" : ""}`)
    .bind(crypto.randomUUID(), installationId, entry.actorUserId, entry.action, entry.targetType, entry.targetId ?? null, metadata, new Date().toISOString());
}
