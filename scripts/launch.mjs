// The release-owned entry for the launcher workflow, .github/workflows/lancerlogin.yml.
//
// A deployment repository keeps the workflow files it was created with, so the launcher is written once and never
// changes. Everything that can change lives here, in the release the launcher checks out. The launcher only refuses a
// public repository or another branch, confirms that the release tag names a commit in isriah/LancerLogin, checks that
// commit out, sets up Node from its .node-version, and runs:
//
//   node scripts/launch.mjs preflight   with the secrets, before npm ci: Node built-ins and this checkout's files only
//   node scripts/launch.mjs build       with only LANCERLOGIN_PLUGIN_TOKEN: npm ci, module composition and the builds
//   node scripts/launch.mjs deploy      with the secrets
//
// and, only when the release input is a choice such as "latest stable" instead of a tag:
//
//   node scripts/launch.mjs resolve     in a job of its own, without secrets, from the official default branch
//
// resolve turns the choice into a tag, so the launcher holds no release policy; the launcher then verifies that tag
// like any other. State between phases is kept in .provision/launch-state.json in this checkout and never holds a secret.
// The build phase runs dependency and plugin code, so deploy treats that file as a record of what ran, not as a decision:
// it repeats every check that guards a change.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { newestOfficialRelease, parseReleaseVersion } from "../packages/shared/src/release-policy.mjs";
import { errorAnnotation, safeErrorCode } from "./workflow-annotations.mjs";

export const phases = Object.freeze(["resolve", "preflight", "build", "deploy"]);
/** create, resume and upgrade are run by a person; update is the dashboard's web update, with its request ID. */
export const operations = Object.freeze(["create", "resume", "upgrade", "update"]);
export const releaseChoices = Object.freeze(["latest stable", "latest beta"]);
export const officialRepository = "isriah/LancerLogin";
/** Every secret the launcher names. A phase's children receive one only when they are given it by name. */
export const launcherSecrets = Object.freeze(["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "LANCERLOGIN_SETUP_CODE", "LANCERLOGIN_WEB_UPDATE_TOKEN", "LANCERLOGIN_MODULE_SELECTION_TOKEN", "LANCERLOGIN_PLUGIN_TOKEN"]);
export const pluginTokenVariable = "LANCERLOGIN_PLUGIN_TOKEN";
export const statePath = ".provision/launch-state.json";
export const workerConfigPath = ".provision/wrangler.json";
/**
 * Where the build phase's API bundle check writes. Wrangler resolves a relative --outdir from the --config file's folder,
 * not the working directory, so the path is passed absolute: a relative .provision/api-build would land in
 * .provision/.provision/api-build.
 */
export const apiBuildDirectory = ".provision/api-build";
/** The one line printed instead of a spawn error: npm.cmd cannot be spawned without a shell, and the launcher never needs one. */
export const windowsRefusal = "scripts/launch.mjs runs only on GitHub's Linux runners, from .github/workflows/lancerlogin.yml; it cannot run on Windows.";
/** The private repository's checkout of lancerlogin.modules.json and lancerlogin.plugin-sources.json, beside this one. */
export const controllerDirectory = "../deployment-control";

const slugPattern = /^[a-z][a-z0-9-]{2,40}$/;
const requestPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A refusal with a fixed code and the full explanation printed as the run's error annotation. */
export class Stop extends Error {
  constructor(code, detail) { super(code); this.code = code; this.detail = detail; }
}

/** Whether a release input is a canonical tag (vX.Y.Z or vX.Y.Z-beta.N) rather than a choice to resolve. */
export function releaseTag(value) {
  return typeof value === "string" && value.startsWith("v") && Boolean(parseReleaseVersion(value));
}

/**
 * The names the scripts read, from what the launcher passes. The launcher sends the repository's variables as one JSON
 * object (LANCERLOGIN_VARIABLES), so a release can read a new variable without a launcher change. The three variables
 * that used to be copied by hand are kept only to be compared with what the run finds.
 */
export function launchEnvironment(env) {
  let variables = {};
  if (env.LANCERLOGIN_VARIABLES) {
    try { variables = JSON.parse(env.LANCERLOGIN_VARIABLES); } catch { variables = undefined; }
    if (!variables || typeof variables !== "object" || Array.isArray(variables)) throw new Stop("launcher_variables_invalid", "The launcher did not pass the repository variables as a JSON object. Restore .github/workflows/lancerlogin.yml from the LancerLogin release, then run it again.");
  }
  const variable = (name) => typeof variables[name] === "string" ? variables[name] : "";
  const repository = env.GITHUB_REPOSITORY ?? "";
  return {
    ...env,
    INPUT_OPERATION: env.LANCERLOGIN_OPERATION ?? "",
    RELEASE_SELECTION: env.LANCERLOGIN_RELEASE ?? "",
    INSTALLATION_SLUG: env.LANCERLOGIN_SLUG ?? "",
    REQUEST_ID: env.LANCERLOGIN_REQUEST_ID ?? "",
    RELEASE_TAG: env.LANCERLOGIN_RELEASE_TAG ?? "",
    RELEASE_SHA: env.LANCERLOGIN_RELEASE_SHA ?? "",
    REPOSITORY_PRIVATE: env.LANCERLOGIN_REPOSITORY_PRIVATE ?? "",
    UPDATE_REPOSITORY: repository,
    LANCERLOGIN_UPDATE_REPOSITORY: repository,
    EXECUTOR_RUN_ID: env.GITHUB_RUN_ID ?? "",
    DATABASE_NAME: variable("LANCERLOGIN_DATABASE_NAME"),
    LANCERLOGIN_WORKER_PLACEMENT_REGION: variable("LANCERLOGIN_WORKER_PLACEMENT_REGION"),
    DECLARED_INSTALLATION_SLUG: variable("LANCERLOGIN_INSTALLATION_SLUG"),
    DATABASE_ID: variable("LANCERLOGIN_DATABASE_ID"),
    API_URL: variable("LANCERLOGIN_API_URL"),
    WEB_UPDATE_CONFIG: workerConfigPath,
    CI: "true", WRANGLER_SEND_METRICS: "false", WRANGLER_WRITE_LOGS: "false", WRANGLER_LOG_SANITIZE: "true",
  };
}

const credentialName = /(CLOUDFLARE|TOKEN|SECRET|PASSW|CREDENTIAL|_KEY$|_CODE$)/i;
/**
 * An environment for a child process: without the launcher's secrets and without anything named like a credential
 * (GITHUB_TOKEN and the runner's own tokens included). keep names the secrets this one child is meant to receive.
 */
export function withoutSecrets(env, keep = []) {
  return Object.fromEntries(Object.entries(env).filter(([name, value]) => typeof value === "string" && (keep.includes(name) || !launcherSecrets.includes(name) && !credentialName.test(name))));
}

/**
 * Runs one child process. Output is shown unless quiet (anything that is given a secret on stdin runs quiet, so a
 * provider that echoes it cannot print it). capture returns stdout instead of showing it.
 */
export function runChild(program, args, { env, cwd = ".", input, quiet = input !== undefined, capture = false, label = "command" } = {}) {
  return new Promise((done, reject) => {
    const failed = () => reject(new Error(`${label}_failed`));
    const child = spawn(program, args, { cwd, env, shell: false, stdio: [input === undefined ? "ignore" : "pipe", capture || quiet ? "pipe" : "inherit", quiet ? "pipe" : "inherit"] });
    let output = "";
    child.stdout?.on("data", (data) => { if (capture && output.length < 1_048_576) output += data; });
    child.stderr?.on("data", () => {});
    child.on("error", failed);
    child.on("close", (code) => code === 0 ? done(output) : failed());
    if (input !== undefined) { child.stdin.on("error", () => { child.kill(); failed(); }); child.stdin.end(input); }
  });
}
/** The launcher runs only on GitHub's Linux runners, so npm is started by its plain name (see windowsRefusal). */
export const npmProgram = "npm";
export const wranglerScript = "node_modules/wrangler/bin/wrangler.js";

export async function readState(path = statePath) {
  try { return JSON.parse(await readFile(path, "utf8")); } catch { return {}; }
}
export async function writeState(state, path = statePath) {
  await mkdir(resolve(path, ".."), { recursive: true });
  await writeFile(path, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

/** What a run is asked to do, from the launcher's inputs. Stops on anything malformed before a phase does any work. */
export function launchRequest(env) {
  const operation = env.INPUT_OPERATION; const selection = env.RELEASE_SELECTION;
  if (!operations.includes(operation)) throw new Stop("operation_invalid", "Choose create, resume, or upgrade as the operation, then run this workflow again.");
  const requireSlug = () => { if (!slugPattern.test(env.INSTALLATION_SLUG ?? "")) throw new Stop("installation_slug_invalid", "The installation slug must start with a lowercase letter and contain 3-41 lowercase letters, digits, or hyphens, for example example-club: run this workflow again with a valid slug."); };
  if (operation === "update") {
    requireSlug();
    // The dashboard sends the request it prepared and the exact release tag that request pins.
    if (!requestPattern.test(env.REQUEST_ID ?? "") || !releaseTag(selection)) throw new Stop("invalid_request", "The operation update is started by the dashboard, which sends its update request and the exact release tag. Start the update from Settings > Updates instead of running this workflow by hand.");
    return { operation, selection, slug: env.INSTALLATION_SLUG, requestId: env.REQUEST_ID };
  }
  if (!releaseChoices.includes(selection)) throw new Stop("release_selection_invalid", "Choose latest stable or latest beta as the release, then run this workflow again.");
  // A new installation always starts on the Stable update track, so only an existing one can take a beta.
  if (selection === "latest beta" && operation !== "upgrade") throw new Stop("beta_requires_upgrade", `The release latest beta is available only with the operation upgrade, and ${operation} always installs the latest stable release. Run this workflow again with the release latest stable. To move an existing installation to a beta, set Track to Beta in Settings > Updates first, then run the operation upgrade with the release latest beta.`);
  requireSlug();
  if (env.REQUEST_ID) throw new Stop("invalid_request", `Leave the request ID empty for the operation ${operation}: only the dashboard's update sends one.`);
  return { operation, selection, slug: env.INSTALLATION_SLUG, requestId: undefined };
}

async function githubJson(path, { token, request = fetch } = {}) {
  let response;
  try { response = await request(`https://api.github.com/repos/${officialRepository}${path}`, { headers: { accept: "application/vnd.github+json", "user-agent": "LancerLogin", "x-github-api-version": "2026-03-10", ...(token ? { authorization: `Bearer ${token}` } : {}) }, redirect: "error", signal: AbortSignal.timeout(20_000) }); }
  catch { return undefined; }
  if (!response.ok) return undefined;
  try { return await response.json(); } catch { return undefined; }
}
/**
 * The release a choice selects, from the official repository's published releases. This is the release policy the
 * launcher does not hold.
 * - latest stable: GitHub Latest, which must be a published stable release with a canonical vX.Y.Z tag.
 * - latest beta: what the Beta track offers: the highest version among complete official releases, beta or stable, so a
 *   stable release is installed when it is newer than every beta. A release list that cannot be read completely stops.
 */
export async function resolveRelease(selection, { token, request = fetch } = {}) {
  if (selection === "latest beta") {
    const pages = [];
    for (let page = 1; page <= 5; page++) {
      const values = await githubJson(`/releases?per_page=100&page=${page}`, { token, request });
      if (!Array.isArray(values)) throw new Stop("release_invalid", "GitHub did not list the LancerLogin releases: run this workflow again later.");
      pages.push(values);
      if (values.length < 100) break;
    }
    // The highest version wins, never the most recent publication. A full last page cannot prove a newest release.
    const tag = pages[pages.length - 1].length >= 100 ? undefined : newestOfficialRelease(pages.flat(), "beta")?.tag;
    if (!tag) throw new Stop("release_invalid", "A complete official LancerLogin release could not be confirmed for the Beta track: run this workflow again later.");
    return tag;
  }
  if (selection === "latest stable") {
    const tag = (await githubJson("/releases/latest", { token, request }))?.tag_name;
    if (!releaseTag(tag) || parseReleaseVersion(tag).beta !== undefined) throw new Stop("release_invalid", "The latest stable release is not a valid LancerLogin version: run this workflow again later.");
    const release = await githubJson(`/releases/tags/${tag}`, { token, request });
    if (release?.tag_name !== tag || release.draft !== false || release.prerelease !== false) throw new Stop("release_invalid", "The latest stable release is not a published stable LancerLogin release: run this workflow again later.");
    return tag;
  }
  throw new Stop("release_selection_invalid", "Choose latest stable or latest beta as the release, then run this workflow again.");
}
export const releaseKind = (tag) => parseReleaseVersion(tag)?.beta === undefined ? "a stable release" : "a beta release";

/** The checked-out release must be the one the launcher verified: its package version is the tag. */
async function requireReleaseIdentity(env, request, root) {
  if (!releaseTag(env.RELEASE_TAG) || !/^[0-9a-f]{40}$/.test(env.RELEASE_SHA ?? "")) throw new Stop("release_identity_mismatch", "The launcher did not pass a verified release tag and commit. Restore .github/workflows/lancerlogin.yml from the LancerLogin release, then run it again.");
  const version = JSON.parse(await readFile(resolve(root, "package.json"), "utf8")).version;
  if (env.RELEASE_TAG !== `v${version}`) throw new Stop("release_identity_mismatch", `Selected tag ${env.RELEASE_TAG} does not match package version v${version}: run this workflow again later.`);
  if (request.operation === "update") { if (env.RELEASE_TAG !== request.selection) throw new Stop("release_identity_mismatch", `The launcher checked out ${env.RELEASE_TAG}, not the release ${request.selection} this update requested.`); }
  else if (request.selection === "latest stable" && parseReleaseVersion(env.RELEASE_TAG).beta !== undefined) throw new Stop("release_invalid", `The release latest stable resolved to ${env.RELEASE_TAG}, which is a beta: run this workflow again later.`);
}
const identity = (env, request) => ({ operation: request.operation, slug: request.slug, requestId: request.requestId ?? null, tag: env.RELEASE_TAG, sha: env.RELEASE_SHA });
function requirePhase(state, env, request, phase) {
  const expected = identity(env, request);
  if (state.phase !== phase || Object.keys(expected).some((key) => state[key] !== expected[key])) throw new Stop("launch_phase_out_of_order", `The ${phase} phase did not finish for this run, so the next phase cannot start. Run the workflow again from the start instead of re-running a single step.`);
}

/**
 * The build phase. No child receives a secret: npm ci (with dependency lifecycle scripts) and the builds get an
 * environment without any, and module composition gets only the optional plugin token, which the composer passes on to
 * git alone. The launcher gives this phase no other secret in the first place; stripping them here keeps that true if
 * a copy of the launcher is edited.
 */
export async function buildPhase(env, request, deps = {}) {
  const run = deps.run ?? runChild;
  const clean = withoutSecrets(env); const withPluginToken = withoutSecrets(env, [pluginTokenVariable]);
  const cwd = deps.root ?? ".";
  await run(npmProgram, ["ci", "--no-audit"], { env: clean, cwd, label: "dependency_install" });
  const selection = resolve(controllerDirectory, "lancerlogin.modules.json");
  const selected = (deps.exists ?? existsSync)(selection);
  let built = {};
  if (request.operation === "update") {
    // The update's composition, as its controller has always run it: the plugin releases the request recorded, when it recorded any.
    const upgrade = deps.upgrade ?? await import("./run-web-upgrade.mjs");
    const official = resolve(".provision/official-modules.resolved.json"); const followed = resolve(".provision", upgrade.followedListFile ?? "followed-modules.resolved.json");
    const firstPartyModules = await upgrade.firstPartyModuleIds(".");
    const composedModules = await upgrade.composeUpdateModules({ selectionPath: selected ? selection : undefined, environment: withPluginToken, officialModulesPath: (deps.exists ?? existsSync)(official) ? official : undefined, followedModulesPath: (deps.exists ?? existsSync)(followed) ? followed : undefined });
    built = { firstPartyModules, composedModules };
  } else {
    // Official plugins, and selection entries that say "follow": "stable", follow their own releases: each is composed
    // at its newest release that this LancerLogin can run. Preflight resolved them, held against the commits the
    // installation runs (provision.mjs resolvePluginReleases); if it could not, composition resolves them itself.
    const official = resolve(".provision/official-modules.resolved.json"); const followed = resolve(".provision/followed-modules.resolved.json");
    const resolved = (deps.exists ?? existsSync)(official) && (deps.exists ?? existsSync)(followed);
    await run(process.execPath, ["scripts/compose-modules.mjs", ...(resolved ? ["--official-list", official, "--followed-list", followed] : ["--follow-releases"]), ...(selected ? ["--selection", selection] : [])], { env: withPluginToken, cwd, label: "module_composition" });
  }
  await run(npmProgram, ["--workspace", "@lancerlogin/dashboard", "run", "build"], { env: { ...clean, VITE_API_BASE_URL: "/api" }, cwd, label: "dashboard_build" });
  await run(process.execPath, [wranglerScript, "deploy", "--dry-run", "--outdir", resolve(cwd, apiBuildDirectory), "--config", workerConfigPath], { env: clean, cwd, label: "api_build" });
  return built;
}

export async function launch(phase, rawEnv = process.env, deps = {}) {
  if (!phases.includes(phase)) throw new Stop("launch_phase_invalid", `Usage: node scripts/launch.mjs <${phases.join("|")}>`);
  const env = launchEnvironment(rawEnv);
  const request = launchRequest(env);
  if (phase === "resolve") {
    if (request.operation === "update") throw new Stop("invalid_request", "The operation update needs the exact release tag the dashboard sends.");
    const tag = await resolveRelease(request.selection, { token: rawEnv.GH_TOKEN, request: deps.request });
    console.log(`Using LancerLogin ${tag}, ${releaseKind(tag)}.`);
    if (rawEnv.GITHUB_OUTPUT) await appendFile(rawEnv.GITHUB_OUTPUT, `tag=${tag}\n`);
    return tag;
  }
  // The scripts this phase calls read these names from the process environment.
  if (rawEnv === process.env) Object.assign(process.env, env);
  const root = deps.root ?? "."; const stateFile = resolve(root, statePath);
  await requireReleaseIdentity(env, request, root);
  const provision = async () => deps.provision ?? await import("./provision.mjs");
  const upgrade = async () => deps.upgrade ?? await import("./run-web-upgrade.mjs");
  if (phase === "preflight") {
    if (request.operation === "update") await (await upgrade()).launchUpdate("preflight", env);
    else await (await provision()).provisionPreflight(env, request);
    await writeState({ ...identity(env, request), phase: "preflight" }, stateFile);
  } else if (phase === "build") {
    requirePhase(await readState(stateFile), env, request, "preflight");
    const built = await buildPhase(env, request, deps);
    await writeState({ ...identity(env, request), phase: "build", ...built }, stateFile);
  } else {
    const state = await readState(stateFile);
    requirePhase(state, env, request, "build");
    if (request.operation === "update") await (await upgrade()).launchUpdate("deploy", env, { prebuilt: { firstPartyModules: state.firstPartyModules, composedModules: state.composedModules } });
    else await (await provision()).provisionDeploy(env, request);
    await writeState({ ...identity(env, request), phase: "deploy" }, stateFile);
  }
}

async function main() {
  if (process.platform === "win32") { console.error(windowsRefusal); process.exitCode = 1; return; }
  const phase = process.argv[2];
  try { await launch(phase); }
  catch (error) {
    if (error instanceof Stop) console.log(errorAnnotation(error.code, error.detail));
    else if (process.env.LANCERLOGIN_OPERATION === "update" && phase !== "build") (await import("./run-web-upgrade.mjs")).reportUpgradeFailure(error);
    else console.log(errorAnnotation(safeErrorCode(error, "launch_failed"), `The ${phases.includes(phase) ? phase : "requested"} phase stopped. The step's log above names what failed; fix it, then run this workflow again${process.env.LANCERLOGIN_OPERATION === "update" ? " by starting the update from the dashboard" : ""}.`));
    process.exitCode = 1;
  }
}
// Not awaited: provision.mjs imports this module, and a pending top-level await here would never let that import finish.
if (process.argv[1]?.endsWith("launch.mjs")) main();
