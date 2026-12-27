/**
 * Dashboard plugin management. Admins add, upgrade and remove plugins in Settings > Modules; the Worker commits each change
 * to lancerlogin.modules.json in the installation's private deployment repository, which stays the single source of truth.
 *
 * This deliberately lets the browser choose deployable plugin code, and nothing else: the Core release, workflow, ref,
 * slug and resources stay fixed. The selection credential is the GitHub token pasted into Settings > Updates, which needs
 * Contents write on the private repository only (an installation set up earlier may still use a separate token for it;
 * see github-credential-store.ts). It is sent only to the fixed api.github.com origin and never returned or logged.
 * Plugin metadata, versions and releases are public reads from api.github.com. They may carry the same credential only to
 * raise GitHub's rate limit (see publicGitHub); every request goes to the fixed api.github.com origin, so no credential
 * ever reaches a plugin's own host, and sources on other hosts are never contacted.
 */
import { WebUpdateError, absentSelectionSha, installationSlug, startedUpdate, maximumReleasePins, type ReleasePin, type WebUpdateEnv } from "./web-updates.ts";
import { bundledModuleRegistry, firstPartyModules } from "../../../packages/shared/src/module-platform.ts";
import { supportedModuleContractVersions } from "../../../packages/shared/src/module-contract.ts";
import { allowlistFileName, parseAllowlist, sourceAllowed, type AllowedSource, type Allowlist, declaredModuleIds, multipleModulesMessage, parseModuleSource, parseSelectionFile, sameRepository, satisfiesCoreRange, selectionFileName, selectionTracks, serializeSelection, SelectionError, moduleIdPattern, commitPattern, type SelectionDocument, type SelectionEntry, type SelectionFollow } from "../../../packages/shared/src/module-selection.ts";
import { compareReleaseVersions, orderedPluginReleases, parseReleaseVersion, pluginReleaseKind } from "../../../packages/shared/src/release-policy.mjs";
import officialModulePins from "../../../scripts/official-modules.json" with { type: "json" };
import { externalModuleSources } from "./generated/external-module-data.ts";
import { extractedModulesInUse } from "./extracted-modules.ts";
import { knownModule } from "./known-modules.ts";
import { credentialRejected, credentialStatus, credentialUsable, observeContentsAccess, observeCredentialResponse } from "./github-credential.ts";
import { CredentialSaveError, requireNoEarlierWorkflow } from "./github-credential-store.ts";
import { missingUpgradeMigrations, moduleMigrationLedgerTable, upgradePathMessage } from "./module-migrations.ts";
import { readModuleUpdateFailures, type ModuleUpdateFailure } from "./module-catalog.ts";

export interface PluginSelectionEnv extends WebUpdateEnv { SESSION_KEY?: string; MODULE_SELECTION_TOKEN?: string; MODULE_SELECTION_TOKEN_EXPIRES_AT?: string }
/** What this build composed. `floor`: the module followed its releases above this commit: where a selected entry started, or what the release shipped an official module with. */
export type InstalledPlugins = Readonly<Record<string, { readonly source: string; readonly commit: string; readonly official?: boolean; readonly selected?: boolean; readonly floor?: string }>>;
type Principal = { userId: string; expiresAt: number; authenticatedAt?: number };

// The Worker writes only lancerlogin.modules.json. The source allowlist lives beside it and is never written by the Worker;
// its rules are shared with composition, which enforces the same file at build time.
export { allowlistFileName, parseAllowlist, sourceAllowed, type AllowedSource, type Allowlist };
export const selectionBranch = "main";
/** A module access grant needs a sign-in or re-authentication within this window. */
export const reauthenticationWindowMs = 10 * 60_000;
export const trustStatement = "A module from a git repository runs inside this installation's Worker and dashboard with the same access as LancerLogin: it can read and change all installation data and make network requests. LancerLogin does not review modules from other repositories. Add only modules whose source you trust, pinned to a commit you have reviewed.";
/** Shown with the trust statement when the module would follow its releases: what trusting the source then covers. */
export const followStatement = "A module that follows its releases installs each later stable release from this source without a review of that commit. Every update still asks for a backup first and names the releases it installs. Choose Hold at this commit to stay on exactly the commit you reviewed.";
export const undeclaredNote = "Routes, jobs and Discord commands are declared in the module's code. LancerLogin does not run module code to show them here; composition checks them for conflicts before the change is applied, and refuses the change if any conflict.";

function fail(status: number, code: string, message: string): never { throw new WebUpdateError(status, code, message); }
const githubHeaders = (token?: string, accept = "application/vnd.github+json") => {
  const headers = new Headers({ accept, "user-agent": "LancerLogin", "x-github-api-version": "2026-03-10" });
  if (token) headers.set("authorization", `Bearer ${token}`);
  return headers;
};
function repository(env: PluginSelectionEnv): string {
  if (!env.UPDATE_REPOSITORY || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(env.UPDATE_REPOSITORY) || env.UPDATE_REPOSITORY.toLowerCase() === "isriah/lancerlogin") fail(503, "not_configured", "The private deployment repository is not configured.");
  return env.UPDATE_REPOSITORY;
}
export type CredentialState = "ready" | "missing" | "expired";
/** Usability of the optional selection credential. A token without an expiry stays ready; expiresAt is then null. */
export function selectionCredentialState(env: PluginSelectionEnv): { state: CredentialState; expiresAt: string | null } {
  const { state, expiresAt } = credentialStatus("selection", env.MODULE_SELECTION_TOKEN, env.MODULE_SELECTION_TOKEN_EXPIRES_AT);
  // A rejected or soon-expiring token is still tried, so GitHub's own answer is reported.
  return { state: state === "missing" || state === "expired" ? state : "ready", expiresAt };
}
function selectionToken(env: PluginSelectionEnv): string {
  const { state } = selectionCredentialState(env);
  // A pasted token pending the switch is never used for module commits; they start once the switch is merged.
  // Without an installation slug this Worker cannot open that pull request, and the Setup card offers no such button.
  if (state === "missing" && env.githubCredential?.switchPending && !installationSlug(env)) fail(409, "selection_switch_unavailable", "Module changes from the dashboard are not available: the deployment repository still has upgrade-web.yml, and this installation cannot switch to the LancerLogin workflow because it does not know its installation slug. Edit lancerlogin.modules.json in the deployment repository instead.");
  if (state === "missing" && env.githubCredential?.switchPending) fail(409, "selection_switch_pending", "Module changes from the dashboard start once this repository has switched to the LancerLogin workflow. Choose Switch to the LancerLogin workflow under Settings > Updates > Setup and merge the pull request it opens.");
  if (state === "missing") fail(503, "selection_credential_required", "Adding, updating and removing modules from the dashboard is not set up. Paste a GitHub token with Actions and Contents: Read and write under Settings > Updates > Setup.");
  if (state === "expired") fail(503, "selection_credential_expired", "The GitHub token has expired. Paste a new one under Settings > Updates > Setup.");
  return env.MODULE_SELECTION_TOKEN!;
}

/** GitHub's rate limit: 429, or 403 with no remaining quota or a Retry-After. Any other 403 is a refusal, not a cooldown. */
function githubCooldown(response: Response): boolean {
  return response.status === 429 || response.status === 403 && (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after"));
}
/** The selection credential for public read-only lookups, when it is stored, unexpired and not already rejected by GitHub. */
function lookupToken(env: PluginSelectionEnv | undefined): string | undefined {
  const token = env?.MODULE_SELECTION_TOKEN;
  return credentialUsable("selection", token, env?.MODULE_SELECTION_TOKEN_EXPIRES_AT) && !credentialRejected("selection", token) ? token : undefined;
}
/**
 * Read-only requests for public plugin data (releases, tags, commits, package.json and migration names). Public data needs
 * no credential, so `token` (from lookupToken) only raises GitHub's rate limit: anonymous calls share 60 an hour with every
 * other Worker on the same Cloudflare egress address, which is usually spent. Requests go to the fixed api.github.com origin
 * only, with redirects refused (a 3xx comes back as a failed response), and GitHub's answer is recorded for the credential
 * status. If GitHub rejects the credential (401) or refuses it without a rate limit (403), that request is repeated
 * anonymously and the rest of this reader stays anonymous, so a bad credential never does worse than none. A network
 * failure or timeout resolves to undefined.
 */
function publicGitHub(token: string | undefined, onSend: () => void = () => {}): (path: string, accept?: string) => Promise<Response | undefined> {
  let credential = token;
  return async (path, accept) => {
    // onSend counts every request that really leaves, the anonymous repeat included, for callers with a budget.
    const send = (authorization: string | undefined) => { onSend(); return fetch(`https://api.github.com${path}`, { headers: githubHeaders(authorization, accept), redirect: "manual", signal: AbortSignal.timeout(4_000) }); };
    try {
      if (!credential) return await send(undefined);
      const used = credential;
      const response = await send(used);
      observeCredentialResponse("selection", used, response);
      if (response.status !== 401 && (response.status !== 403 || githubCooldown(response))) return response;
      credential = undefined; // Rejected or refused: the rest of this reader is anonymous.
      return await send(undefined);
    } catch { return undefined; }
  };
}
/** One token starts updates and changes modules; GitHub refuses the second use when the token has no Contents write. */
export const contentsPermissionMessage = "Module changes need Contents: Read and write on the GitHub token. Edit the token on GitHub to add it; its value does not change, so there is nothing to paste again.";
/** Requests carrying the selection credential: fixed origin, no redirects, bounded time, sanitized failures. */
async function privateGitHub(env: PluginSelectionEnv, path: string, init: RequestInit = {}): Promise<Response> {
  const token = selectionToken(env);
  const headers = githubHeaders(token);
  if (init.body) headers.set("content-type", "application/json");
  let result: Response;
  try { result = await fetch(`https://api.github.com${path}`, { ...init, headers, redirect: "manual", signal: AbortSignal.timeout(10_000) }); }
  catch { return fail(503, "provider_unavailable", "GitHub is unavailable. No change was made."); }
  observeCredentialResponse("selection", token, result);
  if (result.status >= 300 && result.status < 400) fail(503, "provider_unavailable", "GitHub returned an unexpected redirect. The request was not forwarded.");
  if (result.status === 401) fail(503, "selection_credential_rejected", "GitHub rejected the GitHub token. Paste a new one under Settings > Updates > Setup.");
  if (githubCooldown(result)) fail(429, "cooldown", "GitHub requires a cooldown. Try again later.");
  if (result.status === 403) { observeContentsAccess(token, false); fail(503, "selection_credential_permission", contentsPermissionMessage); }
  return result;
}
function decodeBase64Text(value: string): string {
  const binary = atob(value.replace(/\s/g, ""));
  return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
}
function encodeBase64Text(value: string): string {
  const bytes = new TextEncoder().encode(value); let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
async function readRepositoryFile(env: PluginSelectionEnv, name: string): Promise<{ sha: string; text: string } | null> {
  const response = await privateGitHub(env, `/repos/${repository(env)}/contents/${name}?ref=${selectionBranch}`);
  if (response.status === 404) return null;
  if (!response.ok) fail(503, "provider_unavailable", "GitHub could not read the private deployment repository.");
  const file = await response.json() as { type?: string; sha?: string; content?: string; encoding?: string; size?: number };
  if (file.type !== "file" || !file.sha || !commitPattern.test(file.sha) || file.encoding !== "base64" || typeof file.content !== "string" || (file.size ?? 0) > 65_536) fail(503, "selection_invalid", `${name} in the private deployment repository is not a readable file.`);
  try { return { sha: file.sha, text: decodeBase64Text(file.content) }; }
  catch { return fail(503, "selection_invalid", `${name} is not valid UTF-8 text.`); }
}
async function requirePrivateRepository(env: PluginSelectionEnv): Promise<void> {
  const response = await privateGitHub(env, `/repos/${repository(env)}`);
  if (response.status === 404) fail(503, "selection_credential_permission", "The GitHub token cannot access the private deployment repository. Give it access to that repository with Contents: Read and write.");
  if (!response.ok || (await response.json() as { private?: boolean }).private !== true) fail(503, "not_private", "Module management requires the configured private deployment repository.");
}

export type SelectionSnapshot = { sha: string; present: boolean; document: SelectionDocument };
/** The committed selection on main. A missing file is an empty selection that composes the official modules. */
export async function readSelection(env: PluginSelectionEnv): Promise<SelectionSnapshot> {
  await requirePrivateRepository(env);
  const file = await readRepositoryFile(env, selectionFileName);
  if (!file) return { sha: absentSelectionSha, present: false, document: { modules: [] } };
  try { return { sha: file.sha, present: true, document: parseSelectionFile(file.text) }; }
  catch (error) { if (error instanceof SelectionError) fail(503, "selection_invalid", `${selectionFileName} is invalid: ${error.message}. Repair it in the private deployment repository.`); throw error; }
}
/** For web update preparation: the selection's blob SHA, or undefined when the installation has no selection credential. */
export async function currentSelectionSha(env: PluginSelectionEnv, read: () => Promise<SelectionSnapshot> = () => readSelection(env)): Promise<string | undefined> {
  if (selectionCredentialState(env).state === "missing") return undefined;
  return (await read()).sha;
}

async function readAllowlist(env: PluginSelectionEnv): Promise<Allowlist> {
  const file = await readRepositoryFile(env, allowlistFileName).catch((error) => {
    if (error instanceof WebUpdateError && error.code === "selection_invalid") return { sha: "", text: "" };
    throw error;
  });
  return file ? parseAllowlist(file.text) : { state: "none" };
}

type Db = NonNullable<PluginSelectionEnv["DB"]>;
type Phase = "disabled" | "enabled" | "retained" | "deleting" | "deleted";
async function modulePhases(db: Db): Promise<Map<string, Phase>> {
  const rows = await db.prepare("SELECT module_id AS moduleId, phase FROM platform_modules WHERE installation_id = 'primary'").all<{ moduleId: string; phase: Phase }>();
  return new Map((rows.results ?? []).map((row) => [row.moduleId, row.phase]));
}
const firstPartyIds = new Set(firstPartyModules.map((module) => module.id));

export type PendingChange = { kind: "add" | "upgrade" | "remove" | "revert"; id: string; source?: string; commit?: string; installedCommit?: string; version?: string | null; installedVersion?: string | null };
/**
 * Changes the committed selection makes to the plugins this build runs. Official modules are included unless the selection
 * opts out; one listed in the selection uses its pin, and one not listed uses LancerLogin's pin for this release.
 *
 * A followed entry ("follow": "stable") names the commit the module starts from, not the commit it runs: the build
 * runs the module's newest release. Such an entry is pending only while the build has not composed it from that
 * starting commit (`floor`) and does not already run exactly that commit; changing an entry between followed and
 * held at the commit the build runs changes nothing to deploy.
 */
export function pendingChanges(document: SelectionDocument, installed: InstalledPlugins): PendingChange[] {
  const changes: PendingChange[] = [];
  const chosen = new Map(document.modules.map((entry) => [entry.id, entry]));
  const includeOfficial = document.officialModules !== false;
  for (const entry of document.modules) {
    const current = installed[entry.id];
    if (!current) changes.push({ kind: "add", id: entry.id, source: entry.source, commit: entry.commit });
    else if (current.source !== entry.source || current.commit !== entry.commit && !(entry.follow === "stable" && current.floor === entry.commit)) changes.push({ kind: "upgrade", id: entry.id, source: entry.source, commit: entry.commit, installedCommit: current.commit });
  }
  for (const [id, current] of Object.entries(installed)) {
    if (chosen.has(id)) continue;
    if (current.official && includeOfficial) { if (current.selected) changes.push({ kind: "revert", id, installedCommit: current.commit }); continue; }
    // A build composed before plugin management recorded no origin; treat its unlisted plugins as official while included.
    if (current.official === undefined && current.selected === undefined && includeOfficial) continue;
    changes.push({ kind: "remove", id, installedCommit: current.commit });
  }
  return changes;
}

/** `lookups`: how many plugins this request may look up on GitHub (pluginLookupsPerRequest); see `releasesPending`. */
export type PluginStateOptions = { installed?: InstalledPlugins; lookups?: number };
export async function pluginManagementState(env: PluginSelectionEnv, options: PluginStateOptions = {}) {
  const installed = options.installed ?? externalModuleSources;
  const db = env.DB ?? fail(503, "not_configured", "D1 is not linked.");
  const credential = selectionCredentialState(env);
  let configured = true;
  try { repository(env); } catch { configured = false; }
  // A module whose last migration attempt was refused or failed; nothing to show before migration 0094 is applied.
  const [phases, active, updateFailures] = await Promise.all([modulePhases(db), startedUpdate(env), readModuleUpdateFailures(db as never).catch((): ModuleUpdateFailure[] => [])]);
  let selection: SelectionSnapshot | null = null; let allowlist: Allowlist | { state: "unknown" } = { state: "unknown" }; let error: { code: string; message: string } | null = null;
  if (configured && credential.state === "ready") {
    try { selection = await readSelection(env); allowlist = await readAllowlist(env); }
    catch (cause) { if (!(cause instanceof WebUpdateError)) throw cause; error = { code: cause.code, message: cause.message }; }
  }
  const phase = (id: string) => phases.get(id) ?? null;
  const chosen = new Map(selection?.document.modules.map((entry) => [entry.id, entry]) ?? []);
  const releasePin = (id: string) => (officialModulePins as { modules?: Array<{ id: string; source: string; commit: string }> }).modules?.find((entry) => entry.id === id);
  // Versions are looked up concurrently and cached; a failed lookup only marks the latest version unavailable. At most
  // `lookups` plugins are looked up per request; the rest are marked latestPending and `releasesPending` asks the
  // dashboard to load again, which finds these cached and looks up the next ones. The isolate's first request looks up
  // none: running this code for the first time already costs it several milliseconds, so its follow-up starts.
  const gate = pluginLookupGate(options.lookups ?? (pluginStateServed ? pluginLookupsPerRequest : 0));
  pluginStateServed = true;
  const plugins = await Promise.all(Object.entries(installed).map(async ([id, value]) => {
    const entry = chosen.get(id);
    const info = await pluginVersionInfo(value.source, value.commit, env, id, gate);
    // An official plugin that this installation does not pin follows LancerLogin's pin for the release.
    const pin = value.official && !value.selected && !entry ? releasePin(id) : undefined;
    const releasePinVersion = pin ? pin.commit === value.commit ? info.version : await pluginVersionAt(pin.source, pin.commit, env, gate) : undefined;
    // Whether the installation's own entry follows the module's releases: what the committed selection says, or, when
    // it cannot be read (no credential), what this build was composed from.
    const follows = selection ? entry?.follow === "stable" : Boolean(value.floor && value.selected);
    return { id, source: value.source, commit: value.commit, official: Boolean(value.official), selected: Boolean(value.selected), follows, phase: phase(id), ...info, ...(pin ? { releasePinVersion } : {}) };
  }));
  const pending = selection ? await Promise.all(pendingChanges(selection.document, installed).map(async (change) => {
    const source = change.source ?? installed[change.id]?.source;
    const [version, installedVersion] = await Promise.all([pluginVersionAt(change.source ?? source, change.commit, env, gate), pluginVersionAt(installed[change.id]?.source, change.installedCommit, env, gate)]);
    return { ...change, ...(change.commit ? { version } : {}), ...(change.installedCommit ? { installedVersion } : {}) };
  })) : [];
  return {
    releaseVersion: env.RELEASE_VERSION ?? "development",
    repository: configured ? env.UPDATE_REPOSITORY : null,
    credential,
    selection: selection ? { sha: selection.sha, present: selection.present, officialModules: selection.document.officialModules !== false, modules: selection.document.modules.map((entry) => ({ id: entry.id, source: entry.source, commit: entry.commit, follow: entry.follow ?? null, phase: phase(entry.id) })) } : null,
    installed: plugins,
    pending,
    allowlist: allowlist.state === "configured" ? { state: "configured", sources: allowlist.sources.map((entry) => entry.owner ? `${entry.host}/${entry.owner}` : entry.host) } : { state: allowlist.state },
    activeUpdate: active ? { requestId: active.id, mode: active.mode ?? "release", state: active.state } : null,
    updateFailures,
    error,
    // Some release information waits for a later request (see pluginLookupsPerRequest).
    releasesPending: gate.deferred,
  };
}

/**
 * Only a full sign-in session counts; short-lived signed state tokens never prove fresh authentication. Module access
 * grants need it; module changes do not (the maintainer removed that requirement on 2026-11-28).
 */
export function freshUntil(principal: Principal, sessionTtlMs = 8 * 60 * 60_000): number | null {
  if (typeof principal.authenticatedAt !== "number" || principal.expiresAt - principal.authenticatedAt !== sessionTtlMs) return null;
  const until = principal.authenticatedAt + reauthenticationWindowMs;
  return until > Date.now() ? until : null;
}

export type ChangeAction = "add" | "upgrade" | "remove";
/**
 * `follow`: "stable" makes the entry follow the module's releases from `commit`; "hold" holds it at `commit`. Left
 * out, an added module is held and an updated one keeps what its entry says, so a request written before followed
 * entries behaves as it always did.
 */
export type FollowChoice = SelectionFollow | "hold";
type ChangeInput = { action: ChangeAction; id: string; source?: string; commit?: string; follow?: FollowChoice };
/**
 * A request may still name a release track, but Stable is the only one; "nightly" and any other value are refused. The
 * track is never recorded: a plugin's entry always follows Stable.
 */
function refuseUnknownTrack(value: unknown): void {
  if (value !== undefined && !(selectionTracks as readonly unknown[]).includes(value)) fail(400, "invalid_request", "Only the Stable release track is available.");
}
function readChangeInput(input: Record<string, unknown>, extra: readonly string[]): ChangeInput {
  if (Object.keys(input).some((key) => !["action", "id", "source", "commit", "track", "follow", ...extra].includes(key))) fail(400, "invalid_request", "Only the change action, module ID, source, commit, follow choice and release track are accepted.");
  if (!["add", "upgrade", "remove"].includes(String(input.action))) fail(400, "invalid_request", "Choose add, upgrade or remove.");
  if (typeof input.id !== "string" || !moduleIdPattern.test(input.id) || input.id.length > 64) fail(400, "invalid_request", "Enter a module ID of lowercase letters, digits and single hyphens.");
  const action = input.action as ChangeAction;
  if (action === "remove") {
    if (input.source !== undefined || input.commit !== undefined || input.track !== undefined || input.follow !== undefined) fail(400, "invalid_request", "Removal takes only the module ID.");
    return { action, id: input.id };
  }
  if (typeof input.commit !== "string" || !commitPattern.test(input.commit)) fail(400, "invalid_request", "Enter the full 40-character lowercase commit SHA. Branches, tags and shortened SHAs are not accepted.");
  refuseUnknownTrack(input.track);
  if (input.follow !== undefined && input.follow !== "stable" && input.follow !== "hold") fail(400, "invalid_request", "Choose to follow the module's stable releases, or to hold it at the commit.");
  try { return { action, id: input.id, source: parseModuleSource(input.source, input.id).href, commit: input.commit, ...(input.follow !== undefined ? { follow: input.follow as FollowChoice } : {}) }; }
  catch (error) { if (error instanceof SelectionError) fail(400, "invalid_request", error.message); throw error; }
}

/** The selection after a change, validated with composition's own rules. */
function proposedSelection(current: SelectionDocument, change: ChangeInput, installed: InstalledPlugins, phases: Map<string, Phase>): { document: SelectionDocument; previous?: SelectionEntry } {
  const previous = current.modules.find((entry) => entry.id === change.id);
  const official = installed[change.id]?.official === true;
  if (firstPartyIds.has(change.id)) fail(409, "first_party_module", `${change.id} is built into LancerLogin and cannot be added from a repository.`);
  let modules: SelectionEntry[];
  if (change.action === "add") {
    if (previous) fail(409, "already_selected", `${change.id} is already selected. Upgrade it instead.`);
    if (installed[change.id]) fail(409, "already_installed", `${change.id} is already installed. Upgrade it instead.`);
    modules = [...current.modules, { id: change.id, source: change.source!, commit: change.commit!, ...(change.follow === "stable" ? { follow: "stable" as const } : {}) }];
  } else if (change.action === "upgrade") {
    if (!previous && !installed[change.id]) fail(409, "not_selected", `${change.id} is not installed or selected. Add it instead.`);
    // Without a choice the entry keeps what it says; a module the selection does not list yet is held, as before.
    const follows = change.follow ? change.follow === "stable" : previous?.follow === "stable";
    if (previous?.commit === change.commit && previous?.source === change.source && (previous?.follow === "stable") === follows) fail(409, "unchanged", follows ? `${change.id} already follows its releases from that commit.` : `${change.id} is already pinned to that commit.`);
    const entry = { id: change.id, source: change.source!, commit: change.commit!, ...(follows ? { follow: "stable" as const } : {}) };
    modules = previous ? current.modules.map((item) => item.id === change.id ? entry : item) : [...current.modules, entry];
  } else {
    if (!previous) fail(409, "not_selected", official ? `${change.id} is included with LancerLogin. Opt out of official modules in the private repository to remove it.` : `${change.id} is not in the module selection.`);
    // Removing an official module's pin returns it to LancerLogin's pin; any other removal takes the module's code away.
    const removesCode = !official || current.officialModules === false;
    const phase = phases.get(change.id);
    if (removesCode && (phase === "enabled" || phase === "retained" || phase === "deleting")) fail(409, "module_in_use", phase === "enabled" ? `Turn ${change.id} off before removing it.` : `${change.id} still has retained data. Remove it after the retained data is deleted.`);
    modules = current.modules.filter((item) => item.id !== change.id);
  }
  // Official module sources may not be reused by another selected module, exactly as composition refuses.
  for (const entry of modules) {
    const officialOwner = Object.entries(installed).find(([id, value]) => value.official && id !== entry.id && value.source === entry.source);
    if (officialOwner && current.officialModules !== false) fail(409, "invalid_request", `${entry.source} is the source of official module ${officialOwner[0]}.`);
  }
  const document = { modules, ...(current.officialModules !== undefined ? { officialModules: current.officialModules } : {}) };
  try { return { document: parseSelectionFile(serializeSelection(document)), previous }; }
  catch (error) { if (error instanceof SelectionError) fail(409, "invalid_request", error.message); throw error; }
}

/**
 * Why a plugin's metadata is incompatible with this installation. Each is the stable `code` of the refusal when a change
 * that would newly pin that commit is committed; `multiple_modules` is refused at review too.
 */
export type PluginIncompatibility = "module_package_invalid" | "module_metadata_missing" | "multiple_modules" | "module_id_mismatch" | "module_id_invalid" | "module_upgrade_requirements_invalid" | "module_contract_unsupported" | "module_core_range_invalid" | "module_core_unsupported";
export type PluginMetadata = {
  /** `code` is set exactly when the state is incompatible; `reason` is the plain sentence the dashboard shows. */
  state: "compatible" | "incompatible" | "unknown"; reason?: string; code?: PluginIncompatibility;
  /** The valid module ID package.json declares, when it could be read. */
  moduleId?: string;
  version?: string; contract?: number; core?: string; tablePrefix?: string; migrations?: string[]; adoptedCoreMigrations?: number;
  /** The plugin's earlier migrations an installation must already have applied before upgrading to this commit. */
  upgradeRequiresMigrations?: string[];
  /** Set when the repository declares more than one module: such a repository is refused, never just marked incompatible. */
  multipleModules?: string[];
};
/**
 * Read a plugin's package.json and migration names at the pinned commit through GitHub's contents API on api.github.com
 * (never raw.githubusercontent.com, codeload or the plugin's host), without running any plugin code. `token` only raises
 * the rate limit; see publicGitHub. Other hosts, private repositories and provider failures are reported as unknown.
 * `moduleId` null (adding a module from its repository URL alone) takes the module ID package.json declares, and reports
 * `module_id_invalid` when that is not a valid module ID.
 */
export async function readPluginMetadata(source: string, commit: string, moduleId: string | null, coreVersion: string | undefined, token?: string, options: { listMigrations?: boolean; github?: ReturnType<typeof publicGitHub> } = {}): Promise<PluginMetadata> {
  const url = new URL(source);
  if (url.hostname !== "github.com") return { state: "unknown", reason: "Compatibility is checked during composition. Only github.com sources can be inspected here." };
  const [, owner, name] = url.pathname.replace(/\.git$/, "").split("/");
  // A caller that already reads this repository passes its reader, which stays anonymous once GitHub rejected the credential.
  const github = options.github ?? publicGitHub(token);
  const get = (path: string, accept: string) => github(`/repos/${owner}/${name}/contents/${path}?ref=${commit}`, accept);
  const response = await get("package.json", "application/vnd.github.raw+json");
  if (!response?.ok) return { state: "unknown", reason:
    response?.status === 404 ? "The module repository's package.json was not found at that commit, or the repository is private. Composition checks it before the change is applied."
    : response && githubCooldown(response) ? "GitHub requires a cooldown before the module repository can be inspected. Composition checks it before the change is applied."
    : response?.status === 403 ? "GitHub refused to let the module repository be inspected. Composition checks it before the change is applied."
    : "GitHub could not be reached to inspect the module repository. Composition checks it before the change is applied." };
  let pkg: { version?: unknown; lancerlogin?: { moduleId?: unknown; contract?: unknown; core?: unknown; tablePrefix?: unknown; migrations?: unknown; adoptedCoreMigrations?: unknown; upgradeRequiresMigrations?: unknown } };
  try { pkg = JSON.parse((await response.text()).slice(0, 65_536)); } catch { return { state: "incompatible", code: "module_package_invalid", reason: "The module repository's package.json is not valid JSON." }; }
  const field = pkg?.lancerlogin;
  if (!field || typeof field !== "object") return { state: "incompatible", code: "module_metadata_missing", reason: "The module repository's package.json has no lancerlogin field." };
  const declared = declaredModuleIds(field);
  if (declared) return { state: "incompatible", code: "multiple_modules", reason: multipleModulesMessage(declared), multipleModules: declared };
  const metadata: PluginMetadata = { state: "compatible", version: typeof pkg.version === "string" ? pkg.version.slice(0, 40) : undefined, contract: typeof field.contract === "number" ? field.contract : undefined, core: typeof field.core === "string" ? field.core.slice(0, 200) : undefined, tablePrefix: typeof field.tablePrefix === "string" ? field.tablePrefix.slice(0, 40) : undefined, adoptedCoreMigrations: Array.isArray(field.adoptedCoreMigrations) ? field.adoptedCoreMigrations.length : undefined };
  const declaredId = typeof field.moduleId === "string" && field.moduleId.length <= 64 && moduleIdPattern.test(field.moduleId) ? field.moduleId : undefined;
  if (moduleId === null && !declaredId) return { ...metadata, state: "incompatible", code: "module_id_invalid", reason: `The repository's package.json declares ${field.moduleId === undefined ? "no module ID" : `module ID ${JSON.stringify(field.moduleId).slice(0, 80)}, which is not valid`}. A module ID is lowercase letters, digits and single hyphens.` };
  if (declaredId) metadata.moduleId = declaredId;
  moduleId ??= declaredId!;
  if (field.moduleId !== moduleId) return { ...metadata, state: "incompatible", code: "module_id_mismatch", reason: `The repository declares module ID ${JSON.stringify(field.moduleId)}, not ${moduleId}.` };
  const required = field.upgradeRequiresMigrations;
  if (required !== undefined) {
    if (!Array.isArray(required) || !required.length || required.length > 50 || required.some((name) => typeof name !== "string" || !/^\d{4}_[a-z0-9][a-z0-9_]*\.sql$/.test(name))) return { ...metadata, state: "incompatible", code: "module_upgrade_requirements_invalid", reason: "The module's upgradeRequiresMigrations is not a list of its own migration file names." };
    metadata.upgradeRequiresMigrations = required as string[];
  }
  if (typeof field.contract !== "number" || !supportedModuleContractVersions.includes(field.contract)) return { ...metadata, state: "incompatible", code: "module_contract_unsupported", reason: `The module needs module contract ${String(field.contract)}; this LancerLogin supports ${supportedModuleContractVersions.join(", ")}.` };
  if (!coreVersion || !parseReleaseVersion(coreVersion)) { metadata.state = "unknown"; metadata.reason = "This installation is not running an official release, so its Core range cannot be checked."; }
  else {
    try { if (!satisfiesCoreRange(coreVersion, field.core)) return { ...metadata, state: "incompatible", code: "module_core_unsupported", reason: `The module supports LancerLogin ${String(field.core)}; this installation runs ${coreVersion}.` }; }
    catch (error) { if (error instanceof SelectionError) return { ...metadata, state: "incompatible", code: "module_core_range_invalid", reason: error.message }; throw error; }
  }
  // A search for a release this installation can run needs only what package.json declares.
  if (options.listMigrations === false) return metadata;
  if (typeof field.migrations === "string" && /^\.\/[A-Za-z0-9_./-]{1,100}$/.test(field.migrations) && !field.migrations.split("/").includes("..")) {
    const listing = await get(field.migrations.slice(2).replace(/\/$/, ""), "application/vnd.github+json");
    const files = listing?.ok ? await listing.json().catch(() => undefined) as Array<{ name?: unknown; type?: unknown }> | undefined : undefined;
    if (Array.isArray(files)) metadata.migrations = files.filter((file) => file.type === "file" && typeof file.name === "string" && /^\d{4}_[a-z0-9_.]+\.sql$/.test(file.name)).map((file) => file.name as string).sort().slice(0, 50);
  } else if (field.migrations === undefined) metadata.migrations = [];
  return metadata;
}

/** A plugin supplies exactly one module: a repository that declares several is refused outright. */
function refuseMultipleModules(metadata: PluginMetadata | undefined): void {
  if (metadata?.multipleModules) fail(422, "multiple_modules", metadata.reason ?? multipleModulesMessage(metadata.multipleModules));
}

/**
 * The Worker, not the dashboard, decides that an incompatible commit cannot be pinned: the refusal carries the reason the
 * review showed and the stable code of that reason. Metadata that could not be read or checked here (state unknown) is
 * not refused; composition checks it before the change is applied.
 */
function refuseIncompatible(metadata: PluginMetadata): void {
  if (metadata.state === "incompatible") fail(409, metadata.code ?? "module_incompatible", metadata.reason ?? "The module is incompatible with this installation.");
}

/**
 * A plugin can require an earlier release on the upgrade path (`upgradeRequiresMigrations`), for example when that release
 * moves data at run time that a later migration drops. When this installation already has the module's migrations
 * applied (an upgrade) but not every required one, the change is refused. A fresh install, with no ledger rows, is not
 * affected. Composition and reconciliation enforce the same rule for pins this check cannot see.
 */
async function refuseSkippedUpgrade(db: Db, moduleId: string, metadata: PluginMetadata | undefined): Promise<void> {
  const required = metadata?.upgradeRequiresMigrations;
  if (!required?.length) return;
  const applied = (await db.prepare(`SELECT name FROM ${moduleMigrationLedgerTable} WHERE module_id = ? ORDER BY sequence`).bind(moduleId).all<{ name: string }>()).results ?? [];
  const missing = missingUpgradeMigrations(required, applied);
  if (missing.length) fail(409, "upgrade_path_required", upgradePathMessage({ label: bundledModuleRegistry.get(moduleId)?.label ?? moduleId, version: metadata?.version, missing, lastApplied: applied.at(-1)?.name }));
}

/** How long a review stays confirmable: long enough to read it, short enough to still be the review. */
export const reviewValidityMs = 30 * 60_000;
const reviewTokenPattern = /^(\d{13})\.([A-Za-z0-9_-]{43})$/;

/**
 * The value that ties a commit to its review. It is an HMAC, keyed by the Worker's session secret, over the reviewing
 * Admin, the exact change (action, module, source, commit and follow choice as the review read them), the selection blob
 * it was reviewed against and an expiry. Review returns it and commit recomputes it from its own request, so nothing is
 * stored: a commit whose values differ from a review this Worker answered for this Admin within the last half hour has
 * no valid token. The value proves only that; it grants nothing by itself, and every other commit check still runs.
 */
export async function pluginReviewToken(env: PluginSelectionEnv, userId: string, change: Record<string, unknown>, selectionSha: string, expiresAt = Date.now() + reviewValidityMs): Promise<string> {
  if (!env.SESSION_KEY) fail(503, "not_configured", "Authentication is not configured.");
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(env.SESSION_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const reviewed = JSON.stringify(["lancerlogin:plugin-review:v3", userId, change.action, change.id, change.source ?? null, change.commit ?? null, change.follow ?? null, selectionSha, expiresAt]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(reviewed)));
  return `${expiresAt}.${btoa(String.fromCharCode(...signature)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

/** Refuse a commit that is not for the change this Admin just reviewed. Compared without leaking where two values differ. */
async function requireReviewed(env: PluginSelectionEnv, userId: string, change: ChangeInput, selectionSha: string, token: unknown): Promise<void> {
  // A dashboard tab opened before reviews carried this value sends none.
  if (token === undefined) fail(409, "reload_required", "This page is out of date. Reload the page and try again.");
  const refused = "Review the change again before confirming it. This confirmation is not for the change you reviewed, or the review is more than 30 minutes old.";
  const parsed = typeof token === "string" ? reviewTokenPattern.exec(token) : null;
  if (!parsed || Number(parsed[1]) <= Date.now()) fail(409, "review_required", refused);
  const expected = await pluginReviewToken(env, userId, change, selectionSha, Number(parsed![1]));
  let difference = 0;
  for (let index = 0; index < expected.length; index++) difference |= expected.charCodeAt(index) ^ (token as string).charCodeAt(index);
  if (expected.length !== (token as string).length || difference) fail(409, "review_required", refused);
}

/** A source given without a module ID: checked as composition checks it, with a message that names no module. */
function readNewSource(value: unknown): string {
  try { return parseModuleSource(value, "new").href; }
  catch (error) { if (error instanceof SelectionError) fail(400, "invalid_request", "Enter the repository's https URL ending in .git, without credentials, for example https://github.com/owner/repository.git."); throw error; }
}

/**
 * The module an addition by repository URL alone would add: package.json at the commit names it. A repository that
 * declares several modules, or whose ID is missing or invalid, is refused; one that cannot be read here (another host,
 * a private repository, GitHub unavailable) needs the Admin to enter the ID.
 */
async function declaredModule(env: PluginSelectionEnv, input: Record<string, unknown>): Promise<PluginMetadata & { moduleId: string }> {
  const source = readNewSource(input.source);
  if (typeof input.commit !== "string" || !commitPattern.test(input.commit)) fail(400, "invalid_request", "Enter the full 40-character lowercase commit SHA. Branches, tags and shortened SHAs are not accepted.");
  const metadata = await readPluginMetadata(source, input.commit as string, null, env.RELEASE_VERSION, lookupToken(env));
  refuseMultipleModules(metadata);
  if (metadata.moduleId) return metadata as PluginMetadata & { moduleId: string };
  if (metadata.state === "incompatible") fail(422, metadata.code ?? "module_id_invalid", metadata.reason ?? "The repository does not declare a valid module ID.");
  fail(422, "module_id_required", `LancerLogin could not read the module ID from the repository. ${metadata.reason ?? ""} Enter the module ID under Details.`.replace(/\s+/g, " ").trim());
}

/**
 * Whether committing a change needs the Admin's trust acknowledgement. Adding a module, pointing one at another
 * source, or making a held module follow its releases does. Updating a module from the source it already has does not: that is the source in the committed selection,
 * or, for a module the selection does not list (one included with LancerLogin), the source this build runs.
 */
function trustRequired(change: ChangeInput, previous: SelectionEntry | undefined, installed: InstalledPlugins, following: boolean): boolean {
  if (change.action === "remove") return false;
  if (change.action === "add") return true;
  // Choosing to follow widens what was trusted, from one reviewed commit to every later release of the source: it
  // needs the acknowledgement that adding a followed module needs. An entry that already follows does not ask again.
  if (following && previous?.follow !== "stable") return true;
  const current = previous ? previous.source : installed[change.id]?.source;
  return current !== change.source;
}

/**
 * For a module LancerLogin knows (one that moved out into its own repository, or an official module), its name and the
 * repository it comes from, and whether `source` is that repository. A repository that declares a known module's ID is
 * not that module unless it is the known repository: the review says so, and does not name it as the known module.
 */
function knownSourceCheck(id: string, source: string | null): { label: string; source: string; matches: boolean } | undefined {
  const pin = (officialModulePins as { modules?: Array<{ id: string; source: string }> }).modules?.find((entry) => entry.id === id);
  const known = knownModule(id) ?? (pin ? { label: bundledModuleRegistry.get(id)?.label ?? id, source: pin.source } : undefined);
  if (!known) return undefined;
  return { label: known.label, source: known.source, matches: Boolean(source && sameRepository(source, known.source)) };
}

/**
 * Confirmation details for a proposed change. Nothing is committed. For the reviewing Admin (`reviewer`), the details carry
 * the `reviewToken` that commit requires for this exact change.
 */
export async function reviewPluginChange(env: PluginSelectionEnv, input: Record<string, unknown>, installed: InstalledPlugins = externalModuleSources, reviewer?: { readonly userId: string }) {
  const db = env.DB ?? fail(503, "not_configured", "D1 is not linked.");
  // Refused before anything is read, so a request for the retired Nightly track never reaches GitHub.
  refuseUnknownTrack(input.track);
  // Adding a module needs only its repository: without an ID, the review reads the one package.json declares.
  const derived = input.action === "add" && input.id === undefined ? await declaredModule(env, input) : undefined;
  const change = readChangeInput(derived ? { ...input, id: derived.moduleId } : input, []);
  const [selection, phases] = [await readSelection(env), await modulePhases(db)];
  const allowlist = await readAllowlist(env);
  const { document, previous } = proposedSelection(selection.document, change, installed, phases);
  if (change.source && !sourceAllowed(change.source, allowlist)) fail(403, "source_not_allowed", allowlist.state === "invalid" ? `${allowlistFileName} is invalid, so no module source can be selected. Repair it in the private deployment repository.` : "This installation's source allowlist does not include that plugin host and owner.");
  const metadata = change.action === "remove" ? undefined : derived ?? await readPluginMetadata(change.source!, change.commit!, change.id, env.RELEASE_VERSION, lookupToken(env));
  refuseMultipleModules(metadata);
  await refuseSkippedUpgrade(db, change.id, metadata);
  const source = change.source ?? previous?.source ?? installed[change.id]?.source ?? null;
  // knownSource: whether the repository is the one LancerLogin knows for this module ID. One that is not is named by its
  // ID only, never as the known module, and the dashboard shows the review's warning.
  const knownSource = change.action === "remove" ? undefined : knownSourceCheck(change.id, source);
  return {
    action: change.action, id: change.id, label: knownSource && !knownSource.matches ? change.id : bundledModuleRegistry.get(change.id)?.label ?? knownModule(change.id)?.label ?? change.id,
    ...(knownSource ? { knownSource } : {}),
    // Whether committing needs the trust acknowledgement: an addition or a change of source does; an update from the
    // source the selection already records does not. Commit decides this again from the selection, never from the request.
    trustRequired: trustRequired(change, previous, installed, document.modules.find((entry) => entry.id === change.id)?.follow === "stable"),
    source, commit: change.commit ?? null,
    previousCommit: previous?.commit ?? installed[change.id]?.commit ?? null, official: installed[change.id]?.official === true,
    selectionSha: selection.sha, ...(reviewer ? { reviewToken: await pluginReviewToken(env, reviewer.userId, change, selection.sha) } : {}), metadata: metadata ?? null, declaredNote: undeclaredNote, trustStatement,
    // following: whether the entry would follow the module's releases after this change. follow: whether this source's
    // releases can be followed at all, with the reason when they cannot; commit refuses a new follow without it.
    ...(change.action === "remove" ? {} : { following: document.modules.find((entry) => entry.id === change.id)?.follow === "stable", follow: await followAvailability(change.source!, env), followStatement }),
    allowlist: allowlist.state === "configured" ? "allowed" : allowlist.state,
  };
}

/**
 * Commit one change to lancerlogin.modules.json, optimistically on the blob the Admin reviewed. The request must carry the
 * `reviewToken` its review returned, so only the change that was reviewed can be committed (see pluginReviewToken).
 */
export async function commitPluginChange(env: PluginSelectionEnv, principal: Principal, input: Record<string, unknown>, installed: InstalledPlugins = externalModuleSources) {
  const change = readChangeInput(input, ["selectionSha", "trustConfirmed", "reviewToken"]);
  if (typeof input.selectionSha !== "string" || !commitPattern.test(input.selectionSha)) fail(400, "invalid_request", "Review the change before confirming it.");
  if (input.trustConfirmed !== undefined && input.trustConfirmed !== true) fail(400, "invalid_request", change.action === "remove" ? "Removal needs no trust confirmation." : "Send trustConfirmed as true, or leave it out.");
  // A signed-in Admin session on the dashboard origin is enough: since 2026-11-28 module changes need no password again.
  await requireReviewed(env, principal.userId, change, input.selectionSha as string, input.reviewToken);
  const db = env.DB ?? fail(503, "not_configured", "D1 is not linked.");
  if (await startedUpdate(env)) fail(409, "update_active", "A web update is in progress. Change modules after it finishes.");
  const selection = await readSelection(env);
  if (selection.sha !== input.selectionSha) fail(409, "selection_changed", "The module selection changed since you reviewed it. Review the change again.");
  const allowlist = await readAllowlist(env);
  if (change.source && !sourceAllowed(change.source, allowlist)) fail(403, "source_not_allowed", "This installation's source allowlist does not permit that module source.");
  const { document, previous } = proposedSelection(selection.document, change, installed, await modulePhases(db));
  const following = document.modules.find((entry) => entry.id === change.id)?.follow === "stable";
  // The trust acknowledgement is decided here from the selection just read, never from anything the request claims.
  if (trustRequired(change, previous, installed, following) && input.trustConfirmed !== true) fail(400, "trust_confirmation_required", change.action === "add" ? "Confirm that you trust this module's source and reviewed the pinned commit."
    : following && previous?.follow !== "stable" && (previous ? previous.source : installed[change.id]?.source) === change.source ? "Following releases installs this source's later releases without a review of each commit. Confirm that you trust the source."
    : "This update changes the module's source. Confirm that you trust the new source and reviewed the pinned commit.");
  // Holding a followed module at the version installed now names the commit this build runs. While the selection
  // points the module at another source that is not deployed yet, that commit belongs to the old repository.
  const running = installed[change.id];
  if (change.action === "upgrade" && previous?.follow === "stable" && !following && running && running.commit === change.commit && running.source !== change.source) fail(409, "source_change_pending", `${change.id} has a change of source that is not installed yet, so the version installed now cannot be held under the new source. Apply the pending change first, or hold a commit of the new source.`);
  // Releases can be followed only where they can be read. Checked whenever a change newly follows a source; an entry
  // that already follows this source is not refused because GitHub is unavailable now.
  if (change.action !== "remove" && following && !(previous?.follow === "stable" && previous.source === change.source)) {
    const follow = await followAvailability(change.source!, env);
    if (!follow.available) fail(409, "follow_unavailable", follow.reason!);
  }
  // Checked again at commit, so a direct request cannot pin a repository the review would refuse.
  if (change.action !== "remove") {
    const metadata = await readPluginMetadata(change.source!, change.commit!, change.id, env.RELEASE_VERSION, lookupToken(env));
    refuseMultipleModules(metadata);
    // Only a change that newly pins a commit is refused for incompatibility. Keeping the commit the selection already
    // pins, or pinning the commit this build already runs, stays possible, so an Admin can
    // still manage a module that a later LancerLogin no longer supports. Removal never reads the metadata.
    const alreadyPinned = previous?.source === change.source && previous?.commit === change.commit || running?.source === change.source && running?.commit === change.commit;
    if (!alreadyPinned) refuseIncompatible(metadata);
    await refuseSkippedUpgrade(db, change.id, metadata);
  }
  const short = (sha?: string) => sha ? sha.slice(0, 12) : "";
  const modeOnly = change.action === "upgrade" && previous?.commit === change.commit && previous?.source === change.source;
  const subject = change.action === "add" ? `Add plugin ${change.id} at ${short(change.commit)}${following ? ", following its releases" : ""}`
    : modeOnly ? following ? `Follow releases of plugin ${change.id} from ${short(change.commit)}` : `Hold plugin ${change.id} at ${short(change.commit)}`
    : change.action === "upgrade" ? following ? `Follow releases of plugin ${change.id} from ${short(change.commit)}` : `Pin plugin ${change.id} at ${short(change.commit)}`
    : `Remove plugin ${change.id}`;
  // A pasted token that can commit can also start workflows: refuse while the earlier update workflow, which runs the
  // repository's own scripts beside the Cloudflare credential, is still there. An earlier selection secret cannot start
  // workflows, so its commits need no such check.
  if (env.githubCredential?.selection === "stored") {
    try { await requireNoEarlierWorkflow(env, env.MODULE_SELECTION_TOKEN!); }
    catch (error) { if (error instanceof CredentialSaveError) fail(error.status, error.code, error.message); throw error; }
  }
  const body = { message: `${subject}\n\nRequested in LancerLogin Settings > Modules by Admin user ${principal.userId}.`, content: encodeBase64Text(serializeSelection(document)), branch: selectionBranch, ...(selection.present ? { sha: selection.sha } : {}) };
  const response = await privateGitHub(env, `/repos/${repository(env)}/contents/${selectionFileName}`, { method: "PUT", body: JSON.stringify(body) });
  if (response.status === 409 || response.status === 422) fail(409, "selection_changed", "The module selection changed in the private repository. Review the change again.");
  if (response.status === 404) { observeContentsAccess(env.MODULE_SELECTION_TOKEN!, false); fail(503, "selection_credential_permission", contentsPermissionMessage); }
  if (response.ok) observeContentsAccess(env.MODULE_SELECTION_TOKEN!, true);
  const result = response.ok ? await response.json().catch(() => undefined) as { content?: { sha?: string }; commit?: { sha?: string } } | undefined : undefined;
  if (!result?.content?.sha || !result.commit?.sha) fail(503, "commit_unconfirmed", "GitHub did not confirm the commit. Reload to see the current selection before trying again.");
  const now = new Date().toISOString(); const auditId = crypto.randomUUID();
  const metadata = { action: change.action, moduleId: change.id, source: change.source ?? previous?.source ?? null, commit: change.commit ?? null, previousCommit: previous?.commit ?? null, ...(change.action === "remove" ? {} : { follows: following }), selectionSha: result.content.sha, repositoryCommit: result.commit.sha };
  const statements = [
    db.prepare("INSERT INTO audit_log (id, installation_id, actor_user_id, action, target_type, target_id, metadata_json, created_at) VALUES (?, 'primary', ?, 'module_selection.changed', 'module_plugin', ?, ?, ?)").bind(auditId, principal.userId, change.id, JSON.stringify(metadata), now),
    // A prepared update pinned the previous selection; it must be prepared again.
    db.prepare("UPDATE web_update_requests SET state = 'expired', error_code = 'module_selection_changed', updated_at = ? WHERE installation_id = 'primary' AND state = 'prepared'").bind(now),
  ];
  if (db.batch) await db.batch(statements); else for (const statement of statements) await statement.run();
  return { committed: { action: change.action, id: change.id, commit: change.commit ?? null, ...(change.action === "remove" ? {} : { follows: following }), selectionSha: result.content.sha, repositoryCommit: result.commit.sha } };
}

export type PluginRelease = { tag: string; kind: "stable" | "beta"; commit: string; url: string | null };
/** A newer release that was passed over because this installation cannot run it, with the plugin's own reason. */
export type SkippedRelease = { tag: string; reason: string };
/** How many of a plugin's newest stable releases are checked for one this installation can run. */
export const compatibleReleaseSearchLimit = 5;
const releaseCompatibilityCache = new Map<string, PluginMetadata>();
const compatibilityKey = (source: string, commit: string, moduleId: string | null, coreVersion: string) => [source, commit, moduleId ?? "", coreVersion].join("\n");
/**
 * Whether this installation can run a plugin release, from what the plugin declares in package.json at that commit (its
 * module contract and Core range). A commit never changes and an isolate runs one LancerLogin release, so a definite
 * answer is kept for the isolate's life; one that could not be read is asked again.
 */
async function releaseCompatibility(source: string, commit: string, moduleId: string | null, coreVersion: string, github: ReturnType<typeof publicGitHub>): Promise<PluginMetadata> {
  const key = compatibilityKey(source, commit, moduleId, coreVersion);
  const cached = releaseCompatibilityCache.get(key);
  if (cached) return cached;
  const metadata = await readPluginMetadata(source, commit, moduleId, coreVersion, undefined, { listMigrations: false, github });
  if (metadata.state !== "unknown") { if (releaseCompatibilityCache.size >= 500) releaseCompatibilityCache.clear(); releaseCompatibilityCache.set(key, metadata); }
  return metadata;
}
const incompatibleReason = (metadata: PluginMetadata) => metadata.reason ?? "It is incompatible with this installation.";
/**
 * The newest published, immutable stable release of a plugin, resolved to its full commit SHA, for the Upgrade dialog to
 * offer, exactly as `npm run plugins:resolve -- --track stable` chooses it. Prereleases are never offered here. Other
 * hosts and private repositories report a reason instead, and the Admin enters the reviewed commit. Nothing is committed: the chosen commit goes through review (and, for an addition or a new
 * source, the trust acknowledgement) like any change.
 *
 * Releases are public, so `token` (from lookupToken) only raises GitHub's rate limit; see publicGitHub for the fixed
 * origin, refused redirects and the anonymous fallback. Only 429, or 403 with no remaining quota or a Retry-After, is
 * reported as a cooldown.
 */
export async function newestStableRelease(source: string, token?: string, installation?: { moduleId: string | null; coreVersion: string | undefined }): Promise<{ release: PluginRelease | null; reason?: string; skipped?: SkippedRelease }> {
  const url = new URL(source);
  if (url.hostname !== "github.com") return { release: null, reason: "Releases can be looked up only for github.com sources. Enter the commit you reviewed." };
  const [, owner, name] = url.pathname.replace(/\.git$/, "").split("/");
  const github = publicGitHub(token);
  const get = (path: string) => github(`/repos/${owner}/${name}${path}`);
  const unavailable = (response: Response | undefined) => ({ release: null, reason:
    response?.status === 404 ? "The module's releases were not found, or its repository is private. Enter the commit you reviewed."
    : response && githubCooldown(response) ? "GitHub requires a cooldown before releases can be looked up. Try again later, or enter the commit you reviewed."
    : response?.status === 403 ? "GitHub refused the release lookup. Enter the commit you reviewed."
    : "GitHub could not be reached to look up releases. Enter the commit you reviewed." });
  // The highest version wins, never the most recent publication, so read every page (bounded) before choosing.
  const releases: unknown[] = [];
  for (let page = 1; page <= 10; page++) {
    const response = await get(`/releases?per_page=100&page=${page}`);
    if (!response?.ok) return unavailable(response);
    const batch = await response.json().catch(() => undefined) as unknown;
    if (!Array.isArray(batch)) return unavailable(undefined);
    releases.push(...batch);
    if (batch.length < 100) break;
  }
  const ordered = orderedPluginReleases<{ tag_name?: unknown; html_url?: unknown }>(releases, "stable").filter((release) => typeof release.tag_name === "string");
  if (!ordered.length) return { release: null, reason: "No published, immutable stable release was found." };
  // The newest release this installation can run, going by what each release declares. Without an official LancerLogin
  // release to compare with, the newest is offered and review reports what it finds.
  const coreVersion = installation?.coreVersion && parseReleaseVersion(installation.coreVersion) ? installation.coreVersion : undefined;
  let skipped: SkippedRelease | undefined;
  for (const release of coreVersion ? ordered.slice(0, compatibleReleaseSearchLimit) : ordered.slice(0, 1)) {
    const tag = release.tag_name as string;
    const response = await get(`/commits/${encodeURIComponent(tag)}`);
    if (!response?.ok) return unavailable(response);
    const commit = (await response.json().catch(() => undefined) as { sha?: unknown } | undefined)?.sha;
    if (typeof commit !== "string" || !commitPattern.test(commit)) return unavailable(undefined);
    if (coreVersion) {
      const metadata = await releaseCompatibility(source, commit, installation!.moduleId, coreVersion, github);
      if (metadata.state === "incompatible") { skipped ??= { tag, reason: incompatibleReason(metadata) }; continue; }
    }
    const page = typeof release.html_url === "string" && release.html_url.startsWith(`https://github.com/${owner}/${name}/releases/`) ? release.html_url : null;
    return { release: { tag, kind: pluginReleaseKind(tag)!, commit, url: page }, ...(skipped ? { skipped } : {}) };
  }
  return { release: null, reason: `No release that this installation can run was found. ${skipped!.tag}: ${skipped!.reason}`, skipped };
}
/** A plugin repository's published releases and the commit each tag points to, read from api.github.com (see publicGitHub). */
type ReleaseIndex = { releases: Array<{ tag_name?: unknown; draft?: unknown; prerelease?: unknown; immutable?: unknown }>; tags: Map<string, string> };
export const releaseIndexTtlMs = 10 * 60_000;
const releaseIndexFailureTtlMs = 60_000;
const releaseIndexCache = new Map<string, { expires: number; value: Promise<ReleaseIndex | null> }>();
/** Whether this isolate has served Settings > Modules yet (see pluginManagementState). */
let pluginStateServed = false;
/** For tests: forget cached plugin release lookups. `newIsolate`: also as if this isolate had served no Settings > Modules request yet. */
export function clearPluginReleaseCache({ newIsolate = false } = {}): void { releaseIndexCache.clear(); releaseCompatibilityCache.clear(); pluginStateServed = !newIsolate; }
function githubRepository(source: string): { owner: string; name: string } | null {
  let url: URL;
  try { url = new URL(source); } catch { return null; }
  if (url.hostname !== "github.com") return null;
  const [, owner, name] = url.pathname.replace(/\.git$/, "").split("/");
  return owner && name && /^[A-Za-z0-9_.-]+$/.test(owner) && /^[A-Za-z0-9_.-]+$/.test(name) ? { owner, name } : null;
}
/**
 * `limits` is for a caller with a request budget (update preparation): it reads at most `maxPages` pages of releases and
 * of tags through the caller's own reader, and answers "truncated" when either list goes on, because an index that
 * stops early could miss the highest version or a tag's commit.
 */
async function readReleaseIndex(owner: string, name: string, token: string | undefined, limits?: { maxPages: number; github: ReturnType<typeof publicGitHub> }): Promise<ReleaseIndex | null | "truncated"> {
  const github = limits?.github ?? publicGitHub(token);
  let truncated = false;
  // Every page (bounded), so the highest version wins rather than the most recent publication.
  const pages = async (path: string): Promise<unknown[] | null> => {
    const items: unknown[] = [];
    for (let page = 1; page <= (limits?.maxPages ?? 10); page++) {
      const response = await github(`/repos/${owner}/${name}${path}?per_page=100&page=${page}`);
      // A failure, a refusal, a cooldown or a redirect: the latest version is unavailable and retried after a minute.
      if (!response?.ok) return null;
      const batch = await response.json().catch(() => undefined) as unknown;
      if (!Array.isArray(batch)) return null;
      items.push(...batch);
      if (batch.length < 100) break;
      if (limits && page === limits.maxPages) truncated = true;
    }
    return items;
  };
  const [releases, tags] = await Promise.all([pages("/releases"), pages("/tags")]);
  if (!releases || !tags) return null;
  if (truncated) return "truncated";
  const commits = new Map<string, string>();
  for (const tag of tags as Array<{ name?: unknown; commit?: { sha?: unknown } }>) if (typeof tag?.name === "string" && typeof tag.commit?.sha === "string" && commitPattern.test(tag.commit.sha)) commits.set(tag.name, tag.commit.sha);
  return { releases: releases.filter((release): release is ReleaseIndex["releases"][number] => Boolean(release) && typeof release === "object"), tags: commits };
}
/** Cached for ten minutes per repository; a failed lookup is retried after a minute. Never throws. Public data, so the cache is shared whichever credential read it. */
function cachedReleaseIndex(source: string, token: string | undefined): Promise<ReleaseIndex | null> {
  const repository = githubRepository(source);
  if (!repository) return Promise.resolve(null);
  const key = `${repository.owner}/${repository.name}`.toLowerCase(); const now = Date.now();
  const cached = releaseIndexCache.get(key);
  if (cached && cached.expires > now) return cached.value;
  const entry = { expires: now + releaseIndexTtlMs, value: (readReleaseIndex(repository.owner, repository.name, token) as Promise<ReleaseIndex | null>).catch(() => null) };
  void entry.value.then((index) => { if (!index) entry.expires = Date.now() + releaseIndexFailureTtlMs; });
  releaseIndexCache.set(key, entry);
  return entry.value;
}
/**
 * Whether a source's releases can be followed: only a public github.com repository whose releases LancerLogin can read
 * now (the same cached read the module list uses). Anything else carries the reason the dialog shows; the module is
 * then held at an exact commit. A repository with no release yet can be followed: its first release is installed.
 */
export async function followAvailability(source: string, env?: PluginSelectionEnv): Promise<{ available: boolean; reason?: string }> {
  if (!githubRepository(source)) return { available: false, reason: "Releases can be followed only for modules on github.com. This module is held at the exact commit instead." };
  if (await cachedReleaseIndex(source, lookupToken(env))) return { available: true };
  return { available: false, reason: "This module's releases could not be read: its repository is private, or GitHub did not answer. It cannot follow releases LancerLogin cannot read, so it is held at the exact commit instead." };
}
/** Whether a repository's release index is cached now, so reading it costs no GitHub request. */
function releaseIndexCached(source: string): boolean {
  const repository = githubRepository(source);
  const cached = repository ? releaseIndexCache.get(`${repository.owner}/${repository.name}`.toLowerCase()) : undefined;
  return Boolean(cached && cached.expires > Date.now());
}
/** The highest published release tag whose commit is exactly `commit`, or null for an unreleased commit. */
function releaseVersionAt(index: ReleaseIndex, commit: string | undefined): string | null {
  if (!commit) return null;
  const tags = index.releases.filter((release) => release.draft === false && typeof release.tag_name === "string" && pluginReleaseKind(release.tag_name) && index.tags.get(release.tag_name) === commit).map((release) => release.tag_name as string);
  return tags.sort((a, b) => compareReleaseVersions(b, a) ?? 0)[0] ?? null;
}
export type PluginVersionInfo = { version: string | null; latest: { tag: string; kind: "stable" | "beta"; commit: string | null } | null; latestUnavailable: boolean; updateAvailable: boolean; latestPending?: true; skipped?: SkippedRelease };
/**
 * How many plugins one Settings > Modules request may look up on GitHub (ledger N54). Each GitHub request costs the
 * Worker about 0.6 ms CPU and the first in an isolate several more: on the Free-limits test deployment the first request
 * after a deploy, looking up four plugins with 10 requests, took 10-19 ms against the 10 ms Workers Free allows. A
 * plugin whose lookups are cached, or already in flight, takes no slot; the others wait for the dashboard's follow-up
 * requests, which find the earlier ones cached. One plugin needs its releases and tags (one page each under 100) and the
 * package.json of a newer release or two: 2 to 4 GitHub requests, and at most 28 (ten pages of each list, five
 * package.json reads and an anonymous repeat per reader when GitHub rejects the stored credential).
 */
export const pluginLookupsPerRequest = 1;
/** One request's lookup slots: `admitted` are the plugin repositories it looks up; `deferred` says one had to wait. */
export type PluginLookupGate = { left: number; admitted: Set<string>; deferred: boolean };
export const pluginLookupGate = (slots = pluginLookupsPerRequest): PluginLookupGate => ({ left: slots, admitted: new Set(), deferred: false });
/** Whether this request may send GitHub requests for `source`'s repository: one slot covers all of them. No gate: always. */
function admitLookup(gate: PluginLookupGate | undefined, source: string): boolean {
  if (!gate) return true;
  const repository = githubRepository(source); if (!repository) return true;
  const key = `${repository.owner}/${repository.name}`.toLowerCase();
  if (gate.admitted.has(key)) return true;
  if (gate.left > 0) { gate.left--; gate.admitted.add(key); return true; }
  gate.deferred = true;
  return false;
}
/** The row of a plugin whose lookup waits for a later request: shown as being checked, never as an update. */
const pendingVersionInfo = (version: string | null): PluginVersionInfo => ({ version, latest: null, latestUnavailable: true, latestPending: true, updateAvailable: false });
/**
 * Current and latest versions of one plugin for Settings > Modules. The latest is the newest stable release, chosen exactly
 * as the Upgrade dialog chooses it (newestPluginRelease). Any failure, another host or a private repository reports
 * latestUnavailable instead of failing the status.
 */
export async function pluginVersionInfo(source: string, commit: string, env?: PluginSelectionEnv, moduleId: string | null = null, gate?: PluginLookupGate): Promise<PluginVersionInfo> {
  const token = lookupToken(env);
  if (!releaseIndexCached(source) && !admitLookup(gate, source)) return pendingVersionInfo(null);
  const index = await cachedReleaseIndex(source, token);
  if (!index) return { version: null, latest: null, latestUnavailable: true, updateAvailable: false };
  const version = releaseVersionAt(index, commit);
  const ordered = orderedPluginReleases(index.releases, "stable").filter((release) => typeof release.tag_name === "string");
  const entry = (release: (typeof ordered)[number] | undefined) => release ? { tag: release.tag_name as string, kind: pluginReleaseKind(release.tag_name)!, commit: index.tags.get(release.tag_name as string) ?? null } : null;
  let latest = entry(ordered[0]); let skipped: SkippedRelease | undefined;
  // Releases newer than the installed one are offered only if this installation can run them, going by what each
  // declares. Only a known release can be compared; an unreleased commit is not reported as outdated.
  const coreVersion = env?.RELEASE_VERSION && parseReleaseVersion(env.RELEASE_VERSION) ? env.RELEASE_VERSION : undefined;
  if (coreVersion && version) {
    const newer = ordered.filter((release) => compareReleaseVersions(release.tag_name as string, version) === 1);
    let offered: ReturnType<typeof entry> = null; const github = publicGitHub(token);
    for (const release of newer.slice(0, compatibleReleaseSearchLimit)) {
      const candidate = entry(release)!;
      if (candidate.commit && !releaseCompatibilityCache.has(compatibilityKey(source, candidate.commit, moduleId, coreVersion)) && !admitLookup(gate, source)) return pendingVersionInfo(version);
      const metadata = candidate.commit ? await releaseCompatibility(source, candidate.commit, moduleId, coreVersion, github) : undefined;
      if (metadata?.state === "incompatible") { skipped ??= { tag: candidate.tag, reason: incompatibleReason(metadata) }; continue; }
      offered = candidate; break;
    }
    // Nothing newer can be installed here: the installed release is the latest this installation is offered.
    if (newer.length && !offered) latest = { tag: version, kind: pluginReleaseKind(version)!, commit };
    else if (offered) latest = offered;
  }
  const updateAvailable = Boolean(latest && version && latest.commit !== commit && compareReleaseVersions(latest.tag, version) === 1);
  return { version, latest, latestUnavailable: false, updateAvailable, ...(skipped ? { skipped } : {}) };
}
/** The release tag at a commit of a plugin repository, or null when unknown or unavailable. */
export async function pluginVersionAt(source: string | undefined, commit: string | undefined, env?: PluginSelectionEnv, gate?: PluginLookupGate): Promise<string | null> {
  if (!source || !commit) return null;
  if (!releaseIndexCached(source) && !admitLookup(gate, source)) return null;
  const index = await cachedReleaseIndex(source, lookupToken(env));
  return index ? releaseVersionAt(index, commit) : null;
}

/**
 * Admin lookup for the Upgrade dialog: { id, source }, and optionally track, which can only be "stable". Read-only. The
 * stored selection credential, when usable, only raises GitHub's rate limit for these public reads; see newestStableRelease.
 */
export async function lookupPluginRelease(input: Record<string, unknown>, env?: PluginSelectionEnv) {
  if (Object.keys(input).some((key) => !["id", "source", "track"].includes(key))) fail(400, "invalid_request", "Only the module ID, source and release track are accepted.");
  // Adding a module looks up its release from the repository URL alone, before the module ID is known.
  if (input.id !== undefined && (typeof input.id !== "string" || !moduleIdPattern.test(input.id) || input.id.length > 64)) fail(400, "invalid_request", "Enter a module ID of lowercase letters, digits and single hyphens.");
  refuseUnknownTrack(input.track);
  let source: string;
  if (input.id === undefined) source = readNewSource(input.source);
  else try { source = parseModuleSource(input.source, input.id as string).href; }
  catch (error) { if (error instanceof SelectionError) fail(400, "invalid_request", error.message); throw error; }
  return newestStableRelease(source, lookupToken(env), { moduleId: (input.id as string | undefined) ?? null, coreVersion: env?.RELEASE_VERSION });
}

/**
 * GitHub requests one preparation may spend looking up plugin releases, and the most one plugin can need: its release
 * index (at most releasePinIndexPages pages each of releases and tags), five releases' package.json, and the installed
 * and starting commits' package.json. Every request that is really sent is counted, and a plugin is looked up only
 * while the budget still covers its worst case, so the total never passes the budget (plus one anonymous repeat when
 * GitHub rejects the credential). Workers Free allows about 50 subrequests an invocation and the rest of preparation
 * uses up to 11, so at least three plugins can be looked up from nothing. Cached answers cost nothing: Settings >
 * Modules has usually read the index and the newer releases already.
 */
export const releasePinLookupBudget = 34;
export const releasePinIndexPages = 2;
export const releasePinLookupCost = 2 * releasePinIndexPages + compatibleReleaseSearchLimit + 2;
/**
 * The plugin releases an update to `targetVersion` installs, for every plugin that follows its own releases:
 *  - each official plugin this installation does not pin itself (the floor is the commit this LancerLogin ships with);
 *  - each entry of the installation's selection that says "follow": "stable" (the floor is the entry's commit). The
 *    entries come from `selection`, the committed selection, or, when it cannot be read (no credential), from what
 *    this build was composed from. A held entry is never resolved.
 * For each, the pin is the newest of its five newest stable releases that the target LancerLogin can run, going by what
 * the release declares. `changed` says whether any differs from the commit installed now. A plugin whose releases
 * cannot be read, or with no release the target can run, gets no release: the update composes its floor, unless the
 * installation already runs another commit, which is then recorded without a tag so the update never takes the plugin
 * backwards. The same happens to plugins beyond the lookup budget, and to a plugin whose list of releases or tags is
 * longer than what is left of the budget can read (`deferred`): they stay on the installed release for this update, the response
 * names them, and their own Update, or the next update, moves them. Nothing here throws for a failed GitHub read. The controller
 * verifies every entry before composing it.
 */
export async function resolveReleasePins(env: PluginSelectionEnv, targetVersion: string, installed: InstalledPlugins = externalModuleSources, selection?: SelectionDocument | null): Promise<{ pins: ReleasePin[]; changed: boolean; deferred: string[] }> {
  const pins: ReleasePin[] = []; const deferred: string[] = []; let changed = false;
  if (!parseReleaseVersion(targetVersion)) return { pins, changed, deferred };
  const token = lookupToken(env); let spent = 0;
  const github = publicGitHub(token, () => { spent++; });
  type Candidate = { id: string; source: string; floor: string; current: InstalledPlugins[string] | undefined; followed: boolean };
  const candidates: Candidate[] = [];
  const listed = new Set(selection?.modules.map((entry) => entry.id) ?? []);
  for (const official of (officialModulePins as { modules?: Array<{ id: string; source: string; commit: string }> }).modules ?? []) {
    const current = installed[official.id];
    // Not composed here (the installation opted out of official modules), composed from another source, or listed in
    // the installation's own selection, whose entry decides: nothing is resolved for the official pin.
    if (!current || current.selected || current.source !== official.source || listed.has(official.id) || selection?.officialModules === false) continue;
    candidates.push({ id: official.id, source: official.source, floor: official.commit, current, followed: false });
  }
  if (selection) {
    // A module the build does not run yet, or runs from another source, has no installed commit to keep.
    for (const entry of selection.modules) if (entry.follow === "stable") candidates.push({ id: entry.id, source: entry.source, floor: entry.commit, current: installed[entry.id]?.source === entry.source ? installed[entry.id] : undefined, followed: true });
  } else for (const [id, current] of Object.entries(installed)) if (current.floor && current.selected) candidates.push({ id, source: current.source, floor: current.floor, current, followed: true });
  /** Looks one plugin up, reading at most `maxPages` pages each of its releases and tags. "truncated": its lists go on. */
  const lookup = async (candidate: Candidate, maxPages: number): Promise<"done" | "truncated"> => {
    const { id, source, floor, current } = candidate;
    const keepInstalled = () => { if (current && current.commit !== floor) pins.push({ id, source, commit: current.commit, tag: "" }); };
    let pin: ReleasePin | undefined;
    // Whatever goes wrong while one plugin is looked up, the others are still resolved and this one keeps its commit.
    try {
      // A cached index costs nothing. Otherwise it is read here, through the counted reader and within the page limit,
      // and cached only when it is complete.
      let index: ReleaseIndex | null;
      if (releaseIndexCached(source)) index = await cachedReleaseIndex(source, token);
      else {
        const repository = githubRepository(source)!;
        const read = await readReleaseIndex(repository.owner, repository.name, token, { maxPages, github });
        if (read === "truncated") return "truncated";
        if (read) releaseIndexCache.set(`${repository.owner}/${repository.name}`.toLowerCase(), { expires: Date.now() + releaseIndexTtlMs, value: Promise.resolve(read) });
        index = read;
      }
      for (const release of index ? orderedPluginReleases(index.releases, "stable").slice(0, compatibleReleaseSearchLimit) : []) {
        const tag = release.tag_name; const commit = typeof tag === "string" ? index!.tags.get(tag) : undefined;
        if (typeof tag !== "string" || !commit) break;
        const metadata = await releaseCompatibility(source, commit, id, targetVersion, github);
        if (metadata.state === "incompatible") continue;
        // Compatibility that cannot be read is not guessed.
        if (metadata.state === "compatible") pin = { id, source, commit, tag };
        break;
      }
      // A followed entry never goes below the commit it starts from. The controller decides that; here a release that is
      // plainly older than that commit's version is not recorded, so the update card does not name it.
      if (pin && candidate.followed && pin.commit !== floor) {
        const floorVersion = (await releaseCompatibility(source, floor, id, targetVersion, github)).version;
        if (floorVersion && compareReleaseVersions(pin.tag, floorVersion) === -1) pin = undefined;
      }
      // The same version at another commit (a shipped commit beside its release tag) is not a change to install.
      if (pin && current && pin.commit !== current.commit) changed ||= `v${(await releaseCompatibility(source, current.commit, id, targetVersion, github)).version}` !== pin.tag;
    } catch { pin = undefined; }
    if (pin) pins.push(pin);
    // No release could be resolved (GitHub unavailable, or none the target can run) and the installation already
    // runs a release other than the floor: record the installed commit, without a tag, so the update never takes the
    // plugin back to its floor. The controller finds its release.
    else keepInstalled();
    return "done";
  };
  const defer = ({ id, source, floor, current }: Candidate) => { deferred.push(id); if (current && current.commit !== floor) pins.push({ id, source, commit: current.commit, tag: "" }); };
  const truncated: Candidate[] = [];
  for (const candidate of candidates.slice(0, maximumReleasePins)) {
    if (!githubRepository(candidate.source)) continue;
    if (releasePinLookupBudget - spent < releasePinLookupCost) { defer(candidate); continue; }
    if (await lookup(candidate, releasePinIndexPages) === "truncated") truncated.push(candidate);
  }
  // A plugin with more releases or tags than two pages hold would otherwise be skipped by every preparation, its own
  // Update included. What is left of the budget goes to such plugins, in order: when one is the only plugin that
  // needed a lookup, that is nearly all of it. The read stays bounded by the budget and by ten pages a list.
  for (const candidate of truncated) {
    const pages = Math.min(10, Math.floor((releasePinLookupBudget - spent - (compatibleReleaseSearchLimit + 2)) / 2));
    if (pages <= releasePinIndexPages || await lookup(candidate, pages) === "truncated") defer(candidate);
  }
  return { pins, changed, deferred };
}

export type RequiredMigration = { id: string; label: string; plugin: { source: string; commit: string } | null };
/**
 * Modules that moved out of LancerLogin into plugins, that this installation uses, and that the next build would not
 * compose: the committed selection plus the official modules (or, without a readable selection, the plugins installed now).
 * Updating without the plugin would stop the module, so preparation refuses until the Admin keeps or removes it.
 */
export async function requiredModuleMigrations(env: PluginSelectionEnv, installed: InstalledPlugins = externalModuleSources, read: () => Promise<SelectionSnapshot> = () => readSelection(env)): Promise<RequiredMigration[]> {
  const db = env.DB ?? fail(503, "not_configured", "D1 is not linked.");
  let selection: SelectionSnapshot | null = null;
  if (selectionCredentialState(env).state === "ready") selection = await read().catch(() => null);
  // A build composed before plugin management recorded no origin; its unlisted plugins were official.
  const official = Object.entries(installed).filter(([, value]) => value.official === true || value.official === undefined && value.selected === undefined).map(([id]) => id);
  const composed = new Set(selection ? [...(selection.document.officialModules !== false ? official : []), ...selection.document.modules.map((entry) => entry.id)] : Object.keys(installed));
  const query = async (sql: string, params: readonly unknown[] = []) => (await db.prepare(sql).bind(...params).all<Record<string, unknown>>()).results ?? [];
  return (await extractedModulesInUse(query, composed)).map((module) => {
    const plugin = knownModule(module.id);
    return { id: module.id, label: module.label, plugin: plugin ? { source: plugin.source, commit: plugin.commit } : null };
  });
}
/** `read` lets a caller that reads the selection anyway (update preparation) share that one read. */
export async function requireNoModuleMigration(env: PluginSelectionEnv, installed?: InstalledPlugins, read?: () => Promise<SelectionSnapshot>): Promise<void> {
  const required = await requiredModuleMigrations(env, installed, read);
  if (required.length) fail(409, "module_migration_required", `${required.map((module) => module.label).join(" and ")} ${required.length === 1 ? "is" : "are"} in use and now ${required.length === 1 ? "a separate module" : "separate modules"}. Keep ${required.length === 1 ? "it" : "them"} by adding ${required.length === 1 ? "it" : "them"} in Settings > Modules, or turn ${required.length === 1 ? "it" : "them"} off there, before updating.`);
}
