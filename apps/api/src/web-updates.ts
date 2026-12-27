/**
 * Only fixed server configuration reaches GitHub. The token comes from github-credential-store.ts, which hands this module
 * the pasted token, or the earlier Worker secrets, as env.WEB_UPDATE_TOKEN; update requests in D1 never contain it.
 */
import { completeOfficialRelease, compareReleaseVersions, parseReleaseVersion, type UpdateChannel } from "../../../packages/shared/src/release-policy.mjs";
import { readUpdateChannel } from "./update-channel.ts";
import { resolveOfficialRelease } from "./release-discovery.ts";
import { contentsAccess, credentialExpiry, credentialStatus, credentialUsable, observeCredentialResponse, type CredentialStatus } from "./github-credential.ts";
import { contentsWithEarlierWorkflowCode, type CredentialOrigin } from "./github-credential-store.ts";
import { latestRefreshRun, proposeRepositoryFiles, repositoryFilesStatus, unknownRefreshRun, unknownRepositoryFiles, type GitHubCall, type RefreshRun, type RepositoryFiles, type RepositoryFilesProposal } from "./repository-files.ts";
type Result<T = unknown> = { results?: T[]; meta?: { changes?: number } };
interface Statement { bind(...values: unknown[]): Statement; first<T = unknown>(): Promise<T | null>; all<T = unknown>(): Promise<Result<T>>; run(): Promise<Result>; }
interface Database { prepare(sql: string): Statement; batch?(statements: Statement[]): Promise<unknown[]>; }
export interface WebUpdateEnv {
  DB?: Database; ALLOWED_ORIGIN: string; RELEASE_VERSION?: string;
  UPDATE_REPOSITORY?: string; UPDATE_WORKFLOW_URL?: string; WEB_UPDATE_TOKEN?: string;
  /** This installation's slug, set by every deployment of this release. Sent with a dispatch to the launcher. */
  INSTALLATION_SLUG?: string;
  /** Absent when the token has no expiry. Written by provisioning from GitHub's token expiration header. */
  WEB_UPDATE_TOKEN_EXPIRES_AT?: string;
  MODULE_SELECTION_TOKEN?: string; MODULE_SELECTION_TOKEN_EXPIRES_AT?: string;
  /** Where the token above came from; set by withGitHubCredentials. */
  githubCredential?: CredentialOrigin;
}
export class WebUpdateError extends Error {
  readonly status: number; readonly code: string;
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
}
export type UpdateRow = {
  id: string; release_tag: string; release_sha: string; release_notes: string; previous_version: string;
  state: string; stage: string; created_at: string; expires_at: string; updated_at: string;
  backup_exported_at?: string; started_at?: string; last_poll_at?: string; run_id?: string;
  executor_run_id?: string; maintenance: number; error_code?: string; recovery_json?: string; update_channel?: UpdateChannel;
  mode?: WebUpdateMode; module_selection_sha?: string | null; official_pins_json?: string | null;
};
/**
 * A plugin release a prepared update installs, for a plugin that follows its own releases (an official plugin, or a
 * selection entry with "follow": "stable"): the newest stable release the target LancerLogin can run. An empty tag
 * keeps the installed commit when no release could be resolved; the controller finds its release. They are recorded
 * in official_pins_json, which is named for the official plugins it first held.
 */
export type ReleasePin = { id: string; source: string; commit: string; tag: string };
/** The most pins a request records; the controller (scripts/official-module-releases.mjs) refuses a longer list. */
export const maximumReleasePins = 40;
/** release: install a newer official release. modules: redeploy the installed release with the changed plugin selection. */
export type WebUpdateMode = "release" | "modules";
/** Recorded selection blob for an installation without lancerlogin.modules.json. */
export const absentSelectionSha = "0".repeat(40);
export type PrepareOptions = {
  mode?: WebUpdateMode;
  /** Current git blob SHA of lancerlogin.modules.json (absentSelectionSha when missing), or undefined without a selection credential. */
  selectionSha?: () => Promise<string | undefined>;
  /** Refuses preparation when the build would drop a module the installation still uses. */
  guard?: () => Promise<void>;
  /**
   * The releases this update installs for plugins that follow their own releases, resolved against the target
   * LancerLogin version. `changed` says whether any differs from what is installed. Never blocks an update: a failed
   * lookup records none.
   */
  releasePins?: (targetVersion: string) => Promise<{ pins: ReleasePin[]; changed: boolean; deferred?: string[] }>;
};
export const WEB_UPDATE_WORKFLOW = "upgrade-web.yml";
/**
 * The launcher: one workflow file that never changes and runs the release's own scripts. The Worker dispatches it when
 * it is active in the private repository, and otherwise the earlier upgrade-web.yml, exactly as before.
 */
export const WEB_UPDATE_LAUNCHER = "lancerlogin.yml";
export type DispatchTarget = "launcher" | "legacy";
export function fixedWorkflowPath(path: unknown): boolean { return [WEB_UPDATE_WORKFLOW, WEB_UPDATE_LAUNCHER].some((file) => path === `.github/workflows/${file}` || path === `.github/workflows/${file}@main`); }
/**
 * The slug the launcher needs to find this installation's Worker and database: the INSTALLATION_SLUG variable, or for a
 * Worker deployed before it existed, the slug in the default dashboard address. Undefined when neither gives one (a
 * custom dashboard domain on such a Worker); the earlier workflow is used then.
 */
export function installationSlug(env: WebUpdateEnv): string | undefined {
  const slug = env.INSTALLATION_SLUG ?? /^https:\/\/([a-z][a-z0-9-]{2,40})-dashboard\.pages\.dev$/.exec(env.ALLOWED_ORIGIN ?? "")?.[1];
  return slug && /^[a-z][a-z0-9-]{2,40}$/.test(slug) ? slug : undefined;
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const terminal = new Set(["succeeded", "failed", "expired"]);
/** Stages the update controller records before any migration or deployment (scripts/run-web-upgrade.mjs unchangedStages). */
export const unchangedStages: readonly string[] = ["preflight", "building", "maintenance"];
export const updateCredentialMinimumValidityMs = 24 * 60 * 60_000;
function fail(status: number, code: string, message: string): never { throw new WebUpdateError(status, code, message); }
function db(env: WebUpdateEnv): Database { return env.DB ?? fail(503, "not_configured", "D1 is not linked."); }
function repository(env: WebUpdateEnv): string {
  if (!env.UPDATE_REPOSITORY || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(env.UPDATE_REPOSITORY) || env.UPDATE_REPOSITORY.toLowerCase() === "isriah/lancerlogin") fail(503, "not_configured", "The private web update workflow is not configured.");
  return env.UPDATE_REPOSITORY;
}
/** The dispatch credential is optional. Without an expiry it never expires; with one, preparation needs a safety margin. */
function credential(env: WebUpdateEnv, minimumValidityMs = 0): string {
  if (!env.WEB_UPDATE_TOKEN) fail(503, "credential_required", "Dashboard updates are not set up. Paste a GitHub token under Settings > Updates > Setup.");
  const expiry = credentialExpiry("dispatch", env.WEB_UPDATE_TOKEN, env.WEB_UPDATE_TOKEN_EXPIRES_AT);
  if (expiry !== null) {
    if (!Number.isFinite(expiry) || expiry <= Date.now()) fail(503, "credential_expired", "The GitHub token has expired. Paste a new one under Settings > Updates > Setup.");
    if (expiry - Date.now() < minimumValidityMs) fail(503, "credential_expiring", "The GitHub token expires too soon to start a safe update. Paste a new one under Settings > Updates > Setup first.");
  }
  return env.WEB_UPDATE_TOKEN;
}
/** probe: a read-only check that inspects a 404 itself instead of treating it as a credential failure. */
type GitHubRequestKind = "public" | "private" | "dispatch" | "probe";
async function github(path: string, env?: WebUpdateEnv, init: RequestInit = {}, kind: GitHubRequestKind = "public"): Promise<Response> {
  const headers = new Headers({ accept: "application/vnd.github+json", "user-agent": "LancerLogin", "x-github-api-version": "2026-03-10", "content-type": "application/json" });
  const token = env ? credential(env) : undefined;
  if (token) headers.set("authorization", `Bearer ${token}`);
  let result: Response;
  // Workers supports manual/follow only. Inspect manual responses to keep credentials on the fixed host.
  try { result = await fetch(`https://api.github.com${path}`, { ...init, headers, redirect: "manual", signal: AbortSignal.timeout(4_000) }); }
  catch { return fail(503, "provider_unavailable", "GitHub is unavailable. The update request has been retained."); }
  if (token) observeCredentialResponse("dispatch", token, result);
  if (result.status >= 300 && result.status < 400) fail(503, "provider_unavailable", "GitHub returned an unexpected redirect. The request was not forwarded.");
  if (result.status === 401) fail(503, "dispatch_credential_rejected", "GitHub rejected the GitHub token. Paste a new one under Settings > Updates > Setup.");
  if (result.status === 404 && kind !== "public" && kind !== "probe") fail(503, "credential_required", "The deployment credential cannot access the fixed private workflow.");
  if (result.status === 429 || result.status === 403 && (result.headers.get("x-ratelimit-remaining") === "0" || result.headers.has("retry-after"))) fail(429, "cooldown", "GitHub requires a cooldown. Try again later.");
  if (result.status === 403) fail(503, "credential_permission", "The deployment credential is missing a required repository permission.");
  if (result.status === 422 && kind === "dispatch") fail(503, "workflow_invalid", "GitHub rejected the fixed update workflow dispatch. The workflow or its main branch must be repaired before retrying.");
  return result;
}
/**
 * Read-only: whether the launcher is active on the repository and this Worker knows the slug to send it. Only a 404
 * means the repository has no launcher. Any other failure is GitHub not answering, and is never read as "no launcher":
 * that would send a launcher-only repository's update to a workflow it does not have.
 */
async function launcherActive(env: WebUpdateEnv, repo: string): Promise<boolean> {
  if (!installationSlug(env)) return false;
  const response = await github(`/repos/${repo}/actions/workflows/${WEB_UPDATE_LAUNCHER}`, env, {}, "probe");
  if (response.status === 404) return false;
  if (!response.ok) fail(503, "provider_unavailable", "GitHub did not answer the update workflow check. The update request has been retained.");
  const info = await response.json().catch(() => undefined) as { state?: string; path?: string } | undefined;
  if (typeof info?.state !== "string") fail(503, "provider_unavailable", "GitHub did not answer the update workflow check. The update request has been retained.");
  return info!.state === "active" && info!.path === `.github/workflows/${WEB_UPDATE_LAUNCHER}`;
}
export const officialWebRelease = completeOfficialRelease;
export function newerRelease(tag: string, current: string): boolean {
  return compareReleaseVersions(tag, current) === 1;
}
export async function latestUpdate(env: WebUpdateEnv): Promise<UpdateRow | null> {
  return db(env).prepare("SELECT * FROM web_update_requests WHERE installation_id = 'primary' ORDER BY created_at DESC, rowid DESC LIMIT 1").first<UpdateRow>();
}
async function requestRow(env: WebUpdateEnv, id: unknown): Promise<UpdateRow> {
  if (typeof id !== "string" || !uuid.test(id)) fail(400, "invalid_request", "Choose the prepared update request.");
  return await db(env).prepare("SELECT * FROM web_update_requests WHERE installation_id = 'primary' AND id = ?").bind(id).first<UpdateRow>() ?? fail(404, "request_missing", "The update request is unavailable.");
}
/** The plugin releases a request recorded; an unreadable value reads as none. */
export function releasePinsOf(row: Pick<UpdateRow, "official_pins_json">): ReleasePin[] {
  try {
    const value = row.official_pins_json ? JSON.parse(row.official_pins_json) as unknown : [];
    return Array.isArray(value) ? value.filter((pin): pin is ReleasePin => Boolean(pin) && typeof pin === "object" && ["id", "source", "commit", "tag"].every((key) => typeof (pin as Record<string, unknown>)[key] === "string")) : [];
  } catch { return []; }
}
/**
 * The page of the workflow that runs this installation's updates. Which of the two it is comes from what GitHub last
 * answered in this isolate (the launcher when it is active). Before any answer, a Worker the launcher deployed links the
 * launcher. Otherwise the earlier workflow is not known to exist (the transition pull request deletes it without a new
 * deployment), so the link is the repository's Actions page, which lists whichever workflows it has. Only the two fixed
 * file names are ever used.
 */
export function updateWorkflowUrl(repo: string, env: Pick<WebUpdateEnv, "UPDATE_WORKFLOW_URL">): string {
  const known = controllerCache?.repo === repo && controllerCache.workflow !== "unknown" && controllerCache.workflow !== "none" ? controllerCache.workflow : undefined;
  const workflow = known ?? deployedWorkflow(env);
  return workflow === "unknown" ? `https://github.com/${repo}/actions` : `https://github.com/${repo}/actions/workflows/${workflow === "launcher" ? WEB_UPDATE_LAUNCHER : WEB_UPDATE_WORKFLOW}`;
}
/**
 * What the deployment says about the repository's workflows: the launcher sets UPDATE_WORKFLOW_URL to its own page, so
 * the launcher exists. A Worker deployed by an earlier workflow says nothing lasting: that workflow may since have been
 * replaced by the launcher without a new deployment.
 */
function deployedWorkflow(env: Pick<WebUpdateEnv, "UPDATE_WORKFLOW_URL">): "launcher" | "unknown" {
  return env.UPDATE_WORKFLOW_URL?.endsWith(`/actions/workflows/${WEB_UPDATE_LAUNCHER}`) ? "launcher" : "unknown";
}
export function updateView(row: UpdateRow | null, env: WebUpdateEnv) {
  const request = row ? { requestId: row.id, mode: row.mode ?? "release", targetTag: row.release_tag, targetCommit: row.release_sha, releaseNotes: row.release_notes, channel: row.update_channel ?? "stable",
    releaseUrl: `https://github.com/isriah/LancerLogin/releases/tag/${row.release_tag}`, previousVersion: row.previous_version,
    state: row.state, stage: row.stage, createdAt: row.created_at, expiresAt: row.expires_at, updatedAt: row.updated_at,
    backupExported: Boolean(row.backup_exported_at), maintenance: Boolean(row.maintenance), errorCode: row.error_code ?? null,
    runUrl: row.run_id ? `https://github.com/${repository(env)}/actions/runs/${row.run_id}` : null,
    // The module releases this update installs, for the card to name: official modules and followed ones alike.
    moduleReleases: releasePinsOf(row).filter((pin) => pin.tag).map(({ id, tag }) => ({ id, tag })),
    reloadReady: row.state === "succeeded" } : null;
  return {
    releaseVersion: env.RELEASE_VERSION ?? "development",
    workflowUrl: env.UPDATE_REPOSITORY ? updateWorkflowUrl(repository(env), env) : env.UPDATE_WORKFLOW_URL,
    request,
    activeRequest: request && !terminal.has(row!.state) ? request : null,
    latestCompletedRequest: request && terminal.has(row!.state) ? request : null,
  };
}
export const moduleUpdateNotes = "Apply the plugin selection committed in the private deployment repository. The installed LancerLogin release is redeployed unchanged.";
export async function prepareWebUpdate(env: WebUpdateEnv, actorId?: string, options: PrepareOptions = {}) {
  const mode = options.mode ?? "release";
  const repo = repository(env); credential(env, updateCredentialMinimumValidityMs); const now = new Date().toISOString();
  await db(env).prepare("UPDATE web_update_requests SET state = 'expired', updated_at = ? WHERE installation_id = 'primary' AND state = 'prepared' AND expires_at <= ?").bind(now, now).run();
  const prior = await latestUpdate(env);
  if (prior && !terminal.has(prior.state)) return updateView(prior, env);
  if (prior?.started_at && Date.now() - Date.parse(prior.started_at) < 120_000) fail(429, "cooldown", "Wait two minutes before preparing another update.");
  // A prepared request is reused without asking GitHub again. Once cancelled it is not, so it holds the same preparation
  // until two minutes after it was prepared: cancel and prepare cannot ask GitHub for the same thing more often than that.
  if (prior?.error_code === cancelledCode && Date.now() - Date.parse(prior.created_at) < 120_000 && await samePreparation(env, prior, mode)) fail(429, "cooldown", "Wait two minutes after preparing an update before preparing it again.");
  await options.guard?.();
  const metadata = await github(`/repos/${repo}`, env, {}, "private");
  if (!metadata.ok || (await metadata.json() as { private?: boolean }).private !== true) fail(503, "not_private", "Web updates require the configured private deployment repository.");
  // Read as a probe, so a repository that has only the launcher is not mistaken for a credential without access.
  const workflow = await github(`/repos/${repo}/actions/workflows/${WEB_UPDATE_WORKFLOW}`, env, {}, "probe");
  // A missing workflow (404) is an answer; any other failure is GitHub not answering, not a missing or inaccessible workflow.
  if (!workflow.ok && workflow.status !== 404) fail(503, "provider_unavailable", "GitHub did not answer the update workflow check. Nothing was prepared; try again.");
  const info = workflow.ok ? await workflow.json() as { state?: string; path?: string; name?: string } : undefined;
  // The earlier workflow is checked first, as before. Without it, or when it is too old for a beta, the launcher decides.
  const legacy = info?.state === "active" && info.path === `.github/workflows/${WEB_UPDATE_WORKFLOW}`;
  let launcher: boolean | undefined;
  const hasLauncher = async () => launcher ??= await launcherActive(env, repo);
  if (!legacy && !await hasLauncher()) {
    if (workflow.status === 404) fail(503, "credential_required", "The deployment credential cannot access the fixed private workflow.");
    fail(503, "workflow_required", "Install the reviewed private web upgrade workflow before updating.");
  }
  const setting = await readUpdateChannel(env);
  let target: { tag: string; notes: string; prerelease: boolean };
  if (mode === "modules") {
    // The installed official release is redeployed; only the plugin selection changes.
    const installed = env.RELEASE_VERSION ?? "";
    if (!parseReleaseVersion(installed)) fail(503, "release_unavailable", "Module changes need an installed official release.");
    target = { tag: `v${installed}`, notes: moduleUpdateNotes, prerelease: parseReleaseVersion(installed)?.beta !== undefined };
  } else {
    const release = await resolveOfficialRelease(setting.channel, (path) => github(path, env));
    if (!release) fail(503, "release_unavailable", "A complete official release on this track is unavailable.");
    target = release!;
  }
  if (target.prerelease && info?.name !== "Upgrade LancerLogin web (update channels v2)" && !await hasLauncher()) fail(503, "controller_upgrade_required", "The maintainer must install the reviewed update-channel controller in the private deployment repository before this beta can be prepared.");
  if (mode === "release" && !newerRelease(target.tag, env.RELEASE_VERSION ?? "")) fail(409, "already_current", "No newer release is available on this track. Switching tracks never downgrades an installation.");
  const commitResponse = await github(`/repos/isriah/LancerLogin/commits/${target.tag}`, env);
  const commit = commitResponse.ok ? await commitResponse.json() as { sha?: string } : undefined;
  if (!commit?.sha || !/^[0-9a-f]{40}$/.test(commit.sha)) fail(503, "release_unavailable", "The official release commit could not be pinned.");
  // Pin the plugin selection this request deploys, so a later selection change cannot reach an already prepared update.
  const selectionSha = await options.selectionSha?.();
  if (selectionSha !== undefined && !/^[0-9a-f]{40}$/.test(selectionSha)) fail(503, "selection_unavailable", "The plugin selection could not be read.");
  const followed = await options.releasePins?.(target.tag.slice(1)).catch(() => undefined);
  // A newer release of a plugin that follows its releases needs no change to the private repository, so no selection credential either.
  if (mode === "modules" && selectionSha === undefined && !followed?.changed) fail(503, "selection_credential_required", "Module changes need a GitHub token with Contents: Read and write. Paste one under Settings > Updates > Setup.");
  const officialPins = followed?.pins.length ? JSON.stringify(followed.pins.slice(0, maximumReleasePins)) : null;
  const id = crypto.randomUUID(); const expires = new Date(Date.now() + 30 * 60_000).toISOString();
  // INSERT OR IGNORE respects the partial unique index under simultaneous Admin requests.
  await db(env).prepare("INSERT OR IGNORE INTO web_update_requests (id, installation_id, release_tag, release_sha, release_notes, previous_version, prepared_by, state, created_at, expires_at, updated_at, update_channel, mode, module_selection_sha, official_pins_json) SELECT ?, 'primary', ?, ?, ?, ?, ?, 'prepared', ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM installation_update_settings WHERE installation_id = 'primary' AND update_channel = ? AND update_channel_revision = ?)")
    .bind(id, target.tag, commit!.sha, target.notes, env.RELEASE_VERSION, actorId ?? null, now, expires, now, setting.channel, mode, selectionSha ?? null, officialPins, setting.channel, setting.revision).run();
  const prepared = await latestUpdate(env);
  if (!prepared || terminal.has(prepared.state)) fail(409, "channel_changed", "The update track changed during release preparation. Prepare again.");
  // Modules that follow their releases but were not looked up for this request (the lookup budget, or a release list
  // too long to read here): they keep the release they run. Said once, in the answer to the preparation that skipped them.
  const deferred = prepared!.id === id ? (followed?.deferred ?? []).slice(0, maximumReleasePins).map((moduleId) => ({ id: moduleId })) : [];
  return { ...updateView(prepared, env), ...(deferred.length ? { deferredModules: deferred } : {}) };
}
/**
 * Whether a preparation now asks for what a cancelled request did, as far as D1 can tell without GitHub: the same mode,
 * the same update track, and no module selection commit or track change recorded since it was prepared. Each of those
 * expires a prepared request, so after one the next preparation is new, not a repeat. Only the newest 200 audit records
 * are read, which bounds the cost; a change older than those (more than 200 records in two minutes) is not seen and the
 * preparation waits out the two minutes instead. A newer release published meanwhile is also not seen: only GitHub knows it.
 */
async function samePreparation(env: WebUpdateEnv, row: UpdateRow, mode: WebUpdateMode): Promise<boolean> {
  if ((row.mode ?? "release") !== mode) return false;
  const found = await db(env).prepare("SELECT (SELECT update_channel FROM installation_update_settings WHERE installation_id = 'primary') AS channel, EXISTS (SELECT 1 FROM (SELECT installation_id, action, created_at FROM audit_log ORDER BY rowid DESC LIMIT 200) WHERE installation_id = 'primary' AND action IN ('module_selection.changed', 'update_channel.changed') AND created_at >= ?) AS changed")
    .bind(row.created_at).first<{ channel: string; changed: number }>();
  return found?.channel === (row.update_channel ?? "stable") && !found.changed;
}
/** Active requests that are past preparation: plugin selection changes are refused until they finish. */
export async function startedUpdate(env: WebUpdateEnv): Promise<UpdateRow | null> {
  return db(env).prepare("SELECT * FROM web_update_requests WHERE installation_id = 'primary' AND state NOT IN ('prepared','succeeded','failed','expired') LIMIT 1").first<UpdateRow>();
}
/** Refuses unless the request is prepared and can still take its backup. A backup downloaded in parts checks before it starts. */
export async function requirePreparedUpdate(env: WebUpdateEnv, id: string): Promise<void> {
  const row = await requestRow(env, id);
  if (row.state !== "prepared" || Date.parse(row.expires_at) <= Date.now()) fail(409, "request_expired", "Prepare a fresh update before downloading its backup.");
}
export async function recordUpdateBackup(env: WebUpdateEnv, id: string): Promise<void> {
  await requirePreparedUpdate(env, id);
  await db(env).prepare("UPDATE web_update_requests SET backup_exported_at = ?, updated_at = ? WHERE installation_id = 'primary' AND id = ? AND state = 'prepared'")
    .bind(new Date().toISOString(), new Date().toISOString(), id).run();
}
/**
 * The workflow a start dispatches and its inputs. The launcher takes the release tag and this installation's slug, never
 * a commit or a database: it confirms the tag in isriah/LancerLogin itself and finds the Worker and database from the
 * slug. The earlier workflow takes the pinned commit and reads its resources from environment variables, as before.
 */
export async function dispatchRequest(env: WebUpdateEnv, repo: string, row: Pick<UpdateRow, "id" | "release_tag" | "release_sha">): Promise<{ target: DispatchTarget; workflow: string; inputs: Record<string, string> }> {
  if (await launcherActive(env, repo)) return { target: "launcher", workflow: WEB_UPDATE_LAUNCHER, inputs: { operation: "update", release: row.release_tag, installation_slug: installationSlug(env)!, request_id: row.id } };
  return { target: "legacy", workflow: WEB_UPDATE_WORKFLOW, inputs: { request_id: row.id, release_tag: row.release_tag, release_sha: row.release_sha } };
}
export async function startWebUpdate(env: WebUpdateEnv, input: Record<string, unknown>, actorId?: string) {
  if (Object.keys(input).some((key) => !["requestId", "backupSaved"].includes(key))) fail(400, "invalid_request", "Only the prepared request and saved-backup confirmation are accepted.");
  const row = await requestRow(env, input.requestId);
  if (row.state !== "prepared") return updateView(row, env); // Never redispatch, even after failure or lost response.
  if (Date.parse(row.expires_at) <= Date.now()) fail(409, "request_expired", "The prepared update expired. Prepare it again.");
  if (input.backupSaved !== true || !row.backup_exported_at) fail(409, "backup_required", "Download this update's entire-installation backup and confirm it was saved.");
  credential(env, updateCredentialMinimumValidityMs); const repo = repository(env);
  // Decided before the one-way dispatch claim, so a failed read leaves the request prepared.
  const dispatch = await dispatchRequest(env, repo, row);
  const now = new Date().toISOString();
  // RETURNING identifies the atomic winner; D1 meta.changes also counts the started audit trigger.
  const claim = await db(env).prepare("UPDATE web_update_requests SET state = 'dispatching', stage = 'dispatching', started_at = ?, started_by = ?, updated_at = ? WHERE installation_id = 'primary' AND id = ? AND state = 'prepared' AND update_channel = (SELECT update_channel FROM installation_update_settings WHERE installation_id = 'primary') RETURNING id").bind(now, actorId ?? null, now, row.id).first<{ id: string }>();
  if (claim?.id !== row.id) return updateView(await requestRow(env, row.id), env);
  try {
    const response = await github(`/repos/${repo}/actions/workflows/${dispatch.workflow}/dispatches`, env, { method: "POST", body: JSON.stringify({ ref: "main", inputs: dispatch.inputs }) }, "dispatch");
    const data = response.status === 200 ? await response.json() as { workflow_run_id?: number } : undefined;
    if (data?.workflow_run_id && Number.isSafeInteger(data.workflow_run_id) && data.workflow_run_id > 0) {
      await db(env).prepare("UPDATE web_update_requests SET run_id = ?, state = CASE WHEN state = 'dispatching' THEN 'queued' ELSE state END, updated_at = ? WHERE installation_id = 'primary' AND id = ? AND run_id IS NULL").bind(String(data.workflow_run_id), now, row.id).run();
    } else {
      await db(env).prepare("UPDATE web_update_requests SET error_code = 'dispatch_ambiguous', updated_at = ? WHERE installation_id = 'primary' AND id = ? AND state = 'dispatching'").bind(now, row.id).run();
    }
  } catch (error) {
    // Timeouts, rejection and crashes all retain the one-way dispatch claim. Reconcile only.
    const definiteRejection = error instanceof WebUpdateError && ["credential_required", "credential_expired", "credential_expiring", "credential_permission", "dispatch_credential_rejected", "workflow_invalid", "cooldown"].includes(error.code);
    const code = definiteRejection ? (error as WebUpdateError).code : "dispatch_ambiguous";
    await db(env).prepare("UPDATE web_update_requests SET state = ?, error_code = ?, updated_at = ? WHERE installation_id = 'primary' AND id = ? AND state = 'dispatching'").bind(definiteRejection ? "failed" : "dispatching", code, now, row.id).run();
  }
  return updateView(await requestRow(env, row.id), env);
}
/** The error_code of a prepared request an Admin cancelled; its state is expired, like any other withdrawn preparation. */
export const cancelledCode = "cancelled";
/**
 * Cancel on the update card: withdraws a prepared request so the next press prepares afresh. Only a request still in
 * state 'prepared' can change, in the same single conditional UPDATE that startWebUpdate's claim uses in reverse: start
 * moves 'prepared' to 'dispatching' before it sends anything to GitHub, so whichever statement D1 runs first wins, and a
 * cancel that loses the race to a start changes nothing. The audit record is written in the same batch, only while the
 * request is still prepared, with a fixed id so it can never be written twice. Cancelling nothing (an unknown, started or
 * finished request) is not an error: it answers with cancelled: false and the current status. A cancel answers from the
 * row it changed, so nothing read after it can turn a committed cancel into a failure. Makes no GitHub request.
 */
export async function cancelWebUpdate(env: WebUpdateEnv, input: Record<string, unknown>, actorId?: string) {
  if (Object.keys(input).some((key) => key !== "requestId")) fail(400, "invalid_request", "Only the prepared request is accepted.");
  if (typeof input.requestId !== "string" || !uuid.test(input.requestId)) fail(400, "invalid_request", "Choose the prepared update request.");
  const id = input.requestId as string; const now = new Date().toISOString(); const database = db(env);
  const statements = [
    database.prepare("INSERT OR IGNORE INTO audit_log (id, installation_id, actor_user_id, action, target_type, target_id, metadata_json, created_at) SELECT 'web-update-cancelled:' || id, 'primary', ?, 'web_update.cancelled', 'web_update', id, json_object('release', release_tag, 'mode', mode), ? FROM web_update_requests WHERE installation_id = 'primary' AND id = ? AND state = 'prepared'").bind(actorId ?? null, now, id),
    database.prepare(`UPDATE web_update_requests SET state = 'expired', error_code = '${cancelledCode}', updated_at = ? WHERE installation_id = 'primary' AND id = ? AND state = 'prepared' RETURNING *`).bind(now, id),
  ];
  // One batch is one transaction in D1. Without batch support (never in a Worker) the record is written first.
  const results: Array<Result<UpdateRow>> = database.batch ? await database.batch(statements) as Array<Result<UpdateRow>> : [await statements[0]!.run() as Result<UpdateRow>, await statements[1]!.all<UpdateRow>()];
  const withdrawn = results[1]?.results?.[0];
  if (withdrawn?.id === id) return { ...updateView(withdrawn, env), cancelled: true };
  return { ...updateView(await latestUpdate(env), env), cancelled: false };
}
/** Any row means an update has suspended writes. */
export const maintenanceSql = "SELECT id FROM web_update_requests WHERE installation_id = 'primary' AND maintenance = 1 LIMIT 1";
export async function webUpdateMaintenance(env: WebUpdateEnv): Promise<boolean> {
  if (!env.DB) return false;
  return Boolean(await db(env).prepare(maintenanceSql).first());
}
/** The webUpdateMaintenance read as a statement, for a batch; any row means maintenance is on. */
export function webUpdateMaintenanceStatement<S>(database: { prepare(sql: string): S }): S { return database.prepare(maintenanceSql); }
/** The controller workflow name that supports update channels; earlier controllers cannot install betas. */
export const updateChannelControllerName = "Upgrade LancerLogin web (update channels v2)";
/** current: supports update channels. upgrade_required: an earlier controller. missing: absent or inactive. unknown: not checked. */
export type ControllerState = "current" | "upgrade_required" | "missing" | "unknown";
/**
 * The workflow that runs this installation's updates. launcher: lancerlogin.yml is active, and the Worker dispatches it.
 * legacy: only the earlier upgrade-web.yml is active. none: neither is. unknown: not checked.
 */
export type UpdateWorkflow = "launcher" | "legacy" | "none" | "unknown";
/**
 * The one GitHub token on Settings > Updates > Setup. source says whether it was pasted (stored), is the earlier pair of
 * Worker secrets (legacy) or is absent. moduleChanges is contents_refused once GitHub has refused the token access to the
 * repository's contents: it starts updates, but module changes need Contents: Read and write.
 */
export type SetupCredential = CredentialStatus & CredentialOrigin & { moduleChanges: "ready" | "contents_refused" | "not_set_up" };
export type UpdateSetup = {
  repository: string | null; credential: SetupCredential;
  /** The token as each use sees it. With a pasted token both describe that token. */
  dispatchCredential: CredentialStatus; selectionCredential: CredentialStatus; controller: ControllerState;
  /** Before GitHub has answered: launcher for a Worker the launcher deployed, otherwise unknown. */
  workflow: UpdateWorkflow;
  /** Whether the repository's own workflow files match the installed release. */
  repositoryFiles: RepositoryFiles;
  /**
   * The latest Refresh web update credential run, with its failure code. Only for an installation that can still use
   * that workflow: absent on the launcher unless the earlier environment secrets are what the Worker runs on.
   */
  refreshRun?: RefreshRun;
  /**
   * false when this Worker cannot switch the repository to the LancerLogin workflow (it has no installation slug, so the
   * transition pull request is never proposed): Setup keeps the earlier card. Absent otherwise.
   */
  switchAvailable?: false;
};
const controllerTtlMs = 10 * 60_000; const controllerRetryMs = 60_000;
let controllerCache: { key: string; repo: string; until: number; state: ControllerState; workflow: UpdateWorkflow } | undefined;
let filesCache: { key: string; until: number; value: RepositoryFiles } | undefined;
let refreshRunCache: { key: string; until: number; value: RefreshRun } | undefined;
/** Check again may skip the caches at most once per isolate every 30 seconds, so repeated clicks or several tabs cannot hammer GitHub. */
const recheckIntervalMs = 30_000; let lastRecheck = 0;
/** Forget the cached controller, repository file and refresh run checks: a test hook, and once the switch is seen merged. */
export function resetControllerCache(): void { controllerCache = undefined; filesCache = undefined; refreshRunCache = undefined; lastRecheck = 0; }
const probe = (env: WebUpdateEnv): GitHubCall => (path, init) => github(path, env, init, "probe");
/**
 * The earlier workflows are retired only by a Worker that can dispatch the launcher, which needs its installation slug.
 * A Worker that cannot would be left with no workflow to start, so it keeps every file at the release's version instead.
 */
const repositoryFileOptions = (env: WebUpdateEnv) => ({ retire: Boolean(installationSlug(env)) });
/** Bounded to one comparison per isolate every ten minutes; a proposal clears it. */
async function repositoryFilesState(env: WebUpdateEnv, repo: string): Promise<RepositoryFiles> {
  // The switch marker is in the key: the first read after the switch is seen merged is fresh in every isolate.
  const key = `${repo}
${env.WEB_UPDATE_TOKEN}
${env.RELEASE_VERSION}
${env.githubCredential?.switchPending ?? ""}`;
  if (filesCache?.key === key && Date.now() < filesCache.until) return filesCache.value;
  const value = await repositoryFilesStatus(probe(env), repo, env.RELEASE_VERSION, repositoryFileOptions(env));
  filesCache = { key, until: Date.now() + (value.state === "unknown" ? controllerRetryMs : controllerTtlMs), value };
  return value;
}
/** Rechecked every 30 seconds while a run is in progress, otherwise every two minutes. */
async function refreshRunState(env: WebUpdateEnv, repo: string): Promise<RefreshRun> {
  const key = `${repo}
${env.WEB_UPDATE_TOKEN}`;
  if (refreshRunCache?.key === key && Date.now() < refreshRunCache.until) return refreshRunCache.value;
  const value = await latestRefreshRun(probe(env), repo);
  refreshRunCache = { key, until: Date.now() + (value.state === "running" || value.state === "unknown" ? 30_000 : 2 * 60_000), value };
  return value;
}
/**
 * Settings > Updates: proposes the installed release's workflow files in a pull request in the deployment repository.
 * The installer reviews and merges it on GitHub; nothing is merged here.
 *
 * The transition guard (github-credential-store.ts) and this pull request. Opening it needs Contents, Pull requests and
 * Workflows on the token, so with a pasted token and upgrade-web.yml in the repository it is exactly the combination the
 * guard keeps from changing the repository everywhere else. The guard exists so that a token that can change the
 * repository's files is not used to change them while upgrade-web.yml, which runs those files beside the Cloudflare
 * credential, is there. One pull request is the sanctioned exception: the launcher's transition, which deletes
 * upgrade-web.yml. It is Switch to the LancerLogin workflow on the Setup card for a token saved pending the switch (and
 * Update repository files under Diagnostics), it writes only to its own branch, and merging it is what ends the exposure.
 * Every other proposal made with a pasted token that would leave upgrade-web.yml in the repository is refused before
 * anything is written, so the exposure never outlasts that one pull request. Module commits keep the guard until the file
 * is gone. The earlier Worker secrets were never under the guard and are not here either.
 *
 * At most about 20 GitHub requests (Workers Free allows 50 subrequests): three folder listings each of the repository and
 * the release, the launcher's state, the open pull request, main's ref and commit, the three listings again at that
 * commit, the launcher's blob, tree, commit, branch (and a forced update if it exists), the pull request (and one read
 * when GitHub says it exists).
 */
export async function updateRepositoryFiles(env: WebUpdateEnv): Promise<RepositoryFilesProposal> {
  const repo = repository(env); credential(env);
  const guard = env.githubCredential?.source === "stored" ? ({ leavesEarlierWorkflow }: { leavesEarlierWorkflow: boolean }) => {
    if (leavesEarlierWorkflow) fail(409, contentsWithEarlierWorkflowCode, `${repo} still has the earlier update workflow, upgrade-web.yml, and this pull request would leave it there. That workflow runs the repository's own scripts in a job that receives the Cloudflare credential, so the pasted GitHub token is not used to change the repository's files while it exists. The only exception is the pull request that removes it. No change was made. Update the files on GitHub instead.`);
  } : undefined;
  try { return await proposeRepositoryFiles(probe(env), fail, repo, env.RELEASE_VERSION, repositoryFileOptions(env), guard); }
  finally { filesCache = undefined; }
}
function configuredRepository(env: WebUpdateEnv): string | null {
  try { return repository(env); } catch { return null; }
}
/** Read-only check of the fixed update workflows, bounded to two GitHub requests per isolate every ten minutes. */
async function controllerState(env: WebUpdateEnv, repo: string | null): Promise<{ state: ControllerState; workflow: UpdateWorkflow }> {
  if (!repo || !credentialUsable("dispatch", env.WEB_UPDATE_TOKEN, env.WEB_UPDATE_TOKEN_EXPIRES_AT)) return { state: "unknown", workflow: "unknown" };
  const key = `${repo}\n${env.WEB_UPDATE_TOKEN}\n${env.githubCredential?.switchPending ?? ""}`;
  if (controllerCache?.key === key && Date.now() < controllerCache.until) return { state: controllerCache.state, workflow: controllerCache.workflow };
  let state: ControllerState = "unknown"; let workflow: UpdateWorkflow = "unknown";
  try {
    // The launcher runs the release's own controller, so it is always current.
    if (await launcherActive(env, repo)) { state = "current"; workflow = "launcher"; }
    else {
      const response = await github(`/repos/${repo}/actions/workflows/${WEB_UPDATE_WORKFLOW}`, env, {}, "probe");
      if (response.status === 404) { state = "missing"; workflow = "none"; }
      else if (response.ok) {
        const info = await response.json().catch(() => undefined) as { state?: string; path?: string; name?: string } | undefined;
        state = info?.state !== "active" || info.path !== `.github/workflows/${WEB_UPDATE_WORKFLOW}` ? "missing" : info.name === updateChannelControllerName ? "current" : "upgrade_required";
        workflow = state === "missing" ? "none" : "legacy";
      }
    }
  } catch (error) { if (!(error instanceof WebUpdateError)) throw error; }
  controllerCache = { key, repo, until: Date.now() + (state === "unknown" ? controllerRetryMs : controllerTtlMs), state, workflow };
  return { state, workflow };
}
/** Setup readiness for Settings > Updates. Never fails: a missing or broken credential is reported, not thrown. */
export async function updateSetup(env: WebUpdateEnv): Promise<UpdateSetup> {
  const repo = configuredRepository(env);
  const usable = Boolean(repo) && credentialUsable("dispatch", env.WEB_UPDATE_TOKEN, env.WEB_UPDATE_TOKEN_EXPIRES_AT);
  const origin: CredentialOrigin = env.githubCredential ?? { source: env.WEB_UPDATE_TOKEN || env.MODULE_SELECTION_TOKEN ? "legacy" : "none", verifiedAt: null, removed: false, unreadable: false, selection: env.MODULE_SELECTION_TOKEN ? "legacy" : "none", savedWithoutContents: false };
  const controller = await controllerState(env, repo);
  // Before GitHub has answered (no usable token, or GitHub unavailable): the launcher when it deployed this Worker.
  const workflow = controller.workflow === "unknown" ? deployedWorkflow(env) : controller.workflow;
  // The refresh workflow only uploads the earlier environment secrets. On the launcher it is asked about only while those
  // secrets are what this Worker runs on; with a pasted token it has nothing to say, and a launcher-only repository lacks it.
  // Nor does it help a pasted token that can no longer be read: only pasting it again does.
  const refreshApplies = !origin.unreadable && (workflow !== "launcher" || origin.source === "legacy");
  const [repositoryFiles, refreshRun] = await Promise.all([
    usable ? repositoryFilesState(env, repo!) : unknownRepositoryFiles(env.RELEASE_VERSION),
    !refreshApplies ? undefined : usable ? refreshRunState(env, repo!) : unknownRefreshRun,
  ]);
  // Read after the GitHub checks, so a rejection GitHub just reported is reflected.
  const dispatchCredential = credentialStatus("dispatch", env.WEB_UPDATE_TOKEN, env.WEB_UPDATE_TOKEN_EXPIRES_AT);
  const selectionCredential = credentialStatus("selection", env.MODULE_SELECTION_TOKEN, env.MODULE_SELECTION_TOKEN_EXPIRES_AT);
  // What GitHub last answered in this isolate wins; before any answer, what it said when the pasted token was saved.
  const allowed = contentsAccess(env.MODULE_SELECTION_TOKEN) ?? !(origin.selection === "stored" && origin.savedWithoutContents);
  const moduleChanges = !env.MODULE_SELECTION_TOKEN ? "not_set_up" : allowed ? "ready" : "contents_refused";
  // The launcher with no earlier refresh run in the repository: the row would only say "Not run yet" about a workflow that is gone.
  const reportRefresh = refreshRun && !(workflow === "launcher" && refreshRun.state === "none");
  return {
    repository: repo,
    credential: { ...dispatchCredential, ...origin, moduleChanges },
    dispatchCredential, selectionCredential,
    controller: controller.state, workflow, repositoryFiles, ...(reportRefresh ? { refreshRun } : {}),
    ...(installationSlug(env) ? {} : { switchAvailable: false as const }),
  };
}
/** When Check again may next skip the caches in this isolate; 0 when it may now. */
export function setupRecheckAvailableAt(): number { return lastRecheck ? lastRecheck + recheckIntervalMs : 0; }
/**
 * Settings > Updates > Setup status > Check again: reads the controller, repository files and latest refresh run from
 * GitHub instead of the cache. Within the 30-second recheck interval it answers from the cache, which the last recheck refreshed.
 */
export async function recheckUpdateSetup(env: WebUpdateEnv): Promise<UpdateSetup> {
  if (Date.now() - lastRecheck >= recheckIntervalMs) { lastRecheck = Date.now(); controllerCache = undefined; filesCache = undefined; refreshRunCache = undefined; }
  return updateSetup(env);
}
export async function webUpdateStatus(env: WebUpdateEnv) {
  const view = await trackWebUpdate(env);
  return { ...view, setup: await updateSetup(env) };
}
async function trackWebUpdate(env: WebUpdateEnv) {
  let row = await latestUpdate(env);
  if (!row || row.state === "prepared" || terminal.has(row.state) || row.state === "recovery_required") return updateView(row, env);
  // Persisted CAS bounds provider polling across tabs and concurrent Worker instances.
  const now = new Date().toISOString(); const cutoff = new Date(Date.now() - 10_000).toISOString();
  const poll = await db(env).prepare("UPDATE web_update_requests SET last_poll_at = ? WHERE installation_id = 'primary' AND id = ? AND (last_poll_at IS NULL OR last_poll_at <= ?)").bind(now, row.id, cutoff).run();
  if (poll.meta?.changes !== 1) return updateView(row, env);
  const repo = repository(env);
  if (!row.run_id) {
    const runs: Array<{ id: number; display_title?: string; path?: string }> = [];
    for (let page = 1; page <= 5; page++) {
      // Every dispatched run of the repository: the request does not record which of the two workflows was started, and
      // the run-name and fixed workflow path below identify its run either way.
      const result = await github(`/repos/${repo}/actions/runs?event=workflow_dispatch&per_page=100&page=${page}&created=${encodeURIComponent(`>=${row.started_at ?? row.created_at}`)}`, env, {}, "private");
      if (!result.ok) fail(503, "provider_unavailable", "GitHub update status is unavailable.");
      const batch = (await result.json() as { workflow_runs?: Array<{ id: number; display_title?: string; path?: string }> }).workflow_runs ?? [];
      runs.push(...batch);
      if (batch.length < 100) break;
    }
    const matches = runs.filter((run) => run.display_title === `LancerLogin web update ${row!.id}` && fixedWorkflowPath(run.path));
    if (matches.length === 1 && Number.isSafeInteger(matches[0]!.id) && matches[0]!.id > 0) {
      await db(env).prepare("UPDATE web_update_requests SET run_id = ?, error_code = NULL, updated_at = ? WHERE installation_id = 'primary' AND id = ? AND run_id IS NULL").bind(String(matches[0]!.id), now, row.id).run();
      row = await requestRow(env, row.id);
    } else if (matches.length > 1 || Date.now() - Date.parse(row.started_at ?? row.created_at) > 15 * 60_000) {
      await db(env).prepare("UPDATE web_update_requests SET state = 'recovery_required', error_code = 'dispatch_unresolved', updated_at = ? WHERE installation_id = 'primary' AND id = ? AND executor_run_id IS NULL").bind(now, row.id).run();
      return updateView(await requestRow(env, row.id), env);
    }
  }
  if (row.run_id) {
    const result = await github(`/repos/${repo}/actions/runs/${row.run_id}`, env, {}, "private");
    if (!result.ok) fail(503, "provider_unavailable", "GitHub update status is unavailable.");
    const run = await result.json() as { status?: string; conclusion?: string; path?: string; display_title?: string; event?: string };
    if (!fixedWorkflowPath(run.path) || run.display_title !== `LancerLogin web update ${row.id}` || run.event !== "workflow_dispatch") fail(503, "run_mismatch", "The workflow run identity could not be verified.");
    const latest = await requestRow(env, row.id);
    // A claimed run that stopped (cancelled, timed out or crashed) while the request was still in a stage written before
    // any migration or deployment changed nothing. Clear maintenance and fail it rather than requiring recovery.
    const stoppedUnchanged = run.status === "completed" && run.conclusion !== "success" && Boolean(latest.executor_run_id) && unchangedStages.includes(latest.stage);
    if (stoppedUnchanged && !terminal.has(latest.state) && latest.state !== "recovery_required") {
      await db(env).prepare(`UPDATE web_update_requests SET state = 'failed', maintenance = 0, error_code = 'workflow_stopped_unchanged', updated_at = ? WHERE installation_id = 'primary' AND id = ? AND executor_run_id IS NOT NULL AND stage IN (${unchangedStages.map(() => "?").join(",")}) AND state NOT IN ('succeeded','failed','expired','recovery_required')`)
        .bind(now, row.id, ...unchangedStages).run();
    } else if (!terminal.has(latest.state) && latest.state !== "recovery_required") {
      const state = run.status === "completed" ? !latest.executor_run_id && run.conclusion !== "success" ? "failed" : "recovery_required" : run.status === "waiting" ? "awaiting_approval" : run.status === "in_progress" ? "running" : "queued";
      // Workflow success alone never proves app health. Only its verified D1 finalization succeeds.
      // A current controller fails the request itself when it refuses before claim. An earlier one only recorded the
      // specific diagnostic; keep it in place of the generic code.
      const code = state === "recovery_required" ? "workflow_incomplete" : state === "failed" ? "preflight_failed" : null;
      await db(env).prepare("UPDATE web_update_requests SET state = ?, error_code = CASE WHEN ? = 'preflight_failed' AND executor_run_id IS NULL AND (error_code LIKE 'module_migration_required:%' OR error_code = 'module_selection_preflight') THEN error_code ELSE ? END, updated_at = ? WHERE installation_id = 'primary' AND id = ? AND state NOT IN ('succeeded','failed','expired','recovery_required')" + (run.status === "completed" ? "" : " AND state != 'verifying'"))
        .bind(state, code, code, now, row.id).run();
    }
  }
  return updateView(await requestRow(env, row.id), env);
}
