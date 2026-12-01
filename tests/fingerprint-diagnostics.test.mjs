import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fingerprintDiagnostic, fingerprintFailureReason } from "../apps/kiosk/src/fingerprint-diagnostics.mjs";
import { createFingerprintVaultClient } from "../apps/kiosk/src/fingerprint-vault-client.mjs";
import { createFingerprintVault } from "../apps/kiosk/src/fingerprint-vault.mjs";
import { createFingerprintReset } from "../apps/kiosk/src/fingerprint-reset.mjs";

const sensitive = "synthetic-secret-template-token-path";
const config = { apiUrl: "https://example.invalid", kioskToken: sensitive, kioskId: "synthetic-kiosk", pairingId: "synthetic-pair" };
const roster = { members: [{ memberId: "synthetic-member", rosterId: "stable-member" }] };
const syncId = "a".repeat(64);
const now = 1_700_000_000_000;
const noSensor = new Proxy({}, { get() { return () => assert.fail("Diagnostics must not access the reader"); } });

test("cloud controller refuses an expired shared roster before any transfer", async context => {
  const expired = async () => ({ ...roster, freshUntil: now - 1 });
  const vault = createFingerprintVault({ directory: await temporary(context), config, sensor: noSensor, templates: noSensor,
    mappings: { read: async () => ({}) }, withSensor: operation => operation(), fetchRoster: expired, now: () => now,
    client: { configuration: async () => ({ enabled: true, vaultId: syncId, format: "r503-model-1536" }), list: async () => assert.fail("Expired roster cannot authorize cloud import") },
  });
  await vault.tick(); assert.equal(vault.diagnostics().reasonCode, "roster_unavailable");
});

async function temporary(context) {
  const directory = await mkdtemp(join(tmpdir(), "lancerlogin-synthetic-diagnostics-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("diagnostic projection excludes identifiers, errors and sensitive extra fields", () => {
  const result = fingerprintDiagnostic("peer", { status: "ready", reasonCode: sensitive, lastAttemptAt: sensitive,
    lastSuccessAt: new Date(now).toISOString(), errors: 2, received: Infinity, uploaded: -1, completed: 2_000_000,
    token: sensitive, template: sensitive, error: new Error(sensitive), resetEpoch: sensitive }, now);
  assert.equal(JSON.stringify(result).includes(sensitive), false);
  assert.equal(result.lastAttemptAt, null);
  assert.equal(result.reasonCode, "ready");
  assert.equal(result.completed, 1_000_000);
  assert.equal(result.received, undefined);
  assert.equal(result.uploaded, undefined);
  assert.equal(fingerprintFailureReason(new Error(sensitive), "network_unavailable"), "network_unavailable");
  assert.equal(fingerprintFailureReason({ reasonCode: sensitive, status: 401 }), "authentication_failed");
  assert.equal(fingerprintFailureReason({ status: 403 }), "authentication_failed");
  assert.equal(fingerprintFailureReason({ name: "TimeoutError" }), "request_timeout");
  assert.equal(fingerprintFailureReason({ code: "EACCES" }), "local_state_review");
});

test("stale success remains historical while blocked recovery cannot become ready", () => {
  const values = { status: "ready", reasonCode: "ready", lastSuccessAt: new Date(now).toISOString() };
  assert.equal(fingerprintDiagnostic("vault", values, now + 120_001).state, "stale");
  assert.equal(fingerprintDiagnostic("vault", values, now + 120_001).reasonCode, "stale");
  assert.equal(fingerprintDiagnostic("reset", { ...values, blocked: true }, now).state, "blocked");
  assert.equal(fingerprintDiagnostic("peer", { status: "unavailable", reasonCode: "local_state_review" }, now).state, "blocked");
});

for (const [name, create] of [["vault", createFingerprintVaultClient]]) {
  test(`${name} client classifies failures without exposing cloud bodies or credentials`, async () => {
    for (const [fetchImpl, reason] of [
      [async () => new Response(sensitive, { status: 401 }), "authentication_failed"],
      [async () => new Response(sensitive, { status: 403 }), "authentication_failed"],
      [async () => { throw Object.assign(new Error(sensitive), { name: "TimeoutError" }); }, "request_timeout"],
      [async () => { throw new Error(sensitive); }, "network_unavailable"],
      [async () => new Response(sensitive), "invalid_response"],
    ]) {
      await assert.rejects(create(config, { fetchImpl }).configuration(), error => {
        assert.equal(error.reasonCode, reason);
        assert.equal(error.message.includes(sensitive), false);
        assert.equal(JSON.stringify(error).includes(sensitive), false);
        return true;
      });
    }
  });
}

test("vault reports missing identities without exporting and separates stale health from network failure", async context => {
  const directory = await temporary(context);
  let clock = now, offline = false, entries = { 1: { memberId: "synthetic-member", finger: "legacy" } };
  const controller = createFingerprintVault({ directory, config, sensor: noSensor, templates: noSensor,
    mappings: { read: async () => entries }, withSensor: operation => operation(), fetchRoster: async () => roster, now: () => clock,
    client: { configuration: async () => { if (offline) throw new Error(sensitive); return { enabled: true, vaultId: syncId, format: "r503-model-1536" }; }, list: async () => ({ vaultId: syncId, fingerprints: [] }) },
  });
  assert.equal(controller.diagnostics().state, "starting");
  const missing = await controller.tick();
  assert.equal(missing.reasonCode, "ready");
  assert.equal(missing.state, "ready");
  assert.equal(missing.missingIdentityMappings, 1);
  assert.equal(entries[1].rosterId, undefined);
  for (const mapping of [
    { memberId: "inactive-member" },
    { memberId: "synthetic-member", rosterId: "different-identity" },
    { memberId: "synthetic-member", review: { required: true } },
  ]) {
    entries = { 1: mapping };
    const review = await controller.tick();
    assert.equal(review.status, "needs_attention");
    assert.equal(review.reasonCode, "mapping_review");
  }
  entries = {};
  assert.equal((await controller.tick()).state, "ready");
  clock += 120_001;
  assert.equal(controller.diagnostics().state, "stale");
  offline = true;
  const failed = await controller.tick();
  assert.equal(failed.reasonCode, "network_unavailable");
  assert.equal(failed.lastSuccessAt, new Date(now).toISOString());
  await controller.stopForReset();
  assert.equal(controller.diagnostics().state, "blocked");
});

test("reset diagnostics expose protected-state failure without clearing the legacy lock", async context => {
  const directory = await temporary(context), pairingDirectory = join(directory, `${config.kioskId}-${config.pairingId}`);
  await mkdir(pairingDirectory, { mode: 0o700 });
  const lockPath = join(pairingDirectory, "reset.json.lock");
  await writeFile(lockPath, sensitive, { mode: 0o600 });
  const controller = createFingerprintReset({ directory, config, mappings: { replace: () => assert.fail("No state mutation") },
    withSensor: operation => operation(), client: { commands: () => assert.fail("Local recovery blocks polling") }, now: () => now });
  const result = await controller.tick();
  assert.equal(result.blocked, true);
  assert.equal(result.state, "blocked");
  assert.equal(result.reasonCode, "local_state_review");
  assert.equal(result.lastSuccessAt, null);
  assert.equal(JSON.stringify(result).includes(sensitive), false);
  const { readFile } = await import("node:fs/promises");
  assert.equal(await readFile(lockPath, "utf8"), sensitive);
});

test("reset polling retains authentication failure and never reports successful attendance as sync health", async context => {
  const directory = await temporary(context);
  const controller = createFingerprintReset({ directory, config, mappings: {}, withSensor: operation => operation(), now: () => now,
    client: { commands: async () => { throw Object.assign(new Error(sensitive), { status: 403 }); } } });
  const result = await controller.tick();
  assert.equal(result.reasonCode, "authentication_failed");
  assert.equal(result.blocked, true);
  assert.equal(result.lastSuccessAt, null);
});

test("Linux reset diagnostics accept persistent kernel lock directories", { skip: process.platform !== "linux" }, async context => {
  const directory = await temporary(context);
  const controller = createFingerprintReset({ directory, config, mappings: {}, withSensor: operation => operation(), now: () => now,
    client: { commands: async () => ({ commands: [] }) } });
  assert.equal((await controller.tick()).state, "ready");
  assert.equal((await controller.tick()).state, "ready");
  const { lstat } = await import("node:fs/promises");
  assert.equal((await lstat(join(directory, `${config.kioskId}-${config.pairingId}`, "reset.json.lock"))).isDirectory(), true);
});

test("vault importer reports an actual legacy journal lock as blocked and preserves the lock", async context => {
  const directory = await temporary(context);
  const journalDirectory = join(directory, `${config.kioskId}-${config.pairingId}`, syncId);
  await mkdir(journalDirectory, { recursive: true, mode: 0o700 });
  const path = join(journalDirectory, "received.json.lock");
  await writeFile(path, sensitive, { mode: 0o600 });
  const controller = createFingerprintVault({ directory, config, sensor: { occupiedSlots: async () => [] }, templates: noSensor,
    mappings: { read: async () => ({}) }, withSensor: operation => operation(), fetchRoster: async () => roster, now: () => now,
    client: { configuration: async () => ({ enabled: true, vaultId: syncId, format: "r503-model-1536" }),
      list: async () => ({ vaultId: syncId, fingerprints: [{ fingerprintId: "b".repeat(64), memberId: "synthetic-member", rosterId: "stable-member" }, { fingerprintId: "c".repeat(64), memberId: "synthetic-member", rosterId: "stable-member" }] }),
      template: async fingerprintId => fingerprintId === "b".repeat(64) ? {} : ({ vaultId: syncId, fingerprintId: "c".repeat(64), memberId: "synthetic-member", rosterId: "stable-member", format: "r503-model-1536", template: Buffer.alloc(1536, 42).toString("base64") }) },
  });
  const result = await controller.tick();
  assert.equal(result.reasonCode, "local_state_review"); assert.equal(result.state, "blocked");
  assert.equal(result.received, 0); assert.equal(result.lastSuccessAt, null);
  assert.equal(JSON.stringify(result).includes(sensitive), false);
  assert.equal(await readFile(path, "utf8"), sensitive);
});
