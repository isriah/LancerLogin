import { readFile, readdir, mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { buildProvisionConfig, workerPlacement } from "./prepare-cloudflare-provision.mjs";
import { bindPagesApi, writePagesOutput } from "./prepare-pages-proxy.mjs";

import { resolveDatabaseName } from "./database-identity.mjs";
import { ensureFingerprintVaultKey, fingerprintVaultSecretName, fingerprintVaultStateSql } from "./ensure-fingerprint-vault-key.mjs";
import { parseReleaseVersion, releaseAllowed, compareReleaseVersions } from "../packages/shared/src/release-policy.mjs";
import { parseTokenExpiration, tokenExpirationHeader } from "./refresh-web-update-credential.mjs";
import { errorAnnotation, reportFailure, safeErrorCode, warningAnnotation } from "./workflow-annotations.mjs";

const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const shaPattern = /^[0-9a-f]{40}$/;
export const controllerCredentialMinimumValidityMs = 2 * 60 * 60_000;
const slugPattern = /^[a-z][a-z0-9-]{2,40}$/;
/** The Worker origin an earlier LANCERLOGIN_API_URL variable declares, or undefined when it is unset or not that origin. */
function declaredApiOrigin(env) {
  let api;
  try { api = new URL(env.API_URL ?? ""); } catch { return undefined; }
  if (api.protocol !== "https:" || api.username || api.password || api.search || api.hash || api.pathname !== "/" || !api.hostname.startsWith(`${env.INSTALLATION_SLUG}-api.`) || !api.hostname.endsWith(".workers.dev")) return undefined;
  return api.origin;
}
/**
 * credentials: false is a step without secrets (the earlier workflow's --validate step, and the launcher's build
 * phase); it checks the request only. Every mutating run requires the scoped credentials.
 *
 * The slug is the one resource name a run is given: by the launcher's installation_slug input, or by the earlier
 * workflow's LANCERLOGIN_INSTALLATION_SLUG variable. The database and the Worker address are found from it
 * (discoverInstallationResources). LANCERLOGIN_DATABASE_ID and LANCERLOGIN_API_URL are no longer required: when still
 * set they are returned as declared, to be compared with what was found, and a well-formed value stands in until then.
 */
export function validateUpgradeEnvironment(env, { credentials = true } = {}) {
  if (env.REPOSITORY_PRIVATE !== "true") throw new Error("private_repository_required");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(env.UPDATE_REPOSITORY ?? "") || env.UPDATE_REPOSITORY.toLowerCase() === "isriah/lancerlogin") throw new Error("private_repository_required");
  if (!idPattern.test(env.REQUEST_ID ?? "") || !env.RELEASE_TAG?.startsWith("v") || !parseReleaseVersion(env.RELEASE_TAG) || !shaPattern.test(env.RELEASE_SHA ?? "") || !/^[1-9][0-9]*$/.test(env.EXECUTOR_RUN_ID ?? "")) throw new Error("invalid_request");
  if (!slugPattern.test(env.INSTALLATION_SLUG ?? "")) throw new Error("installation_slug_required");
  // The deployed Worker config carries this placement hint (buildProvisionConfig); refuse a bad one before any change.
  try { workerPlacement(env.LANCERLOGIN_WORKER_PLACEMENT_REGION); } catch { throw new Error("worker_placement_region_invalid"); }
  if (credentials && (!/^[0-9a-f]{32}$/.test(env.CLOUDFLARE_ACCOUNT_ID ?? "") || !env.CLOUDFLARE_API_TOKEN?.startsWith("cfat_"))) throw new Error("scoped_account_credential_required");
  return { requestId: env.REQUEST_ID, tag: env.RELEASE_TAG, sha: env.RELEASE_SHA, runId: env.EXECUTOR_RUN_ID,
    slug: env.INSTALLATION_SLUG, databaseName: resolveDatabaseName(env.INSTALLATION_SLUG, env.DATABASE_NAME),
    databaseId: idPattern.test(env.DATABASE_ID ?? "") ? env.DATABASE_ID : undefined, apiUrl: declaredApiOrigin(env),
    declared: { slug: env.DECLARED_INSTALLATION_SLUG || undefined, databaseId: env.DATABASE_ID || undefined, apiUrl: env.API_URL || undefined },
    dashboardUrl: `https://${env.INSTALLATION_SLUG}-dashboard.pages.dev`, repository: env.UPDATE_REPOSITORY };
}
/**
 * Finds the installation's resources in the Cloudflare account from its slug, read-only. The Worker <slug>-api must name
 * this repository in its UPDATE_REPOSITORY variable, so a run started with another installation's slug stops here. The
 * database is the one the Worker's DB binding names, and it must carry the expected name (<slug>-data, or
 * LANCERLOGIN_DATABASE_NAME). The Worker address is built from the account's workers.dev subdomain. Nothing is taken
 * from the dispatch but the slug: the claim still succeeds only if that database holds the request, with its recorded
 * backup and the matching tag and commit.
 *
 * Returns the context with databaseId and apiUrl. The earlier variables, when still set, are only compared: a
 * difference warns (fixed_resource_variable_mismatch) and what was found is used.
 */
export async function discoverInstallationResources(context, env, { request = fetch, warn = (line) => console.log(line) } = {}) {
  const origin = `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}`;
  const get = async (path, missing) => {
    let response;
    try { response = await request(`${origin}${path}`, { headers: { authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}` }, redirect: "error", signal: AbortSignal.timeout(20_000) }); }
    catch { throw new Error("cloudflare_request_failed"); }
    if (response.status === 404) throw new Error(missing);
    if (!response.ok) throw new Error("cloudflare_request_failed");
    let document;
    try { document = await response.json(); } catch { throw new Error("cloudflare_request_failed"); }
    if (document?.success !== true) throw new Error("cloudflare_request_failed");
    return document.result;
  };
  const settings = await get(`/workers/scripts/${context.slug}-api/settings`, "installation_worker_missing");
  const bindings = Array.isArray(settings?.bindings) ? settings.bindings : [];
  const repositories = bindings.filter((binding) => binding?.name === "UPDATE_REPOSITORY");
  if (repositories.length !== 1 || repositories[0].type !== "plain_text" || typeof repositories[0].text !== "string" || repositories[0].text.toLowerCase() !== context.repository.toLowerCase()) throw new Error("installation_repository_mismatch");
  const databases = bindings.filter((binding) => binding?.name === "DB");
  if (databases.length !== 1 || databases[0].type !== "d1" || !idPattern.test(databases[0].id ?? "")) throw new Error("worker_database_mismatch");
  const databaseId = databases[0].id;
  const database = await get(`/d1/database/${databaseId}`, "database_identity_mismatch");
  if (database?.uuid !== databaseId || database.name !== context.databaseName) throw new Error("database_identity_mismatch");
  const subdomain = (await get("/workers/subdomain", "workers_subdomain_required"))?.subdomain;
  if (typeof subdomain !== "string" || !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(subdomain)) throw new Error("workers_subdomain_required");
  const apiUrl = `https://${context.slug}-api.${subdomain}.workers.dev`;
  const declared = context.declared ?? {};
  for (const [variable, value, found] of [["LANCERLOGIN_INSTALLATION_SLUG", declared.slug, context.slug], ["LANCERLOGIN_DATABASE_ID", declared.databaseId, databaseId], ["LANCERLOGIN_API_URL", declared.apiUrl, apiUrl]]) {
    if (value !== undefined && value !== found) warn(warningAnnotation("fixed_resource_variable_mismatch", `The production environment variable ${variable} does not match this installation's ${variable === "LANCERLOGIN_INSTALLATION_SLUG" ? "slug" : variable === "LANCERLOGIN_DATABASE_ID" ? "D1 database" : "Worker address"}, which was found in the Cloudflare account from the slug ${context.slug}. The run uses what it found. The variable is no longer needed: delete it, or correct it if you still run the earlier Upgrade LancerLogin web or Refresh web update credential workflows.`));
  }
  return { ...context, databaseId, apiUrl };
}
/**
 * The dashboard keeps polling GitHub with the dispatch token while this run updates it, so a token that expires within
 * controllerCredentialMinimumValidityMs is refused before claim. The expiry comes from GitHub's response header for the
 * environment's LANCERLOGIN_WEB_UPDATE_TOKEN; a token without an expiry passes. Without that secret (dashboard updates
 * were set up elsewhere, or by an older workflow) nothing can be checked: { configured: false }.
 */
export async function verifyControllerCredential(env, request = fetch) {
  if (!env.LANCERLOGIN_WEB_UPDATE_TOKEN) return { configured: false };
  const response = await request(`https://api.github.com/repos/${env.UPDATE_REPOSITORY}`, { headers: { authorization: `Bearer ${env.LANCERLOGIN_WEB_UPDATE_TOKEN}`, accept: "application/vnd.github+json", "user-agent": "LancerLogin", "x-github-api-version": "2026-03-10" }, redirect: "error", signal: AbortSignal.timeout(10_000) });
  if (response.status === 401) throw new Error("dispatch_credential_rejected");
  if (!response.ok) throw new Error("dispatch_credential_access_denied");
  const expiresAt = parseTokenExpiration(response.headers.get(tokenExpirationHeader));
  if (expiresAt && Date.parse(expiresAt) - Date.now() < controllerCredentialMinimumValidityMs) throw new Error("dispatch_credential_expiry_required");
  return { configured: true, expiresAt };
}
/** Worker secrets every installation keeps, and the optional update credentials an update retains when present. */
export const requiredWorkerSecrets = Object.freeze(["SESSION_KEY", "INTEGRATION_KEY", "BOOTSTRAP_CODE_HASH"]);
export const optionalWorkerSecrets = Object.freeze(["WEB_UPDATE_TOKEN", "WEB_UPDATE_TOKEN_EXPIRES_AT", "MODULE_SELECTION_TOKEN", "MODULE_SELECTION_TOKEN_EXPIRES_AT"]);
/** The secrets that must still exist after deployment: the required ones and every optional one present before it. */
export function retainedWorkerSecrets(names) {
  if (!requiredWorkerSecrets.every((name) => names.has(name))) throw new Error("retained_secrets_required");
  return [...requiredWorkerSecrets, ...optionalWorkerSecrets.filter((name) => names.has(name))];
}
export async function validateOfficialSource(context, get) {
  const release = await get(`https://api.github.com/repos/isriah/LancerLogin/releases/tags/${context.tag}`);
  if (release.tag_name !== context.tag || release.draft !== false || !releaseAllowed(context.tag, "beta", release.prerelease) || release.prerelease === true && release.immutable !== true || !Array.isArray(release.assets)) throw new Error("official_release_required");
  const version = context.tag.slice(1); const names = new Set(release.assets.map((asset) => asset.name));
  const required = ["install-lancerlogin.sh", "install-lancerlogin.sh.sha256", ...["arm64", "armv7"].flatMap((arch) => [`lancerlogin-kiosk-${version}-linux-${arch}.tar.gz`, `lancerlogin-kiosk-${version}-linux-${arch}.tar.gz.sha256`])];
  if (!required.every((name) => names.has(name))) throw new Error("complete_release_required");
  const commit = await get(`https://api.github.com/repos/isriah/LancerLogin/commits/${context.tag}`);
  if (commit.sha !== context.sha) throw new Error("release_commit_mismatch");
}
/**
 * sameRelease: a plugin-changes request redeploys the installed release, so the target equals the installed version.
 * Every other request must move forward.
 */
export async function validateMigrationPolicy(policy, files, applied, previousVersion, targetTag, { sameRelease = false } = {}) {
  if (policy.format !== 1 || policy.automaticCodeRollback !== false || !parseReleaseVersion(previousVersion) || !parseReleaseVersion(policy.minimumInstalledVersion) || !targetTag.startsWith("v") || compareReleaseVersions(previousVersion, policy.minimumInstalledVersion) === undefined || compareReleaseVersions(previousVersion, policy.minimumInstalledVersion) < 0 || compareReleaseVersions(targetTag, previousVersion) !== (sameRelease ? 0 : 1)) throw new Error("migration_compatibility_review_required");
  const reviewed = policy.reviewedMigrations;
  // Only an explicitly reviewed, independent bridge can have been applied before
  // Modular's existing sequence. All other migrations retain exact-prefix order.
  const bridges = policy.independentBridgeMigrations ?? [];
  if (!Array.isArray(bridges) || bridges.some((name) => name !== "0061_update_channels.sql") || new Set(bridges).size !== bridges.length) throw new Error("migration_path_review_required");
  const ordinary = files.filter((file) => !bridges.includes(file.name));
  const installed = applied.filter((name) => !bridges.includes(name));
  if (!Array.isArray(reviewed) || reviewed.length !== files.length || new Set(applied).size !== applied.length || bridges.some((name) => !files.some((file) => file.name === name)) || installed.some((name, index) => ordinary[index]?.name !== name)) throw new Error("migration_path_review_required");
  for (const [index, file] of files.entries()) {
    if (reviewed[index]?.name !== file.name || reviewed[index]?.sha256 !== createHash("sha256").update(file.content.replaceAll("\r\n", "\n")).digest("hex") || reviewed[index]?.forwardCompatible !== true) throw new Error("migration_hash_review_required");
  }
}

/**
 * The Worker configuration a web update deploys: the release's own provisioning config (so it carries the scheduler's
 * Durable Object binding and the 5-minute watchdog cron together), plus this installation's updater variables.
 */
export function webUpgradeWorkerConfig(context, databaseName, deploymentMarker) {
  const config = buildProvisionConfig(context.slug, [{ name: databaseName, uuid: context.databaseId }], context.tag.slice(1), databaseName).config;
  config.vars.UPDATE_REPOSITORY = context.repository;
  config.vars.UPDATE_WORKFLOW_URL = `https://github.com/${context.repository}/actions/workflows/upgrade-web.yml`;
  config.vars.DEPLOYMENT_MARKER = deploymentMarker;
  return config;
}

/** Git's blob SHA-1 for file content, as GitHub reports it for lancerlogin.modules.json. */
export function gitBlobSha(content) {
  const bytes = Buffer.from(content);
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}
export const absentSelectionSha = "0".repeat(40);
/**
 * A request records the selection blob it was prepared with (forty zeros when the file was absent). The checked-out
 * controller must hold exactly that selection; any other selection is refused before claim or maintenance.
 */
export async function verifyPinnedSelection(expected, selectionPath, read = readFile) {
  if (expected === null || expected === undefined) return;
  if (!/^[0-9a-f]{40}$/.test(expected)) throw new Error("module_selection_invalid");
  let content;
  try { content = await read(selectionPath); } catch (error) { if (error?.code !== "ENOENT") throw new Error("module_selection_unreadable"); }
  const actual = content === undefined ? absentSelectionSha : gitBlobSha(content);
  if (actual !== expected) throw new Error("module_selection_changed");
}

/**
 * Stop before claim when this build would drop a module that moved out of LancerLogin into a plugin while the installation
 * still uses it. The sanitized code names only fixed module IDs, so the dashboard can explain how to keep or remove it.
 */
export async function preflightModuleGuard({ query, composed, record }) {
  const { extractedModulesInUse } = await import("../apps/api/src/extracted-modules.ts");
  const inUse = await extractedModulesInUse(query, new Set(composed));
  if (!inUse.length) return;
  await record(`module_migration_required:${inUse.map((module) => module.id).join(",")}`);
  throw new Error("module_migration_required");
}

/**
 * The same guard in the launcher's preflight phase, before npm ci and the builds. Composition has not run yet, so the
 * module IDs are the ones the selection and the release's official list plan (compose-modules.mjs plannedModuleIds):
 * composition composes exactly those or fails. When they cannot be read, composition refuses the build itself. The
 * deploy phase runs preflightModuleGuard again with what was composed, since the selection or the data can change in
 * between.
 */
export async function plannedModuleGuard({ selectionPath, source, query, record, log = console.log }) {
  let composed;
  try { composed = await (await import("./compose-modules.mjs")).plannedModuleIds({ selectionPath, officialModulesPath: resolve(source, "scripts/official-modules.json") }); }
  catch { log("The module selection could not be read before the build, so the check for a module that would be dropped runs at the start of deploy."); return; }
  await preflightModuleGuard({ query, composed, record });
}

/**
 * A refusal before claim that names its reason fails the unclaimed request with that code. An installed Worker from an
 * older release replaces the code of a request it fails itself with a generic one, but it never touches a failed request.
 * Only a request this run could still claim is affected: never one that is claimed, finished or bound to another run.
 */
export const preflightRefusalSql = "UPDATE web_update_requests SET state = 'failed', stage = 'preflight', error_code = ?, run_id = COALESCE(run_id, ?), updated_at = ? WHERE installation_id = 'primary' AND id = ? AND release_tag = ? AND release_sha = ? AND executor_run_id IS NULL AND state IN ('dispatching','queued','awaiting_approval','running') AND (run_id IS NULL OR run_id = ?)";
export async function refuseUnclaimedRequest(sql, context, code) {
  await sql(preflightRefusalSql, [code, context.runId, new Date().toISOString(), context.requestId, context.tag, context.sha, context.runId]);
  // Fixed codes and module IDs only, so the diagnostic run explains the refusal to dashboards that cannot.
  console.error(`Web update refused before claim: ${code}. Nothing changed.`);
  if (code.startsWith("module_migration_required:")) console.error("Add the module's plugin to lancerlogin.modules.json in the private deployment repository, or disable the module, then prepare the update again.");
}

/**
 * The selection and module checks that end preflight. Only the two refusals the dashboard can explain fail the request
 * here; every other error leaves it for the Worker to reconcile, as before.
 */
export async function preflightModules({ pinnedSelectionSha, selectionPath, compose, query, refuse }) {
  try { await verifyPinnedSelection(pinnedSelectionSha, selectionPath); }
  catch (error) { if (error.message === "module_selection_changed") await refuse("module_selection_preflight"); throw error; }
  const composed = await compose();
  await preflightModuleGuard({ query, composed, record: refuse });
  return composed;
}

/** Request states that end it. GitHub's "Re-run" of its workflow run can never claim or retry such a request. */
export const endedRequestStates = Object.freeze(["succeeded", "failed", "expired", "recovery_required"]);
/**
 * Why claim refused, from the request row read after the refusal. A duplicate leaves the run green because the work is
 * or was done by a run that claimed it: this run on an earlier attempt (unless that attempt ended it unsuccessfully), or
 * another run still working. Anything else (the request ended, or is bound to another run, or is not ready) means this
 * run deployed nothing and never will: notClaimable, which fails the run with request_not_claimable.
 */
export function unclaimedOutcome(row, runId) {
  const state = row?.state ?? "missing";
  const claimedBy = row?.executor_run_id === null || row?.executor_run_id === undefined ? undefined : String(row.executor_run_id);
  if (claimedBy === String(runId) && !["failed", "expired", "recovery_required"].includes(state)) return { duplicate: true, claimedBy: "this_run", state };
  if (claimedBy && claimedBy !== String(runId) && !endedRequestStates.includes(state)) return { duplicate: true, claimedBy: "another_run", state };
  return { notClaimable: true, state };
}
const startAgain = "Re-running a workflow run never retries an update: select Apply changes, or start the update again, in the dashboard. That prepares a new request.";
/** The run log's explanation of a refused claim. Fixed text and request states only. */
export function unclaimedMessage(outcome) {
  if (outcome.claimedBy === "this_run") return `This run already claimed the update request on an earlier attempt (state: ${outcome.state}); nothing was deployed again.`;
  if (outcome.claimedBy === "another_run") return `Another workflow run claimed this update request and is handling it (state: ${outcome.state}); this run deployed nothing.`;
  if (outcome.state === "succeeded") return "This update request already succeeded in another run; this run deployed nothing. Nothing else is needed.";
  if (outcome.state === "recovery_required") return "This update request stopped after a deployment step and needs recovery; this run deployed nothing. Follow the recovery steps in the dashboard's update status.";
  if (outcome.state === "failed" || outcome.state === "expired") return `This update request already ended (state: ${outcome.state}), so this run deployed nothing. ${startAgain}`;
  if (outcome.state === "missing" || outcome.state === "unknown") return `This run could not find its update request in the installation's database, so it deployed nothing. ${startAgain}`;
  return `This update request is not ready for this run to claim (state: ${outcome.state}): it belongs to another run, its backup was not exported, or the update track changed. This run deployed nothing. ${startAgain}`;
}

/**
 * IO abstraction is also used by the no-cloud synthetic failure/recovery rehearsal.
 * progress is shared with the cancellation handler (interruptUnchanged): it records whether the request is claimed and
 * whether a mutation may have started. Once interrupted, the run never starts a mutation.
 */
export async function executeWebUpgrade(context, io, progress = {}) {
  let claimed = false; let maintenance = false; let mutation = false; let stage = "preflight";
  const at = (value) => { stage = value; progress.stage = value; };
  try {
    await io.preflight(context);
    if (!await io.claim(context)) { // No lease expiry: a refused claim never mutates.
      if (!io.claimStatus) return { duplicate: true };
      let row; try { row = await io.claimStatus(context); } catch { row = { state: "unknown" }; }
      return unclaimedOutcome(row, context.runId);
    }
    claimed = true; progress.claimed = true;
    await io.state("running", "building", 0);
    at("build"); await io.build(context); // API bundle and Pages assets before data/code mutation.
    at("maintenance"); await io.state("running", "maintenance", 1); maintenance = true;
    await io.drain();
    at("checkpoint"); const recovery = await io.checkpoint(context);
    if (!recovery?.databaseBookmark || !recovery?.workerVersionIds?.length || !recovery?.pagesDeploymentId) throw new Error("checkpoint_required");
    await io.saveRecovery(recovery);
    // Checked and set with no await in between, so a cancellation either stops the run here or sees that a mutation
    // may be starting and leaves the request for recovery.
    if (progress.interrupted) throw new Error("interrupted");
    progress.mutationStarting = true;
    at("migrations"); await io.state("running", stage, 1); mutation = true;
    await io.migrate(context); // Compatible forward-only migrations. Never restore D1.
    at("api_deployment"); await io.state("running", stage, 1); await io.deployApi(context);
    at("pages_deployment"); await io.state("running", stage, 1); await io.deployPages(context);
    at("health"); await io.state("verifying", stage, 1); await io.health(context);
    await io.state("succeeded", "complete", 0);
    return { succeeded: true };
  } catch (error) {
    if (claimed) {
      await io.state(mutation ? "recovery_required" : "failed", stage, mutation && maintenance ? 1 : 0, `${stage}_failed`);
      // Which check stopped the stage, when it is one of this repository's fixed codes. Best effort: the request's state
      // and stage code above are what the dashboard and recovery rely on.
      const check = safeErrorCode(error, undefined);
      if (check && check !== `${stage}_failed` && io.recordFailure) { try { await io.recordFailure(stage, check); } catch { /* the log and the request state stand */ } }
    }
    // Sanitized stage only; subprocess/provider errors may contain sensitive data.
    throw new Error(`${stage}_failed`);
  }
}

/** Request stages written before any migration or deployment: a run stopped in one of them changed nothing. */
export const unchangedStages = Object.freeze(["preflight", "building", "maintenance"]);
/**
 * A cancelled or timed-out run (GitHub sends SIGINT, then SIGTERM) never reaches executeWebUpgrade's catch block. If the
 * request is claimed and no mutation can have started, clear maintenance and fail the request instead of leaving the
 * installation paused for recovery although nothing changed. Returns "not_claimed" (nothing to release), "released",
 * or "mutation_possible": the run is left to continue until it is killed, and then to recovery.
 */
export async function interruptUnchanged(io, progress) {
  progress.interrupted = true;
  if (!progress.claimed) return "not_claimed";
  if (progress.mutationStarting) return "mutation_possible";
  await io.releaseUnchanged(progress.stage ?? "preflight");
  return "released";
}

/** Post-deployment health of exactly this deployment: the composed module set and this run's deployment marker. */
export function deployedHealthMatches({ api, pages, proxy, version, expectedModules, marker }) {
  const modules = Array.isArray(api?.modules) ? api.modules : [];
  const sameModules = modules.length === new Set(modules).size && modules.length === expectedModules.length && expectedModules.every((id) => modules.includes(id));
  return api?.ok === true && api.mode === "ready" && api.releaseVersion === version && sameModules && typeof marker === "string" && api.deployment === marker
    && pages?.releaseVersion === version && proxy?.ok === true && proxy.releaseVersion === version;
}
/** Pages serves this run's deployment: its commit, and a canonical deployment other than the checkpointed one. */
export function assertNewPagesDeployment(project, checkpoint, sha) {
  const canonical = project?.canonical_deployment;
  if (canonical?.deployment_trigger?.metadata?.commit_hash !== sha) throw new Error("pages_commit_mismatch");
  if (!canonical?.id || !checkpoint?.pagesDeploymentId || canonical.id === checkpoint.pagesDeploymentId) throw new Error("pages_deployment_unchanged");
}

/**
 * The propagation window after deployment: rounds of checks five seconds apart, for about three minutes. Both limits
 * apply: a round never starts once budgetMs has passed, and each read inside the window gives up after requestTimeoutMs,
 * so hanging reads cannot stretch the window towards the workflow's 30-minute job limit (worst case about four minutes).
 */
export const postDeployHealthRetry = Object.freeze({ attempts: 36, delayMs: 5_000, budgetMs: 180_000, requestTimeoutMs: 10_000 });
/** The checks of one round, in order, with the codes that mean the check read an answer and it did not match. */
const deployedChecks = Object.freeze([
  { mismatches: ["health_mismatch"], unreadable: "health_unreadable" },
  { mismatches: ["pages_commit_mismatch", "pages_deployment_unchanged"], unreadable: "pages_project_unreadable" },
  { mismatches: ["custom_dashboard_health_mismatch"], unreadable: "custom_dashboard_unreadable" },
]);
/**
 * The post-deployment checks that can lag behind a fresh deployment, retried together within postDeployHealthRetry:
 * the health endpoints (a previous Worker or Pages deployment may still answer), the Pages project's canonical deployment
 * (`wrangler pages deploy` returns before Pages finishes its deploy stage and makes the deployment canonical; on the live
 * beta.24 update that came five seconds after the old single read) and the custom dashboard domain, which serves the
 * canonical deployment. Each round stops at the first failing check. The code thrown is a fixed code, never a provider
 * message: of every round's failure, the one from the furthest check reached, and at that check a mismatch over a failed
 * read, so one late timeout cannot hide what the rounds before it saw. Returns the Pages project for the checks that follow.
 */
export async function verifyDeployedRelease({ readEndpoints, readPagesProject, readCustomDashboard, version, expectedModules, marker, checkpoint, sha, wait = (ms) => new Promise((done) => setTimeout(done, ms)), now = Date.now, policy = postDeployHealthRetry }) {
  const timeoutMs = policy.requestTimeoutMs;
  const check = async (index, run) => {
    try { return await run(); } catch (error) {
      const code = safeErrorCode(error, deployedChecks[index].unreadable);
      throw Object.assign(new Error(code), { score: index * 2 + (deployedChecks[index].mismatches.includes(code) ? 1 : 0) });
    }
  };
  let failure; const started = now();
  for (let attempt = 0; attempt < policy.attempts; attempt++) {
    if (attempt) { if (now() - started >= policy.budgetMs) break; await wait(policy.delayMs); }
    try {
      // Exactly the composed set: a removed plugin must be gone too, which a still-propagating old Worker would fail.
      await check(0, async () => { if (!deployedHealthMatches({ ...(await readEndpoints({ timeoutMs })), version, expectedModules, marker })) throw new Error("health_mismatch"); });
      // A plugin-changes deploy keeps the commit, so the canonical deployment must also differ from the checkpointed one.
      const pages = await check(1, async () => { const project = await readPagesProject({ timeoutMs }); assertNewPagesDeployment(project, checkpoint, sha); return project; });
      if (readCustomDashboard) await check(2, async () => {
        const { pages: customPages, proxy: customProxy } = await readCustomDashboard({ timeoutMs });
        if (customPages?.releaseVersion !== version || customProxy?.ok !== true || customProxy.releaseVersion !== version) throw new Error("custom_dashboard_health_mismatch");
      });
      return { pages };
    } catch (error) { if (!failure || error.score >= failure.score) failure = error; } // Never finalizes from dispatch/run success.
  }
  throw new Error(failure?.message ?? "health_mismatch");
}
/** Cause and next step for the checks post-deployment health names, logged beside the stage's own code. */
export const stageFailureHelp = {
  health_mismatch: "The API, Pages or the dashboard proxy did not report this run's deployment within about three minutes.",
  pages_commit_mismatch: "Cloudflare Pages did not report this release's commit as its production deployment within about three minutes. It may have finished later: check the Pages project's production deployment before any recovery.",
  pages_deployment_unchanged: "Cloudflare Pages still reported the production deployment recorded at the checkpoint after about three minutes. It may have finished later: check the Pages project's production deployment before any recovery.",
  custom_dashboard_health_mismatch: "The dashboard's custom domain did not serve this release within about three minutes. Check it again before any recovery.",
  health_unreadable: "The API, Pages or the dashboard proxy could not be read within about three minutes.",
  pages_project_unreadable: "The Cloudflare Pages project could not be read within about three minutes. Check its production deployment before any recovery.",
  custom_dashboard_unreadable: "The dashboard's custom domain could not be read within about three minutes. Check it again before any recovery.",
};

/**
 * First-party module IDs of this checkout, read before composition writes plugin manifests, so plugin code is never
 * imported into the controller process. Refuses a checkout whose generated manifests are not the committed defaults.
 */
export async function firstPartyModuleIds(source) {
  const { defaultGeneratedContent, generatedFiles } = await import("./compose-modules.mjs");
  const manifests = (await readFile(resolve(source, generatedFiles.manifests.path), "utf8")).replaceAll("\r\n", "\n");
  if (manifests !== defaultGeneratedContent("manifests")) throw new Error("module_defaults_required");
  const { firstPartyModules } = await import("../packages/shared/src/module-platform.ts");
  return firstPartyModules.map((module) => module.id);
}

async function jsonGet(url, headers = {}, timeoutMs = 20_000) {
  const response = await fetch(url, { headers: { "user-agent": "LancerLogin", accept: "application/json", ...headers }, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error("provider_request_failed");
  return response.json();
}
/**
 * The official release and commit reads that gate an update (validateOfficialSource) are read-only and anonymous in the
 * --validate step, so a GitHub blip (network error, timeout, 429, 5xx) once failed an update that passed a minute later.
 * Those reads alone are retried, within budgetMs of waiting and honouring Retry-After inside it; any other status, or an
 * exhausted budget, stays provider_request_failed. Nothing that writes is retried.
 */
export const providerReadRetry = Object.freeze({ delaysMs: Object.freeze([1_000, 4_000, 10_000]), budgetMs: 30_000, timeoutMs: 10_000 });
/** Retry-After in milliseconds (delta seconds or an HTTP date), or undefined when absent or unreadable. */
export function retryAfterMs(value, now = Date.now()) {
  if (!value) return undefined;
  if (/^\d+$/.test(value.trim())) return Number(value.trim()) * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}
export async function jsonGetWithRetry(url, { request = fetch, wait = (ms) => new Promise((done) => setTimeout(done, ms)), policy = providerReadRetry, token = undefined } = {}) {
  let waited = 0; const started = Date.now();
  // A token only raises GitHub's rate limit for these public reads, and goes to api.github.com alone.
  const authorization = token && new URL(url).origin === "https://api.github.com" ? { authorization: `Bearer ${token}` } : {};
  for (let attempt = 0; ; attempt++) {
    let response;
    try { response = await request(url, { headers: { "user-agent": "LancerLogin", accept: "application/json", ...authorization }, redirect: "error", signal: AbortSignal.timeout(policy.timeoutMs) }); }
    catch { response = undefined; } // Network error or timeout: transient.
    if (response?.ok) return response.json();
    // The status travels with the failure, so a caller can tell "not there" (404) from GitHub not answering.
    if (response && response.status !== 429 && response.status < 500) throw Object.assign(new Error("provider_request_failed"), { status: response.status });
    try { await response?.body?.cancel(); } catch { /* Discarded body. */ }
    const delay = Math.max(policy.delaysMs[attempt] ?? Infinity, (response && retryAfterMs(response.headers.get("retry-after"))) ?? 0);
    if (Math.max(waited, Date.now() - started) + delay > policy.budgetMs) throw Object.assign(new Error("provider_request_failed"), { status: response?.status });
    waited += delay; await wait(delay);
  }
}
/** The workflow's own GITHUB_TOKEN (or GH_TOKEN) when the job has one; never the plugin, update or Cloudflare credentials. */
export function publicReadToken(env = process.env) {
  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  return typeof token === "string" && /^[A-Za-z0-9_.-]{20,255}$/.test(token) ? token : undefined;
}
const officialSourceGet = (url) => jsonGetWithRetry(url, { token: publicReadToken() });
function command(program, args, cwd, env, { json = false, input } = {}) {
  return new Promise((done, reject) => {
    const child = spawn(program, args, { cwd, env, shell: false, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (value) => { if (input === undefined) stdout += value; });
    child.stderr.on("data", () => {}); // Never print credentials, SQL, personal data or provider bodies.
    child.on("error", () => reject(new Error("command_failed")));
    const timeout = input === undefined ? undefined : setTimeout(() => { child.kill(); reject(new Error("command_failed")); }, 60_000);
    child.on("close", (code) => {
      clearTimeout(timeout);
      if (code !== 0) return reject(new Error("command_failed"));
      try { done(json ? JSON.parse(stdout) : stdout.trim()); } catch { reject(new Error("command_output_invalid")); }
    });
    if (input !== undefined) {
      child.stdin.on("error", () => { clearTimeout(timeout); child.kill(); reject(new Error("command_failed")); });
      child.stdin.end(`${input}\n`);
    }
  });
}

export function retainedDashboardOrigin(settings, pages) {
  const bindings = settings.bindings?.filter((binding) => binding.name === "ALLOWED_ORIGIN") ?? [];
  if (bindings.length !== 1 || bindings[0].type !== "plain_text") throw new Error("dashboard_origin_required");
  const value = bindings[0].text;
  let origin;
  try { origin = new URL(value); } catch { throw new Error("dashboard_origin_invalid"); }
  if (origin.protocol !== "https:" || origin.origin !== value || origin.port || ![pages.subdomain, ...(pages.domains ?? [])].includes(origin.hostname)) throw new Error("dashboard_origin_invalid");
  return value;
}

/** Plugin fetching and installation never see deployment or update credentials; only the optional plugin token passes. */
export function pluginCompositionEnvironment(environment) {
  return Object.fromEntries(Object.entries(environment).filter(([name]) => name === "LANCERLOGIN_PLUGIN_TOKEN" || !/(CLOUDFLARE|TOKEN|SECRET|PASSWORD|_KEY$|_CODE$|^GITHUB_)/i.test(name)));
}

/**
 * The commit of each plugin the installation runs, which no update composes a plugin below. `settings` are the Worker's
 * settings as Cloudflare returns them. When /health says `pluginCommitsRecorded: true`, the Worker found its
 * PLUGIN_COMMITS_* variables to match the plugins it was built with and lists only official plugins; every plugin is
 * read from those variables in the settings, which belong to the live deployment, and a Worker that says so without
 * readable variables stops the update before claim (plugin_commits_unreadable). Otherwise /health lists every plugin (a
 * Worker deployed before the variables, or without them, as by provision-template.yml) and is read instead. /health can
 * still be answered by the previous deployment for a while after one: when the release did not change (`sameRelease`,
 * a module update), the release check cannot catch that, so unless /health names the deployment the settings record
 * (DEPLOYMENT_MARKER), each commit read from it is marked stale. A stale installed commit is never composed when GitHub
 * cannot be read; the update stops before claim instead (official-module-releases.mjs neverBackwards).
 */
export function installedPluginCommits(settings, health, { sameRelease = false, installedCommits, pluginCommitsFromSettings }) {
  if (health?.pluginCommitsRecorded === true) {
    const recorded = pluginCommitsFromSettings(settings?.bindings);
    if (!recorded) throw new Error("plugin_commits_unreadable");
    return installedCommits({ pluginCommits: recorded });
  }
  const fromHealth = installedCommits(health);
  if (!fromHealth) return fromHealth;
  const markers = settings?.bindings?.filter((binding) => binding?.name === "DEPLOYMENT_MARKER" && binding.type === "plain_text") ?? [];
  const marker = markers.length === 1 ? markers[0].text : undefined;
  const current = typeof marker === "string" && marker !== "" && health?.deployment === marker;
  const stale = current ? false : marker !== undefined && marker !== "" ? true : sameRelease;
  return stale ? Object.fromEntries(Object.entries(fromHealth).map(([id, plugin]) => [id, { ...plugin, stale: true }])) : fromHealth;
}

/**
 * Official plugins follow their own releases: the request records the release of each that the Worker resolved when the
 * update was prepared. Returns the path of this release's official list with those commits, each verified against the
 * plugin's published release, or undefined when the request recorded none (the shipped commits are composed).
 */
export async function officialListForRequest({ pinsJson, source, directory, get = officialSourceGet, log = console.log, installed = undefined }) {
  const { parseOfficialPins, verifyOfficialPins } = await import("./official-module-releases.mjs");
  const pins = parseOfficialPins(pinsJson);
  // `installed`: the commits the installation runs (its /health pluginCommits). With them, a plugin is held against
  // its installed commit even when the request recorded nothing for it.
  if (!pins.length && !installed) return undefined;
  const official = JSON.parse(await readFile(resolve(source, "scripts/official-modules.json"), "utf8"));
  const coreVersion = JSON.parse(await readFile(resolve(source, "package.json"), "utf8")).version;
  const resolved = await verifyOfficialPins({ official, pins, coreVersion, get, log, installed });
  const path = resolve(directory, "official-modules.resolved.json");
  await writeFile(path, JSON.stringify(resolved), { mode: 0o600 });
  return path;
}
export const followedListFile = "followed-modules.resolved.json";
/**
 * Selection entries with "follow": "stable" follow their module's releases the same way: the request records the release
 * of each beside the official ones. Returns the path of a list of the commits to compose for them, each verified
 * against the module's published release and against the selection entry (its source, and the commit it starts from),
 * or undefined when there is nothing to compose above those starting commits. A pin for a held entry, or for a module
 * the selection does not name, is never used. An unreadable selection is left for composition to refuse.
 */
export async function followedListForRequest({ pinsJson, selectionPath, source, directory, get = officialSourceGet, log = console.log, installed = undefined }) {
  const { parseOfficialPins, verifyFollowedPins } = await import("./official-module-releases.mjs");
  const pins = parseOfficialPins(pinsJson);
  if (!pins.length && !installed || !selectionPath || !existsSync(selectionPath)) return undefined;
  const { parseSelectionFile } = await import("../packages/shared/src/module-selection.ts");
  let selection;
  try { selection = parseSelectionFile(await readFile(selectionPath, "utf8")); } catch { return undefined; }
  const coreVersion = JSON.parse(await readFile(resolve(source, "package.json"), "utf8")).version;
  const followed = await verifyFollowedPins({ selection, pins, coreVersion, get, log, installed });
  if (!followed.length) return undefined;
  const path = resolve(directory, followedListFile);
  await writeFile(path, JSON.stringify(followed), { mode: 0o600 });
  return path;
}
/**
 * Compose the official modules and the controller's plugin selection into this release checkout, as installation does.
 * Returns the composed module IDs, which post-deployment health must report. Any incompatible plugin throws before claim.
 */
export async function composeUpdateModules({ selectionPath, environment, compose, officialModulesPath, followedModulesPath }) {
  const composeModules = compose ?? (await import("./compose-modules.mjs")).composeModules;
  // Without a selection file (null), only the official modules are composed. officialModulesPath is the release's
  // official list with the plugin releases the request recorded (see officialListForRequest); followedModulesPath is
  // the same for the selection's followed entries (see followedListForRequest).
  const result = await composeModules({ selectionPath: selectionPath ?? null, officialModules: true, ...(officialModulesPath ? { officialModulesPath } : {}), ...(followedModulesPath ? { followedModulesPath } : {}), env: pluginCompositionEnvironment(environment), log: () => {} });
  return result.modules ?? [];
}

/**
 * options.listSecretNames replaces Wrangler for the Worker's secret names (the launcher's preflight phase runs before
 * npm ci, so no Wrangler exists yet). options.prebuilt is the launcher's build phase: { firstPartyModules,
 * composedModules } were composed and built there, without secrets, so preflight only checks them and build only adds
 * the Pages proxy files.
 */
export async function createLiveUpgradeIO(context, environment, sourceDirectory, controllerDirectory = "deployment-control", options = {}) {
  let composedModules = []; let firstPartyModules = []; let checkpointed;
  // A fresh value per run, deployed as a Worker variable and reported by /health, so health can tell this deployment
  // from a previous one that is still propagating. Plugin changes keep the release version, so the version cannot.
  const deploymentMarker = randomUUID();
  const source = resolve(sourceDirectory); const configPath = resolve(source, ".provision/wrangler.json");
  const databaseName = resolveDatabaseName(context.slug, context.databaseName);
  const config = webUpgradeWorkerConfig(context, databaseName, deploymentMarker);
  await mkdir(resolve(source, ".provision"), { recursive: true });
  await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
  const processEnvironment = { ...environment, CI: "true", WRANGLER_SEND_METRICS: "false", WRANGLER_WRITE_LOGS: "false", WRANGLER_LOG_SANITIZE: "true" };
  const wrangler = (args, options) => command(process.execPath, [resolve(source, "node_modules/wrangler/bin/wrangler.js"), ...args, "--config", configPath], source, processEnvironment, options);
  const accountOrigin = `https://api.cloudflare.com/client/v4/accounts/${environment.CLOUDFLARE_ACCOUNT_ID}`;
  const cfHeaders = { authorization: `Bearer ${environment.CLOUDFLARE_API_TOKEN}` };
  const cf = async (path, timeoutMs = undefined) => {
    const document = await jsonGet(`${accountOrigin}${path}`, cfHeaders, timeoutMs);
    if (document.success !== true) throw new Error("cloudflare_request_failed");
    return document.result;
  };
  // D1 SQL sent over HTTPS as a JSON body, never shell text, argv or runner logs.
  const sql = async (query, params = []) => {
    const response = await fetch(`${accountOrigin}/d1/database/${context.databaseId}/query`, { method: "POST", headers: { ...cfHeaders, "content-type": "application/json" }, body: JSON.stringify({ sql: query, params }), redirect: "error", signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error("database_request_failed");
    const document = await response.json();
    if (!document.success || document.result?.some((entry) => entry.success === false)) throw new Error("database_query_failed");
    return document.result;
  };
  const owned = "installation_id = 'primary' AND id = ? AND executor_run_id = ?";
  let dashboardOrigin;
  // Worker secret names preflight found; deployment must keep every one of them.
  let retained;
  let channelPolicyInstalled = false;
  const updateState = async (state, stage, maintenance, error = null) => {
    const result = await sql(`UPDATE web_update_requests SET state = ?, stage = ?, maintenance = ?, error_code = ?, updated_at = ? WHERE ${owned} AND state NOT IN ('succeeded','failed','expired')`, [state, stage, maintenance, error, new Date().toISOString(), context.requestId, context.runId]);
    if (result[0]?.meta?.changes !== 1) throw new Error("request_state_conflict");
    console.log(`Web update stage: ${stage}; state: ${state}`);
  };
  // Only while the stored stage proves nothing was migrated or deployed. Never touches a request in a later stage.
  const releaseUnchanged = async (stage) => {
    const placeholders = unchangedStages.map(() => "?").join(",");
    const result = await sql(`UPDATE web_update_requests SET state = 'failed', maintenance = 0, error_code = ?, updated_at = ? WHERE ${owned} AND state NOT IN ('succeeded','failed','expired','recovery_required') AND stage IN (${placeholders})`, [`${stage}_cancelled`, new Date().toISOString(), context.requestId, context.runId, ...unchangedStages]);
    if (result[0]?.meta?.changes !== 1) throw new Error("request_state_conflict");
  };
  const listSecretNames = options.listSecretNames ?? (async () => (await wrangler(["secret", "list", "--format", "json"], { json: true })).map((entry) => entry.name));
  const selection = resolve(controllerDirectory, "lancerlogin.modules.json");
  let installedPlugins;
  const refuse = (code) => refuseUnclaimedRequest(sql, context, code);
  // Every read-only check that needs neither dependencies nor composed modules. Returns the request row.
  const inspect = async () => {
      await validateOfficialSource(context, officialSourceGet);
      const version = JSON.parse(await readFile(resolve(source, "package.json"), "utf8")).version;
      if (`v${version}` !== context.tag || await command("git", ["rev-parse", "HEAD"], source, processEnvironment) !== context.sha) throw new Error("source_identity_mismatch");
      const token = await cf("/tokens/verify"); if (token.status !== "active") throw new Error("account_token_invalid");
      const database = await cf(`/d1/database/${context.databaseId}`);
      if (database.uuid !== context.databaseId || database.name !== databaseName) throw new Error("database_identity_mismatch");
      const settings = await cf(`/workers/scripts/${context.slug}-api/settings`);
      if (!settings.bindings?.some((binding) => binding.type === "d1" && binding.name === "DB" && binding.id === context.databaseId)) throw new Error("worker_database_mismatch");
      const secretNames = new Set(await listSecretNames());
      retained = retainedWorkerSecrets(secretNames);
      const pages = await cf(`/pages/projects/${context.slug}-dashboard`);
      if (pages.name !== `${context.slug}-dashboard` || pages.production_branch !== "main" || pages.subdomain !== `${context.slug}-dashboard.pages.dev`) throw new Error("pages_identity_mismatch");
      dashboardOrigin = retainedDashboardOrigin(settings, pages);
      config.vars.ALLOWED_ORIGIN = dashboardOrigin;
      await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
      const columns = (await sql("PRAGMA table_info(web_update_requests)"))[0]?.results ?? [];
      channelPolicyInstalled = columns.some((column) => column.name === "update_channel");
      const modesInstalled = columns.some((column) => column.name === "mode");
      const request = (await sql(`SELECT previous_version${channelPolicyInstalled ? ", update_channel" : ""}${modesInstalled ? ", mode, module_selection_sha" : ""}${columns.some((column) => column.name === "official_pins_json") ? ", official_pins_json" : ""} FROM web_update_requests WHERE installation_id = 'primary' AND id = ? AND release_tag = ? AND release_sha = ?`, [context.requestId, context.tag, context.sha]))[0]?.results?.[0];
      // A plugin-changes request redeploys exactly the installed release.
      const sameRelease = request?.mode === "modules";
      if (sameRelease && context.tag !== `v${request.previous_version}`) throw new Error("installed_release_mismatch");
      const setting = channelPolicyInstalled ? (await sql("SELECT update_channel FROM installation_update_settings WHERE installation_id = 'primary'"))[0]?.results?.[0] : { update_channel: "stable" };
      const channel = channelPolicyInstalled ? request?.update_channel : "stable";
      if (!request || channel !== setting?.update_channel || !releaseAllowed(context.tag, channel, parseReleaseVersion(context.tag)?.beta !== undefined)) throw new Error("update_channel_consent_required");
      const health = await jsonGet(`${context.apiUrl}/health`);
      if (!request || health.releaseVersion !== request.previous_version || health.ok !== true) throw new Error("installed_release_mismatch");
      // The commit of each plugin the installation runs: no update composes a plugin below it (official-module-releases.mjs).
      installedPlugins = installedPluginCommits(settings, health, { sameRelease, ...(await import("./official-module-releases.mjs")) });
      const currentPages = await jsonGet(`${context.dashboardUrl}/__lancerlogin-release`);
      const currentProxy = await jsonGet(`${context.dashboardUrl}/api/health`);
      if (currentPages.releaseVersion !== health.releaseVersion || currentProxy.releaseVersion !== health.releaseVersion || currentProxy.ok !== true) throw new Error("installed_pages_release_mismatch");
      const applied = (await sql("SELECT name FROM d1_migrations ORDER BY id"))[0]?.results?.map((row) => row.name) ?? [];
      const policy = JSON.parse(await readFile(resolve(source, "scripts/web-upgrade-policy.json"), "utf8"));
      const directory = resolve(source, "apps/api/migrations");
      const names = (await readdir(directory)).filter((name) => /^\d+_.+\.sql$/.test(name)).sort();
      const files = await Promise.all(names.map(async (name) => ({ name, content: await readFile(resolve(directory, name), "utf8") })));
      await validateMigrationPolicy(policy, files, applied, health.releaseVersion, context.tag, { sameRelease });
      return request;
  };
  return {
    /**
     * The launcher's preflight phase: every check above, the request's plugin selection (a changed selection fails the
     * unclaimed request, as preflight does), a module in use that the selection would drop (refused the same way, before
     * the build), and the plugin releases the request recorded (official plugins and the selection's followed entries),
     * written for the build phase. Claims nothing.
     */
    async inspect() {
      const request = await inspect();
      try { await verifyPinnedSelection(request.module_selection_sha, selection); }
      catch (error) { if (error.message === "module_selection_changed") await refuse("module_selection_preflight"); throw error; }
      await plannedModuleGuard({ selectionPath: selection, source, query: async (text, params = []) => (await sql(text, params))[0]?.results ?? [], record: refuse });
      return {
        officialModulesPath: await officialListForRequest({ pinsJson: request.official_pins_json, source, directory: dirname(configPath), installed: installedPlugins }),
        followedModulesPath: await followedListForRequest({ pinsJson: request.official_pins_json, selectionPath: selection, source, directory: dirname(configPath), installed: installedPlugins }),
      };
    },
    async preflight() {
      const request = await inspect();
      const query = async (text, params = []) => (await sql(text, params))[0]?.results ?? [];
      if (options.prebuilt) {
        // Composed in the build phase. The selection and the modules still in use are checked here, before claim.
        firstPartyModules = [...options.prebuilt.firstPartyModules];
        composedModules = await preflightModules({ pinnedSelectionSha: request.module_selection_sha, selectionPath: selection, compose: async () => [...options.prebuilt.composedModules], query, refuse });
        return;
      }
      // The release's official modules and the plugins selected in the private controller are fetched, checked and composed
      // before claim or maintenance. Without a selection file, the official modules alone are composed; a selection can opt
      // out of them with "officialModules": false. lancerlogin.plugin-sources.json beside the selection in the controller
      // checkout limits the selected sources; a forbidden source or an invalid file refuses the update here.
      firstPartyModules = await firstPartyModuleIds(source);
      composedModules = await preflightModules({ pinnedSelectionSha: request.module_selection_sha, selectionPath: selection,
        compose: async () => composeUpdateModules({ selectionPath: existsSync(selection) ? selection : undefined, environment,
          officialModulesPath: await officialListForRequest({ pinsJson: request.official_pins_json, source, directory: dirname(configPath), installed: installedPlugins }),
          followedModulesPath: await followedListForRequest({ pinsJson: request.official_pins_json, selectionPath: selection, source, directory: dirname(configPath), installed: installedPlugins }) }),
        query, refuse });
    },
    async claim() {
      const result = await sql(`UPDATE web_update_requests SET executor_run_id = ?, run_id = ?, state = 'running', stage = 'preflight', updated_at = ? WHERE installation_id = 'primary' AND id = ? AND release_tag = ? AND release_sha = ? AND backup_exported_at IS NOT NULL AND executor_run_id IS NULL AND state IN ('dispatching','queued','awaiting_approval','running') AND (run_id IS NULL OR run_id = ?)${channelPolicyInstalled ? " AND update_channel = (SELECT update_channel FROM installation_update_settings WHERE installation_id = 'primary')" : ""}`, [context.runId, context.runId, new Date().toISOString(), context.requestId, context.tag, context.sha, context.runId]);
      return result[0]?.meta?.changes === 1;
    },
    // Read only after a refused claim, to say why: ended, or claimed by this or another run.
    async claimStatus() {
      return (await sql("SELECT state, executor_run_id FROM web_update_requests WHERE installation_id = 'primary' AND id = ? AND release_tag = ? AND release_sha = ?", [context.requestId, context.tag, context.sha]))[0]?.results?.[0];
    },
    state: updateState,
    releaseUnchanged,
    async build() {
      if (options.prebuilt) {
        // The API bundle check and the dashboard build ran in the build phase; only the proxy files need the Worker address.
        if (!existsSync(resolve(source, "apps/dashboard/dist/index.html"))) throw new Error("dashboard_build_missing");
        await writePagesOutput(resolve(source, "apps/dashboard/dist"), context.apiUrl, context.tag.slice(1));
        return;
      }
      // Wrangler resolves a relative --outdir from the --config file's folder, so the path is passed absolute (see launch.mjs).
      await wrangler(["deploy", "--dry-run", "--outdir", resolve(source, ".provision/api-build")]);
      await command(process.platform === "win32" ? "npm.cmd" : "npm", ["--workspace", "@lancerlogin/dashboard", "run", "build"], source, { ...processEnvironment, VITE_API_BASE_URL: "/api" });
      await writePagesOutput(resolve(source, "apps/dashboard/dist"), context.apiUrl, context.tag.slice(1));
    },
    async drain() { await new Promise((done) => setTimeout(done, 60_000)); },
    async checkpoint() {
      const bookmark = await wrangler(["d1", "time-travel", "info", databaseName, "--json"], { json: true });
      const deployments = await cf(`/workers/scripts/${context.slug}-api/deployments`);
      const active = deployments.deployments?.[0];
      const pages = await cf(`/pages/projects/${context.slug}-dashboard`);
      return { databaseBookmark: bookmark.bookmark, checkpointAt: new Date().toISOString(), databaseId: context.databaseId,
        previousVersion: (await jsonGet(`${context.apiUrl}/health`)).releaseVersion,
        workerDeploymentId: active?.id, workerVersionIds: active?.versions?.map((entry) => entry.version_id),
        pagesDeploymentId: pages.canonical_deployment?.id, resultingSchemaCompatibility: "requires_review", automaticDatabaseRestore: false };
    },
    async saveRecovery(recovery) {
      const result = await sql(`UPDATE web_update_requests SET recovery_json = ?, updated_at = ? WHERE ${owned}`, [JSON.stringify(recovery), new Date().toISOString(), context.requestId, context.runId]);
      if (result[0]?.meta?.changes !== 1) throw new Error("checkpoint_save_failed");
      // Only a checkpoint the request holds: recordFailure must never write one the save did not store.
      checkpointed = recovery;
    },
    async migrate() {
      await wrangler(["d1", "migrations", "apply", databaseName, "--remote"]);
      await ensureFingerprintVaultKey({
        listSecretNames,
        readVaultState: async () => (await sql(fingerprintVaultStateSql))[0]?.results?.[0],
        putSecret: (name, value) => wrangler(["secret", "put", name], { input: value }),
      });
    },
    async deployApi() {
      // Every composed plugin's commit goes into the Worker's settings, where the next update reads it (installedPluginCommits).
      await (await import("./official-module-releases.mjs")).recordPluginCommits(configPath, source);
      await wrangler(["deploy", "--message", `Web update ${context.requestId}`]);
    },
    async deployPages() {
      // Migrations and the Worker are already live, so a refused binding must not fail the update: the proxy falls back to
      // fetch, as before, and per-client sign-in limits stay shared until a later update adds it.
      try { await bindPagesApi({ accountOrigin, headers: cfHeaders, project: `${context.slug}-dashboard`, worker: `${context.slug}-api` }); }
      catch (error) { console.warn(`::warning title=Pages API binding not added::${error.message}: all dashboard visitors keep sharing one sign-in limit. Check that the Cloudflare token has Cloudflare Pages: Edit. Starting the same update again does not help, because it is refused as already current: the binding is added by the next release update, or by Apply changes for a pending module change.`); }
      // Pages rejects custom --config paths; the generated configuration belongs to the Worker only.
      await command(process.execPath, [resolve(source, "node_modules/wrangler/bin/wrangler.js"), "pages", "deploy", "apps/dashboard/dist", `--project-name=${context.slug}-dashboard`, "--branch=main", `--commit-hash=${context.sha}`, "--commit-dirty=false"], source, processEnvironment);
    },
    async health() {
      const update = `?update=${context.requestId}`;
      const { pages } = await verifyDeployedRelease({
        readEndpoints: async ({ timeoutMs }) => ({ api: await jsonGet(`${context.apiUrl}/health${update}`, {}, timeoutMs), pages: await jsonGet(`${context.dashboardUrl}/__lancerlogin-release${update}`, {}, timeoutMs), proxy: await jsonGet(`${context.dashboardUrl}/api/health${update}`, {}, timeoutMs) }),
        readPagesProject: ({ timeoutMs }) => cf(`/pages/projects/${context.slug}-dashboard`, timeoutMs),
        // The registered dashboard domain from preflight; postdeploy_origin_mismatch below fails an update without one.
        readCustomDashboard: dashboardOrigin && dashboardOrigin !== context.dashboardUrl
          ? async ({ timeoutMs }) => ({ pages: await jsonGet(`${dashboardOrigin}/__lancerlogin-release${update}`, {}, timeoutMs), proxy: await jsonGet(`${dashboardOrigin}/api/health${update}`, {}, timeoutMs) })
          : undefined,
        version: context.tag.slice(1), expectedModules: [...firstPartyModules, ...composedModules], marker: deploymentMarker, checkpoint: checkpointed, sha: context.sha,
      });
      // Read once: the Worker's settings and secrets are what `wrangler deploy` and `secret put` wrote before returning,
      // not a deployment Cloudflare is still rolling out, so a mismatch here is real and is not waited out.
      const settings = await cf(`/workers/scripts/${context.slug}-api/settings`);
      if (!settings.bindings?.some((binding) => binding.name === "DB" && binding.id === context.databaseId)) throw new Error("postdeploy_database_mismatch");
      if (!dashboardOrigin || retainedDashboardOrigin(settings, pages) !== dashboardOrigin) throw new Error("postdeploy_origin_mismatch");
      const secrets = new Set(await listSecretNames());
      if (!retained?.length || ![...retained, fingerprintVaultSecretName].every((name) => secrets.has(name))) throw new Error("postdeploy_secret_missing");
    },
    /**
     * Which check stopped a claimed update. The request keeps its `<stage>_failed` code, which every dashboard knows; the
     * check's fixed code goes to the run log and, once a checkpoint exists, into the operational recovery record.
     */
    async recordFailure(stage, code) {
      console.log(errorAnnotation(`${stage}_failed`, `The ${stage} stage stopped at the check ${code}.${stageFailureHelp[code] ? ` ${stageFailureHelp[code]}` : ""}`));
      if (!checkpointed) return;
      // Only the request this run just ended, never one another writer moved on since.
      await sql(`UPDATE web_update_requests SET recovery_json = ?, updated_at = ? WHERE ${owned} AND state IN ('failed','recovery_required')`, [JSON.stringify({ ...checkpointed, failure: { stage, code } }), new Date().toISOString(), context.requestId, context.runId]);
    },
  };
}

const updatesSummary = "the run summary of Install or upgrade LancerLogin";
/** Cause and fix for each fixed code, printed as the run's error annotation. */
export const upgradeHelp = {
  private_repository_required: "Run Upgrade LancerLogin web from the adopter-owned private deployment repository, which must stay private.",
  invalid_request: "The update request is malformed: start the update again from the dashboard instead of running this workflow by hand.",
  installation_slug_required: `The installation slug is missing or malformed. Start the update from the dashboard, which sends it. For the earlier Upgrade LancerLogin web workflow, set the production environment variable LANCERLOGIN_INSTALLATION_SLUG to the slug in ${updatesSummary}.`,
  installation_worker_missing: "This Cloudflare account has no Worker named <slug>-api for the installation slug this run was given, so nothing was changed. Check that CLOUDFLARE_ACCOUNT_ID names the installation's account, then start the update again from the dashboard.",
  installation_repository_mismatch: "The Worker <slug>-api does not name this repository in its UPDATE_REPOSITORY variable, so this repository may not update it and nothing was changed. Start the update from the dashboard of the installation this repository deploys. If the repository was renamed or moved, run Install or upgrade LancerLogin with the operation upgrade and the same slug first.",
  worker_database_mismatch: "The Worker <slug>-api has no single D1 database bound as DB, so nothing was changed. Run Install or upgrade LancerLogin with the operation resume and the same slug to repair the installation.",
  database_identity_mismatch: "The D1 database bound to the Worker <slug>-api is not named <slug>-data. If the database kept an earlier name, set the variable LANCERLOGIN_DATABASE_NAME to it; nothing was changed.",
  workers_subdomain_required: "The Cloudflare account's workers.dev subdomain could not be read, so the Worker's address is unknown and nothing was changed. In the Cloudflare dashboard open Workers & Pages and check the account's workers.dev subdomain, then start the update again.",
  cloudflare_request_failed: "Cloudflare did not answer a read of the installation's Worker or D1 database. Nothing changed: check that CLOUDFLARE_API_TOKEN is active and has Workers Scripts: Edit and D1: Edit, then start the update again in a few minutes.",
  launch_phase_out_of_order: "The build or deploy phase ran without the phase before it having finished for this request. Start the update again from the dashboard instead of re-running part of a workflow run.",
  fixed_database_name_invalid: "LANCERLOGIN_DATABASE_NAME must be a lowercase D1 database name that ends in -data: correct or remove the production environment variable.",
  worker_placement_region_invalid: "LANCERLOGIN_WORKER_PLACEMENT_REGION must be aws:, gcp: or azure: followed by a region, for example aws:us-east-1: correct the production environment variable, or remove it to use Smart Placement.",
  scoped_account_credential_required: "CLOUDFLARE_API_TOKEN must be an Account API token (it starts with cfat_) and CLOUDFLARE_ACCOUNT_ID the 32-character account ID: create the token in the Cloudflare dashboard (Manage account > Account API tokens) and replace the secrets.",
  dispatch_credential_rejected: "The GitHub token for dashboard updates has expired or been revoked: create a new fine-grained token, replace LANCERLOGIN_WEB_UPDATE_TOKEN, then run Refresh web update credential.",
  dispatch_credential_access_denied: "LANCERLOGIN_WEB_UPDATE_TOKEN cannot read this repository: give the fine-grained token access to this repository with Actions: Read and write, run Refresh web update credential, then start the update again.",
  dispatch_credential_expiry_required: "The GitHub token for dashboard updates expires within two hours: create a new fine-grained token, replace LANCERLOGIN_WEB_UPDATE_TOKEN, run Refresh web update credential, then start the update again.",
  token_expiration_unreadable: "GitHub reported the token's expiry in an unexpected format: start the update again later, and report it if it persists.",
  official_release_required: "The requested release is not a published official LancerLogin release on the installation's update track: start the update again from the dashboard.",
  complete_release_required: "The requested release is missing its kiosk and installer assets: wait for the release to finish publishing, then start the update again.",
  release_commit_mismatch: "The requested release tag no longer points at the commit the dashboard pinned: start the update again from the dashboard.",
  provider_request_failed: "GitHub did not answer the official release check, even after retrying for about 30 seconds. Nothing changed: start the update again from the dashboard in a few minutes.",
  plugin_release_pins_invalid: "The update request's record of module releases could not be read. Nothing changed: start the update again from the dashboard.",
  plugin_release_pin_invalid: "A module release recorded for this update is not a published stable release of that module. Nothing changed: start the update again from the dashboard, which looks the release up again.",
  plugin_package_unreadable: "A module's package.json could not be read from GitHub. Nothing changed: start the update again from the dashboard.",
  plugin_commits_unreadable: "The Worker reports that its settings record the plugin commits it runs, but they could not be read from its Cloudflare settings, so nothing changed. Wait a minute for a deployment to settle, then start the update again; if it persists, run Install or upgrade LancerLogin with the operation upgrade.",
  plugin_installed_unverified: "The installation runs a commit of a module, named in the log above, that is not a published stable release of its repository (or that the repository no longer holds) and is newer than the release this update would install. It is not installed again unchecked, and the older release would take the module backwards, so nothing changed. Publish a release of that commit, or hold the module at a commit in lancerlogin.modules.json, then start the update again.",
  request_not_claimable: "This run can no longer claim its update request, which already ended or belongs to another run, so nothing was deployed. Re-running a workflow run never retries an update: select Apply changes, or start the update again, in the dashboard, which prepares a new request.",
};
/** The GitHub token's expiry, checked before claim. The token never reaches Wrangler, composition or the IO adapter. */
async function checkControllerCredential(context, token) {
  const credential = await verifyControllerCredential({ ...context, UPDATE_REPOSITORY: context.repository, LANCERLOGIN_WEB_UPDATE_TOKEN: token });
  if (!credential.configured) console.log(warningAnnotation("dispatch_credential_unchecked", "LANCERLOGIN_WEB_UPDATE_TOKEN is not available to this workflow, so its expiry was not checked. Keep the production environment secret set to the token the dashboard uses."));
  else console.log(credential.expiresAt ? `The GitHub token expires ${credential.expiresAt}.` : "The GitHub token has no expiration date.");
}
/** Claims the request and runs the update to its verified end, releasing an unchanged installation when the run is cancelled. */
async function runClaimedUpgrade(context, io) {
  const progress = {};
  // GitHub cancellation and timeout-minutes send SIGINT, then SIGTERM, and kill the job seconds later.
  let interruption;
  const interrupted = () => {
    interruption ??= interruptUnchanged(io, progress).then((outcome) => {
      // A deployment step may be running: keep going until GitHub kills the job, then leave it to recovery.
      if (outcome === "mutation_possible") { console.error("Web update interrupted after a deployment step may have started; the request is left for recovery."); return; }
      console.error(outcome === "released" ? "Web update cancelled before any change. Maintenance was cleared and the request marked failed." : "Web update cancelled before it claimed the installation. Nothing changed.");
      process.exit(1);
    }, () => { console.error("Web update cancelled; the request state could not be updated and is left for reconciliation."); process.exit(1); });
  };
  process.on("SIGINT", interrupted); process.on("SIGTERM", interrupted);
  const result = await executeWebUpgrade(context, io, progress);
  if (result.duplicate) console.log(result.claimedBy ? unclaimedMessage(result) : "Request already claimed; deployment mutation skipped.");
  if (result.notClaimable) { console.error(unclaimedMessage(result)); throw new Error("request_not_claimable"); }
}
/** Worker secret names from Cloudflare's API, for the phase that runs before Wrangler is installed. */
function secretNamesFromApi(context, environment, request = fetch) {
  return async () => {
    const response = await request(`https://api.cloudflare.com/client/v4/accounts/${environment.CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${context.slug}-api/secrets`, { headers: { authorization: `Bearer ${environment.CLOUDFLARE_API_TOKEN}` }, redirect: "error", signal: AbortSignal.timeout(20_000) });
    const document = response.ok ? await response.json() : undefined;
    if (document?.success !== true || !Array.isArray(document.result)) throw new Error("cloudflare_request_failed");
    return document.result.map((entry) => entry?.name).filter((name) => typeof name === "string");
  };
}
/**
 * The dashboard update through the launcher (scripts/launch.mjs), in the release checkout. preflight runs before npm ci
 * with Node built-ins only: it finds the installation from the slug and runs every read-only check, so a refused update
 * stops before anything is installed or built. The build phase, between the two, has no secrets (see launch.mjs).
 * deploy repeats the checks, because the build phase ran code that had no credentials and is not trusted with the
 * result, then claims the request and updates the installation exactly as the earlier single step did.
 */
export async function launchUpdate(phase, env, { controllerDirectory = "../deployment-control", prebuilt } = {}) {
  const context = await discoverInstallationResources(validateUpgradeEnvironment(env), env);
  await validateOfficialSource(context, officialSourceGet);
  // Only the Cloudflare credentials reach the IO adapter and its Wrangler children.
  const { LANCERLOGIN_WEB_UPDATE_TOKEN, LANCERLOGIN_SETUP_CODE: _setupCode, LANCERLOGIN_MODULE_SELECTION_TOKEN: _selectionToken, LANCERLOGIN_PLUGIN_TOKEN: _pluginToken, ...environment } = env;
  if (phase === "preflight") {
    await checkControllerCredential(context, LANCERLOGIN_WEB_UPDATE_TOKEN);
    const io = await createLiveUpgradeIO(context, environment, ".", controllerDirectory, { listSecretNames: secretNamesFromApi(context, environment) });
    await io.inspect();
    console.log(`Update request ${context.requestId} can install LancerLogin ${context.tag}. Nothing was claimed or changed yet.`);
    return;
  }
  if (!prebuilt || !Array.isArray(prebuilt.firstPartyModules) || !Array.isArray(prebuilt.composedModules)) throw new Error("launch_phase_out_of_order");
  await runClaimedUpgrade(context, await createLiveUpgradeIO(context, environment, ".", controllerDirectory, { prebuilt }));
}
async function main() {
  const validateOnly = process.argv.includes("--validate");
  let context = validateUpgradeEnvironment(process.env, { credentials: !validateOnly });
  await validateOfficialSource(context, officialSourceGet);
  if (validateOnly) return;
  context = await discoverInstallationResources(context, process.env);
  const { LANCERLOGIN_WEB_UPDATE_TOKEN, ...environment } = process.env;
  await checkControllerCredential(context, LANCERLOGIN_WEB_UPDATE_TOKEN);
  await runClaimedUpgrade(context, await createLiveUpgradeIO(context, environment, "lancerlogin-source"));
}
/** Prints the run's one error annotation for a stopped update. Fixed codes and fixed text only. */
export function reportUpgradeFailure(error) {
  reportFailure(error, upgradeHelp, "web_upgrade_failed", "The web update stopped: check the update status in the dashboard and the stage named in this run. No automatic D1 restore was attempted.");
  console.error("Web upgrade stopped. Inspect the durable request stage and recovery record; no automatic D1 restore was attempted.");
}
if (process.argv[1]?.endsWith("run-web-upgrade.mjs")) main().catch((error) => { reportUpgradeFailure(error); process.exitCode = 1; });
