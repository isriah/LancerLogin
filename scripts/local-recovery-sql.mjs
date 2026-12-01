// The D1 statements `npm run reset-password` runs (scripts/reset-local-password.mjs), kept apart so tests can run them on
// a migrated database. The caller validates username and email to characters that cannot end a quoted SQL string.

/**
 * @param {{ username: string, email?: string, hash: string }} input a validated local username, an optional validated
 *   Google email, and the `scrypt-c` value to store
 */
export function localRecoverySql({ username, email, hash }) {
  // --email gives an active Google Admin with no username the --username, when no other account has it, so an Admin who
  // only ever signed in with Google can get a password. The password is then set only on that Admin's row.
  const giveUsername = email ? `UPDATE users SET local_username = '${username}' WHERE installation_id = 'primary' AND email = '${email}' AND role = 'admin' AND active = 1 AND local_username IS NULL AND NOT EXISTS (SELECT 1 FROM users WHERE installation_id = 'primary' AND local_username = '${username}'); ` : "";
  // As a dashboard reset does, the new password ends the account's existing sessions and clears any failed-login lock.
  const target = `installation_id = 'primary' AND local_username = '${username}'${email ? ` AND email = '${email}'` : ""}`;
  const resetPassword = `UPDATE users SET password_hash = '${hash}', failed_login_count = 0, locked_until = NULL, session_epoch = session_epoch + 1 WHERE ${target}; SELECT changes() AS passwords_reset; `;
  // A Google-only installation hides the password form. Password sign-in is turned back on only when this run gave an
  // active Admin the new password, beside Google when Google is still on: the rule the Worker applies when Google is
  // turned off. A mistyped name or email, an Operator or an inactive Admin leaves the sign-in methods as they were.
  const enablePasswordSignIn = `UPDATE installations SET auth_mode = CASE WHEN google_enabled = 1 THEN 'both' ELSE 'local' END WHERE id = 'primary' AND auth_mode = 'google' AND EXISTS (SELECT 1 FROM users WHERE ${target} AND role = 'admin' AND active = 1 AND password_hash = '${hash}'); SELECT auth_mode AS sign_in_methods FROM installations WHERE id = 'primary';`;
  return giveUsername + resetPassword + enablePasswordSignIn;
}
