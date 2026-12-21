import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { officialModuleList, overrideName, prepareTestComposition, readTestSelection } from "./test-plugin-sources.mjs";
import { overlayLedger, restorePluginCoreTests } from "./plugin-core-tests.mjs";

const modes = new Set(["fast", "acceptance"]);
// Names people use for a module whose manifest ID differs: the Outreach plugin's ID is hour-tracking.
export const moduleAliases = { outreach: "hour-tracking" };
const selectionKeys = ["javascript", "typescript", "browser", "typecheckWorkspaces", "buildWorkspaces"];
const fileRules = {
  javascript: { directory: "tests", suffix: ".test.mjs" },
  typescript: { directory: "tests-ts", suffix: ".test.ts" },
  browser: { directory: "tests-browser", suffix: ".spec.ts" },
};

function inside(root, target) {
  const value = relative(resolve(root), resolve(target));
  return value !== ".." && !value.startsWith(`..${sep}`) && !isAbsolute(value);
}

function stringArray(value, context) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) throw new Error(`${context} must be an array of non-empty strings.`);
  if (new Set(value).size !== value.length) throw new Error(`${context} contains duplicate entries.`);
  return value;
}

function validateSelection(root, moduleId, mode, value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${moduleId} ${mode} selection is required.`);
  const unknownKeys = Object.keys(value).filter((key) => !selectionKeys.includes(key));
  if (unknownKeys.length) throw new Error(`${moduleId} ${mode} selection has unknown keys: ${unknownKeys.join(", ")}.`);
  const selection = Object.fromEntries(selectionKeys.map((key) => [key, stringArray(value[key], `${moduleId} ${mode} ${key}`)]));
  const selectedCount = selectionKeys.reduce((count, key) => count + selection[key].length, 0);
  if (!selectedCount) throw new Error(`${moduleId} ${mode} selection is empty.`);
  if (mode === "fast" && (selection.browser.length || selection.typecheckWorkspaces.length || selection.buildWorkspaces.length)) throw new Error(`${moduleId} fast selection must contain logic tests only.`);
  for (const [kind, rule] of Object.entries(fileRules)) for (const file of selection[kind]) {
    const normalized = file.replaceAll("\\", "/");
    const target = resolve(root, normalized);
    if (!normalized.startsWith(`${rule.directory}/`) || !normalized.endsWith(rule.suffix) || !inside(root, target) || !existsSync(target) || !statSync(target).isFile()) throw new Error(`${moduleId} ${mode} references missing or invalid ${kind} file: ${file}.`);
  }
  for (const key of ["typecheckWorkspaces", "buildWorkspaces"]) for (const workspace of selection[key]) {
    if (!/^@lancerlogin\/[a-z0-9-]+$/.test(workspace)) throw new Error(`${moduleId} ${mode} has an invalid workspace name: ${workspace}.`);
    const packageDirectory = readdirSync(join(root, workspace === "@lancerlogin/shared" ? "packages" : "apps"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(root, workspace === "@lancerlogin/shared" ? "packages" : "apps", entry.name))
      .find((directory) => {
        try { return JSON.parse(readFileSync(join(directory, "package.json"), "utf8")).name === workspace; } catch { return false; }
      });
    if (!packageDirectory) throw new Error(`${moduleId} ${mode} references missing workspace: ${workspace}.`);
    const scripts = JSON.parse(readFileSync(join(packageDirectory, "package.json"), "utf8")).scripts ?? {};
    const requiredScript = key === "typecheckWorkspaces" ? "typecheck" : "build";
    if (!scripts[requiredScript]) throw new Error(`${moduleId} ${mode} workspace ${workspace} has no ${requiredScript} script.`);
  }
  return selection;
}

export function discoverModuleManifests(root = process.cwd()) {
  const directory = join(root, "module-tests");
  if (!existsSync(directory) || !statSync(directory).isDirectory()) throw new Error("Module test manifest directory is missing: module-tests.");
  const files = readdirSync(directory).filter((name) => name.endsWith(".json")).sort();
  if (!files.length) throw new Error("Module test manifest directory contains no JSON manifests.");
  const manifests = new Map();
  for (const name of files) {
    let value;
    try { value = JSON.parse(readFileSync(join(directory, name), "utf8")); } catch (error) { throw new Error(`Invalid module test manifest ${name}: ${error.message}`); }
    if (!value || typeof value !== "object" || Array.isArray(value) || value.schemaVersion !== 1) throw new Error(`Module test manifest ${name} must use schemaVersion 1.`);
    if (typeof value.module !== "string" || !/^[a-z0-9-]+$/.test(value.module) || name !== `${value.module}.json`) throw new Error(`Module test manifest ${name} has an invalid module identity.`);
    if (manifests.has(value.module)) throw new Error(`Duplicate module test manifest: ${value.module}.`);
    if (typeof value.label !== "string" || !value.label.trim()) throw new Error(`Module test manifest ${name} requires a label.`);
    // A plugin module names a test selection file; its browser specs, typechecks and builds run with that plugin composed.
    if (value.pluginSelection !== undefined && (typeof value.pluginSelection !== "string" || !/^tests\/fixtures\/[a-z0-9-]+\.modules\.json$/.test(value.pluginSelection) || !existsSync(join(root, value.pluginSelection)))) throw new Error(`Module test manifest ${name} has an invalid plugin selection.`);
    const manifest = { schemaVersion: 1, module: value.module, label: value.label, ...(value.pluginSelection ? { pluginSelection: value.pluginSelection } : {}), fast: validateSelection(root, value.module, "fast", value.fast), acceptance: validateSelection(root, value.module, "acceptance", value.acceptance) };
    manifests.set(manifest.module, manifest);
  }
  return manifests;
}

/**
 * The LANCERLOGIN_REQUIRE_<NAME>_PLUGIN variables for every plugin a manifest's pluginSelection composes, so a plugin
 * that can't be fetched fails the run instead of turning its tests into skips. Core's official modules are composed
 * too unless the selection sets officialModules: false.
 */
export function requiredPluginVariables(manifest, root = process.cwd()) {
  // Without a pluginSelection, the tests still compose Core's official modules (tests-ts/fixtures/outreach-plugin.ts), so
  // Attendance's Outreach-gated wrappers fail too rather than vanish.
  const { modules, officialModules } = manifest.pluginSelection ? readTestSelection(manifest.pluginSelection, root) : { modules: [], officialModules: true };
  const official = officialModules && existsSync(join(root, "scripts", "official-modules.json")) ? officialModuleList(root).modules : [];
  const ids = [...modules.map((module) => module.id), ...official.map((module) => module.id)];
  return Object.fromEntries([...new Set(ids)].sort().map((id) => [`LANCERLOGIN_REQUIRE_${overrideName(id)}_PLUGIN`, "1"]));
}

const unknownModule = (moduleId, manifests) => new Error(`Unknown module ${moduleId ?? "(missing)"}. Available modules: ${[...manifests.values()].map((manifest) => {
  const aliases = Object.entries(moduleAliases).filter(([, target]) => target === manifest.module).map(([alias]) => alias);
  return `${manifest.module} (${manifest.label}${aliases.length ? `; also ${aliases.join(", ")}` : ""})`;
}).join(", ")}.`);

function printSelection(manifest, mode) {
  const selection = manifest[mode];
  console.log(`${manifest.module} - ${manifest.label} - ${mode}${manifest.pluginSelection ? ` (composed from ${manifest.pluginSelection})` : ""}`);
  for (const key of selectionKeys) {
    console.log(`  ${key}:`);
    for (const item of selection[key]) console.log(`    ${item}`);
    if (!selection[key].length) console.log("    (none)");
  }
}

function run(root, label, command, args, env = process.env) {
  console.log(`\n${label}`);
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", shell: false, env });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${label} failed${result.signal ? ` (${result.signal})` : ""}.`);
}

function runNpm(root, label, args, env) {
  const npmCli = process.env.npm_execpath;
  if (npmCli && existsSync(npmCli)) return run(root, label, process.execPath, [npmCli, ...args], env);
  if (process.platform === "win32") throw new Error(`${label} cannot locate npm's JavaScript entrypoint.`);
  return run(root, label, "npm", args, env);
}

export function runModuleTests({ root = process.cwd(), mode, moduleId, execute = true } = {}) {
  const manifests = discoverModuleManifests(root);
  if (moduleId && !manifests.has(moduleId) && manifests.has(moduleAliases[moduleId])) moduleId = moduleAliases[moduleId];
  if (mode === "list") {
    if (moduleId && !manifests.has(moduleId)) throw unknownModule(moduleId, manifests);
    for (const manifest of moduleId ? [manifests.get(moduleId)] : manifests.values()) for (const selectionMode of modes) printSelection(manifest, selectionMode);
    return 0;
  }
  if (!modes.has(mode)) throw new Error("Mode must be list, fast, or acceptance.");
  if (!moduleId || !manifests.has(moduleId)) throw unknownModule(moduleId, manifests);
  const manifest = manifests.get(moduleId);
  const selection = manifest[mode];
  printSelection(manifest, mode);
  const required = requiredPluginVariables(manifest, root);
  if (Object.keys(required).length) console.log(`Plugin tests fail instead of skipping: ${Object.keys(required).map((name) => `${name}=1`).join(", ")}`);
  if (!execute) return 0;
  const env = { ...process.env, ...required };
  if (selection.javascript.length) run(root, `${manifest.label} JavaScript tests`, process.execPath, ["--test", "--test-concurrency=2", ...selection.javascript], env);
  if (selection.typescript.length) run(root, `${manifest.label} TypeScript tests`, process.execPath, ["--experimental-strip-types", "--test", "--test-concurrency=2", ...selection.typescript], env);
  const composeScript = [`--experimental-strip-types`, "--disable-warning=ExperimentalWarning", join(root, "scripts", "compose-modules.mjs")];
  const composed = Boolean(manifest.pluginSelection) && (selection.browser.length + selection.typecheckWorkspaces.length + selection.buildWorkspaces.length) > 0;
  if (composed) {
    // https pins compose with LANCERLOGIN_PLUGIN_TOKEN, a local plugin checkout or an anonymous fetch of a public repository; a plugin repository's CI
    // overrides the plugin under test with LANCERLOGIN_<NAME>_PLUGIN_SOURCE/COMMIT (see test-plugin-sources.mjs).
    const { modules, officialModules } = readTestSelection(manifest.pluginSelection, root);
    const prepared = prepareTestComposition({ modules, officialModules, root });
    if (prepared.reason) throw new Error(`${manifest.label} cannot be composed: ${prepared.reason}`);
    try { run(root, `Compose ${manifest.label} plugin`, process.execPath, [...composeScript, ...prepared.args], prepared.env); } finally { prepared.cleanup(); }
  }
  try {
    if (selection.browser.length) run(root, `${manifest.label} browser tests`, process.execPath, [join(root, "scripts", "run-browser-tests.mjs"), ...selection.browser, `--workers=${process.env.CI ? 1 : 2}`], env);
    if (selection.typecheckWorkspaces.length) runNpm(root, `${manifest.label} typechecks`, ["run", "typecheck", ...selection.typecheckWorkspaces.flatMap((workspace) => ["--workspace", workspace])], env);
    if (selection.buildWorkspaces.length) runNpm(root, `${manifest.label} builds`, ["run", "build", ...selection.buildWorkspaces.flatMap((workspace) => ["--workspace", workspace])], env);
  } finally {
    if (composed) run(root, "Restore plugin-free generated files", process.execPath, [...composeScript, "--restore"]);
  }
  return 0;
}

/**
 * The plugin selection a module's gate composes: its manifest's pluginSelection or, for a plugin that carries its
 * manifest in core-tests/ (so Core has none until the overlay), the tests/fixtures/*.modules.json that pins it,
 * tests/fixtures/<id>.modules.json first. Undefined when neither names one (Core's official pins are used).
 */
export function gatePluginSelection(moduleId, root = process.cwd()) {
  const manifestPath = join(root, "module-tests", `${moduleId}.json`);
  if (existsSync(manifestPath)) {
    try { const value = JSON.parse(readFileSync(manifestPath, "utf8")).pluginSelection; return typeof value === "string" ? value : undefined; } catch { return undefined; /* discovery reports it */ }
  }
  const fixtures = join(root, "tests", "fixtures");
  if (!existsSync(fixtures)) return undefined;
  const names = readdirSync(fixtures).filter((name) => name.endsWith(".modules.json")).sort((a, b) => Number(b === `${moduleId}.modules.json`) - Number(a === `${moduleId}.modules.json`) || a.localeCompare(b));
  for (const name of names) {
    const path = `tests/fixtures/${name}`;
    try { if (readTestSelection(path, root).modules.some((module) => module.id === moduleId)) return path; } catch { /* composition reports it */ }
  }
  return undefined;
}

/**
 * Before a module's gate runs, overlay the core-tests/ its plugin carries (scripts/plugin-core-tests.mjs), so the gate runs
 * the plugin commit's own Core-side tests and manifest rather than Core's copies. The plugin is the one the gate composes:
 * an override (LANCERLOGIN_<NAME>_PLUGIN_SOURCE/COMMIT), the manifest's plugin selection or Core's official pin. A
 * first-party module, or a plugin without core-tests/, overlays nothing.
 */
export function overlayModuleCoreTests({ root = process.cwd(), moduleId }) {
  moduleId = moduleAliases[moduleId] ?? moduleId;
  if (!/^[a-z0-9-]+$/.test(moduleId ?? "")) return;
  const pluginSelection = gatePluginSelection(moduleId, root);
  const args = [join(root, "scripts", "plugin-core-tests.mjs"), "overlay", "--module", moduleId, ...(typeof pluginSelection === "string" ? ["--compose-selection", pluginSelection] : [])];
  run(root, `Overlay ${moduleId} plugin Core-side tests`, process.execPath, args);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  let overlaid = false;
  try {
    const [mode, moduleId, ...extra] = process.argv.slice(2);
    if (extra.length || !mode || mode === "list" && process.argv.slice(2).length > 2 || mode !== "list" && process.argv.slice(2).length !== 2) throw new Error("Usage: node scripts/run-module-tests.mjs list [module] | fast <module> | acceptance <module>");
    // Set before the overlay starts, so an overlay that fails part way is still undone.
    overlaid = modes.has(mode);
    if (overlaid) overlayModuleCoreTests({ moduleId });
    process.exitCode = runModuleTests({ mode, moduleId });
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Module verification failed.");
    process.exitCode = 1;
  } finally {
    if (overlaid && existsSync(join(process.cwd(), overlayLedger))) {
      const restored = restorePluginCoreTests({ root: process.cwd() });
      console.log(`\nRestored Core's test files after ${restored.length} overlaid plugin file(s)`);
    }
  }
}
