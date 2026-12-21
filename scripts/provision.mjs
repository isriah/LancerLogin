// Create, resume and upgrade an installation through the launcher (scripts/launch.mjs). This is the logic that
// .github/workflows/provision-template.yml holds as workflow steps, moved into the release so a fix or a new rule
// reaches every installation with the release instead of with a hand-copied workflow file.
//
// provisionPreflight runs before npm ci, so it uses Node built-ins, this checkout's own files and Cloudflare's API in
// place of Wrangler. It changes nothing in the cloud. provisionDeploy runs after the secret-free build phase. It repeats
// every read-only check first (the build phase ran dependency and plugin code, so nothing it could have written decides
// what is created or rotated here) and only then makes changes.
import { createHash, randomBytes } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { compareReleaseVersions, parseReleaseVersion } from "../packages/shared/src/release-policy.mjs";
import { resolveDatabaseName } from "./database-identity.mjs";
import { buildProvisionConfig } from "./prepare-cloudflare-provision.mjs";
import { bindPagesApi, writePagesOutput } from "./prepare-pages-proxy.mjs";
import { credentialHelp, parseTokenExpiration, tokenExpirationHeader, verifyDispatchCredential, verifySelectionCredential } from "./refresh-web-update-credential.mjs";
import { safeErrorCode, warningAnnotation } from "./workflow-annotations.mjs";
import { Stop, controllerDirectory, releaseKind, runChild, withoutSecrets, workerConfigPath, wranglerScript } from "./launch.mjs";

const noticeAnnotation = (code, message) => `::notice title=${code}::${String(message).replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`;
const requiredWorkerSecrets = ["SESSION_KEY", "INTEGRATION_KEY", "BOOTSTRAP_CODE_HASH"];
const subdomainPattern = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const defaultIo = () => ({
  request: fetch, run: runChild, log: (line) => console.log(line),
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)), now: () => Date.now(),
  // Where preflight reads the release checkout and the plugin selection, and writes the plugin releases it resolved.
  releases: { root: ".", selectionPath: resolve(controllerDirectory, "lancerlogin.modules.json"), directory: ".provision", token: process.env.GH_TOKEN || process.env.GITHUB_TOKEN },
});
export const officialListFile = "official-modules.resolved.json";
export const followedListFile = "followed-modules.resolved.json";
/**
 * Resolves, for the build phase, the commit of every plugin that follows its releases (official plugins, and selection
 * entries with "follow": "stable"), as the update controller does for a dashboard update. `pluginCommits` is what the
 * installation runs, from the Worker's settings or its /health (inspectInstallation): with it a plugin is never composed
 * below the commit the installation runs, and that commit is composed again only as the floor or a checked release.
 * Without it (create, or a Worker that does not answer) a plugin whose releases cannot be read is composed at its
 * shipped or starting commit, as before. Read-only on GitHub, with the workflow's own token when the job has one, sent
 * to api.github.com alone. Stops the run only when an installed release above its floor cannot be checked again
 * (plugin_installed_unreadable or _unverified); otherwise, if nothing can be written, the build resolves the
 * releases itself.
 */
export async function resolvePluginReleases(pluginCommits, io = defaultIo()) {
  const files = io.releases;
  if (!files) return undefined;
  try {
    const { followOfficialReleases, followSelectionReleases, githubGet, publicReadToken } = await import("./official-module-releases.mjs");
    const { parseSelectionFile } = await import("../packages/shared/src/module-selection.ts");
    const token = publicReadToken({ GH_TOKEN: files.token });
    const get = (url) => githubGet(url, token, { request: io.request, wait: io.sleep });
    const coreVersion = JSON.parse(await readFile(resolve(files.root, "package.json"), "utf8")).version;
    const official = JSON.parse(await readFile(resolve(files.root, "scripts/official-modules.json"), "utf8"));
    // A missing or invalid selection is composition's to report; nothing is followed from it here.
    let selection;
    try { selection = parseSelectionFile(await readFile(files.selectionPath, "utf8")); } catch { selection = undefined; }
    const resolved = { official: await followOfficialReleases({ official, coreVersion, get, log: io.log, installed: pluginCommits }), followed: await followSelectionReleases({ selection, coreVersion, get, log: io.log, installed: pluginCommits }) };
    await mkdir(resolve(files.root, files.directory), { recursive: true });
    await writeFile(resolve(files.root, files.directory, officialListFile), JSON.stringify(resolved.official));
    await writeFile(resolve(files.root, files.directory, followedListFile), JSON.stringify(resolved.followed));
    return resolved;
  } catch (error) {
    // A module installed above its floor whose commit could not be checked again: the build would resolve it without
    // knowing what is installed, so the run stops here, before any change.
    if (Object.hasOwn(installedPluginStops, String(error?.message))) throw new Stop(error.message, installedPluginStops[error.message]);
    io.log("The plugin releases could not be resolved before the build; the build resolves them itself.");
    return undefined;
  }
}
const installedPluginStops = {
  plugin_installed_unreadable: "Stopped before any change because GitHub could not be read for a module, named in the log above, that this installation runs at a release newer than its floor, so that release could not be checked before it is installed again. Run this workflow again in a few minutes. If the module's repository was renamed, deleted or made private, hold the module at a commit in lancerlogin.modules.json, or remove it, first.",
  plugin_installed_unverified: "Stopped before any change because this installation runs a commit of a module, named in the log above, that is not a published stable release of its repository and is newer than the release this run would install. It is not installed again unchecked, and the older release would take the module backwards. Publish a release of that commit, or hold the module at a commit in lancerlogin.modules.json, then run this workflow again.",
};

/** One Cloudflare API read or write in the selected account. Never throws: status 0 is a network failure. */
function cloudflare(env, io) {
  const origin = `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}`;
  const call = async (path, init = {}) => {
    let response;
    try { response = await io.request(`${origin}${path}`, { ...init, headers: { authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`, ...init.headers }, redirect: "error", signal: AbortSignal.timeout(30_000) }); }
    catch { return { status: 0, body: undefined }; }
    let body;
    try { body = await response.json(); } catch { body = undefined; }
    return { status: response.status, body };
  };
  call.origin = origin;
  return call;
}
const failedRead = (what, status) => new Stop("cloudflare_request_failed", `Cloudflare did not return ${what} (HTTP ${status || "000"}): check CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN, then run this workflow again.`);

/** The release a Worker reports on /health, when it is an official version. */
export function installedRelease(health) {
  const version = health && typeof health === "object" ? health.releaseVersion : undefined;
  return typeof version === "string" && !version.startsWith("v") && parseReleaseVersion(version) ? version : undefined;
}
/** The same release as Cloudflare's Worker settings record it: the one plain-text RELEASE_VERSION variable. */
export function configuredRelease(settings) {
  const bindings = settings && settings.success === true && Array.isArray(settings.result?.bindings) ? settings.result.bindings.filter((binding) => binding?.name === "RELEASE_VERSION") : [];
  return bindings.length === 1 && bindings[0].type === "plain_text" ? installedRelease({ releaseVersion: bindings[0].text }) : undefined;
}
/**
 * What a Worker's /health says after this run deployed tag: "ready" when it answers as that release in the ready mode;
 * otherwise "release:<version>", "mode:<mode>" or "no_answer". Every release since 2.0.0 reports mode ready whenever its
 * D1 database is bound: before the first Admin exists, in maintenance and during a web update alike. Only a Worker
 * without its database reports unconfigured, so ready is the one accepted mode for create, resume and upgrade.
 */
export function deployedState(health, tag) {
  if (!health || typeof health !== "object" || Array.isArray(health) || health.service !== "lancerlogin-api") return "no_answer";
  const version = health.releaseVersion;
  if (typeof version !== "string" || `v${version}` !== tag) return `release:${typeof version === "string" && /^[0-9A-Za-z.+-]{1,80}$/.test(version) ? version : "unknown"}`;
  const mode = health.ok === true ? health.mode : "not ok";
  if (mode !== "ready") return `mode:${typeof mode === "string" && /^[a-z _-]{1,40}$/.test(mode) ? mode : "unknown"}`;
  return "ready";
}

/** The request and the secrets' shape, before anything is read. */
export function validateProvisionRequest(env, request) {
  const token = env.CLOUDFLARE_API_TOKEN ?? ""; const setupCode = env.LANCERLOGIN_SETUP_CODE ?? "";
  if (env.REPOSITORY_PRIVATE !== "true") throw new Stop("private_repository_required", "Cloudflare deployment is allowed only from an adopter-owned private repository: make this repository private, or create a private repository from the template, then run this workflow there.");
  if (!token) throw new Stop("cloudflare_token_required", "CLOUDFLARE_API_TOKEN is not set: create an Account API token in the Cloudflare dashboard (Manage account > Account API tokens) and store it as a production environment secret.");
  if (!token.startsWith("cfat_")) throw new Stop("account_token_required", "CLOUDFLARE_API_TOKEN is not an Account API token (those start with cfat_). A user API token from My Profile does not work: in the Cloudflare dashboard open Manage account > Account API tokens, create the token there, and replace the production environment secret.");
  if ((env.CLOUDFLARE_ACCOUNT_ID ?? "").length !== 32) throw new Stop("cloudflare_account_id_invalid", "CLOUDFLARE_ACCOUNT_ID must be the 32-character ID of the Cloudflare account (the part after dash.cloudflare.com/ in the dashboard address), not a zone ID: replace the production environment secret.");
  // Resume and upgrade need the setup code only while it is used; the installation's state decides that later.
  if (request.operation === "create" && setupCode.length < 16) throw new Stop("setup_code_required", "LANCERLOGIN_SETUP_CODE must be a production environment secret of at least 16 characters for create: add a unique password-manager-generated value, then run this workflow again.");
  if (setupCode && setupCode.length < 16) throw new Stop("setup_code_too_short", "LANCERLOGIN_SETUP_CODE must be at least 16 characters: replace the production environment secret with a longer value, or remove it when no first Admin is still to be created.");
}

/**
 * The optional dashboard update tokens, checked before any cloud change. A token GitHub rejects, or one this release
 * does not accept, never stops resume or upgrade: the run warns and continues as if the token were not set, and nothing
 * is uploaded, so the Worker keeps the credential it already has and Settings > Updates > Setup reports that one as
 * expired or rejected. Only create stops, before anything exists, so a mistyped token is noticed at once.
 *
 * Returns { state: "missing" | "skipped" | "configured", reason?, selection?: "missing" | "skipped" | "configured" }.
 */
export async function checkUpdateCredential(env, request, io = defaultIo()) {
  const operation = request.operation; const tag = env.RELEASE_TAG;
  const dispatchToken = env.LANCERLOGIN_WEB_UPDATE_TOKEN ?? "";
  let selectionToken = env.LANCERLOGIN_MODULE_SELECTION_TOKEN ?? "";
  if (!dispatchToken) {
    if (selectionToken) io.log(warningAnnotation("selection_credential_skipped", "LANCERLOGIN_MODULE_SELECTION_TOKEN is not installed until LANCERLOGIN_WEB_UPDATE_TOKEN is also set."));
    io.log(warningAnnotation("dispatch_credential_not_configured", "LANCERLOGIN_WEB_UPDATE_TOKEN is not set, so dashboard updates are not set up yet. The installation continues without them; the run summary lists the steps to set them up."));
    return { state: "missing" };
  }
  let selection = selectionToken ? "configured" : "missing";
  const deleteInstead = "To keep updating with this workflow instead, delete the secret LANCERLOGIN_WEB_UPDATE_TOKEN, which also stops this warning.";
  const offUntilFixed = `One-click updates from the dashboard are off until that is fixed and Refresh web update credential has run. ${deleteInstead}`;
  const kept = "It was not installed, and the dashboard keeps the token it already has. Run Refresh web update credential later to install it.";
  const createFix = "fix it, or delete the secret LANCERLOGIN_WEB_UPDATE_TOKEN to install without one-click updates, then run create again.";
  const createLater = "run create again later, or delete the secret LANCERLOGIN_WEB_UPDATE_TOKEN first to install without one-click updates.";
  // skipToken(code, what is wrong, what that means and the fix for resume and upgrade, the fix for create)
  const skipToken = (code, wrong, fix, forCreate) => {
    if (operation === "create") throw new Stop(code, `${wrong} Create stopped before any change. The token is optional: ${forCreate}`);
    io.log(warningAnnotation(code, `${wrong} The token is optional, so this ${operation} continues as if it were not set. ${fix}`));
    return { state: "skipped", reason: code };
  };
  // skipSelection(code, what is wrong): the dashboard update token is still checked and installed.
  const skipSelection = (code, wrong) => {
    if (operation === "create") throw new Stop(code, `${wrong} Create stopped before any change. The token is optional: fix it, or delete the secret LANCERLOGIN_MODULE_SELECTION_TOKEN to install without dashboard plugin management, then run create again.`);
    io.log(warningAnnotation(code, `${wrong} The token is optional, so this ${operation} continues as if it were not set, and the dashboard keeps the plugin management token it already has. To fix it, replace the secret LANCERLOGIN_MODULE_SELECTION_TOKEN with a token that has Contents: Read and write on only this repository, then run Refresh web update credential. To stop this warning instead, delete the secret.`));
    selectionToken = ""; selection = "skipped";
  };
  // One read of the repository tells a rejected token from GitHub being unavailable, which the release's own check below cannot.
  const readProblem = async (token) => {
    let response;
    try { response = await io.request(`https://api.github.com/repos/${env.LANCERLOGIN_UPDATE_REPOSITORY}`, { headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "LancerLogin", "x-github-api-version": "2026-03-10" }, redirect: "error", signal: AbortSignal.timeout(30_000) }); }
    catch { return { problem: "unavailable", status: "000" }; }
    if (response.status === 401) return { problem: "rejected", status: "401" };
    if (response.status >= 500) return { problem: "unavailable", status: String(response.status) };
    try { parseTokenExpiration(response.headers.get(tokenExpirationHeader)); } catch { return { problem: "unreadable", status: String(response.status) }; }
    return { status: String(response.status) };
  };
  const dispatch = await readProblem(dispatchToken);
  if (dispatch.problem === "rejected") return skipToken("dispatch_credential_rejected", "GitHub rejected LANCERLOGIN_WEB_UPDATE_TOKEN, the token for one-click dashboard updates: it has expired or been revoked.", `One-click updates from the dashboard are off until you replace it: create a new fine-grained token, store it as LANCERLOGIN_WEB_UPDATE_TOKEN, then run Refresh web update credential. ${deleteInstead}`, "replace the secret LANCERLOGIN_WEB_UPDATE_TOKEN with a new fine-grained token, or delete the secret to install without one-click updates, then run create again.");
  if (dispatch.problem === "unavailable") return skipToken("dispatch_credential_check_unavailable", `GitHub did not answer the check of LANCERLOGIN_WEB_UPDATE_TOKEN (HTTP ${dispatch.status}), so the token could not be verified.`, kept, createLater);
  if (dispatch.problem === "unreadable") return skipToken("token_expiration_unreadable", "GitHub reported the expiry of LANCERLOGIN_WEB_UPDATE_TOKEN in an unexpected format.", kept, createLater);
  if (selectionToken) {
    const read = await readProblem(selectionToken);
    if (read.problem === "rejected") skipSelection("selection_credential_rejected", "GitHub rejected LANCERLOGIN_MODULE_SELECTION_TOKEN, the token for dashboard plugin management: it has expired or been revoked.");
    else if (read.problem === "unavailable") skipSelection("selection_credential_check_unavailable", `GitHub did not answer the check of LANCERLOGIN_MODULE_SELECTION_TOKEN (HTTP ${read.status}), so the token could not be verified.`);
    else if (read.problem === "unreadable") skipSelection("token_expiration_unreadable", "GitHub reported the expiry of LANCERLOGIN_MODULE_SELECTION_TOKEN in an unexpected format.");
  }
  // This release's own check: repository access, the update workflow and, when set, the plugin token.
  const help = credentialHelp(env);
  const verifyRelease = async () => {
    const target = { ...env, LANCERLOGIN_MODULE_SELECTION_TOKEN: selectionToken };
    try {
      const expiry = (label, value) => value ? `${label} expires ${value}.` : `${label} has no expiration date.`;
      const checked = await verifyDispatchCredential(target, io.request);
      const plugin = await verifySelectionCredential(target, io.request);
      io.log([expiry("The GitHub token", checked.expiresAt), ...(plugin ? [expiry("The plugin selection token", plugin.expiresAt)] : [])].join(" "));
      return undefined;
    } catch (error) {
      const code = safeErrorCode(error, "");
      return { code, detail: help[code] };
    }
  };
  let failure = await verifyRelease();
  if (failure?.code.startsWith("selection_credential_")) {
    skipSelection(failure.code, failure.detail ?? `LancerLogin ${tag} did not accept LANCERLOGIN_MODULE_SELECTION_TOKEN.`);
    failure = await verifyRelease();
  }
  if (failure) {
    // Not about the optional tokens: this stops every operation.
    if (failure.code === "private_repository_required") throw new Stop(failure.code, failure.detail);
    return skipToken(failure.code || "dispatch_credential_check_failed", failure.detail ?? `LancerLogin ${tag} did not accept LANCERLOGIN_WEB_UPDATE_TOKEN.`, offUntilFixed, createFix);
  }
  return { state: "configured", selection };
}

/** The Account API token must be active in the selected account. Every failure stops the run. */
export async function verifyAccountToken(env, io = defaultIo()) {
  const { status, body } = await cloudflare(env, io)("/tokens/verify");
  // Cloudflare's error codes are listed, not interpreted: its API documentation does not define them for this request,
  // so the advice follows the HTTP status.
  const codes = Array.isArray(body?.errors) ? body.errors.map((error) => error?.code).filter((code) => Number.isSafeInteger(code)).join(" ") : "";
  const seen = `HTTP ${status === 0 ? "000" : status}; codes: ${codes || "none"}`;
  const newToken = "create a new Account API token in the Cloudflare dashboard (Manage account > Account API tokens) with the four permissions listed at https://isriah.github.io/LancerLogin/setup.html#cloudflare-token, replace the production environment secret CLOUDFLARE_API_TOKEN with it, then run this workflow again.";
  // Authentication failed: the usual cause for an installation updated months after setup is a token that expired or
  // was deleted. A token used with another account's ID fails the same way.
  if (status === 401) throw new Stop("cloudflare_token_rejected", `Cloudflare did not accept CLOUDFLARE_API_TOKEN (${seen}). The token has probably expired or been deleted, which is the usual cause when this installation was set up or last updated a while ago: ${newToken} If the token is new, check instead that CLOUDFLARE_ACCOUNT_ID names the account that owns it.`);
  if (status === 0 || status === 429 || status >= 500) throw new Stop("cloudflare_token_check_unavailable", `Cloudflare did not answer the check of CLOUDFLARE_API_TOKEN (${seen}), so the token could not be verified and nothing was changed: run this workflow again in a few minutes.`);
  if (status !== 200) throw new Stop("cloudflare_token_rejected", `Cloudflare refused CLOUDFLARE_API_TOKEN for CLOUDFLARE_ACCOUNT_ID (${seen}): check that CLOUDFLARE_ACCOUNT_ID names the account that owns the Account API token (Manage account > Account API tokens in that account) and that the token is active. If the token has expired or been deleted, ${newToken}`);
  const tokenStatus = body?.success === true && typeof body.result?.status === "string" ? body.result.status : "";
  if (tokenStatus !== "active") {
    const reported = tokenStatus && /^[a-z_]{1,20}$/.test(tokenStatus) ? `Cloudflare reports CLOUDFLARE_API_TOKEN as ${tokenStatus}, not active` : "Cloudflare did not report CLOUDFLARE_API_TOKEN as active";
    throw new Stop("account_token_invalid", `${reported}. An expired or disabled token cannot deploy: ${newToken}`);
  }
}

/**
 * Read-only list requests, so a missing permission or account setting stops the run before anything is created.
 * Returns the account's workers.dev subdomain: the Worker API is served at <slug>-api.<subdomain>.workers.dev.
 */
export async function checkAccountPermissions(env, io = defaultIo()) {
  const cf = cloudflare(env, io);
  const missing = (what, permission) => new Stop("cloudflare_permission_missing", `CLOUDFLARE_API_TOKEN cannot read ${what} in this account: in the Cloudflare dashboard open Manage account > Account API tokens, edit the token to add ${permission}, then run this workflow again.`);
  for (const [path, what, permission] of [["/workers/scripts", "Workers scripts", "Workers Scripts: Edit"], ["/d1/database?per_page=1", "D1 databases", "D1: Edit"], ["/pages/projects", "Pages projects", "Cloudflare Pages: Edit"]]) {
    const { status, body } = await cf(path);
    if (status === 401 || status === 403) throw missing(what, permission);
    if (status !== 200 || body?.success !== true) throw new Stop("cloudflare_request_failed", `Cloudflare did not list ${what} (HTTP ${status || "000"}): check CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN, then run this workflow again.`);
  }
  const { status, body } = await cf("/workers/subdomain");
  if (status === 401 || status === 403) throw missing("the workers.dev subdomain", "Workers Scripts: Edit");
  const subdomain = status === 200 && body?.success === true ? body.result?.subdomain : undefined;
  if (typeof subdomain !== "string" || !subdomain) throw new Stop("workers_subdomain_required", "This Cloudflare account has no workers.dev subdomain yet, so the Worker API would have no address: in the Cloudflare dashboard open Workers & Pages, set the account's workers.dev subdomain, then run this workflow again.");
  io.log("The token can read Workers, D1 and Pages, and the account has a workers.dev subdomain.");
  return subdomain;
}

/** The account's D1 databases with this name, from Cloudflare's API (the list Wrangler's d1 list gives). */
async function listDatabases(cf, name) {
  const found = [];
  for (let page = 1; page <= 50; page++) {
    const { status, body } = await cf(`/d1/database?name=${encodeURIComponent(name)}&per_page=100&page=${page}`);
    if (status !== 200 || body?.success !== true || !Array.isArray(body.result)) throw failedRead("the D1 databases", status);
    found.push(...body.result);
    if (body.result.length < 100) break;
  }
  return found.filter((database) => database?.name === name);
}
/** Writes .provision/wrangler.json for the builds and the deployment, and returns whether the D1 database exists. */
async function prepareWorkerConfig(env, cf) {
  const slug = env.INSTALLATION_SLUG;
  let databaseName;
  try { databaseName = resolveDatabaseName(slug, env.DATABASE_NAME); }
  catch { throw new Stop("fixed_database_name_invalid", "LANCERLOGIN_DATABASE_NAME must be a lowercase D1 database name that ends in -data: correct or remove the variable."); }
  const version = JSON.parse(await readFile("package.json", "utf8")).version;
  let result;
  try { result = buildProvisionConfig(slug, await listDatabases(cf, databaseName), version, env.DATABASE_NAME); }
  catch (error) {
    if (error instanceof Stop) throw error;
    throw new Stop("worker_configuration_invalid", /placement region/i.test(error?.message ?? "") ? "LANCERLOGIN_WORKER_PLACEMENT_REGION must be aws:, gcp: or azure: followed by a region, for example aws:us-east-1: correct the variable, or remove it to use Smart Placement." : "The Worker configuration could not be prepared for this slug and release: check the installation slug and the LANCERLOGIN_ variables, then run this workflow again.");
  }
  await mkdir(resolve(workerConfigPath, ".."), { recursive: true });
  await writeFile(workerConfigPath, `${JSON.stringify(result.config, null, 2)}\n`, { mode: 0o600 });
  return { d1: result.state, databaseName, databaseId: result.config.d1_databases?.find((binding) => binding.binding === "DB")?.database_id, version };
}
/** One read-only D1 statement over HTTPS, as a JSON body: never shell text, argv or runner logs. */
function d1Reader(cf, databaseId) {
  return async (sql, params = []) => {
    const { status, body } = await cf(`/d1/database/${databaseId}/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(params.length ? { sql, params } : { sql }) });
    if (status !== 200 || body?.success !== true || !Array.isArray(body.result) || body.result.some((entry) => entry?.success === false)) throw new Stop("database_request_failed", `Cloudflare did not answer a read of the installation's D1 database (HTTP ${status || "000"}), so nothing was changed: check that CLOUDFLARE_API_TOKEN has D1: Edit, then run this workflow again.`);
    return body.result[0]?.results ?? [];
  };
}
const listed = (values) => values.join(", ");

/**
 * Everything the run needs to know about the installation before it changes anything, read-only: which resources exist,
 * the update track and installed release (an older release is never deployed over a newer one), and whether the first
 * Admin exists. Stops on a collision, an incomplete installation, a refused beta or a downgrade.
 */
export async function inspectInstallation(env, request, subdomain, io = defaultIo()) {
  const cf = cloudflare(env, io); const slug = env.INSTALLATION_SLUG; const operation = request.operation; const tag = env.RELEASE_TAG;
  const prepared = await prepareWorkerConfig(env, cf);
  const { d1, databaseName, databaseId } = prepared;
  const exists = async (path, what) => {
    const { status, body } = await cf(path);
    if (status === 404) return { state: "missing" };
    if (status !== 200 || body?.success !== true) throw failedRead(what, status);
    return { state: "exists", body };
  };
  const pages = (await exists(`/pages/projects/${slug}-dashboard`, `the Pages project ${slug}-dashboard`)).state;
  const workerRead = await exists(`/workers/scripts/${slug}-api/settings`, `the Worker ${slug}-api`);
  const worker = workerRead.state;
  let workerSecrets = "missing";
  // Each plugin's commit: from the Worker's settings (PLUGIN_COMMITS_* variables) when its /health says they record
  // what it was built with, else as its /health lists them (every plugin, then); when /health does not answer, from
  // the settings if they have them. Undefined when there is no Worker or neither says.
  let pluginCommits; let recordedCommits;
  if (worker === "exists") {
    recordedCommits = (await import("./official-module-releases.mjs")).pluginCommitsFromSettings(workerRead.body?.result?.bindings);
    const { status, body } = await cf(`/workers/scripts/${slug}-api/secrets`);
    if (status !== 200 || body?.success !== true || !Array.isArray(body.result)) throw failedRead(`the secret names of the Worker ${slug}-api`, status);
    const names = new Set(body.result.map((entry) => entry?.name));
    workerSecrets = requiredWorkerSecrets.every((name) => names.has(name)) ? "exists" : "missing";
  }
  const existing = []; const missing = [];
  (d1 === "exists" ? existing : missing).push(`the D1 database ${databaseName}`);
  (pages === "exists" ? existing : missing).push(`the Pages project ${slug}-dashboard`);
  (worker === "exists" ? existing : missing).push(`the Worker ${slug}-api`);
  if (operation === "create") {
    if (existing.length) throw new Stop("installation_resources_exist", `Create stopped before any change because this Cloudflare account already has ${listed(existing)}. If an earlier create with the slug ${slug} stopped partway, run this workflow again with the operation resume and the same slug. To make a separate installation, choose a different slug.`);
  } else if (operation === "upgrade") {
    if (missing.length) throw new Stop("installation_incomplete", `Upgrade stopped before any change because these were not found in this Cloudflare account: ${listed(missing)}. Check the slug and LANCERLOGIN_DATABASE_NAME, or run this workflow with the operation resume and the same slug to finish an interrupted setup.`);
    if (workerSecrets !== "exists") throw new Stop("installation_incomplete", `Upgrade stopped before any change because the Worker ${slug}-api lacks its installation secrets. Run this workflow with the operation resume and the same slug to finish the setup.`);
  } else {
    // An interrupted create can stop after the Pages project and before the D1 database exists. A Worker without its
    // database is never given a new, empty one.
    if (d1 !== "exists" && worker === "exists") throw new Stop("installation_database_missing", `Resume stopped before any change because the Worker ${slug}-api exists but the D1 database ${databaseName} was not found. Check LANCERLOGIN_DATABASE_NAME; a new, empty database is never created for an existing Worker.`);
    if (!existing.length) throw new Stop("installation_not_found", `Resume stopped because nothing exists in this Cloudflare account for the slug ${slug}. Check the slug, or run this workflow with the operation create.`);
  }
  const read = d1 === "exists" ? d1Reader(cf, databaseId) : undefined;
  if (worker === "exists") {
    // The Admin's update track is stored in D1 by Settings > Updates. An installation whose release predates update
    // tracks has no such table and is on Stable.
    if (request.selection === "latest beta") {
      let track = "stable";
      if ((await read("SELECT COUNT(*) AS tables FROM sqlite_master WHERE type = 'table' AND name = 'installation_update_settings'"))[0]?.tables === 1) {
        track = (await read("SELECT update_channel FROM installation_update_settings WHERE installation_id = 'primary'"))[0]?.update_channel === "beta" ? "beta" : "stable";
      }
      if (track !== "beta") throw new Stop("beta_track_required", "This installation is on the Stable update track, so the release latest beta is refused and nothing was changed. In the dashboard, open Settings > Updates, set Track to Beta and choose Switch to Beta, then run this workflow again. To stay on Stable, run it with the release latest stable.");
      io.log("Update track: Beta.");
    }
    // The Worker reports the release it runs on its public /health. An older release is never deployed over a newer
    // one: database migrations are forward-only, and Cloudflare blocks some Worker rollbacks.
    const validSubdomain = subdomainPattern.test(subdomain ?? "");
    const apiOrigin = `https://${slug}-api.${validSubdomain ? subdomain : ""}.workers.dev`;
    let installed; let answered = false; let source = `${apiOrigin}/health`;
    if (validSubdomain) {
      for (let attempt = 0; attempt < 3 && !installed; attempt++) {
        if (attempt) await io.sleep(1_000);
        try {
          const response = await io.request(`${apiOrigin}/health`, { redirect: "manual", signal: AbortSignal.timeout(20_000) });
          if (response.ok) {
            const health = await response.json(); installed = installedRelease(health); answered = true;
            if (health?.pluginCommitsRecorded !== true) pluginCommits = health?.pluginCommits;
            else if (recordedCommits) pluginCommits = recordedCommits;
            else throw new Stop("plugin_commits_unreadable", `Stopped before any change because the Worker ${slug}-api reports that its settings record the plugin commits it runs, but Cloudflare did not return them, so the run cannot tell which plugin releases it runs. Wait a minute for a deployment to settle, then run this workflow again.`);
          }
          if (response.ok || response.status < 500 && response.status !== 408 && response.status !== 429) break;
        } catch (error) { if (error instanceof Stop) throw error; /* Retried, then read from the Worker's settings. */ }
      }
    }
    // /health did not answer: what the settings record, if anything, is the best there is.
    if (!answered) pluginCommits = recordedCommits;
    if (!installed) {
      // A Worker that cannot answer still has its configuration: every deployment sets the release as the plain-text
      // variable RELEASE_VERSION, which Cloudflare returns with the Worker's settings.
      installed = configuredRelease(workerRead.body);
      source = `the Worker's RELEASE_VERSION setting, because ${apiOrigin}/health did not answer with a release`;
    }
    if (!installed) {
      if (request.selection === "latest beta") throw new Stop("installed_release_unreadable", `Upgrade stopped before any change because the release this installation runs could not be read from ${apiOrigin}/health or from the Worker's settings, so the run cannot tell whether ${tag} would be a downgrade. Check that the Worker ${slug}-api answers at that address, then run this workflow again. To repair an installation whose Worker does not answer, run it with the release latest stable.`);
      io.log(warningAnnotation("installed_release_unreadable", `The release the Worker ${slug}-api runs could not be read from ${apiOrigin}/health or from the Worker's settings, so this run could not confirm that ${tag} is not a downgrade. It continues, because ${operation} with the release latest stable is also how an installation whose Worker does not answer is repaired. If this installation runs a beta newer than ${tag}, cancel this run now.`));
    } else {
      io.log(`Installed release v${installed}, read from ${source}.`);
      const order = compareReleaseVersions(tag, `v${installed}`);
      if (order === -1) {
        const advice = parseReleaseVersion(installed).beta !== undefined ? `Wait for a stable release newer than v${installed}, or to install a newer beta choose the release latest beta with the operation upgrade.` : "Wait for a newer release.";
        throw new Stop("release_downgrade_refused", `This installation already runs LancerLogin v${installed}, which is newer than ${tag}, the release that ${request.selection} selects. Nothing was changed, because LancerLogin is never downgraded. ${advice}`);
      }
      if (order === 0) io.log(noticeAnnotation("release_already_installed", `This installation already runs LancerLogin ${tag}, the release that ${request.selection} selects. No newer release is available, so this run redeploys the same release.`));
      else io.log(`This run installs ${tag}.`);
    }
  }
  // Whether the installations table exists yet, then whether it holds the installation, which setup creates together
  // with the first Admin.
  let admin = "missing";
  if (read && (await read("SELECT COUNT(*) AS tables FROM sqlite_master WHERE type = 'table' AND name = 'installations'"))[0]?.tables === 1) {
    admin = (await read("SELECT COUNT(*) AS installations FROM installations"))[0]?.installations > 0 ? "exists" : "missing";
  }
  // The setup code is hashed into BOOTSTRAP_CODE_HASH when the Worker secrets are generated, and again on create or
  // resume while no first Admin exists, so a changed LANCERLOGIN_SETUP_CODE takes effect.
  let rotateSetupCode = false; let reason = "";
  if (workerSecrets !== "exists") reason = "this run generates the Worker secrets";
  else if (operation !== "upgrade" && admin === "missing") { reason = "no first Admin exists yet, so this run sets the setup code"; rotateSetupCode = true; }
  if (reason && (env.LANCERLOGIN_SETUP_CODE ?? "").length < 16) throw new Stop("setup_code_required", `LANCERLOGIN_SETUP_CODE must be a production environment secret of at least 16 characters because ${reason}: add a unique password-manager-generated value, then run this workflow again.`);
  io.log(`First Admin: ${admin}.`);
  return { ...prepared, pages, worker, workerSecrets, admin, rotateSetupCode, pluginCommits };
}

/**
 * Refuses, before npm ci and the builds, an upgrade or resume whose build would drop a module that moved into a plugin
 * while the installation still uses it: the same refusal, code and text that deploy repeats with the modules composition
 * recorded (check-provision-modules.mjs moduleDropRefusal). Composition has not run yet, so the module IDs are the ones
 * the selection and the release's official list plan (compose-modules.mjs plannedModuleIds): composition composes exactly
 * those or fails. When they cannot be read, composition refuses the build itself and deploy still runs the check.
 */
export async function preflightModuleDrop(plan, cf, io = defaultIo()) {
  const files = io.releases;
  if (!files) return;
  let composed;
  try { composed = await (await import("./compose-modules.mjs")).plannedModuleIds({ selectionPath: files.selectionPath, officialModulesPath: resolve(files.root, "scripts/official-modules.json") }); }
  catch { io.log("The module selection could not be read before the build, so the check for a module that would be dropped runs at the start of deploy."); return; }
  const refusal = await (await import("./check-provision-modules.mjs")).moduleDropRefusal({ composed, query: d1Reader(cf, plan.databaseId) });
  if (refusal) throw new Stop(refusal.code, refusal.message);
}

/** Preflight: every check, no change. Runs before npm ci. */
export async function provisionPreflight(env, request, io = defaultIo()) {
  validateProvisionRequest(env, request);
  io.log(`Using LancerLogin ${env.RELEASE_TAG}, ${releaseKind(env.RELEASE_TAG)}.`);
  const credential = await checkUpdateCredential(env, request, io);
  await verifyAccountToken(env, io);
  const subdomain = await checkAccountPermissions(env, io);
  const plan = await inspectInstallation(env, request, subdomain, io);
  // Reads D1 only. Deploy repeats it (scripts/check-provision-modules.mjs) with the modules composition recorded.
  if (request.operation !== "create" && plan.d1 === "exists") await preflightModuleDrop(plan, cloudflare(env, io), io);
  // The commits the installation runs bound what the build composes: a plugin never goes backwards (create has none).
  const { installedCommits } = await import("./official-module-releases.mjs");
  await resolvePluginReleases(request.operation === "create" ? undefined : installedCommits({ pluginCommits: plan.pluginCommits }), io);
  return { credential, plan, subdomain };
}

const bootstrapCodeHash = (setupCode) => createHash("sha256").update(setupCode).digest("base64url");

/** Polls until the Worker and the dashboard's /api both answer as the release just deployed, in the ready mode. */
export async function verifyDeployment({ slug, tag, operation, apiOrigin, dashboardUrl }, io = defaultIo(), { waitSeconds = 120, intervalSeconds = 5 } = {}) {
  const endpoints = [`${apiOrigin}/health`, `${dashboardUrl}/api/health`];
  const deadline = io.now() + waitSeconds * 1000;
  for (;;) {
    let failed; let state = "no_answer"; let code = "000";
    for (const url of endpoints) {
      state = "no_answer"; code = "000";
      try {
        const response = await io.request(url, { headers: { "cache-control": "no-cache" }, redirect: "manual", signal: AbortSignal.timeout(10_000) });
        code = String(response.status);
        if (response.status === 200) { try { state = deployedState(await response.json(), tag); } catch { state = "no_answer"; } }
      } catch { /* No answer. */ }
      if (state !== "ready") { failed = url; break; }
    }
    if (!failed) break;
    if (io.now() >= deadline) {
      const rerun = operation === "upgrade" ? "upgrade" : "resume";
      const next = `The deploy steps themselves completed. In the Cloudflare dashboard, open Workers & Pages and check the Worker ${slug}-api and the Pages project ${slug}-dashboard (their latest deployment and logs), then run this workflow again with the operation ${rerun} and the same slug. See https://isriah.github.io/LancerLogin/troubleshooting.html#install.`;
      if (state.startsWith("release:")) throw new Stop("installation_health_release_mismatch", `${failed} still reports LancerLogin release ${state.slice(8)} instead of ${tag.slice(1)} after ${waitSeconds} seconds, so an older or different deployment is still the one answering, not the release this run deployed. ${next}`);
      if (state.startsWith("mode:")) throw new Stop("installation_health_not_ready", `${failed} reports LancerLogin ${tag}, but in the mode ${state.slice(5)} instead of ready after ${waitSeconds} seconds (unconfigured means the Worker has no D1 database binding). ${next}`);
      throw new Stop("installation_health_no_answer", `${failed} did not answer with LancerLogin's health status within ${waitSeconds} seconds (last answer: HTTP ${code}). ${next}`);
    }
    await io.sleep(intervalSeconds * 1000);
  }
  io.log(`The Worker API and the dashboard's /api both answer as LancerLogin ${tag} in the ready mode.`);
}

/** The run summary. The three variables are listed only for the earlier workflows that still read them. */
export function provisionSummary({ operation, tag, slug, repository, apiUrl, dashboardUrl, databaseId, admin, credential, pagesBinding }) {
  const environments = `https://github.com/${repository}/settings/environments`;
  const refresh = `https://github.com/${repository}/actions/workflows/refresh-web-update-credential.yml`;
  const lines = [`## LancerLogin ${operation} complete`, "", `- Release: ${tag} (${releaseKind(tag)})`, `- Dashboard: ${dashboardUrl}`, `- Worker API: ${apiUrl}`, ""];
  if (operation === "upgrade") lines.push("The existing installation data and secrets were retained.");
  else if (admin === "exists") lines.push("The first Admin already exists. Open the dashboard and sign in.");
  else lines.push("Open the dashboard and enter the private LANCERLOGIN_SETUP_CODE to create the first Admin.");
  if (pagesBinding) lines.push("", "### Pages API binding not added", "", `Cloudflare did not add the Pages API binding to \`${slug}-dashboard\` (HTTP ${pagesBinding}). The dashboard is deployed and works, but sign-in limits are shared by all dashboard visitors, so a busy team can see "Too many sign-in attempts". Check that the Cloudflare token has **Cloudflare Pages: Edit**, then run this workflow again with the operation \`resume\` and the same slug. The next release update also adds the binding.`);
  lines.push("", "### Environment variables", "",
    "Updates through this workflow need no environment variables: the installation's Worker, database and address are found from the slug. Only the earlier **Upgrade LancerLogin web** and **Refresh web update credential** workflows read these three. Add them to the `production` environment in [Settings > Environments](" + environments + ") only while this repository still uses those workflows.",
    "", "| Variable | Value |", "| --- | --- |", `| \`LANCERLOGIN_INSTALLATION_SLUG\` | \`${slug}\` |`, `| \`LANCERLOGIN_DATABASE_ID\` | \`${databaseId}\` |`, `| \`LANCERLOGIN_API_URL\` | \`${apiUrl}\` |`);
  if (credential.state !== "configured") {
    lines.push("");
    if (credential.state === "skipped") lines.push("### GitHub token not installed", "", `\`LANCERLOGIN_WEB_UPDATE_TOKEN\` is set but could not be used (\`${credential.reason}\`); the warning on this run gives the cause. The token is optional, so this ${operation} continued as if it were not set and did not install it. The dashboard keeps the token it already has, and **Settings > Updates > Setup status** shows whether that one has expired or been rejected; one-click updates stay off until a working token is installed. This workflow's \`upgrade\` operation keeps updating LancerLogin without a token; to use it instead, delete the secret, which also stops the warning. To turn one-click updates back on:`);
    else lines.push("### Dashboard updates are not set up yet", "", "`LANCERLOGIN_WEB_UPDATE_TOKEN` is not set, so the dashboard cannot start updates. LancerLogin works without it. To set up dashboard updates:");
    lines.push("", `1. Create a [fine-grained personal access token](https://github.com/settings/personal-access-tokens/new) with access to only the repository \`${repository}\` and the repository permission **Actions: Read and write**. LancerLogin reads its expiration date from GitHub.`,
      `2. Store it as the environment secret \`LANCERLOGIN_WEB_UPDATE_TOKEN\` in the \`production\` environment in [Settings > Environments](${environments}).`,
      `3. Set the environment variables above, then run [Refresh web update credential](${refresh}).`);
  }
  return lines;
}

/** Deploy: the checks again, then the changes, in the order the installation workflow has always made them. */
export async function provisionDeploy(env, request, io = defaultIo()) {
  const slug = env.INSTALLATION_SLUG; const operation = request.operation; const tag = env.RELEASE_TAG;
  validateProvisionRequest(env, request);
  // The same checks as preflight, quietly: their warnings and notices are already on this run.
  const quiet = { ...io, log: () => {} };
  const credential = await checkUpdateCredential(env, request, quiet);
  await verifyAccountToken(env, quiet);
  const subdomain = await checkAccountPermissions(env, quiet);
  const plan = await inspectInstallation(env, request, subdomain, quiet);
  if (!subdomainPattern.test(subdomain)) throw new Stop("workers_subdomain_required", "The account's workers.dev subdomain is not a valid host name, so the Worker's address is unknown: check it in the Cloudflare dashboard under Workers & Pages, then run this workflow again.");
  const cf = cloudflare(env, io);
  // Children get the Cloudflare credentials and nothing else secret. The three earlier variables are left out: this
  // workflow finds the database and address itself, and a stale value must not reach the scripts that would check it.
  const { DATABASE_ID: _databaseId, API_URL: _apiUrl, DECLARED_INSTALLATION_SLUG: _declaredSlug, ...plain } = withoutSecrets(env);
  const cloud = { ...plain, CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID };
  const wrangler = (args, options = {}) => io.run(process.execPath, [wranglerScript, ...args], { env: cloud, label: "wrangler", ...options });
  const script = (path, extra = {}, args = []) => io.run(process.execPath, [path, ...args], { env: { ...cloud, ...extra }, label: "script" });
  const config = ["--config", workerConfigPath];
  const apiUrl = `https://${slug}-api.${subdomain}.workers.dev`; const dashboardUrl = `https://${slug}-dashboard.pages.dev`;

  // Reads D1 only: the same check the web update controller runs before it claims an update.
  if (operation !== "create" && plan.d1 === "exists") await script("scripts/check-provision-modules.mjs");
  // Cloud resources are created only after every build passed, so a failed build leaves nothing behind.
  if (plan.pages === "missing") await wrangler(["pages", "project", "create", `${slug}-dashboard`, "--production-branch", "main"]);
  // pages.dev addresses are global. When another account owns <slug>-dashboard.pages.dev, Cloudflare gives a new project
  // a different address, while the Worker's allowed origin and the Google redirect use that exact one.
  const project = await cf(`/pages/projects/${slug}-dashboard`);
  if (project.status !== 200) throw new Stop("pages_project_unavailable", `Cloudflare did not return the Pages project ${slug}-dashboard (HTTP ${project.status || "000"}): run this workflow again with the operation resume and the same slug.`);
  const address = project.body?.success === true ? String(project.body.result?.subdomain ?? "") : "";
  if (address !== `${slug}-dashboard.pages.dev`) throw new Stop("pages_address_taken", `The Pages project ${slug}-dashboard has the address ${/^[a-z0-9.-]{1,200}$/.test(address) ? address : "unknown"} instead of ${slug}-dashboard.pages.dev, which another Cloudflare account already uses. LancerLogin needs that exact address for the dashboard origin and Google sign-in.${operation === "create" ? " No D1 database or Worker was created." : ""} Delete the Pages project ${slug}-dashboard in the Cloudflare dashboard, then run create again with a different slug.`);
  let databaseId = plan.databaseId;
  if (plan.d1 === "missing") {
    await wrangler(["d1", "create", plan.databaseName, "--binding", "DB", "--update-config", ...config]);
    const created = await prepareWorkerConfig(env, cf);
    if (created.d1 !== "exists") throw new Stop("database_creation_unconfirmed", `Cloudflare did not list the D1 database ${plan.databaseName} after creating it: run this workflow again with the operation resume and the same slug.`);
    databaseId = created.databaseId;
  }
  await wrangler(["d1", "migrations", "apply", plan.databaseName, "--remote", ...config]);
  const generate = plan.workerSecrets === "missing";
  // New or incomplete Worker: deploy, then upload its generated secrets. Existing Worker: deploy without rotating them.
  // Every composed plugin's commit goes into the Worker's settings, where the next run reads it (inspectInstallation).
  await (await import("./official-module-releases.mjs")).recordPluginCommits(workerConfigPath, ".");
  await wrangler(["deploy", ...config]);
  if (generate) {
    const secrets = { SESSION_KEY: randomBytes(32).toString("base64url"), INTEGRATION_KEY: randomBytes(32).toString("base64url"), BOOTSTRAP_CODE_HASH: bootstrapCodeHash(env.LANCERLOGIN_SETUP_CODE) };
    await wrangler(["secret", "bulk", ...config], { input: JSON.stringify(secrets) });
  }
  if (plan.rotateSetupCode) {
    // Only BOOTSTRAP_CODE_HASH changes; the session and integration keys are retained.
    await wrangler(["secret", "bulk", ...config], { input: JSON.stringify({ BOOTSTRAP_CODE_HASH: bootstrapCodeHash(env.LANCERLOGIN_SETUP_CODE) }) });
    io.log("The first-Admin setup code now matches LANCERLOGIN_SETUP_CODE.");
  }
  await script("scripts/ensure-fingerprint-vault-key.mjs");
  // Install or refresh the private dispatch credential without rotating installation secrets. The plugin token is left
  // out when the check skipped it, so only the dashboard update token is installed.
  if (credential.state === "configured") await script("scripts/refresh-web-update-credential.mjs", { LANCERLOGIN_WEB_UPDATE_TOKEN: env.LANCERLOGIN_WEB_UPDATE_TOKEN, LANCERLOGIN_MODULE_SELECTION_TOKEN: credential.selection === "skipped" ? "" : env.LANCERLOGIN_MODULE_SELECTION_TOKEN ?? "" });
  await writePagesOutput("apps/dashboard/dist", apiUrl, plan.version);
  // Through the binding the Worker sees each visitor's address. A fetch to workers.dev replaces it with one shared address.
  // Migrations and the Worker are already live, so a refused binding must not stop before the dashboard is deployed:
  // the proxy falls back to a fetch. The web update controller treats the same refusal as a warning.
  let pagesBinding;
  try { await bindPagesApi({ accountOrigin: cf.origin, headers: { authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}` }, project: `${slug}-dashboard`, worker: `${slug}-api`, request: io.request }); }
  catch (error) {
    pagesBinding = /^pages_api_binding_failed_(\d{3})$/.exec(error?.message ?? "")?.[1] ?? "000";
    io.log(warningAnnotation("Pages API binding not added", `pages_api_binding_failed_${pagesBinding}: Cloudflare did not add the Pages API binding to ${slug}-dashboard (HTTP ${pagesBinding}), so all dashboard visitors share one sign-in limit. The run continues and still deploys the dashboard. Check that the Cloudflare token has Cloudflare Pages: Edit, then run this workflow again with the operation resume and the same slug. The next release update also adds the binding.`));
  }
  // Pages rejects custom --config paths; the generated configuration belongs to the Worker only.
  await wrangler(["pages", "deploy", "apps/dashboard/dist", `--project-name=${slug}-dashboard`, "--branch=main"]);
  const summary = provisionSummary({ operation, tag, slug, repository: env.UPDATE_REPOSITORY, apiUrl, dashboardUrl, databaseId, admin: plan.admin, credential, pagesBinding });
  const publish = async (lines) => { if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`); else io.log(lines.join("\n")); };
  await publish(summary);
  await verifyDeployment({ slug, tag, operation, apiOrigin: apiUrl, dashboardUrl }, io);
  await publish(["", "### Health check passed", "", `The Worker API (\`${apiUrl}/health\`) and the dashboard (\`${dashboardUrl}/api/health\`) both answer as LancerLogin ${tag} in the ready mode.`]);
  return { apiUrl, dashboardUrl, databaseId };
}
