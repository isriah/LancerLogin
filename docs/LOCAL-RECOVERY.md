# Local recovery

The step-by-step procedure for regaining access when every Admin has lost their password is on the documentation site: [Recover access](https://isriah.github.io/LancerLogin/operations.html#recover-access). This page records how the recovery tool works.

## Password reset tool

`npm run reset-password -- --database <installation-slug>-data --username <local-username>` resets one local account's password directly in the installation's D1 database. It deliberately does not run through the public dashboard.

- It requires an interactive terminal and reads the new password twice from hidden prompts. It rejects non-interactive input and has no password argument.
- It needs `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in the terminal environment. The token needs Account Settings read and D1 edit access in the adopter-owned account. The tool verifies the exact account-token pair before it touches D1. Never paste either value into LancerLogin or commit it.
- It runs the same salted scrypt the dashboard runs when a password is set, stores the same `scrypt-c` value the Worker would (a SHA-256 of the scrypt result), and runs one Wrangler D1 update against the named database. As a reset in the dashboard does, the update also clears any failed-login lock and signs the account out of every existing session.
- It starts Wrangler with the same Node that runs the tool (`node_modules/wrangler/bin/wrangler.js`), not through `npx` or a shell.
- Wrangler reports `passwords_reset: 1` on success. A zero count means the username was not found; it is safe to rerun with the corrected name.
- It never prints the password or the derived hash.

### When Google sign-in stops working

An installation set up with Google as its only sign-in method shows no password form. If its saved Google credentials become unreadable, or Google refuses them, every Admin is locked out once their sessions end (after 8 hours) and the dashboard cannot fix it. Add `--email` with a Google Admin's email:

```
npm run reset-password -- --database <installation-slug>-data --username <new-local-username> --email <admin-google-email>
```

- It gives that active Admin the username, if the Admin has none and no other account uses it, then sets the password on that Admin's row only. `passwords_reset: 0` means the email, the Admin or the username did not qualify; nothing was changed.
- When the account it just reset is an active Admin, it turns password sign-in back on: `installations.auth_mode` goes from `google` to `both` (or to `local` when Google is turned off). Without `--email` it does the same after resetting an existing active Admin's password. A mistyped username or email, an Operator or an inactive Admin leaves `auth_mode` unchanged. Wrangler prints the result as `sign_in_methods`.
- Once signed in with the password, fix or remove Google in Settings > Integrations.

If an active Admin already has a username and password, password sign-in can be turned back on without the tool, with the same Cloudflare variables set:

```
npx wrangler d1 execute <installation-slug>-data --remote --command "UPDATE installations SET auth_mode = CASE WHEN google_enabled = 1 THEN 'both' ELSE 'local' END WHERE id = 'primary' AND auth_mode = 'google'"
```

The dashboard guards against reaching this state: it refuses to turn Google off or remove it unless an active Admin has a username and password, refuses to deactivate or demote the last such Admin while password sign-in is on, and in a Google-only installation saves new Google credentials only after Google accepts the client ID and secret. It cannot prevent saved credentials becoming unreadable later, so keep one Admin with a password where possible.

## Kiosk and update recovery

- A **dashboard update** that reports recovery required keeps the installation in maintenance until reviewed. Do not start another update or restore D1 automatically. See [web updates](WEB-UPDATES.md#recovery).
- A **kiosk update** that fails its health check is rolled back automatically to the previous release by the installer, with its earlier systemd units and helper. See [kiosk reference](KIOSK.md#release-directories-and-automatic-rollback).

For manual kiosk recovery, use the access method the installation already has (in person, SSH, or Raspberry Pi Connect). Preserve a private copy of `/var/lib/lancerlogin` first. Do not re-pair, recreate resources, restore an old queue, or restore D1 automatically: a historical queue can duplicate or discard attendance. Keep this state out of source control, chat and support tickets.
