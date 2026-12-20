#!/usr/bin/env node
// Core-side tests a plugin carries with it. Never used by installation builds or web updates.
//
// A plugin repository may keep the Core-side tests for its module under core-tests/ at its root, mirroring Core's paths:
// core-tests/tests-ts/outreach/platform.ts is copied to tests-ts/outreach/platform.ts, core-tests/module-tests/<id>.json
// to module-tests/<id>.json. Before Core's test runners run with that plugin composed, they overlay those files on this
// checkout, replacing Core's own copies, so the tests always match the plugin commit under test and keep importing Core's
// test helpers by relative path. A plugin without core-tests/ changes nothing.
//
// Every overlaid path is recorded in .provision/plugin-core-tests.json, and a Core file it replaced is kept under
// .provision/plugin-core-tests/. `npm run compose:modules -- --restore` (or `node scripts/plugin-core-tests.mjs restore`)
// puts the replaced files back and removes the files the overlay added.
//
//   node scripts/plugin-core-tests.mjs overlay [--compose-selection <tests/fixtures/x.modules.json>] [--no-official-modules] [--module <id>]
//   node scripts/plugin-core-tests.mjs restore
//
// overlay fetches each plugin the selection composes (Core's official modules unless excluded, with the
// LANCERLOGIN_<NAME>_PLUGIN_SOURCE/COMMIT overrides, see test-plugin-sources.mjs) at its pinned commit and overlays its
// core-tests/. --module limits it to one module's plugin.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const coreRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const coreTestsDirectory = "core-tests";
export const overlayLedger = ".provision/plugin-core-tests.json";
const backupDirectory = ".provision/plugin-core-tests";
const testDirectories = ["tests", "tests-ts", "tests-browser"];

const posix = (path) => path.split(sep).join("/");
const inside = (root, target) => { const value = relative(resolve(root), resolve(target)); return value !== "" && value !== ".." && !value.startsWith(`..${sep}`) && !isAbsolute(value); };

/** Why a core-tests path may not be overlaid, or undefined when it may: only test files and the module's own test manifest. */
export function refusedCoreTestPath(path, moduleId) {
  if (!/^[A-Za-z0-9._/-]+$/.test(path) || path.split("/").some((part) => part === "" || part === "." || part === "..")) return "is not a plain relative path";
  const [top, ...rest] = path.split("/");
  if (top === "module-tests") return rest.length === 1 && rest[0] === `${moduleId}.json` ? undefined : `may only be module-tests/${moduleId}.json`;
  if (!testDirectories.includes(top) || !rest.length) return `is outside ${testDirectories.join(", ")} and module-tests`;
  return undefined;
}

/** The files under a plugin checkout's core-tests/, as Core-relative POSIX paths. Symbolic links are refused. */
export function listPluginCoreTests(pluginRoot) {
  const base = join(pluginRoot, coreTestsDirectory);
  if (!existsSync(base)) return [];
  if (!lstatSync(base).isDirectory()) throw new Error(`${coreTestsDirectory} in ${pluginRoot} is not a directory`);
  const files = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`${posix(relative(pluginRoot, path))} is a symbolic link; ${coreTestsDirectory} may contain only regular files`);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files.push(posix(relative(base, path)));
    }
  };
  walk(base);
  return files.sort();
}

function readLedger(root) {
  const path = join(root, overlayLedger);
  if (!existsSync(path)) return { format: 1, files: {}, directories: [] };
  const value = JSON.parse(readFileSync(path, "utf8"));
  if (value?.format !== 1 || !value.files || typeof value.files !== "object" || !Array.isArray(value.directories)) throw new Error(`${overlayLedger} is not a plugin Core-test ledger; remove it and restore Core's test files with git`);
  return value;
}

const writeLedger = (root, ledger) => { mkdirSync(dirname(join(root, overlayLedger)), { recursive: true }); writeFileSync(join(root, overlayLedger), `${JSON.stringify(ledger, null, 2)}\n`); };

/**
 * Copy a plugin checkout's core-tests/ over the Core checkout at `root`. Returns the overlaid paths ([] without
 * core-tests/). Every path is checked before anything is copied. Two plugins may not carry the same path.
 */
export function overlayPluginCoreTests({ root = coreRoot, pluginRoot, moduleId, log = () => {} }) {
  if (!moduleId || !/^[a-z0-9-]+$/.test(moduleId)) throw new Error(`Invalid module ID ${moduleId}`);
  const files = listPluginCoreTests(pluginRoot);
  if (!files.length) return [];
  const refused = files.map((path) => [path, refusedCoreTestPath(path, moduleId)]).filter(([, reason]) => reason);
  if (refused.length) throw new Error(`The ${moduleId} plugin's ${coreTestsDirectory}/ cannot be overlaid: ${refused.map(([path, reason]) => `${path} ${reason}`).join("; ")}`);
  const ledger = readLedger(root);
  for (const path of files) {
    const owner = ledger.files[path]?.module;
    if (owner && owner !== moduleId) throw new Error(`${path} is carried by both the ${owner} and ${moduleId} plugins`);
  }
  // Back up and record everything first, so a copy that fails part way can still be restored.
  for (const path of files) {
    const target = join(root, path);
    if (!inside(root, target)) throw new Error(`${path} resolves outside the Core checkout`);
    if (!ledger.files[path]) {
      const replaced = existsSync(target);
      if (replaced) {
        if (!lstatSync(target).isFile()) throw new Error(`${path} exists in Core and is not a regular file`);
        const backup = join(root, backupDirectory, path);
        mkdirSync(dirname(backup), { recursive: true });
        copyFileSync(target, backup);
      }
      ledger.files[path] = { module: moduleId, replaced };
    }
    // Record each directory the overlay creates, outermost first, so restore removes the empty ones deepest first.
    const missing = [];
    for (let directory = dirname(target); !existsSync(directory) && inside(root, directory); directory = dirname(directory)) missing.unshift(posix(relative(root, directory)));
    for (const directory of missing) if (!ledger.directories.includes(directory)) ledger.directories.push(directory);
  }
  writeLedger(root, ledger);
  for (const path of files) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    copyFileSync(join(pluginRoot, coreTestsDirectory, path), join(root, path));
  }
  const replaced = files.filter((path) => ledger.files[path].replaced).length;
  log(`Overlaid ${files.length} Core-side test file(s) from the ${moduleId} plugin (${replaced} replacing Core's copy)`);
  return files;
}

/** Undo every overlay recorded at `root`: put replaced Core files back and remove added files and directories. */
export function restorePluginCoreTests({ root = coreRoot } = {}) {
  const ledger = readLedger(root);
  const paths = Object.keys(ledger.files).sort();
  for (const path of paths) {
    if (refusedCoreTestPath(path, ledger.files[path].module)) throw new Error(`${overlayLedger} names ${path}, which no overlay could have written`);
    const target = join(root, path);
    if (ledger.files[path].replaced) copyFileSync(join(root, backupDirectory, path), target);
    else rmSync(target, { force: true });
  }
  for (const directory of [...ledger.directories].reverse()) {
    try { rmdirSync(join(root, directory)); } catch { /* not empty: something else lives there now */ }
  }
  rmSync(join(root, backupDirectory), { recursive: true, force: true });
  rmSync(join(root, overlayLedger), { force: true });
  return paths;
}

/** Overlay core-tests/ from the plugin checkouts a composition left in the staged manifest (compose-modules.mjs). */
export function overlayComposedPlugins({ root = coreRoot, log = () => {} } = {}) {
  const staged = join(root, ".provision", "module-migrations.json");
  if (!existsSync(staged)) return [];
  const { modules = [] } = JSON.parse(readFileSync(staged, "utf8"));
  return modules.flatMap((module) => overlayPluginCoreTests({ root, pluginRoot: resolve(root, module.root), moduleId: module.id, log }));
}

const git = (args, env, cwd) => {
  const result = spawnSync("git", args, { cwd, env, encoding: "utf8", windowsHide: true });
  if (result.status !== 0) throw new Error(`git ${args.filter((arg) => !arg.startsWith("protocol.")).join(" ")} failed: ${(result.stderr || result.error?.message || "").trim()}`);
  return result.stdout;
};

/**
 * Fetch each pin ({ id, source, commit }, as prepareTestComposition resolves them) into a temporary checkout and overlay
 * its core-tests/. Only the core-tests/ tree is checked out. A plugin token reaches only github.com, as in composition.
 */
export async function overlayPinnedPlugins({ root = coreRoot, pins, env = process.env, log = () => {} }) {
  const { gitEnvironment } = await import("./compose-modules.mjs");
  const overlaid = [];
  for (const pin of pins) {
    const directory = mkdtempSync(join(tmpdir(), "lancerlogin-core-tests-"));
    try {
      const gitEnv = gitEnvironment(env, pin.source);
      const protocols = ["-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "protocol.file.allow=always"];
      git(["init", "--quiet", "--template=", directory], gitEnv);
      git(["-C", directory, ...protocols, "fetch", "--quiet", "--depth=1", "--no-tags", "--no-recurse-submodules", pin.source, pin.commit], gitEnv);
      const head = git(["-C", directory, "rev-parse", "FETCH_HEAD"], gitEnv).trim();
      if (head !== pin.commit) throw new Error(`The ${pin.id} plugin fetched ${head}, not the pinned commit ${pin.commit}`);
      const tree = git(["-C", directory, "ls-tree", "-r", "FETCH_HEAD", "--", coreTestsDirectory], gitEnv);
      if (!tree.trim()) { log(`The ${pin.id} plugin at ${pin.commit.slice(0, 12)} carries no ${coreTestsDirectory}/; Core's own copies are used`); continue; }
      if (tree.split("\n").some((line) => /^(120000|160000) /.test(line))) throw new Error(`The ${pin.id} plugin's ${coreTestsDirectory}/ contains a symbolic link or submodule`);
      git(["-C", directory, "-c", "advice.detachedHead=false", "-c", "core.autocrlf=false", "checkout", "--quiet", "FETCH_HEAD", "--", coreTestsDirectory], gitEnv);
      overlaid.push(...overlayPluginCoreTests({ root, pluginRoot: directory, moduleId: pin.id, log }));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
  return overlaid;
}

/** The pins whose core-tests/ to overlay: a test selection's composition (see test-plugin-sources.mjs), optionally one module's. */
export async function selectedPins({ root = coreRoot, selection, officialModules = true, moduleId, env = process.env }) {
  const { pluginOverride, prepareTestComposition, readTestSelection } = await import("./test-plugin-sources.mjs");
  const chosen = selection ? readTestSelection(selection, root) : { modules: [], officialModules };
  const modules = [...chosen.modules];
  // A plugin repository's CI overrides the plugin under test even when Core does not pin it.
  const override = moduleId ? pluginOverride(moduleId, env) : undefined;
  if (typeof override === "string") throw new Error(override);
  if (override && !modules.some((module) => module.id === moduleId)) modules.push(override);
  const prepared = prepareTestComposition({ modules, officialModules: chosen.officialModules && officialModules, env, root });
  if (prepared.reason) throw new Error(prepared.reason);
  prepared.cleanup();
  return prepared.modules.filter((pin) => !moduleId || pin.id === moduleId);
}

async function main(argv) {
  const [command, ...rest] = argv;
  if (command === "restore" && !rest.length) {
    const restored = restorePluginCoreTests();
    console.log(restored.length ? `Restored Core's test files after ${restored.length} overlaid plugin file(s)` : "No plugin Core-side tests are overlaid.");
    return;
  }
  if (command !== "overlay") throw new Error("Usage: node scripts/plugin-core-tests.mjs overlay [--compose-selection <file>] [--no-official-modules] [--module <id>] | restore");
  const options = {};
  for (let index = 0; index < rest.length; index++) {
    const value = () => { const next = rest[++index]; if (!next || next.startsWith("--")) throw new Error(`${rest[index - 1]} needs a value`); return next; };
    if (rest[index] === "--compose-selection") options.selection = value();
    else if (rest[index] === "--no-official-modules") options.officialModules = false;
    else if (rest[index] === "--module") options.moduleId = value();
    else throw new Error(`Unknown argument ${rest[index]}`);
  }
  const pins = await selectedPins(options);
  const overlaid = await overlayPinnedPlugins({ pins, log: (line) => console.log(line) });
  if (overlaid.length) console.log(`Restore Core's own test files with npm run compose:modules -- --restore`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`Plugin Core-side tests: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
