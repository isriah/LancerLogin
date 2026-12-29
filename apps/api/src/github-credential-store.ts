/**
 * Where the Worker's GitHub token comes from. An Admin pastes one token into Settings > Updates; it is verified against
 * GitHub, encrypted with INTEGRATION_KEY and stored in installation_github_credentials (migration 0118), a table that
 * backups and restores leave out. That one token starts dashboard updates and commits the module selection.
 *
 * Order of use, decided once per request by withGitHubCredentials (see there for when the decision is remembered):
 *   1. The pasted token (purpose 'github'), for both purposes. One exception: a pasted token that GitHub refused the
 *      repository's contents when it was saved (an Actions-only token) starts updates only, and module changes keep
 *      using the earlier selection secret while the installation has one.
 *   2. Otherwise the earlier pair of Worker secrets, WEB_UPDATE_TOKEN and MODULE_SELECTION_TOKEN, each for its own
 *      purpose. Each is copied into D1 on first use, so the installation keeps working after a later controller deletes
 *      the Worker secrets. While a Worker secret is still set it stays authoritative and the copy follows it, so the
 *      "Refresh web update credential" workflow keeps working for installations that have not pasted a token.
 *   3. Otherwise the copy of an earlier secret that is no longer set.
 * A row without ciphertext is a marker. Remove takes away what the pasted token provided and marks the earlier dispatch
 * secret as removed, so updates stay off until a token is pasted. An earlier selection secret that was still serving
 * module changes beside an Actions-only token keeps serving them; removing again marks it removed too. A marked secret
 * is never used or copied again, even though the Worker secret may still be set (only deleting it in Cloudflare removes
 * the value itself). Deleting the installation leaves both markers and nothing else.
 *
 * A pasted token saved without access to the repository's contents is asked again when it matters (Check again on the
 * Setup card, and before a module change would fail for want of a usable earlier selection secret): once GitHub lets it
 * read contents and the transition guard below allows it, that is recorded and it serves module changes too.
 *
 * Transition guard: while the repository still has upgrade-web.yml, that workflow runs the repository's own scripts in a
 * job that later receives the Cloudflare credential. One token that can both change contents and start workflows could
 * rewrite those scripts and run them. Such a token is still accepted at save, so an Admin needs one token pasted once,
 * but it is kept "pending switch" (contents: "switch" in its sealed value): it starts updates and opens the one pull
 * request that removes upgrade-web.yml (Switch to the LancerLogin workflow, the transition proposal in web-updates.ts),
 * and nothing else writes to the repository with it. Module changes keep the earlier selection secret, or wait. Once a
 * contents read of main shows lancerlogin.yml and no upgrade-web.yml (Check again, the next Settings >
 * Updates load, or Settings > Modules), the marker is dropped and the token serves everything. Each commit made with a
 * pasted token is guarded again (the owner can add Contents on GitHub later without pasting again). Required reviewers
 * on the production environment are the complete gate; this guard only removes the easy path.
 *
 * The rest of the Worker keeps reading env.WEB_UPDATE_TOKEN and env.MODULE_SELECTION_TOKEN; withGitHubCredentials returns
 * a copy of env with those four values set from this decision. The value is never returned, logged or audited.
 */
import { databaseIdentity, type D1Database } from "./d1-usage.ts";
import { decryptIntegration, encryptIntegration, integrationKeyUsable } from "./integration-crypto.ts";
import { expirationHeader, observeContentsAccess, observeCredentialResponse, parseGitHubExpiration } from "./github-credential.ts";

type Result<T = unknown> = { results?: T[] };
interface Statement { bind(...values: unknown[]): Statement; all<T = unknown>(): Promise<Result<T>>; run(): Promise<unknown>; }
interface Database { prepare(sql: string): Statement; batch?(statements: Statement[]): Promise<unknown[]>; }
export interface CredentialEnv {
  DB?: Database; INTEGRATION_KEY?: string; UPDATE_REPOSITORY?: string;
  WEB_UPDATE_TOKEN?: string; WEB_UPDATE_TOKEN_EXPIRES_AT?: string;
  MODULE_SELECTION_TOKEN?: string; MODULE_SELECTION_TOKEN_EXPIRES_AT?: string;
  /** Set by withGitHubCredentials: where the token in use came from. Absent on an env that was not resolved. */
  githubCredential?: CredentialOrigin;
}
/**
 * source says where the token that starts updates comes from, or failing that the one for module changes.
 * stored: the pasted token. legacy: the earlier Worker secrets or their copies. none: nothing usable.
 * removed: an Admin removed the token. unreadable: a pasted token exists but INTEGRATION_KEY cannot decrypt it.
 */
export type CredentialOrigin = {
  source: "stored" | "legacy" | "none"; verifiedAt: string | null; removed: boolean; unreadable: boolean;
  /** Which token commits module changes: the pasted one, an earlier selection secret, or none. */
  selection: "stored" | "legacy" | "none";
  /** GitHub refused the pasted token the repository's contents when it was saved. */
  savedWithoutContents: boolean;
  /**
   * The pasted token can reach the repository's contents but was saved while upgrade-web.yml was there: it starts updates
   * and opens the switch pull request only, until the switch is seen merged. Absent otherwise.
   */
  switchPending?: true;
  /** A token in use is a classic one, which cannot be limited to the deployment repository. Absent otherwise. */
  classic?: true;
  /**
   * Earlier Worker secrets set again in Cloudflare after they were marked removed (by a workflow, or by hand), so Settings
   * can say why they are not used. Names only, never values. Absent when there are none, and while a pasted token is in
   * use, which serves both purposes so the earlier secrets have no bearing. A value left in place since the marker is
   * not listed: the docs say only deleting it in Cloudflare removes it.
   */
  ignoredSecrets?: Array<"WEB_UPDATE_TOKEN" | "MODULE_SELECTION_TOKEN">;
  /** What marked them: an Admin's Remove here, or the deletion of the installation (which leaves no pasted-token row). */
  ignoredAfter?: "removal" | "deletion";
};
export class CredentialSaveError extends Error {
  readonly status: number; readonly code: string;
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
}
type Row = { purpose: string; ciphertext: string | null; iv: string | null; expires_at: string | null; verified_at: string | null };
type Resolved = Pick<CredentialEnv, "WEB_UPDATE_TOKEN" | "WEB_UPDATE_TOKEN_EXPIRES_AT" | "MODULE_SELECTION_TOKEN" | "MODULE_SELECTION_TOKEN_EXPIRES_AT"> & { githubCredential: CredentialOrigin };

/** Another isolate's save or removal reaches this one within this long. */
export const credentialCacheMs = 60_000;
const cache = new WeakMap<object, { key: string; until: number; value: Resolved }>();
/** The Worker wraps D1 anew for each request; the decision belongs to the database underneath. */
const identity = (database: object): object => databaseIdentity(database as D1Database);
/** Forget the decision for this database, so the next request reads D1 again. */
export function invalidateGitHubCredentials(database?: object): void { if (database) cache.delete(identity(database)); }

const legacy = [
  { purpose: "dispatch", token: "WEB_UPDATE_TOKEN", expiry: "WEB_UPDATE_TOKEN_EXPIRES_AT" },
  { purpose: "selection", token: "MODULE_SELECTION_TOKEN", expiry: "MODULE_SELECTION_TOKEN_EXPIRES_AT" },
] as const;
const cacheKey = (env: CredentialEnv) => JSON.stringify([env.INTEGRATION_KEY, ...legacy.flatMap((entry) => [env[entry.token], env[entry.expiry]])]);

/**
 * The Worker's own copy of an earlier secret. It can happen on any request that resolves the token, including a read, so
 * it writes nothing while an update has paused writes: the update controller's database must not change underneath it.
 */
const copy = "INSERT INTO installation_github_credentials (installation_id, purpose, ciphertext, iv, expires_at, verified_at, updated_at, updated_by) SELECT 'primary', ?, ?, ?, ?, NULL, ?, NULL WHERE NOT EXISTS (SELECT 1 FROM web_update_requests WHERE installation_id = 'primary' AND maintenance = 1) ON CONFLICT(installation_id, purpose) DO UPDATE SET ciphertext = excluded.ciphertext, iv = excluded.iv, key_version = 1, expires_at = excluded.expires_at, verified_at = NULL, updated_at = excluded.updated_at, updated_by = NULL WHERE installation_github_credentials.ciphertext IS NOT NULL";
/**
 * A marker row for an earlier secret: removed, never used or copied again. Written only outside update maintenance.
 * Binds purpose, the fingerprint of the Worker secret beside it (markerFingerprint, kept in verified_at, which a marker
 * otherwise leaves empty) and the time.
 */
export const markRemoved = "INSERT INTO installation_github_credentials (installation_id, purpose, ciphertext, iv, expires_at, verified_at, updated_at, updated_by) SELECT 'primary', ?, NULL, NULL, NULL, ?, ?, NULL WHERE NOT EXISTS (SELECT 1 FROM web_update_requests WHERE installation_id = 'primary' AND maintenance = 1) ON CONFLICT(installation_id, purpose) DO UPDATE SET ciphertext = NULL, iv = NULL, expires_at = NULL, verified_at = excluded.verified_at, updated_at = excluded.updated_at, updated_by = NULL";
/**
 * What a marker records about the Worker secret of its name when it is written, so a value set later can be told apart
 * from the one left in place: "secret:none" when none was set, otherwise "secret:" and 48 hex digits of HMAC-SHA-256
 * under INTEGRATION_KEY, which does not give the value back, then "." and 8 digits that name the key (at most 64
 * characters in all, the column's limit). null without a usable key: nothing is then reported.
 */
export async function markerFingerprint(value: string | undefined, key: string | undefined): Promise<string | null> {
  if (!value) return "secret:none";
  if (!integrationKeyUsable(key)) return null;
  try {
    const hmac = await crypto.subtle.importKey("raw", new TextEncoder().encode(`lancerlogin-github-marker:${key}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const hex = async (text: string, bytes: number) => [...new Uint8Array(await crypto.subtle.sign("HMAC", hmac, new TextEncoder().encode(text))).slice(0, bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    return `secret:${await hex(value, 24)}.${await hex("lancerlogin-github-marker-key", 4)}`;
  } catch { return null; }
}
/**
 * Whether the Worker secret was set again after its marker was written. A marker made under another INTEGRATION_KEY
 * cannot be compared, so it says nothing. One written before markers named their key is compared by its value alone.
 */
function setAgain(marker: string, now: string | null): boolean {
  if (now === null) return false;
  if (marker === "secret:none") return true;
  const [value, key] = marker.split("."); const [nowValue, nowKey] = now.split(".");
  return key !== undefined && key !== nowKey ? false : value !== nowValue;
}
/** The markers for both earlier secrets, each with its fingerprint: Remove, and the deletion of an installation. */
export async function markRemovedStatements<S extends { bind(...values: unknown[]): S }>(database: { prepare(sql: string): S }, env: CredentialEnv, purposes: ReadonlyArray<"dispatch" | "selection">, now: string): Promise<S[]> {
  return Promise.all(purposes.map(async (purpose) => database.prepare(markRemoved).bind(purpose, await markerFingerprint(env[legacy.find((entry) => entry.purpose === purpose)!.token], env.INTEGRATION_KEY), now)));
}

/** contents in a sealed token: "refused" for an Actions-only token, "switch" for one pending the switch (see above). */
type Opened = { token: string; contents?: string };
async function open(row: Row | undefined, key: string | undefined): Promise<Opened | undefined> {
  if (!row?.ciphertext || !row.iv || !integrationKeyUsable(key)) return undefined;
  try { const value = await decryptIntegration(row.ciphertext, row.iv, key); return typeof value.token === "string" && value.token ? { token: value.token, contents: value.contents } : undefined; }
  catch { return undefined; }
}
const readRows = async (database: Database) => new Map(((await database.prepare("SELECT purpose, ciphertext, iv, expires_at, verified_at FROM installation_github_credentials WHERE installation_id = 'primary'").all<Row>()).results ?? []).map((row) => [row.purpose, row]));

/**
 * An earlier Worker secret for one purpose: the secret while it is set (its copy follows it), otherwise its copy. None
 * once it is marked removed, whatever the Worker secret still holds.
 */
async function earlier(env: CredentialEnv, database: Database, rows: Map<string, Row>, entry: typeof legacy[number]): Promise<{ token: string; expiry: string | undefined } | undefined> {
  const secret = env[entry.token]; const row = rows.get(entry.purpose);
  if (row && row.ciphertext === null) return undefined;
  const copied = (await open(row, env.INTEGRATION_KEY))?.token;
  if (secret) {
    const expiry = env[entry.expiry]?.trim() ? env[entry.expiry]!.trim().slice(0, 64) : null;
    // The one-time copy, repeated only when the Worker secret was replaced. A failure leaves the secret in use.
    if (integrationKeyUsable(env.INTEGRATION_KEY) && secret.length <= 1024 && (copied !== secret || (row?.expires_at ?? null) !== expiry)) {
      try {
        const sealed = await encryptIntegration({ token: secret }, env.INTEGRATION_KEY);
        await database.prepare(copy).bind(entry.purpose, sealed.ciphertext, sealed.iv, expiry, new Date().toISOString()).run();
      } catch { /* The Worker secret keeps working; the copy is retried on a later request. */ }
    }
    return { token: secret, expiry: env[entry.expiry] };
  }
  return copied ? { token: copied, expiry: row?.expires_at ?? undefined } : undefined;
}

/**
 * A classic personal access token. It reaches every repository its owner can, and cannot be limited to the deployment
 * repository. It works, so it is accepted; Settings > Updates recommends a fine-grained one. The 40 hexadecimal
 * characters are the form GitHub used before the ghp_ prefix.
 */
const classicToken = (token?: string) => token !== undefined && /^(?:ghp_|[0-9a-f]{40}$)/.test(token);
async function resolve(env: CredentialEnv, database: Database): Promise<Resolved> {
  const rows = await readRows(database);
  const resolved = await resolveTokens(env, database, rows);
  if (classicToken(resolved.WEB_UPDATE_TOKEN) || classicToken(resolved.MODULE_SELECTION_TOKEN)) resolved.githubCredential.classic = true;
  // Only a value that differs from the one beside the marker when it was written was set again; a marker without a
  // fingerprint (written before they were recorded) says nothing, so nothing is reported for it.
  if (resolved.githubCredential.source !== "stored") {
    const ignored: NonNullable<CredentialOrigin["ignoredSecrets"]> = [];
    for (const entry of legacy) {
      const row = rows.get(entry.purpose); const value = env[entry.token];
      if (!row || row.ciphertext !== null || !value || !row.verified_at?.startsWith("secret:")) continue;
      if (setAgain(row.verified_at, await markerFingerprint(value, env.INTEGRATION_KEY))) ignored.push(entry.token);
    }
    if (ignored.length) { resolved.githubCredential.ignoredSecrets = ignored; resolved.githubCredential.ignoredAfter = rows.has("github") ? "removal" : "deletion"; }
  }
  return resolved;
}
async function resolveTokens(env: CredentialEnv, database: Database, rows: Map<string, Row>): Promise<Resolved> {
  const [dispatchSecret, selectionSecret] = legacy;
  const resolved: Resolved = { WEB_UPDATE_TOKEN: undefined, WEB_UPDATE_TOKEN_EXPIRES_AT: undefined, MODULE_SELECTION_TOKEN: undefined, MODULE_SELECTION_TOKEN_EXPIRES_AT: undefined, githubCredential: { source: "none", verifiedAt: null, removed: false, unreadable: false, selection: "none", savedWithoutContents: false } };
  const origin = resolved.githubCredential;
  const useSelection = async () => {
    const found = await earlier(env, database, rows, selectionSecret);
    if (found) { resolved.MODULE_SELECTION_TOKEN = found.token; resolved.MODULE_SELECTION_TOKEN_EXPIRES_AT = found.expiry; origin.selection = "legacy"; }
    return Boolean(found);
  };
  const pasted = rows.get("github");
  const opened = await open(pasted, env.INTEGRATION_KEY);
  if (pasted) { origin.verifiedAt = pasted.verified_at; origin.removed = pasted.ciphertext === null; origin.unreadable = !origin.removed && !opened; }
  // A pasted token that cannot be decrypted is not replaced by the earlier secrets: an Admin chose it.
  if (origin.unreadable) return resolved;
  if (opened) {
    const expiry = pasted!.expires_at ?? undefined;
    resolved.WEB_UPDATE_TOKEN = opened.token; resolved.WEB_UPDATE_TOKEN_EXPIRES_AT = expiry; origin.source = "stored"; origin.savedWithoutContents = opened.contents === "refused";
    // Pending the switch: never used for module commits. The earlier selection secret serves them while there is one;
    // otherwise they wait for the switch.
    if (opened.contents === "switch") { origin.switchPending = true; await useSelection(); return resolved; }
    // An Actions-only token leaves module changes with the earlier selection secret while there is one.
    if (opened.contents !== "refused" || !await useSelection()) { resolved.MODULE_SELECTION_TOKEN = opened.token; resolved.MODULE_SELECTION_TOKEN_EXPIRES_AT = expiry; origin.selection = "stored"; }
    return resolved;
  }
  // No pasted token, or a removed one: each earlier secret serves its purpose unless it is marked removed.
  const dispatch = await earlier(env, database, rows, dispatchSecret);
  if (dispatch) { resolved.WEB_UPDATE_TOKEN = dispatch.token; resolved.WEB_UPDATE_TOKEN_EXPIRES_AT = dispatch.expiry; }
  await useSelection();
  if (resolved.WEB_UPDATE_TOKEN || resolved.MODULE_SELECTION_TOKEN) origin.source = "legacy";
  return resolved;
}

/**
 * env with the GitHub token this installation uses, at the cost of at most one D1 read per request.
 *
 * The decision is remembered per isolate for a minute, and a save or removal forgets it in the isolate that handled it.
 * Another isolate cannot be told, so the routes where an Admin sets up, checks or uses the token (Settings > Updates and
 * Settings > Modules) pass `fresh` and always read D1: a token saved a moment ago works at once, and a removed one stops
 * at once. Routes that send the token only to raise GitHub's rate limit on public reads (release discovery on every
 * Admin page, kiosk release lookups) use the remembered decision and read nothing while it is fresh.
 *
 * If D1 cannot answer (no database, or a Worker running before migration 0118), the earlier Worker secrets are used as
 * they were.
 */
export async function withGitHubCredentials<E extends CredentialEnv>(env: E, { fresh = false }: { fresh?: boolean } = {}): Promise<E> {
  if (env.githubCredential) return env;
  const database = env.DB;
  const untouched = (): E => ({ ...env, githubCredential: { source: env.WEB_UPDATE_TOKEN || env.MODULE_SELECTION_TOKEN ? "legacy" : "none", verifiedAt: null, removed: false, unreadable: false, selection: env.MODULE_SELECTION_TOKEN ? "legacy" : "none", savedWithoutContents: false } });
  if (!database) return untouched();
  const key = cacheKey(env); const cached = cache.get(identity(database));
  if (!fresh && cached && cached.key === key && Date.now() < cached.until) return { ...env, ...cached.value };
  let value: Resolved;
  try { value = await resolve(env, database); } catch { return untouched(); }
  cache.set(identity(database), { key, until: Date.now() + credentialCacheMs, value });
  return { ...env, ...value };
}

/** env as the Worker received it, so the token is decided again from D1. */
function unresolved(env: CredentialEnv): CredentialEnv { const bare: CredentialEnv = { ...env }; delete bare.githubCredential; return bare; }
/** GitHub tokens are letters, digits and underscores. Anything else is refused before it can reach a request header. */
export const tokenPattern = /^[A-Za-z0-9_]{20,255}$/;
function fail(status: number, code: string, message: string): never { throw new CredentialSaveError(status, code, message); }
function repository(env: CredentialEnv): string {
  if (!env.UPDATE_REPOSITORY || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(env.UPDATE_REPOSITORY) || env.UPDATE_REPOSITORY.toLowerCase() === "isriah/lancerlogin") fail(503, "not_configured", "This installation does not know its private deployment repository.");
  return env.UPDATE_REPOSITORY!;
}
const rateLimited = (response: Response) => response.status === 429 || response.status === 403 && (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after"));
/**
 * A 403 for GitHub's secondary rate limit, which can come without either header: GitHub says so only in the body
 * ("You have exceeded a secondary rate limit", earlier "abuse detection"). Taken as a refusal it would read as a token
 * without Contents (ledger N49). The JSON message is matched, or, when the body is not JSON (an HTML page, say), its
 * text. Reads a copy of the body, so callers can still read it.
 */
const secondaryLimitWording = /secondary rate limit|abuse detection/i;
async function secondaryRateLimited(response: Response): Promise<boolean> {
  if (response.status !== 403) return false;
  const text = await response.clone().text().catch(() => "");
  let message: unknown;
  try { message = (JSON.parse(text) as { message?: unknown } | null)?.message; } catch { message = undefined; }
  return secondaryLimitWording.test(typeof message === "string" ? message : text);
}
async function ask(token: string, path: string): Promise<Response> {
  const headers = new Headers({ accept: "application/vnd.github+json", "user-agent": "LancerLogin", "x-github-api-version": "2026-03-10", authorization: `Bearer ${token}` });
  let response: Response;
  // Fixed host, no redirects: the pasted token is never sent anywhere else.
  try { response = await fetch(`https://api.github.com${path}`, { headers, redirect: "manual", signal: AbortSignal.timeout(4_000) }); }
  catch { return fail(503, "provider_unavailable", "GitHub is unavailable. The token was not saved; try again."); }
  if (response.status >= 300 && response.status < 400) fail(503, "provider_unavailable", "GitHub returned an unexpected redirect. The token was not saved.");
  if (response.status === 401) fail(400, "token_rejected", "GitHub rejected this token. It was mistyped, revoked or has expired. Nothing was saved.");
  if (rateLimited(response) || await secondaryRateLimited(response)) fail(429, "cooldown", "GitHub requires a cooldown. The token was not saved; try again later.");
  if (response.status >= 500) fail(503, "provider_unavailable", "GitHub is unavailable. The token was not saved; try again.");
  return response;
}
const workflowFiles = ["lancerlogin.yml", "upgrade-web.yml"] as const;
const earlierWorkflow = "upgrade-web.yml";
export const contentsWithEarlierWorkflowCode = "token_contents_with_earlier_workflow";
/** Why the pasted token does not change the repository's contents while upgrade-web.yml is still there, and the way out. */
export const contentsWithEarlierWorkflowMessage = (repo: string) => `${repo} still has the earlier update workflow, upgrade-web.yml, which runs the repository's own scripts in a job that receives the Cloudflare credential. The GitHub token is not used to change the repository's contents while that file exists. Choose Switch to the LancerLogin workflow under Settings > Updates > Setup and merge the pull request it opens. Required reviewers on the production environment are the complete protection either way.`;
/** Whether GitHub's answer for a workflow says its file is in the repository. Deleted files stay listed as "deleted". */
function workflowPresent(response: Response, info: { state?: unknown } | undefined): boolean {
  return response.ok && typeof info?.state === "string" && info.state !== "deleted";
}
/**
 * Whether the switch to the LancerLogin workflow is merged, by one contents read of .github/workflows on main:
 * lancerlogin.yml is there and upgrade-web.yml is not. main, not the default branch: the Worker dispatches with ref main,
 * commits module changes to main and opens the switch pull request against main, so main is the branch that decides.
 * Not the Actions listing, which GitHub can keep showing a deleted workflow in for months (ledger N49). Anything but a
 * readable folder is "not yet"; a token without Contents never reads it. Throws only what ask() throws.
 */
async function switchMerged(repo: string, token: string): Promise<boolean> {
  const response = await ask(token, `/repos/${repo}/contents/.github/workflows?ref=main`);
  const entries = response.ok ? await response.json().catch(() => undefined) : undefined;
  if (!Array.isArray(entries)) return false;
  const files = new Set(entries.flatMap((entry: { type?: unknown; name?: unknown }) => entry?.type === "file" && typeof entry.name === "string" ? [entry.name] : []));
  return files.has("lancerlogin.yml") && !files.has(earlierWorkflow);
}
const paused = "SELECT 1 FROM web_update_requests WHERE installation_id = 'primary' AND maintenance = 1";
/**
 * Saves or removes in one batch that changes nothing once an update has paused writes. The router checks maintenance
 * before the handler runs, but a save then spends seconds on GitHub, and a write after the update controller's
 * checkpoint would land in a database it is about to migrate or roll back.
 */
async function writeUnlessPaused(database: Database, purposeRow: unknown[], then: Statement[]): Promise<void> {
  const statements = [
    database.prepare(`INSERT INTO installation_github_credentials (installation_id, purpose, ciphertext, iv, expires_at, verified_at, updated_at, updated_by) SELECT 'primary', 'github', ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (${paused}) ON CONFLICT(installation_id, purpose) DO UPDATE SET ciphertext = excluded.ciphertext, iv = excluded.iv, key_version = 1, expires_at = excluded.expires_at, verified_at = excluded.verified_at, updated_at = excluded.updated_at, updated_by = excluded.updated_by RETURNING purpose`).bind(...purposeRow),
    ...then,
  ];
  const first = database.batch ? (await database.batch(statements))[0] as Result | undefined : await (async () => { const result = await statements[0]!.all(); for (const statement of statements.slice(1)) await statement.run(); return result; })();
  invalidateGitHubCredentials(database);
  if (!first?.results?.length) fail(503, "update_maintenance", "An installation update has paused writes, so the token was not changed. Try again when the update has finished.");
}
/** Deletes the Worker's copies of earlier secrets that a pasted token now replaces. Markers stay. */
const dropCopies = (database: Database, keepSelection: boolean) => database.prepare(`DELETE FROM installation_github_credentials WHERE installation_id = 'primary' AND purpose NOT IN ('github'${keepSelection ? ", 'selection'" : ""}) AND ciphertext IS NOT NULL AND NOT EXISTS (${paused})`);

/** switchPending: saved while upgrade-web.yml is there; the next step is Switch to the LancerLogin workflow. */
export type SavedCredential = { expiresAt: string | null; verifiedAt: string; workflow: typeof workflowFiles[number]; contents: "readable" | "refused" | "unknown"; moduleChanges: "stored" | "legacy" | "none"; switchPending?: true };
/**
 * Verifies a pasted token and stores it. Reads only: the repository is the configured one and private, and the launcher
 * or the earlier update workflow is active in it. A read cannot prove a write permission, so Actions and Contents write
 * show at the first dispatch or commit. At most four GitHub requests and one D1 batch.
 */
/**
 * canSwitch: this Worker can propose the switch to the LancerLogin workflow (it has an installation slug). Without it, a
 * token with Contents is refused while upgrade-web.yml is there, as before the switch, so nobody stores a token for a
 * switch that cannot happen.
 */
export async function saveGitHubCredential(env: CredentialEnv, input: unknown, actorId: string, { canSwitch = true }: { canSwitch?: boolean } = {}): Promise<SavedCredential> {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some((key) => key !== "token")) fail(400, "invalid_request", "Send only the token.");
  const raw = (input as { token?: unknown }).token;
  const token = typeof raw === "string" ? raw.trim() : "";
  if (!tokenPattern.test(token)) fail(400, "token_invalid", "That does not look like a GitHub token. Paste the whole token, which starts with github_pat_.");
  const repo = repository(env); const database = env.DB ?? fail(503, "not_configured", "D1 is not linked.");
  if (!integrationKeyUsable(env.INTEGRATION_KEY)) fail(503, "integration_key_required", "Integration encryption is not configured, so the token cannot be stored.");
  const metadata = await ask(token, `/repos/${repo}`);
  if (metadata.status === 404 || metadata.status === 403) fail(400, "token_no_access", `This token cannot read ${repo}. Give it access to only that repository. Nothing was saved.`);
  const details = metadata.ok ? await metadata.json().catch(() => undefined) as { private?: unknown; full_name?: unknown } | undefined : undefined;
  if (!details) fail(503, "provider_unavailable", "GitHub did not answer the repository check. The token was not saved; try again.");
  if (details!.private !== true) fail(409, "token_repository_public", `${repo} is not private. Dashboard updates run only from a private deployment repository. Nothing was saved.`);
  const header = metadata.headers.get(expirationHeader);
  const expiry = header === null ? null : parseGitHubExpiration(header) ?? fail(503, "token_expiration_unreadable", "GitHub reported the token's expiry in an unexpected format. The token was not saved; try again later.");
  if (expiry !== null && expiry <= Date.now()) fail(400, "token_rejected", "This token has expired. Nothing was saved.");
  // Both workflows are always read: the launcher being active does not say the earlier workflow is gone.
  let workflow: typeof workflowFiles[number] | undefined; let earlierPresent = false;
  for (const file of workflowFiles) {
    const response = await ask(token, `/repos/${repo}/actions/workflows/${file}`);
    if (response.status === 403) fail(400, "token_actions_permission", "This token cannot read the repository's workflows. Set Actions to Read and write on the token. Nothing was saved.");
    if (response.status === 404) continue;
    const info = response.ok ? await response.json().catch(() => undefined) as { state?: unknown; path?: unknown } | undefined : undefined;
    if (!info || typeof info.state !== "string") fail(503, "provider_unavailable", "GitHub did not answer the workflow check. The token was not saved; try again.");
    if (file === earlierWorkflow) earlierPresent = workflowPresent(response, info);
    if (!workflow && info!.state === "active" && info!.path === `.github/workflows/${file}`) workflow = file;
  }
  if (!workflow) fail(409, "token_workflow_missing", `Neither the LancerLogin workflow nor upgrade-web.yml is active in ${repo}, or this token has no Actions permission. Nothing was saved.`);
  // One contents read: the repository's root on its default branch (no ref). A private repository with an active
  // workflow is never empty, so a token with Contents always reads it, and 403 and 404 alike are a token without
  // Contents, however GitHub words that (ledger N49); any other answer is unknown. (Not .github/workflows: GitHub keeps
  // listing workflows as active after their files are gone, so that folder can be missing.) With the earlier workflow
  // present, a token not shown to lack Contents is saved pending the switch (see the transition guard above).
  const probe = await ask(token, `/repos/${repo}/contents`);
  const refused = probe.status === 403 || probe.status === 404;
  const contents: SavedCredential["contents"] = refused ? "refused" : probe.ok ? "readable" : "unknown";
  if (earlierPresent && contents !== "refused" && !canSwitch) fail(409, contentsWithEarlierWorkflowCode, `${repo} still has the earlier update workflow, upgrade-web.yml, which runs the repository's own scripts in a job that receives the Cloudflare credential, and this installation cannot switch to the LancerLogin workflow from the dashboard because it does not know its installation slug. So a token that can reach the repository's contents is not accepted while that file exists. Use a token with Actions only; module changes then keep using the earlier module token. Required reviewers on the production environment are the complete protection either way. Nothing was saved.`);
  const switchPending = earlierPresent && contents !== "refused";
  const sealed = await encryptIntegration(contents === "refused" ? { token, contents } : switchPending ? { token, contents: "switch" } : { token }, env.INTEGRATION_KEY!);
  const now = new Date().toISOString(); const expiresAt = expiry === null ? null : new Date(expiry).toISOString();
  // An Actions-only token, or one pending the switch, leaves the earlier selection secret's copy in place: module changes keep using it.
  await writeUnlessPaused(database, [sealed.ciphertext, sealed.iv, expiresAt, now, now, actorId], [dropCopies(database, contents === "refused" || switchPending)]);
  // What GitHub just said about this token, for both of its uses.
  for (const kind of ["dispatch", "selection"] as const) observeCredentialResponse(kind, token, metadata);
  observeContentsAccess(token, contents === "refused" ? false : contents === "readable" ? true : undefined);
  const after = await withGitHubCredentials(unresolved(env), { fresh: true });
  return { expiresAt, verifiedAt: now, workflow: workflow!, contents, moduleChanges: after.githubCredential?.selection ?? "none", ...(switchPending ? { switchPending: true as const } : {}) };
}

/**
 * Before a pasted token commits to the repository: the same transition guard as at save, because Contents can be added
 * to a saved token on GitHub without pasting it again. One read when GitHub no longer lists upgrade-web.yml. When it
 * still does, a second read: the contents check that ends the switch (switchMerged). GitHub can keep a deleted workflow
 * listed as active for months (ledger N49), and with the one-token switch the token that commits is the same one that
 * was saved with Contents beside upgrade-web.yml, so going by the Actions listing alone would keep module changes off for
 * good after the switch is merged. What stays open (N49): a dispatch can name a branch other than main that
 * still has the file, and Actions write can re-enable a disabled workflow; required reviewers on the production
 * environment are the gate for that.
 */
export async function requireNoEarlierWorkflow(env: CredentialEnv, token: string): Promise<void> {
  const repo = repository(env);
  const response = await ask(token, `/repos/${repo}/actions/workflows/${earlierWorkflow}`);
  if (response.status === 404) return;
  const info = response.ok ? await response.json().catch(() => undefined) as { state?: unknown } | undefined : undefined;
  if (response.ok && info && !workflowPresent(response, info)) return;
  if (response.ok && typeof info?.state === "string") {
    if (await switchMerged(repo, token)) return;
    fail(409, contentsWithEarlierWorkflowCode, `${contentsWithEarlierWorkflowMessage(repo)} No change was made.`);
  }
  fail(503, "provider_unavailable", "GitHub did not answer the workflow check. No change was made; try again.");
}

/**
 * Removes what the pasted token provided and records that an Admin did. The earlier dispatch secret is marked removed,
 * so it is not used in the token's place. An earlier selection secret that was still serving module changes beside an
 * Actions-only token keeps serving them; removing again, with no pasted token left, marks it removed too.
 */
export async function removeGitHubCredential(env: CredentialEnv, actorId: string): Promise<{ moduleChanges: "kept" | "removed" }> {
  const database = env.DB ?? fail(503, "not_configured", "D1 is not linked.");
  // Resolving first brings the selection secret's copy up to date, so the row that is kept is the one in use.
  const current = await withGitHubCredentials(unresolved(env), { fresh: true });
  const keepSelection = current.githubCredential?.source === "stored" && current.githubCredential.selection === "legacy" && Boolean((await readRows(database)).get("selection")?.ciphertext);
  const now = new Date().toISOString();
  await writeUnlessPaused(database, [null, null, null, null, now, actorId], await markRemovedStatements(database, env, keepSelection ? ["dispatch"] : ["dispatch", "selection"], now));
  return { moduleChanges: keepSelection ? "kept" : "removed" };
}

/**
 * One contents re-probe per isolate a minute for a saved token, whoever asks: the automatic re-check before a module
 * change and Check again alike, so repeated clicks cannot ask GitHub more often.
 */
const contentsProbeIntervalMs = 60_000;
let lastContentsProbe: { ciphertext: string; at: number } | undefined;
/**
 * When the contents re-probe may next ask GitHub about the saved token (a past time when it may now), or null when it
 * would not ask at all: no pasted token saved without Contents or pending the switch. One D1 read.
 */
export async function contentsRecheckAvailableAt(env: CredentialEnv): Promise<number | null> {
  try {
    const database = env.DB; if (!database || !integrationKeyUsable(env.INTEGRATION_KEY)) return null;
    const pasted = (await readRows(database)).get("github");
    const contents = pasted?.ciphertext ? (await open(pasted, env.INTEGRATION_KEY))?.contents : undefined;
    if (contents !== "refused" && contents !== "switch") return null;
    return lastContentsProbe?.ciphertext === pasted!.ciphertext ? lastContentsProbe.at + contentsProbeIntervalMs : 0;
  } catch { return null; }
}
/**
 * A pasted token that was saved without access to the repository's contents: asks GitHub again, because the owner can
 * add Contents to it without pasting. When GitHub no longer refuses and the transition guard allows it (no
 * upgrade-web.yml in the repository), records that, so the token serves module changes too, and audits it in the same
 * batch (actorId: the Admin whose request asked, if any; never the token or its ciphertext). At most three GitHub
 * reads, at most once a minute per isolate. Returns whether the state changed; never throws.
 *
 * force skips the once-a-minute limit: only for GitHub's own word that the switch is merged (repository_files_current).
 *
 * A pasted token pending the switch: one contents read (switchMerged). Once the switch pull request is merged, the
 * marker is dropped the same way, so the token serves module changes too. That is the end of the switch.
 */
export async function refreshContentsAccess(env: CredentialEnv, { actorId, force = false }: { actorId?: string; force?: boolean } = {}): Promise<boolean> {
  try {
    const database = env.DB; if (!database || !integrationKeyUsable(env.INTEGRATION_KEY)) return false;
    const pasted = (await readRows(database)).get("github");
    const opened = await open(pasted, env.INTEGRATION_KEY);
    if (!pasted?.ciphertext || !opened || (opened.contents !== "refused" && opened.contents !== "switch")) return false;
    if (!force && lastContentsProbe?.ciphertext === pasted.ciphertext && Date.now() - lastContentsProbe.at < contentsProbeIntervalMs) return false;
    lastContentsProbe = { ciphertext: pasted.ciphertext, at: Date.now() };
    const repo = repository(env);
    if (opened.contents === "switch") { if (!await switchMerged(repo, opened.token)) return false; }
    else {
      // The same read as at save: the repository root on the default branch, which only a token with Contents reads; 403
      // and 404 alike are a token without it (ledger N49: GitHub may answer either).
      const probe = await ask(opened.token, `/repos/${repo}/contents`);
      if (probe.status !== 200) return false;
      await requireNoEarlierWorkflow(env, opened.token);
    }
    const sealed = await encryptIntegration({ token: opened.token }, env.INTEGRATION_KEY);
    // updated_at stays, so the table's trigger does not audit this as an Admin's save; the old ciphertext must still be
    // the one read. The record of the re-seal is written only if the re-seal was: it is keyed on the new ciphertext,
    // which is unique (a fresh IV), and is in the same batch, so neither can land without the other.
    const now = new Date().toISOString();
    const statements = [
      database.prepare(`UPDATE installation_github_credentials SET ciphertext = ?, iv = ? WHERE installation_id = 'primary' AND purpose = 'github' AND ciphertext = ? AND NOT EXISTS (${paused}) RETURNING purpose`).bind(sealed.ciphertext, sealed.iv, pasted.ciphertext),
      database.prepare(`INSERT INTO audit_log (id, installation_id, actor_user_id, action, target_type, target_id, metadata_json, created_at) SELECT ?, 'primary', (SELECT id FROM users WHERE id = ?), 'web_update.credential_contents_recorded', 'github_credential', 'github', ${opened.contents === "switch" ? "json_object('contents', 'readable', 'switch', 'merged')" : "json_object('contents', 'readable')"}, ? WHERE EXISTS (SELECT 1 FROM installations WHERE id = 'primary') AND EXISTS (SELECT 1 FROM installation_github_credentials WHERE installation_id = 'primary' AND purpose = 'github' AND ciphertext = ?)`).bind(`github-credential:${crypto.randomUUID()}`, actorId ?? null, now, sealed.ciphertext),
    ];
    const changed = database.batch ? (await database.batch(statements))[0] as Result | undefined : await (async () => { const result = await statements[0]!.all(); await statements[1]!.run(); return result; })();
    invalidateGitHubCredentials(database);
    if (!changed?.results?.length) return false;
    observeContentsAccess(opened.token, true);
    return true;
  } catch { return false; }
}
/** Test hook: forget when the contents re-probe last ran. */
export function resetContentsProbe(): void { lastContentsProbe = undefined; }
