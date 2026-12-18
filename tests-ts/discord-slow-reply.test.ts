import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { finishSlowReply, slowReplyAddress, type SlowReply } from "../apps/api/src/worker/discord-slow-reply.ts";
import { discordCommandPayload } from "../apps/api/src/worker/discord-commands.ts";

const token = "synthetic-token";
async function run(t: TestContext, options: Partial<SlowReply>, answers: (number | { status: number; retry_after: number } | "down")[] = []) {
  const sent: { method: string; path: string; body: any }[] = []; const waits: number[] = []; const logged: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    sent.push({ method: init.method!, path: url.split(token)[1]!, body: JSON.parse(String(init.body)) });
    const answer = answers.shift() ?? 200; if (answer === "down") throw new TypeError(`failed ${url}`);
    const status = typeof answer === "number" ? answer : answer.status; return new Response(JSON.stringify(typeof answer === "number" ? {} : answer), { status });
  });
  t.mock.method(console, "error", (line: string) => { logged.push(line); });
  await finishSlowReply({ owner: { id: "example" }, mode: "private", applicationId: "123456789012345678", token, work: async () => "Done", failure: () => "Refused", wait: async (milliseconds) => { waits.push(milliseconds); }, ...options });
  t.mock.restoreAll(); assert.equal(logged.join().includes(token), false, "the token is never logged");
  return { sent, waits, logged, brief: sent.map(({ method, path, body }) => [method, path, body.content, body.flags]) };
}
const original = "/messages/@original";

test("each kind of wait is filled in where Discord expects it", async (t) => {
  assert.deepEqual((await run(t, {})).brief, [["PATCH", original, "Done", undefined]]);
  assert.deepEqual((await run(t, { work: async () => ({ content: "Seen by all", visibility: "channel" }), mode: "channel" })).brief, [["PATCH", original, "Seen by all", undefined]]);
  assert.deepEqual((await run(t, { work: async () => ({ content: "New", update: true }), mode: "update" })).brief, [["PATCH", original, "New", undefined]]);
  assert.deepEqual((await run(t, { mode: "update" })).brief, [["POST", "", "Done", 64]], "text beside the clicked message is private");
});

test("a channel wait never shows everyone a private answer, refusal or failure", async (t) => {
  for (const [work, content] of [[async () => "Only for you", "Only for you"], [async () => ({ content: "Card" }), "Card"], [async () => { throw new Error("secret"); }, "Refused"]] as const) {
    assert.deepEqual((await run(t, { mode: "channel", work })).brief, [["PATCH", original, "Answered privately.", undefined], ["POST", "", content, 64]]);
  }
  assert.deepEqual((await run(t, { mode: "channel", work: async () => "Only for you" }, [500, 500])).brief.map(([method]) => method), ["PATCH", "PATCH"], "nothing private is sent while the public message still waits");
});

test("a handler that takes too long is reported as unconfirmed, not as failed", async (t) => {
  let finish = () => {}; const work = () => new Promise<string>((resolve) => { finish = () => resolve("Late"); });
  const { brief } = await run(t, { work, limitMs: 5 }); finish();
  assert.equal(brief.length, 1); assert.match(String(brief[0]![2]), /Check whether it went through/);
});

test("Discord's refusals are retried only when that can help, then the member gets a plain failure", async (t) => {
  assert.deepEqual((await run(t, {}, [404, 404])).waits, [500, 500], "the handler was faster than Discord");
  assert.deepEqual((await run(t, {}, [{ status: 429, retry_after: 1.2 }])).waits, [1200]);
  const refused = await run(t, {}, [400]); assert.deepEqual(refused.waits, []); assert.match(String(refused.brief[1]![2]), /^This could not be completed/); assert.match(refused.logged[0]!, /\(400\)/);
  assert.match((await run(t, {}, ["down", "down"])).logged[0]!, /no answer/);
  const empty = await run(t, { work: async () => ({ content: " " }) }); assert.match(String(empty.brief[0]![2]), /^This could not be completed/); assert.match(empty.logged[0]!, /must not be empty/);
  const form = await run(t, { work: async () => ({ form: { action: "send", title: "Form", fields: [] } }) }); assert.match(form.logged[0]!, /slow handler/);
});

test("a wait starts only with an address Discord could have sent, and Discord never sees Core's own setting", () => {
  assert.deepEqual(slowReplyAddress({ application_id: "123456789012345678", token: "aW50-x_y.z" }), { applicationId: "123456789012345678", token: "aW50-x_y.z" });
  for (const bad of [{}, { application_id: "1/2", token }, { application_id: "123456789012345678" }, { application_id: "123456789012345678", token: "../../channels" }, { application_id: "123456789012345678", token: "" }]) assert.equal(slowReplyAddress(bad), undefined);
  assert.deepEqual(discordCommandPayload({ name: "example", type: 1, description: "Example", slow: "channel" }), { name: "example", type: 1, description: "Example" });
});
