import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { browserGroups, parsePart, partitionGroup, specsForGroup } from "./browser-groups.mjs";
import { prepareTestComposition, readTestSelection } from "./test-plugin-sources.mjs";
import { overlayComposedPlugins } from "./plugin-core-tests.mjs";

const workspace = process.cwd();
const seed = Number.parseInt(createHash("sha256").update(workspace).digest("hex").slice(0, 8), 16);
// Each checkout gets its own three ports, from 20000 to 31999. They stay below 32768: from there up, Linux (and from
// 49152, Windows and macOS) hands ports to outgoing connections and to servers that ask for any free port, so one of
// those can already hold a port a test server is about to bind.
const portBase = 20_000 + (seed % 4_000) * 3;
const playwrightCli = join(workspace, "node_modules", "playwright", "cli.js");

// --compose-selection <file> composes a test plugin selection (file:// sources allowed) into this checkout before the run
// and restores the plugin-free defaults afterwards, so specs exercise the dashboard exactly as a composed build serves it.
// A composed plugin's core-tests/ is overlaid for the run, so its own versions of its specs run.
// Public https pins are fetched anonymously; private ones need LANCERLOGIN_PLUGIN_TOKEN or a local plugin checkout (see test-plugin-sources.mjs).
//
// --group <core|plugin|integration> runs one release-gate group from tests-browser/groups.json (see browser-groups.mjs).
// core must run plugin-free; plugin and integration must run composed, so their plugin specs can never skip silently.
// A spec a plugin carries in core-tests/ is listed there with "overlay": a composed group fails when the composed plugin
// did not supply it.
const takeOption = (args, name) => {
  const index = args.indexOf(name);
  if (index < 0) return { args, value: undefined };
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} needs a value`);
  if (args.indexOf(name, index + 1) >= 0) throw new Error(`${name} may be given once`);
  return { args: args.filter((_, position) => position !== index && position !== index + 1), value };
};
const composeOption = takeOption(process.argv.slice(2), "--compose-selection");
const groupOption = takeOption(composeOption.args, "--group");
const selection = composeOption.value;
const group = groupOption.value;
if (group) {
  if (!Object.hasOwn(browserGroups, group)) throw new Error(`Unknown browser group ${group}; use ${Object.keys(browserGroups).join(", ")}`);
  if (browserGroups[group].composed && !selection) throw new Error(`The ${group} browser group runs composed; add --compose-selection tests/fixtures/carpool.modules.json`);
  if (!browserGroups[group].composed && selection) throw new Error(`The ${group} browser group runs plugin-free; remove --compose-selection`);
}
// --part i/n (with --group) runs one of n file-level parts balanced by measured seconds; the gate's shards use it.
const partOption = takeOption(groupOption.args, "--part");
if (partOption.value && !group) throw new Error("--part needs --group");
if (partOption.value && partOption.args.some((arg) => arg === "--shard" || arg.startsWith("--shard="))) throw new Error("--part replaces --shard; use one of them");
// The module IDs this run composed, from the staged manifest the composition leaves (as overlayComposedPlugins reads it).
const composedModules = () => {
  const staged = join(workspace, ".provision", "module-migrations.json");
  return selection && existsSync(staged) ? (JSON.parse(readFileSync(staged, "utf8")).modules ?? []).map((module) => module.id) : [];
};
const groupSpecs = () => {
  const options = { composedModules: composedModules() };
  if (!partOption.value) return specsForGroup(group, workspace, options);
  const { part, parts } = parsePart(partOption.value);
  return partitionGroup(group, parts, workspace, options)[part - 1].files;
};
// --server <build|dev> chooses how playwright.config.ts serves the dashboard: a production build (the CI default) or the
// Vite dev server (the local default).
const serverOption = takeOption(partOption.args, "--server");
if (serverOption.value && !["build", "dev"].includes(serverOption.value)) throw new Error("--server needs build or dev");
const compose = (extra, env = process.env) => spawnSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", join(workspace, "scripts", "compose-modules.mjs"), ...extra], { stdio: "inherit", env });
if (selection) {
  const { modules, officialModules } = readTestSelection(selection, workspace);
  const prepared = prepareTestComposition({ modules, officialModules, root: workspace });
  if (prepared.reason) {
    console.error(`Module composition is unavailable; no browser specs ran. ${prepared.reason}`);
    process.exit(1);
  }
  const status = compose(prepared.args, prepared.env).status;
  prepared.cleanup();
  if (status !== 0) {
    compose(["--restore"]);
    console.error("Module composition failed; no browser specs ran.");
    process.exit(1);
  }
  // Composed plugins that carry core-tests/ replace Core's copies of their specs and fixtures (plugin-core-tests.mjs);
  // the --restore above and below removes them again.
  try {
    overlayComposedPlugins({ root: workspace, log: (line) => console.log(line) });
  } catch (error) {
    compose(["--restore"]);
    console.error(`Plugin Core-side tests could not be overlaid; no browser specs ran. ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}
// Group specs are read after the overlay, which may add a plugin's spec files.
let playwrightArgs;
try {
  playwrightArgs = group ? [...serverOption.args, ...groupSpecs()] : serverOption.args;
} catch (error) {
  if (selection) compose(["--restore"]);
  throw error;
}

const child = spawn(process.execPath, [playwrightCli, "test", ...playwrightArgs], {
  stdio: "inherit",
  env: {
    ...process.env,
    LANCERLOGIN_BROWSER_PORT_BASE: process.env.LANCERLOGIN_BROWSER_PORT_BASE ?? String(portBase),
    ...(serverOption.value ? { LANCERLOGIN_BROWSER_SERVER: serverOption.value } : {}),
    PWTEST_CACHE_DIR: process.env.PWTEST_CACHE_DIR ?? join(workspace, "node_modules", ".cache", "playwright-transform"),
  },
});

child.once("error", (error) => {
  if (selection) compose(["--restore"]);
  console.error(`Unable to start Playwright: ${error.message}`);
  process.exitCode = 1;
});

child.once("exit", (code, signal) => {
  if (selection) compose(["--restore"]);
  if (code !== 0) {
    console.error(`Playwright failed (exit ${code ?? "unknown"}${signal ? `, signal ${signal}` : ""}).`);
    process.exitCode = code ?? 1;
  }
});
