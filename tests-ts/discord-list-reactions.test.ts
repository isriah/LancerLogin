// The "List reactions" right-click command: reading who reacted, the private reply that carries mention codes to copy,
// and the command as Discord registers it. All data here is synthetic.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import worker, { type Env } from "../apps/api/src/index.ts";
import { encryptIntegration } from "../apps/api/src/integration-crypto.ts";
import { discordCommandMatches } from "../apps/api/src/worker/discord-commands.ts";
import { reactionMessages } from "../apps/api/src/worker/discord-reactions.ts";
import { FakeDatabase, sessionSecret } from "./fixtures/worker-fake-database.ts";

const guildId = "123456789012345678", channelId = "623456789012345678", messageId = "723456789012345678", applicationId = "103456789012345678";
const person = (index: number, extra: object = {}) => ({ id: String(300000000000000000n + BigInt(index)), username: `test-user-${index}`, global_name: `Test Student ${index}`, ...extra });
const plain = (index: number) => ({ id: person(index).id, name: person(index).global_name });
const blocks = (messages: string[]) => messages.flatMap((message) => [...message.matchAll(/```\n([^`]*)\n```/g)].map((match) => match[1]!));

type Answer = { status?: number; body: unknown };
async function run(t: TestContext, discord: (path: string) => Answer, payload: object = {}) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const database = new FakeDatabase();
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...await encryptIntegration({ botToken: "synthetic", applicationId, guildId, channelId: "223456789012345678", publicKey: publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex") }, sessionSecret), verifiedAt: "2026-09-04T00:01:00Z", enabled: 1 });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const asked: string[] = []; const sent: { method: string; body: { content: string; flags?: number; allowed_mentions: unknown } }[] = []; const pending: Promise<unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const path = String(input).replace("https://discord.com/api/v10", "");
    if (path.startsWith("/webhooks/")) { sent.push({ method: init.method!, body: JSON.parse(String(init.body)) }); return Response.json({}); }
    asked.push(path); const { status = 200, body } = discord(path); return Response.json(body, { status });
  });
  const body = JSON.stringify({ id: "823456789012345678", type: 2, guild_id: guildId, channel_id: channelId, application_id: applicationId, token: "synthetic-token", data: { type: 3, name: "List reactions", target_id: messageId }, member: { user: { id: person(0).id } }, ...payload });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const answer = await worker.fetch(new Request("https://api.example.test/discord/interactions", { method: "POST", headers: { "x-signature-ed25519": sign(null, Buffer.from(timestamp + body), privateKey).toString("hex"), "x-signature-timestamp": timestamp }, body }), env, { waitUntil: (promise: Promise<unknown>) => { pending.push(promise); } } as never);
  await Promise.all(pending); t.mock.restoreAll();
  return { answer: await answer.json() as { type: number; data: { content?: string; flags: number } }, asked, sent, contents: sent.map((item) => item.body.content) };
}

test("each emoji gets its Discord names and a block of mention codes, privately and without pinging", async (t) => {
  const { answer, asked, sent, contents } = await run(t, (path) => {
    if (path.endsWith(messageId)) return { body: { reactions: [{ emoji: { id: null, name: "👍" }, count: 4, count_details: { normal: 3, burst: 1 } }, { emoji: { id: "923456789012345678", name: "robot" }, count: 1 }] } };
    if (path.includes("robot")) return { body: [person(3)] };
    return { body: path.includes("type=1") ? [person(4)] : [person(1), person(2, { global_name: null }), person(9, { bot: true })] };
  });
  assert.deepEqual(answer, { type: 5, data: { flags: 64 } });
  assert.deepEqual(asked.slice(1).map((path) => path.split("/reactions/")[1]), [`${encodeURIComponent("👍")}?type=0&limit=100&after=0`, `${encodeURIComponent("👍")}?type=1&limit=100&after=0`, "robot%3A923456789012345678?type=0&limit=100&after=0"]);
  assert.equal(contents.length, 1);
  assert.equal(contents[0], `👍 **(3)** Test Student 1, test\\-user\\-2, Test Student 4\n\`\`\`\n<@${person(1).id}> <@${person(2).id}> <@${person(4).id}>\n\`\`\`\n<:robot:923456789012345678> **(1)** Test Student 3\n\`\`\`\n<@${person(3).id}>\n\`\`\``);
  assert.deepEqual(sent[0]!.body.allowed_mentions, { parse: [] });
});

test("a long list is read page by page and split into private messages with pasteable blocks", async (t) => {
  const everyone = Array.from({ length: 230 }, (_, index) => person(index + 1));
  const { asked, sent, contents } = await run(t, (path) => {
    if (path.endsWith(messageId)) return { body: { reactions: [{ emoji: { id: null, name: "✅" }, count: 230 }] } };
    const after = new URL(path, "https://discord.test").searchParams.get("after")!;
    return { body: everyone.filter((user) => BigInt(user.id) > BigInt(after)).slice(0, 100) };
  });
  assert.equal(asked.length, 4);
  assert.deepEqual(blocks(contents).join(" ").split(" "), everyone.map((user) => `<@${user.id}>`));
  assert.ok(contents.length > 1); assert.ok(contents.every((content) => content.length <= 2000)); assert.ok(blocks(contents).every((block) => block.length <= 2000));
  assert.deepEqual(sent.map(({ method, body }) => [method, body.flags]), sent.map((_, index) => index ? ["POST", 64] : ["PATCH", undefined]));
});

test("a message without reactions, one the bot can't read and another server each get a plain answer", async (t) => {
  assert.deepEqual((await run(t, () => ({ body: {} }))).contents, ["Nobody has reacted to this message yet."]);
  for (const status of [403, 404]) assert.match((await run(t, () => ({ status, body: { message: "Missing Access" } }))).contents[0]!, /^The LancerLogin bot can't read this message\. Give the bot View Channel/);
  const elsewhere = await run(t, () => ({ body: {} }), { guild_id: "999999999999999999" });
  assert.match(elsewhere.answer.data.content!, /configured for this LancerLogin installation/); assert.deepEqual(elsewhere.asked, []);
  const hostile = await run(t, () => ({ body: {} }), { data: { type: 3, name: "List reactions", target_id: "../../users/@me" } });
  assert.deepEqual(hostile.asked, []); assert.match(hostile.contents[0]!, /malformed/);
});

test("reading stops within the Worker's request limit and the reply says so", async (t) => {
  const { asked, sent, contents } = await run(t, (path) => {
    if (path.endsWith(messageId)) return { body: { reactions: [{ emoji: { id: null, name: "👍" }, count: 9000 }] } };
    const after = BigInt(new URL(path, "https://discord.test").searchParams.get("after")!); const start = after ? Number(after - 300000000000000000n) : 0;
    return { body: Array.from({ length: 100 }, (_, index) => person(start + index + 1)) };
  });
  assert.ok(asked.length + sent.length <= 40, `${asked.length + sent.length} requests`);
  assert.match(contents.at(-1)!, /Some people are missing/);
});

test("a name can't format the reply, close the block or mention anyone", () => {
  const [message] = reactionMessages({ complete: true, groups: [{ emoji: "👍", people: [{ id: person(1).id, name: "```\n<@&1> **@everyone** [a](https://example.test)" }] }] });
  assert.equal(message!.split("\n")[0], "👍 **(1)** \\`\\`\\` \\<\\@&1\\> \\*\\*\\@everyone\\*\\* \\[a\\]\\(https\\://example.test\\)");
  assert.deepEqual(blocks([message!.split("\n").slice(1).join("\n")]), [`<@${person(1).id}>`]);
  assert.match(reactionMessages({ complete: false, groups: [{ emoji: "👍", people: [plain(1)] }] }).at(-1)!, /Some people are missing/);
});

test("the registered command matches what Discord returns, and a changed permission is noticed", () => {
  const expected = { name: "List reactions", type: 3, default_member_permissions: "8192" };
  const actual = { ...expected, id: "1", description: "", application_id: applicationId, guild_id: guildId };
  assert.equal(discordCommandMatches(actual, expected, { applicationId, guildId }), true);
  assert.equal(discordCommandMatches({ ...actual, default_member_permissions: null }, expected, { applicationId, guildId }), false);
});
