// quick-check: covers apps/api/migrations/**
// The GitHub token pasted into Settings > Updates: migration 0118, PUT and DELETE /admin/web-updates/credential, the
// order of use (pasted, then the earlier Worker secrets and their one-time copy) and its absence from backups, restores,
// responses, logs and audit entries. Real SQLite with every Core migration; GitHub is synthetic. Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import worker, { type Env } from "../apps/api/src/index.ts";
import { createSessionCodec } from "../apps/api/src/runtime-security.ts";
import { decryptIntegration } from "../apps/api/src/integration-crypto.ts";
import { credentialCacheMs, invalidateGitHubCredentials, markerFingerprint, refreshContentsAccess, removeGitHubCredential, resetContentsProbe, tokenPattern, withGitHubCredentials } from "../apps/api/src/github-credential-store.ts";
import { resetCredentialObservations } from "../apps/api/src/github-credential.ts";
import { resetControllerCache } from "../apps/api/src/web-updates.ts";
import { resetReleaseCaches } from "../apps/api/src/release-discovery.ts";
import { tableColumns } from "../apps/api/src/worker/backup.ts";
import { BackupDatabase, backupClient, sessionSecret } from "./fixtures/backup-database.ts";

const origin = "https://example-dashboard.pages.dev";
const repository = "example/private-install";
const pasted = "github_pat_SYNTHETIC0000000000000000000000paste";
const renewed = "github_pat_SYNTHETIC0000000000000000000000renew";
const legacyDispatch = "github_pat_SYNTHETIC00000000000000000legacydispatch";
const legacySelection = "github_pat_SYNTHETIC0000000000000000legacyselection";
const table = "installation_github_credentials";

function environment(db: BackupDatabase, values: Record<string, unknown> = {}): Env {
  return { APP_MODE: "configured", ALLOWED_ORIGIN: origin, SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, RELEASE_VERSION: "2.1.0-beta.1", INSTALLATION_SLUG: "example",
    UPDATE_REPOSITORY: repository, DB: db, ...values } as unknown as Env;
}
/** legacy "deleted": GitHub still lists the workflow after its file was deleted. contents: 403 denies the workflows-folder probe, anything else reads it (and is the selection file's status); contentsDenied: the probe's status for a token without Contents. */
type GitHubOptions = { private?: boolean; repositoryStatus?: number; expires?: string | null; launcher?: "active" | "missing" | "disabled" | "forbidden"; legacy?: "active" | "missing" | "disabled" | "deleted"; contents?: number; contentsDenied?: number; workflowsFolder?: string[]; defaultBranchFolder?: string[]; secondaryLimit?: keyof typeof secondaryLimitBodies; rejected?: string[]; onCall?: (call: Call) => void };
/** Bodies GitHub may send with a secondary rate limit's 403: its JSON message, the earlier wording, or not JSON at all. */
const secondaryLimitBodies = {
  json: JSON.stringify({ message: "You have exceeded a secondary rate limit. Please wait a few minutes before you try again.", documentation_url: "https://docs.github.com/rest" }),
  abuse: JSON.stringify({ message: "You have triggered an abuse detection mechanism. Please wait a few minutes before you try again." }),
  html: "<!DOCTYPE html><html><body><p>You have exceeded a secondary rate limit. Please wait a few minutes.</p></body></html>",
} as const;
/** contentType: the setup checks send one on every request; the credential store's own reads send none. */
type Call = { path: string; search: string; method: string; authorization: string | null; redirect?: string; contentType?: string | null };
/** A synthetic api.github.com for the private repository. Every call must go to that host and refuse redirects. */
async function withGitHub<T>(options: GitHubOptions, run: (calls: Call[]) => Promise<T>): Promise<T> {
  const previous = globalThis.fetch; const calls: Call[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input)); const authorization = new Headers(init?.headers).get("authorization");
    assert.equal(url.origin, "https://api.github.com"); assert.equal(init?.redirect, "manual");
    calls.push({ path: url.pathname, search: url.search, method: init?.method ?? "GET", authorization, redirect: init?.redirect, contentType: new Headers(init?.headers).get("content-type") });
    options.onCall?.(calls.at(-1)!);
    if (options.rejected?.some((token) => authorization === `Bearer ${token}`)) return new Response(null, { status: 401 });
    const headers = options.expires === null ? {} : { "github-authentication-token-expiration": options.expires ?? "2027-06-30 12:00:00 UTC" };
    const workflow = (state: string | undefined, file: string) => state === "missing" ? new Response(null, { status: 404 }) : state === "forbidden" ? new Response(null, { status: 403 }) : Response.json({ state: state === "disabled" ? "disabled_manually" : state === "deleted" ? "deleted" : "active", path: `.github/workflows/${file}`, name: "LancerLogin" }, { headers });
    if (url.pathname === `/repos/${repository}`) return options.repositoryStatus ? new Response(null, { status: options.repositoryStatus }) : Response.json({ private: options.private ?? true, full_name: repository }, { headers });
    if (url.pathname === `/repos/${repository}/actions/workflows/lancerlogin.yml`) return workflow(options.launcher ?? "active", "lancerlogin.yml");
    if (url.pathname === `/repos/${repository}/actions/workflows/upgrade-web.yml`) return workflow(options.legacy ?? "missing", "upgrade-web.yml");
    if (url.pathname === `/repos/${repository}/contents/lancerlogin.modules.json`) return new Response(null, { status: options.contents ?? 404 });
    // The workflows folder on main (workflowsFolder), which the switch reads, and on a default branch that is not main
    // (defaultBranchFolder, read without a ref), which it must not go by. 404 when not given.
    const folder = (names?: string[]) => names ? Response.json(names.map((name) => ({ type: "file", name, path: `.github/workflows/${name}` }))) : new Response(null, { status: 404 });
    if (url.pathname === `/repos/${repository}/contents/.github/workflows` && url.search === "?ref=main") return folder(options.workflowsFolder);
    if (url.pathname === `/repos/${repository}/contents/.github/workflows` && !url.search) return folder(options.defaultBranchFolder);
    // The workflows folder exists, so it reads as the contents permission allows: `contents` 404 meant a missing file to a
    // token with Contents; `contentsDenied` is GitHub's answer to a token without it (403 or 404, ledger N49).
    // The probe reads the default branch, whatever it is called: never a ref. A read with a ref (the setup checks' own
    // listing) is not answered here, so a probe that named one would find nothing.
    if (url.pathname === `/repos/${repository}/contents` && !url.search) {
      // GitHub's secondary rate limit: 403 with neither rate-limit header, said only in the body (ledger N49).
      if (options.secondaryLimit) return new Response(secondaryLimitBodies[options.secondaryLimit], { status: 403, headers: { "content-type": options.secondaryLimit === "html" ? "text/html" : "application/json" } });
      return options.contentsDenied ? new Response(null, { status: options.contentsDenied }) : options.contents === 403 ? new Response(null, { status: 403 }) : Response.json([]);
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  resetCredentialObservations(); resetControllerCache(); resetReleaseCaches(); resetContentsProbe();
  try { return await run(calls); } finally { globalThis.fetch = previous; resetCredentialObservations(); resetControllerCache(); resetReleaseCaches(); }
}
const cookieFor = async (userId: string, role: "admin" | "operator") => `lancerlogin_session=${await createSessionCodec(sessionSecret).issue({ userId, role })}`;
type Send = { method?: string; body?: unknown; raw?: string; cookie?: string | null; origin?: string | null; contentType?: string | null };
async function send(env: Env, path: string, options: Send = {}): Promise<Response> {
  const headers = new Headers();
  const cookie = options.cookie === undefined ? await cookieFor("admin", "admin") : options.cookie;
  if (cookie) headers.set("cookie", cookie);
  if (options.origin !== null) headers.set("origin", options.origin ?? origin);
  const body = options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  if (body !== undefined && options.contentType !== null) headers.set("content-type", options.contentType ?? "application/json");
  return worker.fetch(new Request(`https://api.example.test${path}`, { method: options.method ?? "GET", headers, ...(body === undefined ? {} : { body }) }), env);
}
const put = (env: Env, token: unknown, options: Send = {}) => send(env, "/admin/web-updates/credential", { method: "PUT", body: { token }, ...options });
const remove = (env: Env, options: Send = {}) => send(env, "/admin/web-updates/credential", { method: "DELETE", body: {}, ...options });
const stored = (db: BackupDatabase) => db.rows<{ purpose: string; ciphertext: string | null; iv: string | null; expires_at: string | null; verified_at: string | null; updated_by: string | null }>(`SELECT purpose, ciphertext, iv, expires_at, verified_at, updated_by FROM ${table} ORDER BY purpose`);
const open = async (row: { ciphertext: string | null; iv: string | null }) => (await decryptIntegration(row.ciphertext!, row.iv!, sessionSecret)).token;
function database(t: { after(fn: () => void): void }) { const db = new BackupDatabase(); t.after(() => db.raw.close()); return db; }
/** Everything the Worker printed while `run` ran. */
async function logged<T>(run: () => Promise<T>): Promise<{ result: T; output: string }> {
  const names = ["log", "info", "warn", "error", "debug"] as const; const previous = names.map((name) => console[name]); const lines: string[] = [];
  for (const name of names) console[name] = (...values: unknown[]) => { lines.push(values.map((value) => typeof value === "string" ? value : JSON.stringify(value)).join(" ")); };
  try { return { result: await run(), output: lines.join("\n") }; } finally { names.forEach((name, index) => { console[name] = previous[index]!; }); }
}

test("migration 0118 creates the credential table outside the backup allowlist, with checks and an audit trigger", (t) => {
  const db = database(t);
  const columns = db.rows<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`).map((row) => row.name);
  assert.deepEqual(columns, ["installation_id", "purpose", "ciphertext", "iv", "key_version", "expires_at", "verified_at", "updated_at", "updated_by"]);
  assert.equal(Object.hasOwn(tableColumns, table), false, "the table is never exported or restored");
  // No foreign key: a restore replaces the installation and its users underneath the row.
  assert.equal(db.count(`SELECT COUNT(*) AS n FROM pragma_foreign_key_list('${table}')`), 0);
  const insert = (purpose: string, ciphertext: string | null, iv: string | null, by: string | null = null) => db.raw.prepare(`INSERT INTO ${table} (purpose, ciphertext, iv, updated_at, updated_by) VALUES (?, ?, ?, '2026-12-19T00:00:00.000Z', ?)`).run(purpose, ciphertext, iv, by);
  assert.throws(() => insert("other", "c", "i"), /CHECK/);
  // A row without a value is a marker that the earlier secret was removed; it is not an Admin's save either.
  insert("selection", null, null);
  assert.throws(() => insert("github", "c", null), /CHECK/);
  // The Worker's own copy of an earlier secret is not an Admin action.
  insert("dispatch", "c", "i");
  assert.equal(db.count("SELECT COUNT(*) AS n FROM audit_log WHERE target_type = 'github_credential'"), 0);
  insert("github", "sealed-value", "nonce", "admin");
  db.raw.exec(`UPDATE ${table} SET ciphertext = NULL, iv = NULL, updated_at = '2026-12-20T00:00:00.000Z' WHERE purpose = 'github'`);
  const audit = db.rows<{ action: string; actor: string; target: string; metadata: string }>("SELECT action, actor_user_id AS actor, target_id AS target, metadata_json AS metadata FROM audit_log WHERE target_type = 'github_credential' ORDER BY created_at");
  assert.deepEqual(audit.map((row) => [row.action, row.actor, row.target]), [["web_update.credential_saved", "admin", "github"], ["web_update.credential_removed", "admin", "github"]]);
  // Re-sealing a saved token leaves updated_at alone and is not audited as a save.
  db.raw.exec(`UPDATE ${table} SET ciphertext = 'resealed', iv = 'nonce2' WHERE purpose = 'github'`);
  assert.equal(db.count("SELECT COUNT(*) AS n FROM audit_log WHERE target_type = 'github_credential'"), 2);
  for (const row of audit) { assert.deepEqual(Object.keys(JSON.parse(row.metadata)), ["expiresAt"]); assert.doesNotMatch(row.metadata, /sealed-value|nonce/); }
  assert.throws(() => insert("github", "c", "i"), /UNIQUE/);
});

test("the route needs a signed-in Admin, the exact dashboard origin and a JSON body", async (t) => {
  const db = database(t); const env = environment(db);
  await withGitHub({}, async (calls) => {
    for (const method of ["PUT", "DELETE"] as const) {
      const body = method === "PUT" ? { token: pasted } : {};
      assert.equal((await send(env, "/admin/web-updates/credential", { method, body, cookie: null })).status, 401);
      assert.equal((await send(env, "/admin/web-updates/credential", { method, body, cookie: await cookieFor("operator", "operator") })).status, 403);
      for (const wrong of [null, "https://example-dashboard.pages.dev.evil.example", "http://example-dashboard.pages.dev", "https://example-dashboard.pages.dev/", "null"]) {
        assert.equal((await send(env, "/admin/web-updates/credential", { method, body, origin: wrong })).status, 403, `${method} from ${wrong}`);
      }
      assert.equal((await send(env, "/admin/web-updates/credential", { method, body, contentType: "text/plain" })).status, 415);
      assert.equal((await send(env, "/admin/web-updates/credential", { method, raw: "token=x", contentType: "application/x-www-form-urlencoded" })).status, 415);
    }
    assert.equal((await send(env, "/admin/web-updates/credential", { method: "POST", body: { token: pasted } })).status, 404);
    assert.equal((await send(env, "/admin/web-updates/credential")).status, 404, "the token can never be read back");
    assert.equal(calls.length, 0, "nothing reached GitHub");
    assert.deepEqual(stored(db), []);
  });
});

test("hostile and malformed tokens are refused before any request to GitHub", async (t) => {
  const db = database(t); const env = environment(db);
  await withGitHub({}, async (calls) => {
    const hostile: unknown[] = ["", "short", "x".repeat(256), `${pasted}\r\nx-injected: 1`, `${pasted}\nauthorization: Bearer other`, `${pasted} extra`, "github_pat_ünïcödé0000000000000000", `${pasted}\u0000`, "Bearer github_pat_0000000000000000000000",
      "../../../etc/passwd0000000000", "<script>alert(1)</script>00000000", "'; DROP TABLE users;--0000000000", null, 42, true, [pasted], { value: pasted }];
    for (const token of hostile) {
      const response = await put(env, token); const text = await response.text();
      assert.equal(response.status, 400, `refused: ${JSON.stringify(token)}`);
      assert.equal(JSON.parse(text).code, "token_invalid");
      if (typeof token === "string" && token.length > 8) assert.equal(text.includes(token), false, "a refused value is not echoed");
    }
    for (const body of [{ token: pasted, repository: "attacker/elsewhere" }, { token: pasted, purpose: "dispatch" }, { token: pasted, __proto__: { x: 1 }, expiresAt: "2999-01-01" }, [pasted], "token", null, 7]) {
      const response = await send(env, "/admin/web-updates/credential", { method: "PUT", body });
      assert.equal(response.status, 400); assert.equal((await response.json() as { code: string }).code, "invalid_request");
    }
    assert.equal((await send(env, "/admin/web-updates/credential", { method: "PUT", raw: "{not json" })).status, 400);
    assert.equal((await send(env, "/admin/web-updates/credential", { method: "PUT", raw: JSON.stringify({ token: pasted, padding: "x".repeat(4_000) }) })).status, 413);
    assert.equal((await send(env, "/admin/web-updates/credential", { method: "DELETE", body: { purpose: "github" } })).status, 400);
    assert.equal(calls.length, 0, "nothing reached GitHub");
    assert.deepEqual(stored(db), []);
    assert.ok(tokenPattern.test(pasted) && !tokenPattern.test(`${pasted}\n`));
  });
});

test("a public repository, a rejected token, a token without access and a missing workflow are refused and store nothing", async (t) => {
  const db = database(t); const env = environment(db);
  const refused = async (options: GitHubOptions, status: number, code: string) => withGitHub(options, async () => {
    const response = await put(env, pasted); const text = await response.text();
    assert.equal(response.status, status, text); assert.equal(JSON.parse(text).code, code);
    assert.equal(text.includes(pasted), false);
    assert.deepEqual(stored(db), []);
  });
  await refused({ private: false }, 409, "token_repository_public");
  await refused({ rejected: [pasted] }, 400, "token_rejected");
  await refused({ repositoryStatus: 404 }, 400, "token_no_access");
  await refused({ repositoryStatus: 403 }, 400, "token_no_access");
  await refused({ repositoryStatus: 502 }, 503, "provider_unavailable");
  await refused({ repositoryStatus: 302 }, 503, "provider_unavailable");
  await refused({ launcher: "missing", legacy: "missing" }, 409, "token_workflow_missing");
  await refused({ launcher: "disabled", legacy: "missing" }, 409, "token_workflow_missing");
  await refused({ launcher: "forbidden" }, 400, "token_actions_permission");
  await refused({ expires: "soon" }, 503, "token_expiration_unreadable");
  await refused({ expires: "2020-01-01 00:00:00 UTC" }, 400, "token_rejected");
  // Without the integration key or the repository nothing is asked of GitHub either.
  await withGitHub({}, async (calls) => {
    assert.equal((await put(environment(db, { INTEGRATION_KEY: undefined }), pasted)).status, 503);
    assert.equal((await put(environment(db, { INTEGRATION_KEY: "too-short" }), pasted)).status, 503);
    assert.equal((await put(environment(db, { UPDATE_REPOSITORY: "isriah/LancerLogin" }), pasted)).status, 503);
    assert.equal(calls.length, 0);
  });
  assert.equal(db.count("SELECT COUNT(*) AS n FROM audit_log WHERE target_type = 'github_credential'"), 0);
});

test("a saved token is verified, encrypted and never returned, logged, audited or backed up; a restore leaves it alone", async (t) => {
  const db = database(t); const env = environment(db);
  await withGitHub({ contents: 200 }, async (calls) => {
    const { result: response, output } = await logged(() => put(env, `  ${pasted}\n`));
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const saved = JSON.parse(text) as { saved: boolean; expiresAt: string; verifiedAt: string; workflow: string; contents: string; moduleChanges: string };
    assert.deepEqual({ saved: saved.saved, expiresAt: saved.expiresAt, workflow: saved.workflow, contents: saved.contents, moduleChanges: saved.moduleChanges }, { saved: true, expiresAt: "2027-06-30T12:00:00.000Z", workflow: "lancerlogin.yml", contents: "readable", moduleChanges: "stored" });
    assert.equal(text.includes(pasted), false); assert.equal(output.includes(pasted), false);
    // Reads only, with the pasted token, and four of them: the earlier workflow is looked for even with the launcher active.
    assert.deepEqual(calls.map((call) => [call.method, call.path]), [["GET", `/repos/${repository}`], ["GET", `/repos/${repository}/actions/workflows/lancerlogin.yml`], ["GET", `/repos/${repository}/actions/workflows/upgrade-web.yml`], ["GET", `/repos/${repository}/contents`]]);
    // The contents read is of the default branch, whatever it is called (ledger N49): no ref.
    assert.equal(calls.at(-1)!.search, "");
    assert.ok(calls.every((call) => call.authorization === `Bearer ${pasted}`));
    const rows = stored(db);
    assert.equal(rows.length, 1); assert.equal(rows[0]!.purpose, "github"); assert.equal(rows[0]!.updated_by, "admin"); assert.equal(rows[0]!.expires_at, "2027-06-30T12:00:00.000Z"); assert.equal(rows[0]!.verified_at, saved.verifiedAt);
    assert.equal(await open(rows[0]!), pasted);
    // Nothing in the database holds the value in the clear: not the row, not the audit entry.
    const dump = JSON.stringify(db.rows("SELECT * FROM audit_log")) + JSON.stringify(db.rows(`SELECT * FROM ${table}`));
    assert.equal(dump.includes(pasted), false);
    const audit = db.rows<{ action: string; actor: string; metadata: string }>("SELECT action, actor_user_id AS actor, metadata_json AS metadata FROM audit_log WHERE target_type = 'github_credential'");
    assert.deepEqual(audit, [{ action: "web_update.credential_saved", actor: "admin", metadata: JSON.stringify({ expiresAt: "2027-06-30T12:00:00.000Z" }) }]);

    // The status the dashboard reads names the state and expiry, never the value.
    const status = await logged(() => send(env, "/admin/web-updates/status")); const statusText = await status.result.text();
    const setup = (JSON.parse(statusText) as { setup: { credential: Record<string, unknown>; dispatchCredential: { state: string }; selectionCredential: { state: string } } }).setup;
    assert.deepEqual(setup.credential, { state: "ready", expiresAt: "2027-06-30T12:00:00.000Z", source: "stored", verifiedAt: saved.verifiedAt, removed: false, unreadable: false, selection: "stored", savedWithoutContents: false, moduleChanges: "ready" });
    assert.equal(setup.dispatchCredential.state, "ready"); assert.equal(setup.selectionCredential.state, "ready");
    assert.equal(statusText.includes(pasted), false); assert.equal(status.output.includes(pasted), false);

    // An entire-installation backup has neither the table nor the value, in the clear or as ciphertext.
    const client = backupClient(worker, db);
    const backup = await client.backup("installation"); const backupText = JSON.stringify(backup);
    assert.equal(Object.hasOwn(backup.tables, table), false);
    assert.equal(backupText.includes(pasted), false); assert.equal(backupText.includes(rows[0]!.ciphertext!), false);
    for (const scope of ["roster", "meetings"] as const) assert.equal(JSON.stringify(await client.backup(scope)).includes(rows[0]!.ciphertext!), false);

    // Restoring that backup replaces the installation's data and leaves the token exactly as it was.
    const before = db.rows(`SELECT * FROM ${table}`);
    const restored = await client.restore(backup); assert.equal(restored.status, 200, await restored.clone().text());
    assert.deepEqual(db.rows(`SELECT * FROM ${table}`), before);
    invalidateGitHubCredentials(db);
    assert.equal((await withGitHubCredentials(env)).WEB_UPDATE_TOKEN, pasted);
    // A backup that names the table is not a way in either: the row is still untouched.
    const forged = await client.restore({ ...backup, tables: { ...backup.tables, [table]: [{ installation_id: "primary", purpose: "github", ciphertext: "forged", iv: "forged", key_version: 1, updated_at: "2026-01-01" }] } });
    assert.notEqual(forged.status, 500);
    assert.deepEqual(db.rows(`SELECT * FROM ${table}`), before);
  });
});

test("the earlier Worker secrets keep working, are copied into D1 once and follow a replaced secret", async (t) => {
  const db = database(t);
  const expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
  const secrets = { WEB_UPDATE_TOKEN: legacyDispatch, WEB_UPDATE_TOKEN_EXPIRES_AT: expiresAt, MODULE_SELECTION_TOKEN: legacySelection };
  const env = environment(db, secrets);
  const first = await withGitHubCredentials(env);
  assert.equal(first.WEB_UPDATE_TOKEN, legacyDispatch); assert.equal(first.WEB_UPDATE_TOKEN_EXPIRES_AT, expiresAt); assert.equal(first.MODULE_SELECTION_TOKEN, legacySelection);
  assert.deepEqual(first.githubCredential, { source: "legacy", verifiedAt: null, removed: false, unreadable: false, selection: "legacy", savedWithoutContents: false });
  let rows = stored(db);
  assert.deepEqual(rows.map((row) => [row.purpose, row.expires_at, row.updated_by]), [["dispatch", expiresAt, null], ["selection", null, null]]);
  assert.equal(await open(rows[0]!), legacyDispatch); assert.equal(await open(rows[1]!), legacySelection);
  assert.equal(JSON.stringify(db.rows(`SELECT * FROM ${table}`)).includes(legacyDispatch), false);
  assert.equal(db.count("SELECT COUNT(*) AS n FROM audit_log WHERE target_type = 'github_credential'"), 0);

  // One read per request at most: none while the decision is fresh, and no second copy after it lapses.
  const changes = () => db.count("SELECT total_changes() AS n");
  const written = changes(); const reads = db.reads;
  await withGitHubCredentials(env); await withGitHubCredentials(first);
  assert.equal(db.reads, reads, "a fresh decision reads nothing");
  invalidateGitHubCredentials(db);
  const again = await withGitHubCredentials(env);
  assert.equal(db.reads, reads + 1, "one read once the decision lapsed");
  assert.equal(again.WEB_UPDATE_TOKEN, legacyDispatch); assert.equal(changes(), written, "the copy is made once");
  assert.ok(credentialCacheMs <= 60_000);

  // The refresh workflow replaced the Worker secret: the secret is used and its copy follows.
  const replaced = environment(db, { ...secrets, WEB_UPDATE_TOKEN: renewed });
  assert.equal((await withGitHubCredentials(replaced)).WEB_UPDATE_TOKEN, renewed);
  rows = stored(db); assert.equal(await open(rows[0]!), renewed);

  // A later controller deleted the Worker secrets: the copies carry on, each for its own purpose.
  const bare = environment(db);
  const copied = await withGitHubCredentials(bare);
  assert.equal(copied.WEB_UPDATE_TOKEN, renewed); assert.equal(copied.WEB_UPDATE_TOKEN_EXPIRES_AT, expiresAt); assert.equal(copied.MODULE_SELECTION_TOKEN, legacySelection);
  assert.equal(copied.githubCredential?.source, "legacy");

  // Without the integration key the secrets are used as before and nothing is copied; the copies cannot be read.
  const fresh = database(t);
  const keyless = await withGitHubCredentials(environment(fresh, { ...secrets, INTEGRATION_KEY: undefined }));
  assert.equal(keyless.WEB_UPDATE_TOKEN, legacyDispatch); assert.deepEqual(stored(fresh), []);
  assert.equal((await withGitHubCredentials(environment(db, { INTEGRATION_KEY: undefined }))).WEB_UPDATE_TOKEN, undefined);
  // A Worker running before migration 0118, or with D1 failing, uses its secrets as they were.
  const failing = { prepare() { throw new Error("no such table"); } };
  const unmigrated = await withGitHubCredentials({ ...secrets, DB: failing } as never) as { WEB_UPDATE_TOKEN?: string; githubCredential?: { source: string } };
  assert.equal(unmigrated.WEB_UPDATE_TOKEN, legacyDispatch); assert.equal(unmigrated.githubCredential?.source, "legacy");
  const none = await withGitHubCredentials(environment(database(t)));
  assert.equal(none.WEB_UPDATE_TOKEN, undefined); assert.equal(none.githubCredential?.source, "none");
});

test("a pasted token replaces the earlier pair for both uses, and removing it turns dashboard updates off", async (t) => {
  const db = database(t);
  const env = environment(db, { WEB_UPDATE_TOKEN: legacyDispatch, MODULE_SELECTION_TOKEN: legacySelection });
  await withGitHub({}, async () => {
    await withGitHubCredentials(env);
    assert.equal(stored(db).length, 2);
    const response = await put(env, pasted); assert.equal(response.status, 200);
    assert.equal((await response.json() as { moduleChanges: string }).moduleChanges, "stored");
    assert.deepEqual(stored(db).map((row) => row.purpose), ["github"], "the copies of the earlier secrets are gone");
    const resolved = await withGitHubCredentials(env);
    assert.equal(resolved.WEB_UPDATE_TOKEN, pasted); assert.equal(resolved.MODULE_SELECTION_TOKEN, pasted, "one token serves both uses");
    assert.equal(resolved.githubCredential?.source, "stored");

    // Pasting again replaces it; the old value is gone.
    assert.equal((await put(env, renewed)).status, 200);
    assert.equal(await open(stored(db)[0]!), renewed);
    assert.equal((await withGitHubCredentials(env)).WEB_UPDATE_TOKEN, renewed);

    // A wrong key (rotated INTEGRATION_KEY) makes it unreadable; the earlier secrets are still not used in its place.
    const rotated = await withGitHubCredentials(environment(db, { INTEGRATION_KEY: "B".repeat(43), WEB_UPDATE_TOKEN: legacyDispatch }));
    assert.equal(rotated.WEB_UPDATE_TOKEN, undefined); assert.deepEqual(rotated.githubCredential, { source: "none", verifiedAt: stored(db)[0]!.verified_at, removed: false, unreadable: true, selection: "none", savedWithoutContents: false });
    // The refresh workflow cannot repair a pasted token, so the card has no refresh row to call unknown.
    const lost = await (await send(environment(db, { INTEGRATION_KEY: "B".repeat(43) }), "/admin/web-updates/status")).json() as { setup: { refreshRun?: unknown; credential: { unreadable: boolean } } };
    assert.equal(lost.setup.credential.unreadable, true); assert.equal(lost.setup.refreshRun, undefined);

    const removed = await remove(env); assert.equal(removed.status, 200); assert.deepEqual(await removed.json(), { removed: true, moduleChanges: "removed" });
    const rows = stored(db);
    // The pasted token is gone, and both earlier secrets are marked removed: a row each, without a value.
    assert.deepEqual(rows.map((row) => [row.purpose, row.ciphertext, row.iv, row.updated_by]), [["dispatch", null, null, null], ["github", null, null, "admin"], ["selection", null, null, null]]);
    const after = await withGitHubCredentials(env);
    assert.equal(after.WEB_UPDATE_TOKEN, undefined); assert.equal(after.MODULE_SELECTION_TOKEN, undefined, "the earlier Worker secrets are not used after an Admin removed the token");
    assert.deepEqual(after.githubCredential, { source: "none", verifiedAt: null, removed: true, unreadable: false, selection: "none", savedWithoutContents: false });
    assert.deepEqual(stored(db).map((row) => [row.purpose, row.ciphertext]), [["dispatch", null], ["github", null], ["selection", null]], "and they are not copied again");
    const off = await (await send(env, "/admin/web-updates/status")).json() as { setup: { credential: { state: string; removed: boolean }; dispatchCredential: { state: string }; selectionCredential: { state: string } } };
    assert.equal(off.setup.credential.state, "missing"); assert.equal(off.setup.credential.removed, true); assert.equal(off.setup.dispatchCredential.state, "missing"); assert.equal(off.setup.selectionCredential.state, "missing");
    const prepare = await send(env, "/admin/web-updates/prepare", { method: "POST", body: {} });
    assert.equal(prepare.status, 503); assert.equal((await prepare.json() as { code: string }).code, "credential_required");
    assert.deepEqual(db.rows<{ action: string }>("SELECT action FROM audit_log WHERE target_type = 'github_credential' ORDER BY rowid").map((row) => row.action), ["web_update.credential_saved", "web_update.credential_saved", "web_update.credential_removed"]);
    // Removing twice is harmless, and pasting again turns it back on.
    assert.equal((await remove(env)).status, 200);
    assert.equal((await put(env, pasted)).status, 200);
    assert.equal((await withGitHubCredentials(env)).WEB_UPDATE_TOKEN, pasted);
  });
});

test("saving, removing and the copy of an earlier secret all wait while an update has paused writes", async (t) => {
  const db = database(t); const env = environment(db);
  db.raw.exec("INSERT INTO web_update_requests (id,installation_id,release_tag,release_sha,release_notes,previous_version,state,created_at,expires_at,updated_at,maintenance) VALUES ('11111111-1111-4111-8111-111111111111','primary','v2.1.0','" + "b".repeat(40) + "','n','2.1.0-beta.1','running','2026-01-01','2999-01-01','2026-01-01',1)");
  await withGitHub({}, async (calls) => {
    assert.equal((await put(env, pasted)).status, 503); assert.equal((await remove(env)).status, 503);
    assert.equal(calls.length, 0); assert.deepEqual(stored(db), []);
  });
  // The earlier secret is used, but its copy is not written into a database the update controller is working on.
  const legacy = environment(db, { WEB_UPDATE_TOKEN: legacyDispatch });
  assert.equal((await withGitHubCredentials(legacy, { fresh: true })).WEB_UPDATE_TOKEN, legacyDispatch);
  assert.deepEqual(stored(db), []);
  db.raw.exec("UPDATE web_update_requests SET maintenance = 0, state = 'succeeded'");
  assert.equal((await withGitHubCredentials(legacy, { fresh: true })).WEB_UPDATE_TOKEN, legacyDispatch);
  assert.deepEqual(stored(db).map((row) => row.purpose), ["dispatch"]);
});

test("while upgrade-web.yml is in the repository, a token that can reach its contents is saved pending the switch, and an Actions-only one for updates", async (t) => {
  const pending = async (options: GitHubOptions, contents: string, secrets: Record<string, unknown> = {}) => {
    const db = database(t); const env = environment(db, secrets);
    await withGitHub(options, async (calls) => {
      const response = await put(env, pasted); const body = await response.json() as { contents: string; moduleChanges: string; switchPending?: boolean };
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.deepEqual({ contents: body.contents, switchPending: body.switchPending }, { contents, switchPending: true });
      assert.equal(JSON.stringify(body).includes(pasted), false);
      // The earlier workflow is looked for even though the launcher is active, and the one contents read is of the
      // repository's top level on the default branch (ledger N49). Saving writes nothing to the repository.
      assert.deepEqual(calls.map((call) => [call.method, call.path]), [["GET", `/repos/${repository}`], ["GET", `/repos/${repository}/actions/workflows/lancerlogin.yml`], ["GET", `/repos/${repository}/actions/workflows/upgrade-web.yml`], ["GET", `/repos/${repository}/contents`]]);
      // It starts updates. It never serves module changes before the switch: the earlier module token does, or nothing.
      const resolved = await withGitHubCredentials(env, { fresh: true });
      assert.equal(resolved.WEB_UPDATE_TOKEN, pasted); assert.equal(resolved.githubCredential?.switchPending, true);
      assert.notEqual(resolved.MODULE_SELECTION_TOKEN, pasted);
      assert.equal(resolved.MODULE_SELECTION_TOKEN, secrets.MODULE_SELECTION_TOKEN);
      assert.equal(body.moduleChanges, secrets.MODULE_SELECTION_TOKEN ? "legacy" : "none");
      // The status the Setup card reads says so.
      const status = await (await send(env, "/admin/web-updates/status")).json() as { setup: { credential: { state: string; switchPending?: boolean; moduleChanges: string } } };
      assert.equal(status.setup.credential.state, "ready"); assert.equal(status.setup.credential.switchPending, true);
      assert.equal(status.setup.credential.moduleChanges, secrets.MODULE_SELECTION_TOKEN ? "ready" : "not_set_up");
      assert.equal(JSON.stringify(db.rows(`SELECT * FROM ${table}`)).includes(pasted), false);
    });
    return db;
  };
  // The folder reads (200): a token with Contents.
  await pending({ legacy: "active" }, "readable");
  await pending({ legacy: "disabled" }, "readable");
  await pending({ launcher: "missing", legacy: "active" }, "readable");
  await pending({ legacy: "active", contents: 200 }, "readable");
  // An answer that shows neither (here 422) is treated as Contents: pending too.
  await pending({ legacy: "active", contentsDenied: 422 }, "unknown");
  // Beside the earlier module token: that keeps serving module changes, and its copy stays.
  const kept = await pending({ legacy: "active" }, "readable", { WEB_UPDATE_TOKEN: legacyDispatch, MODULE_SELECTION_TOKEN: legacySelection });
  assert.deepEqual(stored(kept).map((row) => row.purpose), ["github", "selection"]);
  // GitHub refuses the folder, with 403 or with 404 (its docs do not say which): an Actions-only token. It is saved, for updates.
  for (const contentsDenied of [403, 404]) {
    const fresh = database(t); const freshEnv = environment(fresh);
    await withGitHub({ launcher: "missing", legacy: "active", contentsDenied }, async () => {
      const response = await put(freshEnv, pasted); const body = await response.json() as { workflow: string; contents: string; moduleChanges: string };
      assert.equal(response.status, 200, `${contentsDenied}: ${JSON.stringify(body)}`);
      assert.deepEqual({ workflow: body.workflow, contents: body.contents, moduleChanges: body.moduleChanges }, { workflow: "upgrade-web.yml", contents: "refused", moduleChanges: "stored" });
      const resolved = await withGitHubCredentials(freshEnv, { fresh: true });
      assert.equal(resolved.WEB_UPDATE_TOKEN, pasted); assert.equal(resolved.githubCredential?.savedWithoutContents, true);
      // With no earlier module token it is also the only token for module changes, and the status says what they need.
      const status = await (await send(freshEnv, "/admin/web-updates/status")).json() as { setup: { credential: { state: string; moduleChanges: string } } };
      assert.equal(status.setup.credential.state, "ready"); assert.equal(status.setup.credential.moduleChanges, "contents_refused");
      assert.equal(JSON.stringify(fresh.rows(`SELECT * FROM ${table}`)).includes(pasted), false);
    });
  }
  // A workflow GitHub still lists after its file was deleted is not in the repository any more.
  const gone = database(t);
  await withGitHub({ legacy: "deleted", contents: 200 }, async () => { assert.equal((await put(environment(gone), pasted)).status, 200); });
});

test("a token pending the switch serves module changes once Check again or a page load sees the switch merged on the default branch", async (t) => {
  const db = database(t); const env = environment(db);
  const resolved = async () => { const value = await withGitHubCredentials(env, { fresh: true }); return [value.MODULE_SELECTION_TOKEN, value.githubCredential?.selection, value.githubCredential?.switchPending]; };
  await withGitHub({ legacy: "active", contents: 200 }, async () => { assert.equal((await put(env, pasted)).status, 200); });
  assert.deepEqual(await resolved(), [undefined, "none", true]);
  // The switch's read of main, told apart from the setup checks' own listing of the folder by their content-type header.
  const folderReads = (calls: Call[]) => calls.filter((call) => call.path === `/repos/${repository}/contents/.github/workflows` && !call.contentType);
  // The pull request is open, not merged: upgrade-web.yml is still on the default branch. One read, with the pasted token.
  await withGitHub({ legacy: "active", workflowsFolder: ["lancerlogin.yml", "upgrade-web.yml"] }, async (calls) => {
    const response = await send(env, "/admin/web-updates/setup/recheck", { method: "POST", body: {} });
    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as { setup: { credential: { switchPending?: boolean } } }).setup.credential.switchPending, true);
    assert.deepEqual(folderReads(calls).map((call) => [call.search, call.authorization]), [["?ref=main", `Bearer ${pasted}`]]);
  });
  assert.deepEqual(await resolved(), [undefined, "none", true]);
  // A launcher missing from the folder is not a finished switch either.
  resetContentsProbe();
  await withGitHub({ legacy: "active", workflowsFolder: ["provision-template.yml"] }, async () => { assert.equal(await refreshContentsAccess(env as never), false); });
  // Merged. GitHub's Actions API still lists the deleted upgrade-web.yml; the default branch decides. The next page load
  // (no click) notices, at most once a minute.
  resetContentsProbe();
  await withGitHub({ legacy: "active", workflowsFolder: ["lancerlogin.yml"] }, async (calls) => {
    const status = await (await send(env, "/admin/web-updates/status")).json() as { setup: { credential: { switchPending?: boolean; moduleChanges: string; selection: string } } };
    assert.equal(status.setup.credential.switchPending, undefined); assert.equal(status.setup.credential.selection, "stored"); assert.equal(status.setup.credential.moduleChanges, "ready");
    assert.equal(folderReads(calls).length, 1);
    await send(env, "/admin/web-updates/status"); assert.equal(folderReads(calls).length, 1, "nothing to ask once switched");
  });
  assert.deepEqual(await resolved(), [pasted, "stored", undefined]);
  assert.equal(await open(stored(db).find((row) => row.purpose === "github")!), pasted);
  // Recorded once, for the Admin whose page load noticed it, without the token; no save was audited.
  const recorded = db.rows<{ actor: string | null; metadata: string }>("SELECT actor_user_id AS actor, metadata_json AS metadata FROM audit_log WHERE action = 'web_update.credential_contents_recorded'");
  assert.deepEqual(recorded.map((row) => ({ actor: row.actor, metadata: JSON.parse(row.metadata) })), [{ actor: "admin", metadata: { contents: "readable", switch: "merged" } }]);
  assert.equal(db.count("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'web_update.credential_saved'"), 1);
});

test("the switch is judged on main, the branch the Worker dispatches from and commits to, not on another default branch", async (t) => {
  const state = async (folders: Pick<GitHubOptions, "workflowsFolder" | "defaultBranchFolder">) => {
    const db = database(t); const env = environment(db);
    await withGitHub({ legacy: "active", contents: 200 }, async () => { assert.equal((await put(env, pasted)).status, 200); });
    await withGitHub({ legacy: "active", ...folders }, async (calls) => {
      await refreshContentsAccess(env as never);
      assert.ok(calls.every((call) => call.path !== `/repos/${repository}/contents/.github/workflows` || call.search === "?ref=main"), "only main is read");
    });
    return (await withGitHubCredentials(env, { fresh: true })).githubCredential?.switchPending;
  };
  // The default branch has switched but main has not: still pending (no false positive).
  assert.equal(await state({ defaultBranchFolder: ["lancerlogin.yml"], workflowsFolder: ["lancerlogin.yml", "upgrade-web.yml"] }), true);
  // main has switched, the default branch has not: switched (no false negative).
  assert.equal(await state({ defaultBranchFolder: ["lancerlogin.yml", "upgrade-web.yml"], workflowsFolder: ["lancerlogin.yml"] }), undefined);
});

test("a Worker that cannot switch (no installation slug) refuses a token with Contents while upgrade-web.yml is there, as before, and says so in setup", async (t) => {
  const custom = "https://attendance.example.test";
  const db = database(t); const env = environment(db, { INSTALLATION_SLUG: undefined, ALLOWED_ORIGIN: custom });
  await withGitHub({ legacy: "active", contents: 200 }, async () => {
    const response = await put(env, pasted, { origin: custom }); const body = await response.json() as { code: string; error: string };
    assert.equal(response.status, 409, JSON.stringify(body)); assert.equal(body.code, "token_contents_with_earlier_workflow");
    assert.match(body.error, /cannot switch to the LancerLogin workflow/); assert.match(body.error, /Actions only/); assert.match(body.error, /Nothing was saved\./);
    assert.deepEqual(stored(db), []);
    const status = await (await send(env, "/admin/web-updates/status", { origin: custom })).json() as { setup: { switchAvailable?: boolean } };
    assert.equal(status.setup.switchAvailable, false);
  });
  // An Actions-only token is still saved, for updates.
  await withGitHub({ legacy: "active", contentsDenied: 403 }, async () => {
    const response = await put(env, pasted, { origin: custom });
    assert.equal(response.status, 200); assert.equal((await response.json() as { contents: string }).contents, "refused");
  });
  // With a slug, setup says nothing about it.
  const withSlug = database(t);
  await withGitHub({}, async () => { assert.equal(((await (await send(environment(withSlug), "/admin/web-updates/status")).json()) as { setup: { switchAvailable?: boolean } }).setup.switchAvailable, undefined); });
});

test("choosing the switch after it was merged checks at once, inside the minute the merge check otherwise waits", async (t) => {
  const db = database(t); const env = environment(db);
  await withGitHub({ legacy: "active", contents: 200 }, async () => { assert.equal((await put(env, pasted)).status, 200); });
  const github: GitHubOptions = { legacy: "active", workflowsFolder: ["lancerlogin.yml", "upgrade-web.yml"] };
  await withGitHub(github, async () => {
    // A check a moment ago, before the merge, starts the once-a-minute wait.
    assert.equal(await refreshContentsAccess(env as never), false);
    // Merged now. Within the minute the ordinary check does not ask again.
    github.workflowsFolder = ["lancerlogin.yml"];
    assert.equal(await refreshContentsAccess(env as never), false);
    assert.equal((await withGitHubCredentials(env, { fresh: true })).githubCredential?.switchPending, true);
    // force, used only when the switch answers repository_files_current, asks at once.
    assert.equal(await refreshContentsAccess(env as never, { force: true }), true);
  });
  assert.equal((await withGitHubCredentials(env, { fresh: true })).githubCredential?.switchPending, undefined);
});

test("a secondary rate limit on the contents read is a cooldown, not a token without Contents, whatever its body (ledger N49)", async (t) => {
  // GitHub can answer a secondary rate limit with 403 and neither rate-limit header; only the body says so, as JSON,
  // in its earlier "abuse detection" wording, or as a page that is not JSON. Taken as a refusal, a token with Contents
  // would be saved as Actions-only while upgrade-web.yml is there.
  for (const secondaryLimit of ["json", "abuse", "html"] as const) {
    const db = database(t);
    await withGitHub({ legacy: "active", secondaryLimit }, async (calls) => {
      const response = await put(environment(db), pasted); const body = await response.json() as { code: string };
      assert.equal(response.status, 429, `${secondaryLimit}: ${JSON.stringify(body)}`); assert.equal(body.code, "cooldown");
      assert.deepEqual(stored(db), []);
      assert.equal(calls.at(-1)!.path, `/repos/${repository}/contents`, "stopped at the root probe");
    });
  }
  // The same on Check again's re-probe: nothing is recorded, and the guard is not asked.
  const saved = database(t); const savedEnv = environment(saved);
  await withGitHub({ contentsDenied: 403 }, async () => { assert.equal((await put(savedEnv, pasted)).status, 200); });
  for (const secondaryLimit of ["json", "html"] as const) {
    resetContentsProbe();
    await withGitHub({ secondaryLimit }, async (calls) => {
      assert.equal(await refreshContentsAccess(savedEnv as never), false);
      assert.equal(calls.length, 1);
      assert.equal((await withGitHubCredentials(savedEnv, { fresh: true })).githubCredential?.savedWithoutContents, true);
    });
  }
  // A plain 403 without that wording is still a token without Contents.
  const plain = database(t);
  await withGitHub({ launcher: "missing", legacy: "active", contentsDenied: 403 }, async () => {
    const response = await put(environment(plain), pasted);
    assert.equal(response.status, 200); assert.equal((await response.json() as { contents: string }).contents, "refused");
  });
});

test("an Actions-only token leaves module changes with the earlier module token, and Remove does not strand it", async (t) => {
  const db = database(t);
  const env = environment(db, { WEB_UPDATE_TOKEN: legacyDispatch, MODULE_SELECTION_TOKEN: legacySelection });
  await withGitHub({ legacy: "active", contents: 403 }, async () => {
    // A renewal of the update token only, pasted where the guide now says to.
    const response = await put(env, pasted); const body = await response.json() as { contents: string; moduleChanges: string };
    assert.equal(response.status, 200, JSON.stringify(body)); assert.deepEqual({ contents: body.contents, moduleChanges: body.moduleChanges }, { contents: "refused", moduleChanges: "legacy" });
    assert.deepEqual(stored(db).map((row) => row.purpose), ["github", "selection"], "the earlier module token's copy stays");
    const resolved = await withGitHubCredentials(env, { fresh: true });
    assert.equal(resolved.WEB_UPDATE_TOKEN, pasted, "updates use the pasted token");
    assert.equal(resolved.MODULE_SELECTION_TOKEN, legacySelection, "module changes keep the earlier token");
    assert.deepEqual(resolved.githubCredential, { source: "stored", verifiedAt: stored(db)[0]!.verified_at, removed: false, unreadable: false, selection: "legacy", savedWithoutContents: true });
    const status = await (await send(env, "/admin/web-updates/status")).json() as { setup: { credential: { moduleChanges: string }; selectionCredential: { state: string } } };
    assert.equal(status.setup.credential.moduleChanges, "ready"); assert.equal(status.setup.selectionCredential.state, "ready");
    // It still works once a later controller has deleted the Worker secrets: the copy carries on.
    const bare = await withGitHubCredentials(environment(db), { fresh: true });
    assert.equal(bare.WEB_UPDATE_TOKEN, pasted); assert.equal(bare.MODULE_SELECTION_TOKEN, legacySelection);

    // Remove takes away what the pasted token provided. Updates stay off, and the earlier module token still works.
    const removed = await remove(env); assert.deepEqual(await removed.json(), { removed: true, moduleChanges: "kept" });
    assert.deepEqual(stored(db).map((row) => [row.purpose, row.ciphertext === null]), [["dispatch", true], ["github", true], ["selection", false]]);
    const after = await withGitHubCredentials(env, { fresh: true });
    assert.equal(after.WEB_UPDATE_TOKEN, undefined, "the earlier update secret is not used in the removed token's place");
    assert.equal(after.MODULE_SELECTION_TOKEN, legacySelection);
    assert.deepEqual(after.githubCredential, { source: "legacy", verifiedAt: null, removed: true, unreadable: false, selection: "legacy", savedWithoutContents: false });
    const kept = await (await send(env, "/admin/web-updates/status")).json() as { setup: { credential: { state: string; removed: boolean }; selectionCredential: { state: string } } };
    assert.equal(kept.setup.credential.state, "missing"); assert.equal(kept.setup.credential.removed, true); assert.equal(kept.setup.selectionCredential.state, "ready");
    // Removing again, with no pasted token left, removes the earlier module token too.
    const again = await remove(env); assert.deepEqual(await again.json(), { removed: true, moduleChanges: "removed" });
    assert.deepEqual(stored(db).map((row) => [row.purpose, row.ciphertext]), [["dispatch", null], ["github", null], ["selection", null]]);
    const off = await withGitHubCredentials(env, { fresh: true });
    assert.equal(off.WEB_UPDATE_TOKEN, undefined); assert.equal(off.MODULE_SELECTION_TOKEN, undefined); assert.equal(off.githubCredential?.selection, "none");
    // The removed module token does not come back: MODULE_SELECTION_TOKEN is still a Worker secret, but pasting an
    // Actions-only token afterwards neither uses it nor copies it again.
    assert.equal((await put(env, renewed)).status, 200);
    const back = await withGitHubCredentials(env, { fresh: true });
    assert.equal(back.WEB_UPDATE_TOKEN, renewed); assert.equal(back.MODULE_SELECTION_TOKEN, renewed, "the pasted token is the only one");
    assert.deepEqual(back.githubCredential && { selection: back.githubCredential.selection, savedWithoutContents: back.githubCredential.savedWithoutContents }, { selection: "stored", savedWithoutContents: true });
    assert.deepEqual(stored(db).map((row) => [row.purpose, row.ciphertext === null]), [["dispatch", true], ["github", false], ["selection", true]]);
    assert.equal(JSON.stringify(db.rows(`SELECT * FROM ${table}`)).includes(legacySelection), false);
  });
});

test("a save or removal that reaches its write after an update paused writes changes nothing and can be retried", async (t) => {
  const db = database(t); const env = environment(db);
  const pause = () => db.raw.exec("INSERT OR REPLACE INTO web_update_requests (id,installation_id,release_tag,release_sha,release_notes,previous_version,state,created_at,expires_at,updated_at,maintenance) VALUES ('11111111-1111-4111-8111-111111111111','primary','v2.1.0','" + "b".repeat(40) + "','n','2.1.0-beta.1','running','2026-01-01','2999-01-01','2026-01-01',1)");
  const resume = () => db.raw.exec("DELETE FROM web_update_requests");
  // The router saw no maintenance; the update claimed it while the save was asking GitHub.
  await withGitHub({ onCall: (call) => { if (call.path.endsWith("/contents")) pause(); } }, async (calls) => {
    const response = await put(env, pasted); const body = await response.json() as { code: string };
    assert.equal(response.status, 503, JSON.stringify(body)); assert.equal(body.code, "update_maintenance");
    assert.equal(calls.length, 4, "the save had passed every GitHub check");
    assert.deepEqual(stored(db), []);
    assert.equal(db.count("SELECT COUNT(*) AS n FROM audit_log WHERE target_type = 'github_credential'"), 0, "and no audit entry claims a save");
  });
  resume();
  await withGitHub({}, async () => { assert.equal((await put(env, pasted)).status, 200, "the same save succeeds once the update has finished"); });
  const before = db.rows(`SELECT * FROM ${table}`); const audits = db.count("SELECT COUNT(*) AS n FROM audit_log WHERE target_type = 'github_credential'");
  pause();
  await assert.rejects(removeGitHubCredential(env as never, "admin"), { code: "update_maintenance", status: 503 });
  assert.deepEqual(db.rows(`SELECT * FROM ${table}`), before); assert.equal(db.count("SELECT COUNT(*) AS n FROM audit_log WHERE target_type = 'github_credential'"), audits);
  resume();
  await removeGitHubCredential(env as never, "admin");
  assert.equal(stored(db)[0]!.ciphertext, null);
});

test("deleting the installation leaves no usable GitHub credential: not the pasted token, a copy, or a Worker secret still set", async (t) => {
  const erase = (env: Env) => send(env, "/admin/data", { method: "DELETE", body: { scope: "installation", confirmation: "DELETE INSTALLATION" } });
  const markers = (db: BackupDatabase) => stored(db).map((row) => [row.purpose, row.ciphertext]);
  const db = database(t); const secrets = { WEB_UPDATE_TOKEN: legacyDispatch, MODULE_SELECTION_TOKEN: legacySelection }; const env = environment(db, secrets);
  await withGitHub({}, async () => {
    await withGitHubCredentials(env, { fresh: true });
    assert.equal((await put(env, pasted)).status, 200);
    assert.equal((await withGitHubCredentials(env)).WEB_UPDATE_TOKEN, pasted);
    const deleted = await erase(env); assert.equal(deleted.status, 200, await deleted.clone().text());
    // Only the two markers are left; no value, no record of who pasted.
    assert.deepEqual(markers(db), [["dispatch", null], ["selection", null]]);
    // Whoever sets the installation up next inherits nothing, although both Worker secrets are still set.
    for (const next of [await withGitHubCredentials(env), await withGitHubCredentials(env, { fresh: true })]) {
      assert.equal(next.WEB_UPDATE_TOKEN, undefined); assert.equal(next.MODULE_SELECTION_TOKEN, undefined);
      assert.deepEqual(next.githubCredential, { source: "none", verifiedAt: null, removed: false, unreadable: false, selection: "none", savedWithoutContents: false });
    }
    assert.deepEqual(markers(db), [["dispatch", null], ["selection", null]], "and nothing is copied again");
  });
  // An installation that only ever had the earlier secrets, and one with a kept module token: the same end state.
  const earlierOnly = database(t); const earlierEnv = environment(earlierOnly, secrets);
  await withGitHubCredentials(earlierEnv, { fresh: true }); assert.equal(stored(earlierOnly).length, 2);
  assert.equal((await erase(earlierEnv)).status, 200);
  assert.deepEqual(markers(earlierOnly), [["dispatch", null], ["selection", null]]);
  assert.equal((await withGitHubCredentials(earlierEnv, { fresh: true })).MODULE_SELECTION_TOKEN, undefined);
  const kept = database(t); const keptEnv = environment(kept, secrets);
  await withGitHub({ contents: 403 }, async () => {
    assert.equal((await put(keptEnv, pasted)).status, 200); assert.equal((await remove(keptEnv)).status, 200);
    assert.equal((await withGitHubCredentials(keptEnv, { fresh: true })).MODULE_SELECTION_TOKEN, legacySelection);
    assert.equal((await erase(keptEnv)).status, 200);
    assert.deepEqual(markers(kept), [["dispatch", null], ["selection", null]]);
    // A token pasted into the next installation is the only one in use, even an Actions-only one.
    assert.equal((await withGitHubCredentials(keptEnv, { fresh: true })).MODULE_SELECTION_TOKEN, undefined);
  });
});

test("a token saved without Contents is asked again on Check again, and serves module changes once GitHub and the guard allow", async (t) => {
  const db = database(t);
  const env = environment(db, { WEB_UPDATE_TOKEN: legacyDispatch, MODULE_SELECTION_TOKEN: legacySelection });
  const recheck = () => send(env, "/admin/web-updates/setup/recheck", { method: "POST", body: {} });
  const selection = async () => { const resolved = await withGitHubCredentials(env, { fresh: true }); return [resolved.MODULE_SELECTION_TOKEN, resolved.githubCredential?.selection, resolved.githubCredential?.savedWithoutContents]; };
  await withGitHub({ legacy: "active", contents: 403 }, async () => { assert.equal((await put(env, pasted)).status, 200); });
  assert.deepEqual(await selection(), [legacySelection, "legacy", true]);
  const audits = db.count("SELECT COUNT(*) AS n FROM audit_log WHERE target_type = 'github_credential'");
  // Still refused on GitHub: nothing changes, after one read.
  await withGitHub({ contents: 403 }, async (calls) => {
    assert.equal((await recheck()).status, 200);
    assert.equal(calls[0]!.path, `/repos/${repository}/contents`); assert.equal(calls[0]!.search, "", "the default branch: no ref");
    assert.equal(calls[0]!.authorization, `Bearer ${pasted}`);
    assert.deepEqual(await selection(), [legacySelection, "legacy", true]);
  });
  // GitHub may answer a token without Contents with 404 instead (ledger N49): that is no Contents either.
  resetContentsProbe();
  await withGitHub({ contentsDenied: 404 }, async (calls) => {
    assert.equal(await refreshContentsAccess(env as never), false);
    assert.deepEqual(calls.map((call) => call.path + call.search), [`/repos/${repository}/contents`], "one read with no ref, and no guard read after it");
    assert.deepEqual(await selection(), [legacySelection, "legacy", true]);
  });
  // The owner added Contents on GitHub, but upgrade-web.yml is still there: the guard keeps the earlier module token.
  resetContentsProbe();
  await withGitHub({ legacy: "active", contents: 200 }, async () => {
    assert.equal((await recheck()).status, 200);
    assert.deepEqual(await selection(), [legacySelection, "legacy", true]);
  });
  // Outside Check again the question is asked at most once a minute per isolate.
  resetContentsProbe();
  await withGitHub({ contents: 200 }, async (calls) => {
    assert.equal(await refreshContentsAccess(env as never), true);
    assert.equal(await refreshContentsAccess(env as never), false, "already recorded");
    assert.equal(calls.length, 2, "one contents read and one guard read");
  });
  // Recorded: the pasted token now serves module changes, with nothing pasted again and no audit entry claiming a save.
  assert.deepEqual(await selection(), [pasted, "stored", false]);
  assert.equal(await open(stored(db).find((row) => row.purpose === "github")!), pasted);
  assert.equal(db.count("SELECT COUNT(*) AS n FROM audit_log WHERE target_type = 'github_credential' AND action != 'web_update.credential_contents_recorded'"), audits);
  // The re-seal itself is audited once, by the Worker, with neither the token nor its ciphertext.
  const recorded = db.rows<{ actor: string | null; target: string; metadata: string }>("SELECT actor_user_id AS actor, target_id AS target, metadata_json AS metadata FROM audit_log WHERE action = 'web_update.credential_contents_recorded'");
  assert.deepEqual(recorded.map((row) => ({ ...row, metadata: JSON.parse(row.metadata) })), [{ actor: null, target: "github", metadata: { contents: "readable" } }]);
  assert.equal(JSON.stringify(db.rows("SELECT * FROM audit_log")).includes(stored(db).find((row) => row.purpose === "github")!.ciphertext!), false);
  assert.equal(JSON.stringify(db.rows(`SELECT * FROM ${table}`)).includes(pasted), false);

  // Through Check again itself, with the launcher only. Saved after a 404 (GitHub's other way of saying no Contents), and
  // a Check again answered 404 still changes nothing: only a read of the folder (200) shows Contents.
  const fresh = database(t); const freshEnv = environment(fresh);
  await withGitHub({ contentsDenied: 404 }, async () => {
    const saved = await put(freshEnv, pasted); assert.equal(saved.status, 200);
    assert.equal((await saved.json() as { contents: string }).contents, "refused");
    const response = await send(freshEnv, "/admin/web-updates/setup/recheck", { method: "POST", body: {} });
    const after = await response.json() as { setup: { credential: { moduleChanges: string; savedWithoutContents: boolean } } };
    assert.equal(after.setup.credential.moduleChanges, "contents_refused"); assert.equal(after.setup.credential.savedWithoutContents, true);
  });
  await withGitHub({ contents: 200 }, async () => {
    const before = await (await send(freshEnv, "/admin/web-updates/status")).json() as { setup: { credential: { moduleChanges: string } } };
    assert.equal(before.setup.credential.moduleChanges, "contents_refused");
    const response = await send(freshEnv, "/admin/web-updates/setup/recheck", { method: "POST", body: {} });
    const after = await response.json() as { setup: { credential: { moduleChanges: string; savedWithoutContents: boolean } } };
    assert.equal(after.setup.credential.moduleChanges, "ready"); assert.equal(after.setup.credential.savedWithoutContents, false);
  });
  // Through Check again, the Admin who asked is the actor.
  assert.deepEqual(fresh.rows<{ actor: string | null }>("SELECT actor_user_id AS actor FROM audit_log WHERE action = 'web_update.credential_contents_recorded'"), [{ actor: "admin" }]);
  // While an update has paused writes the answer is not recorded.
  const paused = database(t); const pausedEnv = environment(paused);
  await withGitHub({ contents: 403 }, async () => { assert.equal((await put(pausedEnv, pasted)).status, 200); });
  paused.raw.exec("INSERT INTO web_update_requests (id,installation_id,release_tag,release_sha,release_notes,previous_version,state,created_at,expires_at,updated_at,maintenance) VALUES ('11111111-1111-4111-8111-111111111111','primary','v2.1.0','" + "b".repeat(40) + "','n','2.1.0-beta.1','running','2026-01-01','2999-01-01','2026-01-01',1)");
  await withGitHub({ contents: 200 }, async () => { assert.equal(await refreshContentsAccess(pausedEnv as never), false); });
  assert.equal((await withGitHubCredentials(pausedEnv, { fresh: true })).githubCredential?.savedWithoutContents, true);
  assert.equal(paused.count("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'web_update.credential_contents_recorded'"), 0, "no record of a re-seal that did not happen");
});

test("Check again rereads each part when its own limit allows, and says how long until anything can be read again", async (t) => {
  const db = database(t); const env = environment(db);
  type Answer = { setup: { credential: { savedWithoutContents: boolean } }; retryAfterMs?: number; tokenRetryAfterMs?: number; throttled?: boolean };
  const recheck = async () => await (await send(env, "/admin/web-updates/setup/recheck", { method: "POST", body: {} })).json() as Answer;
  await withGitHub({ contents: 403 }, async () => { assert.equal((await put(env, pasted)).status, 200); });
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-01T12:00:00Z") });
  await withGitHub({ contents: 403 }, async (calls) => {
    const contentsReads = () => calls.filter((call) => call.path.endsWith("/contents") && call.search === "").length;
    const setupReads = () => calls.filter((call) => call.path.includes("/actions/workflows/")).length;
    // Both parts run; the setup checks can run again first, in 30 seconds.
    const first = await recheck();
    assert.equal(contentsReads(), 1); assert.ok(setupReads() > 0); assert.equal(first.throttled, undefined); assert.equal(first.retryAfterMs, 30_000); assert.equal(first.tokenRetryAfterMs, undefined);
    // Within both limits nothing is read, and the answer says so and how long to wait.
    const before = calls.length; t.mock.timers.tick(10_000);
    const blocked = await recheck();
    assert.equal(calls.length, before, "no GitHub read at all"); assert.equal(blocked.throttled, true); assert.equal(blocked.retryAfterMs, 20_000);
    assert.equal(blocked.setup.credential.savedWithoutContents, true);
    // After 30 seconds the setup checks are read again, while the contents re-check keeps its minute.
    t.mock.timers.tick(20_000);
    const setupOnly = setupReads();
    const second = await recheck();
    assert.ok(setupReads() > setupOnly, "the setup checks were read again"); assert.equal(contentsReads(), 1);
    assert.equal(second.throttled, undefined); assert.equal(second.retryAfterMs, 30_000); assert.equal(second.tokenRetryAfterMs, 30_000, "the token was not checked, and the answer says when it can be");
    // A module page asks about contents at its own minute; that delays only the contents part of Check again.
    t.mock.timers.tick(30_000);
    assert.equal(await refreshContentsAccess(env as never), false); assert.equal(contentsReads(), 2);
    const afterModules = setupReads();
    const third = await recheck();
    assert.ok(setupReads() > afterModules, "the setup checks are not held back by the module page"); assert.equal(contentsReads(), 2);
    assert.equal(third.throttled, undefined);
  });
});

test("an earlier Worker secret set again in Cloudflare after it was marked removed is named, and only then", async (t) => {
  const secrets = { WEB_UPDATE_TOKEN: legacyDispatch, MODULE_SELECTION_TOKEN: legacySelection };
  type Named = { ignoredSecrets?: string[]; ignoredAfter?: string };
  const named = async (db: BackupDatabase, values: Record<string, unknown>): Promise<Named> => { const { ignoredSecrets, ignoredAfter } = (await (await send(environment(db, values), "/admin/web-updates/status")).json() as { setup: { credential: Named } }).setup.credential; return { ignoredSecrets, ignoredAfter }; };
  const none = { ignoredSecrets: undefined, ignoredAfter: undefined };
  const db = database(t);
  await withGitHub({}, async () => {
    assert.deepEqual(await named(db, secrets), none, "in use, nothing is ignored");
    assert.equal((await put(environment(db, secrets), pasted)).status, 200);
    assert.deepEqual(await named(db, secrets), none, "replaced by the pasted token");
    assert.equal((await remove(environment(db, secrets))).status, 200);
    // The values left in place since Remove are not "set again"; the docs say only deleting them in Cloudflare removes them.
    assert.deepEqual(await named(db, secrets), none);
    assert.equal(JSON.stringify(db.rows(`SELECT * FROM ${table}`)).includes(legacyDispatch), false, "a marker keeps a keyed fingerprint, never the value");
    // A workflow uploads a new update secret: it is named, and still not used.
    assert.deepEqual(await named(db, { ...secrets, WEB_UPDATE_TOKEN: renewed }), { ignoredSecrets: ["WEB_UPDATE_TOKEN"], ignoredAfter: "removal" });
    assert.equal((await withGitHubCredentials(environment(db, { ...secrets, WEB_UPDATE_TOKEN: renewed }), { fresh: true })).WEB_UPDATE_TOKEN, undefined);
    // Deleted in Cloudflare and set again later, both: named.
    assert.deepEqual(await named(db, { WEB_UPDATE_TOKEN: renewed, MODULE_SELECTION_TOKEN: renewed }), { ignoredSecrets: ["WEB_UPDATE_TOKEN", "MODULE_SELECTION_TOKEN"], ignoredAfter: "removal" });
    assert.deepEqual(await named(db, {}), none);
    // Once a token is pasted again it serves both purposes: the earlier secrets have no bearing and are not named.
    assert.equal((await put(environment(db, { WEB_UPDATE_TOKEN: renewed }), pasted)).status, 200);
    assert.deepEqual(await named(db, { WEB_UPDATE_TOKEN: renewed }), none);
  });
  // After the installation was deleted, the next Admin is told it was the deletion, not a removal here.
  const erased = database(t);
  await withGitHub({}, async () => {
    await withGitHubCredentials(environment(erased, secrets), { fresh: true });
    assert.equal((await send(environment(erased, secrets), "/admin/data", { method: "DELETE", body: { scope: "installation", confirmation: "DELETE INSTALLATION" } })).status, 200);
    // No one is signed in after a deletion, so this reads what the Worker decides.
    const decided = async (values: Record<string, unknown>) => { const origin = (await withGitHubCredentials(environment(erased, values), { fresh: true })).githubCredential; return { ignoredSecrets: origin?.ignoredSecrets, ignoredAfter: origin?.ignoredAfter }; };
    assert.deepEqual(await decided(secrets), none, "the values left in place");
    assert.deepEqual(await decided({ ...secrets, MODULE_SELECTION_TOKEN: renewed }), { ignoredSecrets: ["MODULE_SELECTION_TOKEN"], ignoredAfter: "deletion" });
  });
});

test("an earlier secret left in place is not named after INTEGRATION_KEY is replaced", async (t) => {
  const secrets = { WEB_UPDATE_TOKEN: legacyDispatch, MODULE_SELECTION_TOKEN: legacySelection }; const rotated = "another-synthetic-integration-key-0123456789abcdef";
  const db = database(t); const ignored = async (values: Record<string, unknown>) => (await withGitHubCredentials(environment(db, values), { fresh: true })).githubCredential?.ignoredSecrets;
  await withGitHub({}, async () => {
    assert.equal((await put(environment(db, secrets), pasted)).status, 200); assert.equal((await remove(environment(db, secrets))).status, 200);
    assert.equal(await ignored({ ...secrets, INTEGRATION_KEY: rotated }), undefined);
    assert.deepEqual(await ignored({ ...secrets, WEB_UPDATE_TOKEN: renewed }), ["WEB_UPDATE_TOKEN"], "under the same key, a new value still is");
    // A marker written before markers named their key: compared by its value, as before.
    const earlier = (await markerFingerprint(legacyDispatch, sessionSecret))!; assert.ok(earlier.length <= 64);
    await db.prepare(`UPDATE ${table} SET verified_at = ? WHERE purpose = 'dispatch'`).bind(earlier.split(".")[0]).run();
    assert.equal(await ignored(secrets), undefined); assert.deepEqual(await ignored({ ...secrets, WEB_UPDATE_TOKEN: renewed }), ["WEB_UPDATE_TOKEN"]);
  });
});

test("a classic token is saved, and the setup status says so while it is in use", async (t) => {
  const classic = "ghp_SYNTHETIC00000000000000000000classic"; const db = database(t);
  const status = async (values: Record<string, unknown> = {}) => { const text = await (await send(environment(db, values), "/admin/web-updates/status")).text(); assert.equal(text.includes(classic), false); return (JSON.parse(text) as { setup: { credential: { state: string; classic?: boolean } } }).setup.credential; };
  await withGitHub({ contents: 200 }, async () => {
    assert.equal((await status({ WEB_UPDATE_TOKEN: classic })).classic, true, "an earlier Worker secret too");
    assert.equal((await put(environment(db), classic)).status, 200);
    const saved = await status(); assert.deepEqual([saved.state, saved.classic], ["ready", true]);
    assert.equal((await put(environment(db), pasted)).status, 200);
    assert.equal(Object.hasOwn(await status(), "classic"), false);
  });
});
