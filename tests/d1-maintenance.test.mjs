import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { parseD1MaintenanceArgs, runD1Maintenance, wranglerD1Args } from "../scripts/d1-maintenance.mjs";
import { wranglerEntryPoint, wranglerSpawn } from "../scripts/wrangler-command.mjs";
import { verifyCloudflareAccountToken } from "../scripts/select-cloudflare-account.mjs";

test("D1 maintenance builds a token-neutral backup command", () => {
  const config = parseD1MaintenanceArgs(["backup", "--database", "sample-club-data", "--output", "backup.sql"]);
  assert.equal(config.operation, "backup");
  assert.deepEqual(wranglerD1Args(config).slice(0, 5), ["wrangler", "d1", "export", "sample-club-data", "--remote"]);
  assert.doesNotMatch(wranglerD1Args(config).join(" "), /account/i);
});

test("D1 restore requires an exact destructive confirmation", () => {
  assert.throws(
    () => parseD1MaintenanceArgs(["restore", "--database", "sample-club-data", "--file", "backup.sql"]),
    /RESTORE sample-club-data/,
  );
  const config = parseD1MaintenanceArgs(["restore", "--database", "sample-club-data", "--file", "backup.sql", "--confirm", "RESTORE sample-club-data"]);
  assert.deepEqual(wranglerD1Args(config).slice(0, 5), ["wrangler", "d1", "execute", "sample-club-data", "--remote"]);
});

test("Cloudflare maintenance verifies the exact account-owned token without exposing it", async () => {
  const accountId = "0123456789abcdef0123456789abcdef";
  let requestedUrl;
  assert.equal(await verifyCloudflareAccountToken("cfat_secret-value", accountId, async (url) => {
    requestedUrl = url;
    return { ok: true, json: async () => ({ success: true, result: { status: "active" } }) };
  }), accountId);
  assert.equal(requestedUrl, `https://api.cloudflare.com/client/v4/accounts/${accountId}/tokens/verify`);
  await assert.rejects(verifyCloudflareAccountToken("cfat_secret-value", accountId, async () => { throw new Error("cfat_secret-value"); }), /Could not reach Cloudflare/);
  await assert.rejects(verifyCloudflareAccountToken("not-an-account-token", accountId), /Account API Token/);
});

// Node 24 on Windows refuses to spawn npx.cmd without a shell (EINVAL), and a shell would expand % and re-quote SQL.
test("D1 maintenance and password recovery start Wrangler with this Node, without a .cmd file or a shell", async (context) => {
  assert.deepEqual(wranglerSpawn(["d1", "list"]), { command: process.execPath, args: [wranglerEntryPoint, "d1", "list"] });
  assert.ok(existsSync(wranglerEntryPoint), "the entry point is wrangler's own JS file");
  const previous = { token: process.env.CLOUDFLARE_API_TOKEN, account: process.env.CLOUDFLARE_ACCOUNT_ID };
  context.after(() => { for (const [name, value] of [["CLOUDFLARE_API_TOKEN", previous.token], ["CLOUDFLARE_ACCOUNT_ID", previous.account]]) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
  process.env.CLOUDFLARE_API_TOKEN = "cfat_synthetic-token"; process.env.CLOUDFLARE_ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
  const spawned = [];
  const config = parseD1MaintenanceArgs(["restore", "--database", "sample-club-data", "--file", "backup.sql", "--confirm", "RESTORE sample-club-data"]);
  const code = await runD1Maintenance(config, {
    accessImpl: async () => undefined,
    fetchImpl: async () => ({ ok: true, json: async () => ({ success: true, result: { status: "active" } }) }),
    spawnImpl: (command, args, options) => { spawned.push({ command, args, shell: options.shell }); return { once: (event, handler) => { if (event === "exit") setImmediate(() => handler(0)); } }; },
  });
  assert.equal(code, 0);
  assert.deepEqual(spawned, [{ command: process.execPath, args: [wranglerEntryPoint, "d1", "execute", "sample-club-data", "--remote", "--file", config.file], shell: false }]);
  const recovery = await readFile("scripts/reset-local-password.mjs", "utf8");
  assert.match(recovery, /wranglerSpawn\(\["d1", "execute"/);
  assert.match(recovery, /shell: false/);
  for (const source of [recovery, await readFile("scripts/d1-maintenance.mjs", "utf8")]) assert.doesNotMatch(source, /npx\.cmd|shell: true/);
});
