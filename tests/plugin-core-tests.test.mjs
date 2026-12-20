// A plugin's core-tests/ is overlaid on a Core checkout before Core's runners run that plugin's tests, and --restore
// puts Core's own files back (scripts/plugin-core-tests.mjs). Synthetic plugins only.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isolatedGitEnv } from "../scripts/git-env.mjs";
import { listPluginCoreTests, overlayComposedPlugins, overlayLedger, overlayPinnedPlugins, overlayPluginCoreTests, refusedCoreTestPath, restorePluginCoreTests } from "../scripts/plugin-core-tests.mjs";

function scratch(t) {
  const directory = mkdtempSync(join(tmpdir(), "lancerlogin-core-tests-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}
function write(root, files) {
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
}
const read = (root, path) => readFileSync(join(root, path), "utf8");
const git = (cwd, ...args) => {
  const result = spawnSync("git", ["-c", "user.name=Synthetic", "-c", "user.email=synthetic@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", env: isolatedGitEnv() });
  assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
};

function coreAndPlugin(t) {
  const directory = scratch(t);
  const core = join(directory, "core"); const plugin = join(directory, "plugin");
  write(core, { "tests-ts/example/body.ts": "core copy\n", "tests-ts/fixtures/helper.ts": "core helper\n", "module-tests/attendance.json": "{}\n" });
  write(plugin, {
    "package.json": "{}\n",
    "core-tests/tests-ts/example/body.ts": "plugin copy\n",
    "core-tests/tests-ts/example-new.test.ts": "plugin test\n",
    "core-tests/tests-browser/example/deep/flow.spec.ts": "plugin spec\n",
    "core-tests/module-tests/example.json": "{\"module\":\"example\"}\n",
  });
  return { core, plugin };
}

test("a plugin's core-tests/ replaces Core's copies and adds its own files, and restore undoes exactly that", (t) => {
  const { core, plugin } = coreAndPlugin(t);
  assert.deepEqual(listPluginCoreTests(plugin), ["module-tests/example.json", "tests-browser/example/deep/flow.spec.ts", "tests-ts/example-new.test.ts", "tests-ts/example/body.ts"]);
  const lines = [];
  assert.equal(overlayPluginCoreTests({ root: core, pluginRoot: plugin, moduleId: "example", log: (line) => lines.push(line) }).length, 4);
  assert.match(lines.join("\n"), /Overlaid 4 Core-side test file\(s\) from the example plugin \(1 replacing Core's copy\)/);
  assert.equal(read(core, "tests-ts/example/body.ts"), "plugin copy\n");
  assert.equal(read(core, "tests-ts/example-new.test.ts"), "plugin test\n");
  assert.equal(read(core, "tests-browser/example/deep/flow.spec.ts"), "plugin spec\n");
  assert.equal(read(core, "module-tests/example.json"), "{\"module\":\"example\"}\n");
  assert.equal(read(core, "tests-ts/fixtures/helper.ts"), "core helper\n");
  assert.ok(existsSync(join(core, overlayLedger)));

  // Overlaying the same plugin again (a second runner in one job) keeps the original Core copy for restore.
  writeFileSync(join(plugin, "core-tests/tests-ts/example/body.ts"), "plugin copy 2\n");
  overlayPluginCoreTests({ root: core, pluginRoot: plugin, moduleId: "example" });
  assert.equal(read(core, "tests-ts/example/body.ts"), "plugin copy 2\n");

  assert.deepEqual(restorePluginCoreTests({ root: core }), ["module-tests/example.json", "tests-browser/example/deep/flow.spec.ts", "tests-ts/example-new.test.ts", "tests-ts/example/body.ts"]);
  assert.equal(read(core, "tests-ts/example/body.ts"), "core copy\n");
  assert.ok(!existsSync(join(core, "tests-ts/example-new.test.ts")));
  assert.ok(!existsSync(join(core, "module-tests/example.json")));
  assert.ok(!existsSync(join(core, "tests-browser")), "directories the overlay created are removed");
  assert.ok(existsSync(join(core, "module-tests/attendance.json")));
  assert.ok(!existsSync(join(core, ".provision", "plugin-core-tests")));
  assert.ok(!existsSync(join(core, overlayLedger)));
  assert.deepEqual(restorePluginCoreTests({ root: core }), [], "restore without an overlay changes nothing");
});

test("a plugin without core-tests/ overlays nothing", (t) => {
  const directory = scratch(t);
  write(directory, { "core/tests-ts/a.test.ts": "core\n", "plugin/package.json": "{}\n" });
  assert.deepEqual(overlayPluginCoreTests({ root: join(directory, "core"), pluginRoot: join(directory, "plugin"), moduleId: "example" }), []);
  assert.ok(!existsSync(join(directory, "core", overlayLedger)));
});

test("core-tests/ may carry only test files and the plugin's own module test manifest", (t) => {
  for (const path of ["tests/a.test.mjs", "tests-ts/fixtures/x.json", "tests-browser/a.spec.ts", "module-tests/example.json"]) assert.equal(refusedCoreTestPath(path, "example"), undefined, path);
  for (const path of ["scripts/run-module-tests.mjs", "package.json", "module-tests/carpool.json", "module-tests/nested/example.json", "tests", "tests-ts/../scripts/x.mjs", "apps/api/src/index.ts", "tests-ts/a b.ts"]) assert.ok(refusedCoreTestPath(path, "example"), path);
  const { core, plugin } = coreAndPlugin(t);
  write(plugin, { "core-tests/scripts/compose-modules.mjs": "replaced\n" });
  assert.throws(() => overlayPluginCoreTests({ root: core, pluginRoot: plugin, moduleId: "example" }), /scripts\/compose-modules\.mjs is outside tests, tests-ts, tests-browser and module-tests/);
  assert.equal(read(core, "tests-ts/example/body.ts"), "core copy\n", "nothing is copied when any path is refused");
  assert.throws(() => overlayPluginCoreTests({ root: core, pluginRoot: plugin, moduleId: "carpool" }), /module-tests\/example\.json may only be module-tests\/carpool\.json/);
});

test("two plugins may not carry the same Core path", (t) => {
  const { core, plugin } = coreAndPlugin(t);
  overlayPluginCoreTests({ root: core, pluginRoot: plugin, moduleId: "example" });
  const other = join(dirname(plugin), "other");
  write(other, { "core-tests/tests-ts/example/body.ts": "other copy\n" });
  assert.throws(() => overlayPluginCoreTests({ root: core, pluginRoot: other, moduleId: "other" }), /tests-ts\/example\/body\.ts is carried by both the example and other plugins/);
  restorePluginCoreTests({ root: core });
  assert.equal(read(core, "tests-ts/example/body.ts"), "core copy\n");
});

test("pinned plugin commits are fetched and overlaid, and a commit without core-tests/ is a no-op", async (t) => {
  const { core, plugin } = coreAndPlugin(t);
  git(plugin, "init", "--quiet"); git(plugin, "add", "-A"); git(plugin, "commit", "--quiet", "-m", "With core-tests");
  const withTests = git(plugin, "rev-parse", "HEAD");
  git(plugin, "rm", "-r", "--quiet", "core-tests"); git(plugin, "commit", "--quiet", "-m", "Without core-tests");
  const withoutTests = git(plugin, "rev-parse", "HEAD");
  const source = pathToFileURL(plugin).href;
  const lines = [];
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
  assert.deepEqual(await overlayPinnedPlugins({ root: core, pins: [{ id: "example", source, commit: withoutTests }], env, log: (line) => lines.push(line) }), []);
  assert.match(lines.join("\n"), /carries no core-tests\/; Core's own copies are used/);
  assert.equal(read(core, "tests-ts/example/body.ts"), "core copy\n");
  assert.equal((await overlayPinnedPlugins({ root: core, pins: [{ id: "example", source, commit: withTests }], env })).length, 4);
  assert.equal(read(core, "tests-ts/example/body.ts"), "plugin copy\n");
  restorePluginCoreTests({ root: core });
  assert.equal(read(core, "tests-ts/example/body.ts"), "core copy\n");
});

test("a composition's staged plugin checkouts are overlaid, and compose-modules --restore removes the overlay", (t) => {
  const { core, plugin } = coreAndPlugin(t);
  write(core, { ".provision/module-migrations.json": JSON.stringify({ format: 1, modules: [{ id: "example", root: "../plugin" }] }) });
  assert.equal(overlayComposedPlugins({ root: core }).length, 4);
  assert.equal(read(core, "tests-ts/example/body.ts"), "plugin copy\n");
  const restore = spawnSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "scripts/compose-modules.mjs", "--restore", "--output-root", core], { encoding: "utf8" });
  assert.equal(restore.status, 0, restore.stderr);
  assert.match(restore.stdout, /Removed 4 overlaid plugin Core-side test file\(s\)/);
  assert.equal(read(core, "tests-ts/example/body.ts"), "core copy\n");
  assert.ok(!existsSync(join(core, "tests-ts/example-new.test.ts")));
  assert.ok(existsSync(plugin), "the plugin checkout itself is untouched");
});

test("composition does not check the imports of a plugin's core-tests, and refuses built code that imports from them", async (t) => {
  const { scanPluginSources } = await import("../scripts/compose-modules.mjs");
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os"); const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "lancerlogin-core-tests-scan-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "src")); await mkdir(join(root, "core-tests", "tests-browser"), { recursive: true });
  const pkg = { name: "plugin", dependencies: {}, devDependencies: {} };
  // A Core-side browser test imports Core's test packages, which the plugin does not declare.
  await writeFile(join(root, "core-tests", "tests-browser", "example.spec.ts"), 'import { test } from "@playwright/test";\nimport("" + "x");\n');
  await writeFile(join(root, "src", "manifest.ts"), "export const manifest = {};\n");
  const { composedFiles } = await scanPluginSources(root, pkg, [join(root, "src", "manifest.ts")]);
  assert.deepEqual(composedFiles, ["src/manifest.ts"]);
  // The same import anywhere else in the plugin is still refused.
  await writeFile(join(root, "src", "helper.ts"), 'import { test } from "@playwright/test";\n');
  await assert.rejects(scanPluginSources(root, pkg, [join(root, "src", "manifest.ts")]), /@playwright\/test/);
  await rm(join(root, "src", "helper.ts"));
  // Built code may not reach into core-tests.
  await writeFile(join(root, "src", "manifest.ts"), 'import "../core-tests/tests-browser/example.spec.ts";\nexport const manifest = {};\n');
  await assert.rejects(scanPluginSources(root, pkg, [join(root, "src", "manifest.ts")]), /imports \.\.\/core-tests\/tests-browser\/example\.spec\.ts from core-tests\/, which holds tests and is never built/);
});
