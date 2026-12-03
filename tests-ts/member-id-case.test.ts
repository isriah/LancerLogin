// Member IDs ignore case on the Worker: roster imports, attendance recorded by member ID, Discord /pair and the Roster
// warning for IDs that differ only by case. All data here is synthetic.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import worker, { type Env } from "../apps/api/src/index.ts";
import { encryptIntegration } from "../apps/api/src/integration-crypto.ts";
import { BackupDatabase, backupClient, sessionSecret } from "./fixtures/backup-database.ts";

const guildId = "123456789012345678";
const member = (memberId: string, last: string) => ({ memberId, firstName: "Test Student", lastName: last });

async function fixture(context: TestContext) {
  context.mock.timers.enable({ apis: ["Date"], now: new Date("2026-09-30T12:00:00Z") });
  context.mock.method(globalThis, "fetch", () => { throw new Error("No live provider access is permitted in this fixture"); });
  const db = new BackupDatabase(); context.after(() => db.raw.close()); const client = backupClient(worker, db);
  db.raw.exec("UPDATE organization_settings SET time_zone = 'UTC'; INSERT INTO meetings(id,installation_id,title,starts_at,ends_at,created_by,created_at) VALUES ('test-meeting','primary','Test Meeting','2026-09-30T11:00:00.000Z','2026-09-30T13:00:00.000Z','admin','2026-01-01')");
  const rows = () => db.rows<{ memberId: string; lastName: string; active: number }>("SELECT external_id AS memberId, last_name AS lastName, active FROM members WHERE external_id <> '001' ORDER BY external_id");
  return { db, client, rows };
}

test("a roster import updates the member whose ID matches only in case, keeping its saved ID", async (context) => {
  const { client, rows } = await fixture(context);
  assert.equal((await client.call("/admin/members", { members: [member("AB123", "A"), member("cd456", "C")] })).status, 201);
  const imported = await client.call("/admin/members", { members: [member("ab123", "A renamed"), member("CD456", "C renamed")], mode: "replace" });
  assert.equal(imported.status, 201, await imported.clone().text());
  assert.deepEqual(rows(), [{ memberId: "AB123", lastName: "A renamed", active: 1 }, { memberId: "cd456", lastName: "C renamed", active: 1 }], "no new member, and replace mode keeps both active");
  const twice = await client.call("/admin/members", { members: [member("EF1", "E"), member("ef1", "F")] });
  assert.equal(twice.status, 400);
  assert.match(JSON.stringify(await twice.json()), /duplicates memberId ef1 \(member IDs ignore case\)/);
});

test("IDs saved before IDs ignored case: exact matches still work, Roster lists them, and a case-only import is refused", async (context) => {
  const { db, client } = await fixture(context);
  db.raw.exec(`INSERT INTO members(id,installation_id,external_id,first_name,last_name,created_at) VALUES ('twin-a','primary','gh7','Test Student','G','2026-01-01'), ('twin-b','primary','GH7','Test Student','H','2026-01-01')`);
  const roster = await (await client.call("/admin/members")).json() as { memberIdCaseConflicts: string[][] };
  assert.deepEqual(roster.memberIdCaseConflicts, [["GH7", "gh7"]]);
  assert.equal((await client.call("/admin/members", { members: [member("gh7", "G again")] })).status, 201, "an exact match updates that member");
  const refused = await client.call("/admin/members", { members: [member("Gh7", "Who")] });
  assert.equal(refused.status, 400);
  assert.match(JSON.stringify(await refused.json()), /matches GH7 and gh7, which differ only by case/);
});

test("attendance recorded by member ID ignores case, and never guesses between IDs that differ only by case", async (context) => {
  const { db, client } = await fixture(context);
  db.raw.exec(`INSERT INTO members(id,installation_id,external_id,first_name,last_name,created_at) VALUES ('m-a','primary','AB123','Test Student','A','2026-01-01'), ('twin-a','primary','gh7','Test Student','G','2026-01-01'), ('twin-b','primary','GH7','Test Student','H','2026-01-01')`);
  let events = 0;
  const record = (memberId: string) => client.call("/attendance", { eventId: `test-event-${events += 1}`, memberId, meetingId: "test-meeting", occurredAt: "2026-09-30T11:30:00.000Z" });
  const typed = await record("ab123"); assert.equal(typed.status, 202, await typed.clone().text());
  assert.equal((await typed.json() as { member: { externalId: string } }).member.externalId, "AB123");
  assert.equal((await record("GH7")).status, 202, "the exact match of a twin");
  assert.equal((await record("Gh7")).status, 404, "a case-only match between twins finds neither");
  assert.deepEqual(db.rows("SELECT member_id AS member FROM attendance_events ORDER BY kiosk_event_id").map((row) => row.member), ["m-a", "twin-b"]);
});

test("Discord /pair ignores case in the member ID", async (context) => {
  const { db } = await fixture(context);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const encrypted = await encryptIntegration({ botToken: "synthetic-bot-token", guildId, channelId: "223456789012345678", publicKey: publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex") }, sessionSecret);
  db.raw.prepare("INSERT INTO encrypted_integrations (id, installation_id, provider, ciphertext, iv, verified_at, updated_at) VALUES ('discord-1', 'primary', 'discord', ?, ?, '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')").run(encrypted.ciphertext, encrypted.iv);
  db.raw.exec(`UPDATE installations SET discord_enabled = 1; INSERT INTO members(id,installation_id,external_id,first_name,last_name,created_at) VALUES ('m-a','primary','AB123','Test Student','A','2026-01-01')`);
  const env = { APP_MODE: "configured", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: db } as unknown as Env;
  const body = JSON.stringify({ id: "900000000000000001", type: 2, guild_id: guildId, data: { name: "pair", options: [{ name: "member-id", value: "ab123" }] }, member: { user: { id: "323456789012345678" } } });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const result = await worker.fetch(new Request("https://api.example.test/discord/interactions", { method: "POST", headers: { "content-type": "application/json", "x-signature-ed25519": sign(null, Buffer.from(timestamp + body), privateKey).toString("hex"), "x-signature-timestamp": timestamp }, body }), env);
  assert.equal(result.status, 200, await result.clone().text());
  assert.equal(db.rows("SELECT discord_user_id AS discord FROM members WHERE id = 'm-a'")[0].discord, "323456789012345678");
});

test("deactivating the extra record of a pair settles it: Roster stops flagging it and a case-only ID finds the active one", async (context) => {
  const { db, client, rows } = await fixture(context);
  db.raw.exec(`INSERT INTO members(id,installation_id,external_id,first_name,last_name,active,created_at) VALUES ('twin-a','primary','abc','Test Student','A',1,'2026-01-01'), ('twin-b','primary','ABC','Test Student','B',0,'2026-01-01')`);
  assert.deepEqual((await (await client.call("/admin/members")).json() as { memberIdCaseConflicts: string[][] }).memberIdCaseConflicts, []);
  const imported = await client.call("/admin/members", { members: [member("Abc", "A again")] });
  assert.equal(imported.status, 201, await imported.clone().text());
  assert.deepEqual(rows(), [{ memberId: "ABC", lastName: "B", active: 0 }, { memberId: "abc", lastName: "A again", active: 1 }]);
  let events = 0;
  const record = (memberId: string) => client.call("/attendance", { eventId: `twin-event-${events += 1}`, memberId, meetingId: "test-meeting", occurredAt: "2026-09-30T11:30:00.000Z" });
  assert.equal((await record("Abc")).status, 202);
  assert.deepEqual(db.rows("SELECT member_id AS member FROM attendance_events").map((row) => row.member), ["twin-a"]);
});
