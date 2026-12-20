import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeWebUpgrade } from "./run-web-upgrade.mjs";
import { launch, launcherSecrets, pluginTokenVariable } from "./launch.mjs";

/** No provider IO: useful before a separately authorized isolated/live rehearsal. */
export function syntheticUpgradeIO({ failAt, initialVersion = "0.23.2" } = {}) {
  const installation = { version: initialVersion, attendance: ["synthetic-check-in"], pairing: "synthetic-pairing", keyIdentity: "synthetic-existing-key", claim: null, state: "queued", maintenance: 0, stages: [], recovery: null, mutations: 0 };
  const step = async (name) => { installation.stages.push(name); if (name === failAt) throw new Error("synthetic_failure"); };
  const io = {
    preflight: () => step("preflight"),
    async claim(context) { await step("claim"); if (installation.claim) return false; installation.claim = context.runId; return true; },
    async state(state, stage, maintenance) { installation.state = state; installation.maintenance = maintenance; installation.stage = stage; },
    build: () => step("build"), drain: () => step("drain"),
    async checkpoint() { await step("checkpoint"); return { databaseBookmark: "synthetic-bookmark", workerVersionIds: ["synthetic-previous-worker"], pagesDeploymentId: "synthetic-previous-pages" }; },
    async saveRecovery(recovery) { await step("saveRecovery"); installation.recovery = recovery; },
    async migrate() { await step("migrate"); installation.mutations++; },
    async deployApi(context) { await step("deployApi"); installation.version = context.tag.slice(1); installation.mutations++; },
    async deployPages() { await step("deployPages"); installation.mutations++; },
    health: () => step("health"),
  };
  return { installation, io };
}
/**
 * The same synthetic installation, updated through the launcher's three phases (scripts/launch.mjs) instead of one step.
 * Every phase is given every secret, as a wrongly edited launcher would, to show what the phases themselves enforce:
 * preflight claims nothing, no child of the build phase receives a secret, deploy refuses to run out of order, and a
 * failed build leaves the installation and its request untouched.
 */
export async function rehearseLauncherPhases() {
  const evidence = [];
  const secrets = Object.fromEntries(launcherSecrets.map((name) => [name, `synthetic-secret-${name}`]));
  const leaked = (env) => Object.entries(secrets).filter(([name, value]) => env[name] !== undefined || Object.values(env).includes(value)).map(([name]) => name);
  const rehearse = async ({ failBuild = false } = {}) => {
    const root = await mkdtemp(join(tmpdir(), "lancerlogin-launcher-rehearsal-"));
    try {
      await writeFile(join(root, "package.json"), JSON.stringify({ version: "0.24.0" }));
      const env = { ...secrets, LANCERLOGIN_OPERATION: "update", LANCERLOGIN_RELEASE: "v0.24.0", LANCERLOGIN_SLUG: "synthetic-club", LANCERLOGIN_REQUEST_ID: "11111111-1111-1111-1111-111111111111",
        LANCERLOGIN_REPOSITORY_PRIVATE: "true", LANCERLOGIN_RELEASE_TAG: "v0.24.0", LANCERLOGIN_RELEASE_SHA: "a".repeat(40), GITHUB_REPOSITORY: "example/private-install", GITHUB_RUN_ID: "1" };
      const { installation, io } = syntheticUpgradeIO();
      const children = []; let deployed;
      const upgrade = {
        async launchUpdate(phase, phaseEnv, { prebuilt } = {}) {
          if (phase === "preflight") return io.preflight();
          assert.deepEqual(prebuilt, { firstPartyModules: ["synthetic-first-party"], composedModules: ["synthetic-plugin"] });
          deployed = await executeWebUpgrade({ runId: phaseEnv.EXECUTOR_RUN_ID, tag: phaseEnv.RELEASE_TAG }, io);
        },
        firstPartyModuleIds: async () => ["synthetic-first-party"],
        async composeUpdateModules({ environment }) { children.push({ child: "module composition", env: environment }); return ["synthetic-plugin"]; },
      };
      const run = async (program, args, { env: childEnv }) => {
        children.push({ child: args.join(" "), env: childEnv });
        if (failBuild && args.includes("build")) throw new Error("synthetic_failure");
      };
      const deps = { root, upgrade, run, exists: () => false };
      const outOfOrder = (phase) => assert.rejects(launch(phase, env, deps), { code: "launch_phase_out_of_order" });
      await outOfOrder("build"); await outOfOrder("deploy");
      await launch("preflight", env, deps);
      assert.equal(installation.claim, null); assert.equal(installation.mutations, 0);
      await outOfOrder("deploy");
      if (failBuild) {
        await assert.rejects(launch("build", env, deps), /synthetic_failure/);
        await outOfOrder("deploy");
        assert.equal(installation.claim, null); assert.equal(installation.mutations, 0); assert.equal(installation.version, "0.23.2");
        return { stage: "launcher build", state: installation.state, maintenance: installation.maintenance, claimed: false, mutations: 0, automaticDatabaseRestore: false, synthetic: true };
      }
      await launch("build", env, deps);
      assert.ok(children.length >= 4);
      for (const { child, env: childEnv } of children) assert.deepEqual(leaked(childEnv), child === "module composition" ? [pluginTokenVariable] : [], child);
      assert.equal(installation.claim, null); assert.equal(installation.mutations, 0);
      await launch("deploy", env, deps);
      assert.equal(deployed.succeeded, true); assert.equal(installation.version, "0.24.0"); assert.equal(installation.mutations, 3);
      assert.equal(installation.maintenance, 0); assert.deepEqual(installation.attendance, ["synthetic-check-in"]); assert.equal(installation.keyIdentity, "synthetic-existing-key");
      // Re-running the deploy step alone never deploys again.
      await outOfOrder("deploy"); assert.equal(installation.mutations, 3);
      return { launcher: "preflight, build, deploy", target: "v0.24.0", verified: true, secretsInBuildChildren: 0, buildChildren: children.length, synthetic: true };
    } finally { await rm(root, { recursive: true, force: true }); }
  };
  evidence.push(await rehearse(), await rehearse({ failBuild: true }));
  return evidence;
}
export async function rehearseSyntheticWebUpgrade() {
  const evidence = [];
  for (const [previous, tag] of [["0.23.2", "v0.24.0"], ["0.24.0", "v1.0.0"]]) {
    const { installation, io } = syntheticUpgradeIO({ initialVersion: previous });
    const context = { runId: "synthetic-run", tag };
    assert.equal((await executeWebUpgrade(context, io)).succeeded, true);
    assert.equal((await executeWebUpgrade(context, io)).duplicate, true);
    assert.deepEqual(installation.attendance, ["synthetic-check-in"]); assert.equal(installation.pairing, "synthetic-pairing");
    assert.equal(installation.keyIdentity, "synthetic-existing-key"); assert.equal(installation.maintenance, 0);
    assert.equal(installation.mutations, 3);
    evidence.push({ previous, target: tag, verified: true, duplicateMutation: false, synthetic: true });
  }
  for (const failAt of ["preflight", "build", "drain", "checkpoint", "saveRecovery", "migrate", "deployApi", "deployPages", "health"]) {
    const { installation, io } = syntheticUpgradeIO({ failAt });
    await assert.rejects(executeWebUpgrade({ runId: "synthetic-run", tag: "v0.24.0" }, io));
    const uncertainMutation = ["migrate", "deployApi", "deployPages", "health"].includes(failAt);
    if (uncertainMutation) { assert.equal(installation.state, "recovery_required"); assert.equal(installation.maintenance, 1); }
    assert.deepEqual(installation.attendance, ["synthetic-check-in"]); assert.equal(installation.keyIdentity, "synthetic-existing-key");
    evidence.push({ stage: failAt, state: installation.state, maintenance: installation.maintenance, automaticDatabaseRestore: false, synthetic: true });
  }
  evidence.push(...await rehearseLauncherPhases());
  return { kind: "synthetic-only", providerAcceptance: false, cases: evidence };
}
if (process.argv[1]?.endsWith("rehearse-web-upgrade.mjs")) rehearseSyntheticWebUpgrade().then((result) => console.log(JSON.stringify(result, null, 2))).catch(() => { console.error("Synthetic web-upgrade rehearsal failed."); process.exitCode = 1; });
