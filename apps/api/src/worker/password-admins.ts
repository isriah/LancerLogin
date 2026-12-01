// N18: who can still sign in with a password. One rule for every change that could leave nobody able to: turning Google
// off or removing it, and deactivating or demoting an Admin. An Admin can sign in with a password when they are active and
// have both a local username and a password. Each check runs inside the write it protects, so two Admins making such
// changes at once cannot both succeed and lock everyone out: D1 runs each batch as one transaction.
import { type D1Database } from "../d1-usage.ts";
import { HttpError } from "../http-error.ts";

/** SQL true when an active Admin can sign in with a password, other than the row `exceptId` names (an SQL expression). */
export function passwordAdminExistsSql(exceptId?: string): string {
  return `EXISTS (SELECT 1 FROM users pa WHERE pa.installation_id = 'primary' AND pa.role = 'admin' AND pa.active = 1 AND pa.local_username IS NOT NULL AND pa.password_hash IS NOT NULL${exceptId ? ` AND pa.id <> ${exceptId}` : ""})`;
}

export const googleOffRefusal = "Google sign-in can't be turned off yet: no active Admin has a username and password, so nobody could sign in afterwards. Add an Admin with a username and password in Settings > Access first.";
export const lastPasswordAdminRefusal = "This is the last active Admin with a username and password, so nobody could sign in with a password afterwards. Give another Admin a username and password in Settings > Access first.";

/** Refuses early, with a plain message, when Google cannot be turned off. The write repeats the check under its own lock. */
export async function requireLocalAdminSignIn(db: D1Database): Promise<void> {
  if (!await db.prepare(`SELECT 1 AS ok WHERE ${passwordAdminExistsSql()}`).first()) throw new HttpError(409, googleOffRefusal);
}

/**
 * SQL for an `UPDATE users ... WHERE` clause: false when this change would remove the last Admin who can sign in with a
 * password while password sign-in is on (auth_mode local or both). Bind one value: 1 when the change deactivates or demotes.
 */
export const keepsPasswordAdminSql = `NOT (? = 1 AND users.role = 'admin' AND users.active = 1 AND users.local_username IS NOT NULL AND users.password_hash IS NOT NULL AND (SELECT auth_mode FROM installations WHERE id = 'primary') IN ('local', 'both') AND NOT ${passwordAdminExistsSql("users.id")})`;
