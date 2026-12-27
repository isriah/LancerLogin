// Ledger N43: a command Core once created and no longer manages (a removed plugin's, or a renamed one) is deleted from
// the server's list. Commands Core has no record of creating are left alone.
import test from "node:test";
import assert from "node:assert/strict";
import worker, { type Env } from "../apps/api/src/index.ts";
import { encryptIntegration } from "../apps/api/src/integration-crypto.ts";
import { FakeDatabase, request, sessionCookie, sessionSecret } from "./fixtures/worker-fake-database.ts";

const config = { botToken: "discord-secret", applicationId: "103456789012345678", guildId: "123456789012345678", channelId: "223456789012345678", publicKey: "a".repeat(64) };
const otherGuild = "923456789012345678";
type Command = Record<string, unknown>;
const command = (id: string, name: string, extra: Command = {}): Command => ({ id, name, type: 1, description: name, application_id: config.applicationId, guild_id: config.guildId, ...extra });

async function reconcile(seed: (database: FakeDatabase) => void, existing: Command[], failDelete = false) {
  const database = new FakeDatabase(); database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...await encryptIntegration(config, sessionSecret), verifiedAt: "2026-09-04T00:01:00Z", enabled: 1 });
  seed(database);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const guildCommands = [...existing]; const deleted: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input); const removal = /\/commands\/([^/]+)$/.exec(url);
    if (removal) {
      assert.equal(init?.method, "DELETE");
      if (failDelete) return Response.json({ message: "Internal error" }, { status: 500 });
      deleted.push(removal[1]); guildCommands.splice(guildCommands.findIndex((item) => item.id === removal[1]), 1); return new Response(null, { status: 204 });
    }
    if (url.endsWith("/oauth2/applications/@me")) return Response.json({ id: config.applicationId });
    if (url.endsWith(`/guilds/${config.guildId}`)) return Response.json({ id: config.guildId });
    if (url.endsWith(`/channels/${config.channelId}`)) return Response.json({ guild_id: config.guildId, type: 0 });
    if (url.endsWith("/commands")) {
      if (init?.method === "GET") return Response.json(guildCommands);
      const created = { ...JSON.parse(String(init?.body)) as Command, id: `7000000000000000${guildCommands.length + 10}`, application_id: config.applicationId, guild_id: config.guildId };
      guildCommands.push(created); return Response.json(created);
    }
    return Response.json({ id: "bot-1" });
  };
  try {
    const run = async () => worker.fetch(request("/admin/integrations/discord/commands/reconcile", {}, { method: "POST", cookie: await sessionCookie("admin") }), env);
    // The server starts without Core's commands, and a run makes at most five changes: repeat until setup is complete.
    let result = await run();
    for (let runs = 1; runs < 10 && result.ok && !(await result.clone().json() as { reconciled: boolean }).reconciled; runs += 1) result = await run();
    return { result, database, deleted, names: guildCommands.map((item) => String(item.name)) };
  } finally { globalThis.fetch = originalFetch; }
}
const recordWrites = (database: FakeDatabase) => [...database.calls, ...database.batches.flat()].filter((call) => call.sql.includes("INSERT INTO integration_state") && call.sql.includes("'managed-command-names'")).map((call) => JSON.parse(String(call.values[1])) as string[]);

test("command setup deletes a command Core recorded creating and no longer manages", async () => {
  const { result, database, deleted, names } = await reconcile(
    (db) => db.rows.set("state_key = 'managed-command-names'", { guildId: config.guildId, names: JSON.stringify(["pair", "old-plugin-command"]) }),
    [command("900000000000000001", "old-plugin-command"), command("900000000000000002", "someone-elses-command")],
  );
  assert.equal(result.status, 200);
  assert.deepEqual(deleted, ["900000000000000001"]);
  assert.ok(names.includes("someone-elses-command")); assert.ok(names.includes("pair")); assert.equal(names.includes("old-plugin-command"), false);
  const writes = recordWrites(database);
  // Before anything is created the record still names the old command, so a run that stops half-way forgets nothing.
  assert.ok(writes[0].includes("old-plugin-command")); assert.ok(writes[0].includes("pair"));
  assert.equal(writes.at(-1)!.includes("old-plugin-command"), false); assert.ok(writes.at(-1)!.includes("pair"));
  assert.deepEqual((await result.json() as { removed: string[] }).removed, ["old-plugin-command"]);
});

test("an installation older than the record learns what Core created from this server's audit entries", async () => {
  const { result, deleted, names } = await reconcile(
    (db) => db.lists.set("FROM audit_log", [
      { metadata: JSON.stringify({ guildId: config.guildId, commands: ["pair", "old-plugin-command"] }) },
      { metadata: JSON.stringify({ guildId: otherGuild, commands: ["other-server-command"] }) },
      { metadata: "not json" },
    ]),
    [command("900000000000000001", "old-plugin-command"), command("900000000000000003", "other-server-command")],
  );
  assert.equal(result.status, 200);
  assert.deepEqual(deleted, ["900000000000000001"]);
  assert.ok(names.includes("other-server-command"));
});

test("a record kept for another server is not used here", async () => {
  const { deleted } = await reconcile(
    (db) => db.rows.set("state_key = 'managed-command-names'", { guildId: otherGuild, names: JSON.stringify(["old-plugin-command"]) }),
    [command("900000000000000001", "old-plugin-command")],
  );
  assert.deepEqual(deleted, []);
});

test("another application's command of a recorded name is left alone", async () => {
  const { deleted } = await reconcile(
    (db) => db.rows.set("state_key = 'managed-command-names'", { guildId: config.guildId, names: JSON.stringify(["old-plugin-command"]) }),
    [command("900000000000000001", "old-plugin-command", { application_id: "555555555555555555" })],
  );
  assert.deepEqual(deleted, []);
});

test("a delete Discord refuses keeps the old command in the record for the next run", async () => {
  const { result, database } = await reconcile(
    (db) => db.rows.set("state_key = 'managed-command-names'", { guildId: config.guildId, names: JSON.stringify(["old-plugin-command"]) }),
    [command("900000000000000001", "old-plugin-command")], true,
  );
  assert.notEqual(result.status, 200);
  const writes = recordWrites(database);
  assert.ok(writes.length); assert.ok(writes.every((names) => names.includes("old-plugin-command")));
});
