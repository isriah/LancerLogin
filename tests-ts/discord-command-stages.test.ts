// Command setup in stages: Discord refuses changes after about five in quick succession, so a run keeps what went
// through and the maintenance pass continues. Commands that disappear from the server are found and added again.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import worker, { type Env } from "../apps/api/src/index.ts";
import { createSessionCodec } from "../apps/api/src/runtime-security.ts";
import { encryptIntegration } from "../apps/api/src/integration-crypto.ts";
import { autoReconcileDiscordCommands, discordCommandStatus } from "../apps/api/src/worker/discord-commands.ts";
import { BackupDatabase } from "./fixtures/backup-database.ts";

const secret = "A".repeat(43);
const config = { botToken: "synthetic", applicationId: "103456789012345678", guildId: "123456789012345678", channelId: "223456789012345678", publicKey: "a".repeat(64) };
const minutes = (count: number) => count * 60_000;

async function fixture(t: TestContext, { limit = 5, verified = true } = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-23T00:00:00Z") });
  const database = new BackupDatabase(); t.after(() => database.raw.close());
  const encrypted = await encryptIntegration(config, secret);
  database.raw.prepare("INSERT INTO encrypted_integrations (id, installation_id, provider, ciphertext, iv, verified_at, updated_at) VALUES ('discord-1', 'primary', 'discord', ?, ?, ?, '2026-09-01T00:00:00.000Z')").run(encrypted.ciphertext, encrypted.iv, verified ? "2026-09-01T00:00:00.000Z" : null);
  database.raw.exec("UPDATE installations SET discord_enabled = 1");
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: secret, INTEGRATION_KEY: secret, DB: database } as unknown as Env;
  const discord = { commands: [] as Record<string, unknown>[], limit, room: limit, refuse: 0, requests: [] as string[] };
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const path = String(input).replace("https://discord.com/api/v10", ""); const method = init.method ?? "GET"; discord.requests.push(`${method} ${path}`);
    if (path === "/oauth2/applications/@me") return Response.json({ id: config.applicationId });
    if (path === `/guilds/${config.guildId}`) return Response.json({ id: config.guildId });
    if (path === `/channels/${config.channelId}`) return Response.json({ guild_id: config.guildId, type: 0 });
    if (path.endsWith("/messages")) return Response.json({ id: "723456789012345678" });
    if (path.includes("/commands")) {
      if (discord.refuse) return Response.json({ message: "Missing Access" }, { status: discord.refuse });
      if (method === "GET") return Response.json(discord.commands);
      if (discord.room === 0) return Response.json({ message: "You are being rate limited.", retry_after: 12.5 }, { status: 429 });
      discord.room -= 1; const sent = JSON.parse(String(init.body)); discord.commands.push({ description: "", ...sent, id: String(900000000000000000n + BigInt(discord.requests.length)), application_id: config.applicationId, guild_id: config.guildId }); return Response.json({});
    }
    return Response.json({ id: "bot-1" });
  });
  const cookie = `lancerlogin_session=${await createSessionCodec(secret).issue({ userId: "admin", role: "admin" })}`;
  const post = async (path: string) => { const result = await worker.fetch(new Request(`https://api.example.test${path}`, { method: "POST", headers: { "content-type": "application/json", origin: env.ALLOWED_ORIGIN, cookie }, body: "{}" }), env); return { status: result.status, body: await result.json() as any }; };
  /** Time passes, Discord's limit resets and the maintenance pass runs. */
  const pass = async (after: number) => { t.mock.timers.setTime(Date.now() + after); discord.room = discord.limit; discord.requests.length = 0; await autoReconcileDiscordCommands(env); return discordCommandStatus(env); };
  const finish = async () => { for (let run = 0; run < 10; run += 1) if ((await pass(minutes(5))).commandStatus === "ready") return; assert.fail("setup never finished"); };
  return { database, env, discord, post, pass, finish };
}
const writes = (requests: string[]) => requests.filter((request) => /^(POST|DELETE) .*\/commands/.test(request)).length;

test("setup on an empty server finishes over several passes without reporting a failure", async (t) => {
  const { env, discord, pass, finish, database } = await fixture(t);
  const first = await pass(0);
  assert.equal(first.commandStatus, "pending"); assert.equal(first.commandProgress?.done, 5); const total = first.commandProgress!.total; assert.ok(total > 5);
  assert.ok(discord.requests.length <= 10, "a run stays within its request estimate"); assert.equal(writes(discord.requests), 5);
  const second = await pass(minutes(5));
  assert.equal(discord.commands.length, Math.min(10, total)); if (second.commandStatus !== "ready") await finish();
  assert.equal(discord.commands.length, total); assert.equal(new Set(discord.commands.map((item) => item.name)).size, total);
  assert.equal((await discordCommandStatus(env)).commandProgress, undefined);
  assert.equal(database.rows("SELECT id FROM audit_log WHERE action = 'discord.commands_auto_reconciled'").length, 1);
});

test("a limit Discord applies sooner keeps what went through and is not a failure", async (t) => {
  const { discord, pass, post } = await fixture(t, { limit: 2 });
  assert.equal((await pass(0)).commandProgress?.done, 2);
  discord.room = 0; const manual = await post("/admin/integrations/discord/commands/reconcile");
  assert.equal(manual.status, 200); assert.equal(manual.body.reconciled, false); assert.equal(manual.body.commandProgress.done, 2);
  assert.equal((await pass(minutes(5))).commandProgress?.done, 4, "a run without room does not delay the next pass");
});

test("verification does not wait for commands Discord had no room for", async (t) => {
  const { discord, post } = await fixture(t, { verified: false });
  const started = await post("/admin/integrations/discord/verify/start");
  assert.equal(started.status, 202, JSON.stringify(started.body)); assert.equal(discord.commands.length, 5);
});

test("commands that vanish with the bot are noticed within the hour and set up again", async (t) => {
  const { discord, pass, finish } = await fixture(t); await finish(); const total = discord.commands.length;
  assert.equal((await pass(minutes(30))).commandStatus, "ready"); assert.deepEqual(discord.requests, [], "nothing is asked between checks");
  await pass(minutes(31)); assert.equal(discord.requests.length, 1, "a check that finds everything is one request");
  await pass(minutes(5)); assert.deepEqual(discord.requests, []);
  discord.commands.length = 0;
  const found = await pass(minutes(60)); assert.equal(found.commandProgress?.done, 5); assert.ok(discord.requests.length <= 12);
  await finish(); assert.equal(discord.commands.length, total);
});

test("a check Discord refuses changes nothing", async (t) => {
  const { discord, pass, finish } = await fixture(t); await finish();
  discord.refuse = 403; assert.equal((await pass(minutes(61))).commandStatus, "ready"); assert.equal(discord.requests.length, 1);
});
