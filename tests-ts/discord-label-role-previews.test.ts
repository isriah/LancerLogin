// quick-check: covers apps/api/src/worker/discord-labels.ts apps/api/src/worker/discord-label-jobs.ts
// The three Discord label role previews (one label, all linked labels, and the two-way review) through the Worker on a
// real migrated SQLite database with a synthetic Discord server. Each is Admin-only, only reads Discord, stores nothing
// but its own ten-minute preview record, and does not wake the scheduler (N12): the label route family's writes poke the
// label role job, a preview must not. Synthetic data only: no request leaves the process.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import worker from "../apps/api/src/index.ts";
import { encryptIntegration } from "../apps/api/src/integration-crypto.ts";
import { createSessionCodec } from "../apps/api/src/runtime-security.ts";
import { BackupDatabase, sessionSecret } from "./fixtures/backup-database.ts";

const guildId = "123456789012345678", botId = "523456789012345678", botRoleId = "623456789012345678";
const roleA = "723456789012345671", roleB = "723456789012345672";
const users = { a: "823456789012345671", b: "823456789012345672", stranger: "823456789012345679" };
const base = "/admin/integrations/discord/label-roles";

/**
 * Two labels linked to Discord roles, two paired members and a synthetic server. Test Student A has label A but not its
 * role, so the previews have a change to show; Test Student B holds role A without the label.
 */
async function fixture(context: TestContext) {
  const db = new BackupDatabase(); context.after(() => db.raw.close());
  const encrypted = await encryptIntegration({ botToken: "synthetic-bot-token", guildId }, sessionSecret);
  db.raw.prepare("INSERT INTO encrypted_integrations (id, installation_id, provider, ciphertext, iv, verified_at, updated_at) VALUES ('discord-1', 'primary', 'discord', ?, ?, '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')").run(encrypted.ciphertext, encrypted.iv);
  db.raw.exec(`UPDATE installations SET discord_enabled = 1;
    INSERT INTO members(id,installation_id,external_id,first_name,last_name,email,discord_user_id,active,created_at) VALUES
      ('test-a','primary','TEST-A','Test Student','A','test-student-a@example.test','${users.a}',1,'2026-01-01'),
      ('test-b','primary','TEST-B','Test Student','B','test-student-b@example.test','${users.b}',1,'2026-01-01');
    INSERT INTO member_labels(id,installation_id,name,created_at) VALUES ('label-a','primary','Test Label A','2026-01-01T00:00:00.000Z'),('label-b','primary','Test Label B','2026-01-01T00:00:00.000Z');
    INSERT INTO discord_label_role_mappings(installation_id,label_id,guild_id,role_id,role_name,role_color,created_at) VALUES
      ('primary','label-a','${guildId}','${roleA}','Test Role A',0,'2026-01-01T00:00:00.000Z'),('primary','label-b','${guildId}','${roleB}','Test Role B',0,'2026-01-01T00:00:00.000Z');
    INSERT INTO member_label_changes(id,installation_id,member_id,label_id,action,effective_date,created_by,created_at) VALUES ('add-a','primary','test-a','label-a','add','2026-02-01','admin','2026-02-01T00:00:00.000Z');`);
  const roles = [{ id: guildId, name: "@everyone", position: 0, permissions: "0" }, { id: botRoleId, name: "Test Bot", position: 10, permissions: String(1 << 28) }, { id: roleA, name: "Test Role A", position: 2, permissions: "0" }, { id: roleB, name: "Test Role B", position: 1, permissions: "0" }];
  const guildMembers = [{ user: { id: users.a, username: "test-student-a" }, roles: [] }, { user: { id: users.b, username: "test-student-b" }, roles: [roleA] }, { user: { id: users.stranger, username: "test-stranger" }, roles: [roleB] }];
  /** Every Discord request as "METHOD path". */
  const discord: string[] = [];
  const originalFetch = globalThis.fetch; context.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input); const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (!url.startsWith("https://discord.com/api/v10/")) throw new Error(`Unexpected request: ${url}`);
    discord.push(`${method} ${url.slice("https://discord.com/api/v10".length)}`);
    if (url.endsWith("/roles")) return Response.json(roles);
    if (url.endsWith("/users/@me")) return Response.json({ id: botId });
    if (url.endsWith(`/members/${botId}`)) return Response.json({ user: { id: botId }, roles: [botRoleId] });
    if (url.includes("/members?limit=1000")) return Response.json(new URL(url).searchParams.get("after") === "0" ? guildMembers : []);
    if (/\/members\/\d+\/roles\/\d+$/.test(url)) return new Response(null, { status: 204 });
    throw new Error(`Unexpected Discord request: ${url}`);
  }) as typeof fetch;
  // A Durable Object scheduler that records the jobs each request pokes.
  const pokes: string[][] = []; const pending: Promise<unknown>[] = [];
  const scheduler = { fetch: async (request: Request) => { if (new URL(request.url).pathname === "/poke") pokes.push((await request.json() as { jobs: string[] }).jobs); return Response.json({ alarm: 1 }); } };
  const env = { DB: db, SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", PLATFORM_SCHEDULER: { idFromName: (name: string) => name, get: () => scheduler } };
  const workerContext = { waitUntil: (promise: Promise<unknown>) => { pending.push(promise); }, passThroughOnException() {} };
  // The first request in an isolate reconciles installed modules; serve it before any measured request.
  await worker.fetch(new Request("https://api.example.test/health"), env as never, workerContext as never);
  await Promise.all(pending.splice(0));
  const cookies = { admin: `lancerlogin_session=${await createSessionCodec(sessionSecret).issue({ userId: "admin", role: "admin" })}`, operator: `lancerlogin_session=${await createSessionCodec(sessionSecret).issue({ userId: "operator", role: "operator" })}` };
  /** One POST and everything it started; returns its status and body, the jobs it poked and the Discord requests it made. */
  const call = async (path: string, body: unknown, as: keyof typeof cookies = "admin") => {
    await Promise.all(pending.splice(0)); pokes.length = 0; discord.length = 0;
    const result = await worker.fetch(new Request(`https://api.example.test${path}`, { method: "POST", headers: { cookie: cookies[as], origin: env.ALLOWED_ORIGIN, "content-type": "application/json" }, body: JSON.stringify(body) }), env as never, workerContext as never);
    const text = await result.text(); await Promise.all(pending.splice(0));
    return { status: result.status, body: JSON.parse(text) as Record<string, any>, poked: pokes.flat(), discord: [...discord] };
  };
  return { db, call };
}

/** Every row of every table, by table, so a test can name exactly what a request changed. */
function tables(db: BackupDatabase) {
  const names = db.rows<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((row) => row.name);
  return Object.fromEntries(names.map((name) => [name, JSON.stringify(db.rows(`SELECT * FROM "${name}"`))]));
}
function changedTables(before: Record<string, string>, after: Record<string, string>) {
  return Object.keys(after).filter((name) => before[name] !== after[name]);
}
const writes = (requests: string[]) => requests.filter((request) => !request.startsWith("GET "));

test("an Admin previews one label's role sync; it only reads Discord, stores its preview and wakes no job", async (context) => {
  const { db, call } = await fixture(context);
  const before = tables(db);
  const preview = await call(`${base}/preview`, { labelId: "label-a" });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.labelId, "label-a"); assert.equal(preview.body.roleName, "Test Role A");
  assert.deepEqual(preview.body.additions.map((row: { discordUserId: string }) => row.discordUserId), [users.a]);
  assert.deepEqual(preview.body.removals.map((row: { discordUserId: string }) => row.discordUserId), [users.b]);
  assert.ok(preview.discord.length > 0); assert.deepEqual(writes(preview.discord), [], "a preview only reads Discord");
  assert.deepEqual(changedTables(before, tables(db)), ["discord_label_role_previews"], "only the preview record is stored");
  assert.equal(db.count("SELECT COUNT(*) AS n FROM discord_label_role_previews WHERE id = ? AND label_id = 'label-a' AND actor_user_id = 'admin'", preview.body.previewId), 1);
  assert.deepEqual(preview.poked, [], "a preview wakes no job");

  // The same route family's write does wake the label role job, so the stand-in scheduler would have seen a poke.
  const applied = await call(`${base}/apply`, { previewId: preview.body.previewId });
  assert.equal(applied.status, 202, JSON.stringify(applied.body));
  assert.deepEqual(applied.poked, ["attendance.discord-label-roles"]);
});

test("an Admin previews every linked label at once; it only reads Discord, stores its previews and wakes no job", async (context) => {
  const { db, call } = await fixture(context);
  const before = tables(db);
  const all = await call(`${base}/preview-all`, {});
  assert.equal(all.status, 200, JSON.stringify(all.body));
  assert.deepEqual(all.body.previews.map((row: { labelId: string }) => row.labelId), ["label-a", "label-b"]); assert.deepEqual(all.body.skipped, []);
  assert.ok(all.discord.length > 0); assert.deepEqual(writes(all.discord), [], "a preview only reads Discord");
  // The roles' colors are unchanged (0), so the color refresh that rides along writes nothing either.
  assert.deepEqual(changedTables(before, tables(db)), ["discord_label_role_previews"], "only the preview records are stored");
  assert.equal(db.count("SELECT COUNT(*) AS n FROM discord_label_role_previews"), 2);
  assert.deepEqual(all.poked, [], "a preview wakes no job");
});

test("an Admin reviews a label before two-way sync; it only reads Discord, stores its review and wakes no job", async (context) => {
  const { db, call } = await fixture(context);
  const before = tables(db);
  const review = await call(`${base}/two-way/preview`, { labelId: "label-a" });
  assert.equal(review.status, 200, JSON.stringify(review.body));
  assert.deepEqual(review.body.mismatches.map((row: { memberId: string; hasLabel: boolean; hasRole: boolean }) => [row.memberId, row.hasLabel, row.hasRole]), [["TEST-A", true, false], ["TEST-B", false, true]]);
  assert.ok(review.discord.length > 0); assert.deepEqual(writes(review.discord), [], "a review only reads Discord");
  assert.deepEqual(changedTables(before, tables(db)), ["discord_label_two_way_previews"], "only the review record is stored");
  assert.equal(db.count("SELECT sync_direction = 'to_discord' AS n FROM discord_label_role_mappings WHERE label_id = 'label-a'"), 1, "two-way sync is not turned on");
  assert.deepEqual(review.poked, [], "a review wakes no job");
});

test("a non-Admin is refused every preview before Discord is asked or anything is stored", async (context) => {
  const { db, call } = await fixture(context);
  const before = tables(db);
  for (const [path, body] of [[`${base}/preview`, { labelId: "label-a" }], [`${base}/preview-all`, {}], [`${base}/two-way/preview`, { labelId: "label-a" }]] as const) {
    const refused = await call(path, body, "operator");
    assert.equal(refused.status, 403, `${path}: ${JSON.stringify(refused.body)}`);
    assert.deepEqual(refused.discord, [], `${path} asks Discord nothing`);
    assert.deepEqual(refused.poked, [], `${path} wakes no job`);
  }
  assert.deepEqual(changedTables(before, tables(db)), [], "nothing is stored");
});
