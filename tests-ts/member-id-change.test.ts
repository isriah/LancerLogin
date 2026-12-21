// Changing a member's ID (ledger N34): the Admin edit, the former IDs the Worker keeps accepting, a roster file that
// still lists the old ID, taking over an ID that used to be someone else's, and what a deletion leaves. Synthetic data.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import worker from "../apps/api/src/index.ts";
import { BackupDatabase, backupClient } from "./fixtures/backup-database.ts";

async function fixture(context: TestContext) {
  context.mock.timers.enable({ apis: ["Date"], now: new Date("2026-09-30T12:00:00Z") });
  context.mock.method(globalThis, "fetch", () => { throw new Error("No live provider access is permitted in this fixture"); });
  const db = new BackupDatabase(); context.after(() => db.raw.close()); const client = backupClient(worker, db);
  db.raw.exec(`UPDATE organization_settings SET time_zone = 'UTC';
    INSERT INTO meetings(id,installation_id,title,starts_at,ends_at,created_by,created_at) VALUES ('test-meeting','primary','Test Meeting','2026-09-30T11:00:00.000Z','2026-09-30T13:00:00.000Z','admin','2026-01-01');
    INSERT INTO members(id,installation_id,external_id,first_name,last_name,created_at) VALUES ('m-a','primary','1001','Test Student','A','2026-01-01'), ('m-b','primary','1002','Test Student','B','2026-01-01')`);
  const ids = () => Object.fromEntries(db.rows<{ id: string; memberId: string }>("SELECT id, external_id AS memberId FROM members WHERE id IN ('m-a','m-b','m-c') ORDER BY id").map((row) => [row.id, row.memberId]));
  const former = () => db.rows<{ formerId: string; member: string }>("SELECT external_id AS formerId, member_id AS member FROM member_former_ids ORDER BY external_id");
  const change = (id: string, body: Record<string, unknown>) => client.call(`/admin/members/${id}`, body, "PATCH");
  let events = 0;
  const scan = (memberId: string) => client.call("/attendance", { eventId: `test-event-${events += 1}`, memberId, meetingId: "test-meeting", occurredAt: `2026-09-30T11:3${events}:00.000Z` });
  return { db, client, ids, former, change, scan };
}

test("an Admin changes a member's ID: the record keeps its history, the old ID is remembered, and the change is audited", async (context) => {
  const { db, ids, former, change, scan } = await fixture(context);
  assert.equal((await scan("1001")).status, 202);
  const changed = await change("m-a", { memberId: " 2001 " });
  assert.equal(changed.status, 200, await changed.clone().text());
  assert.equal((await changed.json() as { member: { memberId: string } }).member.memberId, "2001");
  assert.deepEqual(ids(), { "m-a": "2001", "m-b": "1002" });
  assert.deepEqual(former(), [{ formerId: "1001", member: "m-a" }]);
  assert.equal(db.rows("SELECT 1 FROM attendance_events WHERE member_id = 'm-a'").length, 1, "attendance stays with the member");
  const audit = db.rows<{ metadata: string }>("SELECT metadata_json AS metadata FROM audit_log WHERE action = 'roster.member_id_changed'");
  assert.deepEqual(audit.map((row) => JSON.parse(row.metadata)), [{ from: "1001", to: "2001" }]);
  // Saving the same ID again, or other details alone, changes nothing about IDs.
  assert.equal((await change("m-a", { memberId: "2001", firstName: "Renamed" })).status, 200);
  assert.deepEqual(former(), [{ formerId: "1001", member: "m-a" }]);
  assert.equal(audit.length, db.rows("SELECT 1 FROM audit_log WHERE action = 'roster.member_id_changed'").length);
});

test("the new ID must be valid and unique ignoring case; only Admins may change it", async (context) => {
  const { db, client, ids, former, change } = await fixture(context);
  for (const memberId of ["", "   ", "x".repeat(81), "a\u0000b", 7]) assert.equal((await change("m-a", { memberId })).status, 400, JSON.stringify(memberId));
  const taken = await change("m-a", { memberId: "1002" });
  assert.equal(taken.status, 409);
  assert.deepEqual(await taken.json(), { error: "1002 is already Test Student B's member ID. Member IDs ignore case.", code: "member_id_in_use" });
  await client.call("/admin/members", { members: [{ memberId: "AB7", firstName: "Test Student", lastName: "C" }] });
  assert.equal((await change("m-a", { memberId: "ab7" })).status, 409, "a match in case only is the same ID");
  assert.deepEqual(ids()["m-a"], "1001"); assert.deepEqual(former(), []);
  db.raw.exec("UPDATE users SET role = 'operator' WHERE id = 'admin'");
  const operator = await change("m-a", { memberId: "9001" });
  assert.equal(operator.status, 403, "an Operator is refused");
  assert.deepEqual(ids()["m-a"], "1001");
});

test("two Admins saving IDs that differ only by case at the same moment: the later write gets 409 (N34 e)", async (context) => {
  const { db, client, ids, former, change } = await fixture(context);
  assert.equal((await client.call("/admin/members")).status, 200, "the isolate's start-up batches run before the race is set up");
  // The other Admin's save of "xy9" for Test Student B lands after this request's check and before its write.
  const batch = db.batch.bind(db); let raced = false;
  context.mock.method(db, "batch", async (statements: Parameters<typeof batch>[0]) => {
    if (!raced) { raced = true; db.raw.exec("UPDATE members SET external_id = 'xy9' WHERE id = 'm-b'"); }
    return batch(statements);
  });
  const refused = await change("m-a", { memberId: "XY9" });
  assert.equal(refused.status, 409, await refused.clone().text());
  assert.equal((await refused.json() as { code: string }).code, "member_id_in_use");
  assert.deepEqual(ids(), { "m-a": "1001", "m-b": "xy9" }, "only one member holds the ID");
  assert.deepEqual(former(), [], "the refused change remembers nothing");
  assert.ok(raced);
});

test("a change of capitals alone renames the ID and remembers nothing", async (context) => {
  const { client, former, change, ids } = await fixture(context);
  await client.call("/admin/members", { members: [{ memberId: "ab7", firstName: "Test Student", lastName: "C" }] });
  const id = (await (await client.call("/admin/members")).json() as { members: { id: string; memberId: string }[] }).members.find((row) => row.memberId === "ab7")!.id;
  assert.equal((await change(id, { memberId: "AB7" })).status, 200);
  assert.deepEqual(former(), []); assert.equal(ids()["m-a"], "1001");
});

test("a former ID still reaches the member: a scan, the member page, and a roster file written before the change", async (context) => {
  const { db, client, ids, change, scan } = await fixture(context);
  assert.equal((await change("m-a", { memberId: "2001" })).status, 200);
  const old = await scan("1001"); assert.equal(old.status, 202, await old.clone().text());
  assert.equal((await old.json() as { member: { id: string; externalId: string } }).member.externalId, "2001");
  const page = await client.call("/admin/members/1001/history"); assert.equal(page.status, 200);
  assert.equal((await page.json() as { member: { memberId: string } }).member.memberId, "2001");
  // The file updates that member instead of adding a second one, in merge and in replace mode.
  const imported = await client.call("/admin/members", { members: [{ memberId: "1001", firstName: "Test Student", lastName: "A renamed" }, { memberId: "1002", firstName: "Test Student", lastName: "B" }], mode: "replace", formerIds: "match" });
  assert.equal(imported.status, 201, await imported.clone().text());
  assert.deepEqual(db.rows("SELECT id, external_id AS memberId, last_name AS lastName, active FROM members WHERE id IN ('m-a','m-b') ORDER BY id"), [{ id: "m-a", memberId: "2001", lastName: "A renamed", active: 1 }, { id: "m-b", memberId: "1002", lastName: "B", active: 1 }]);
  assert.equal(db.rows("SELECT 1 FROM members WHERE external_id = '1001'").length, 0);
  // Naming the member twice, by the old ID and the new one, is refused.
  const twice = await client.call("/admin/members", { members: [{ memberId: "1001", firstName: "Test Student", lastName: "A" }, { memberId: "2001", firstName: "Test Student", lastName: "A" }], formerIds: "match" });
  assert.equal(twice.status, 400);
  assert.match(JSON.stringify(await twice.json()), /same member as an earlier row/);
  assert.deepEqual(ids(), { "m-a": "2001", "m-b": "1002" });
});

test("the current holder of an ID always wins over a former one, and changing back forgets the former ID", async (context) => {
  const { former, change, scan, ids } = await fixture(context);
  await change("m-a", { memberId: "2001" });
  assert.equal((await change("m-a", { memberId: "1001" })).status, 200, "back to the old ID");
  assert.deepEqual(former(), [{ formerId: "2001", member: "m-a" }]);
  assert.deepEqual(ids(), { "m-a": "1001", "m-b": "1002" });
  const exact = await scan("1002");
  assert.equal((await exact.json() as { member: { id: string } }).member.id, "m-b");
});

test("an ID that used to be another member's is refused until the Admin takes it over", async (context) => {
  const { db, former, change, scan, ids } = await fixture(context);
  await change("m-a", { memberId: "2001" });
  const refused = await change("m-b", { memberId: "1001" });
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { error: "1001 used to be Test Student A's member ID. Scans and roster files that still use it count for them.", code: "member_id_was_anothers", formerHolder: "Test Student A" });
  assert.deepEqual(ids(), { "m-a": "2001", "m-b": "1002" });
  assert.equal((await change("m-b", { memberId: "1001", takeFormerId: true })).status, 200);
  assert.deepEqual(ids(), { "m-a": "2001", "m-b": "1001" });
  assert.deepEqual(former(), [{ formerId: "1002", member: "m-b" }], "1001 is no longer A's former ID");
  const scanned = await scan("1001");
  assert.equal((await scanned.json() as { member: { id: string } }).member.id, "m-b", "a scan with 1001 now counts for its new holder");
  const audit = db.rows<{ metadata: string }>("SELECT metadata_json AS metadata FROM audit_log WHERE action = 'roster.member_id_changed' ORDER BY created_at, id").map((row) => JSON.parse(row.metadata));
  assert.ok(audit.some((entry) => entry.tookFormerIdOf === "Test Student A"));
});

test("deleting a member forgets their former IDs, so the IDs can be used again", async (context) => {
  const { client, former, change } = await fixture(context);
  await change("m-b", { memberId: "3002" });
  const removed = await client.call("/admin/members/m-b", { confirmation: "DELETE MEMBER 3002" }, "DELETE");
  assert.equal(removed.status, 200, await removed.clone().text());
  assert.deepEqual(former(), []);
  assert.equal((await change("m-a", { memberId: "1002" })).status, 200);
});

test("adding a member with another member's former ID asks first, and never overwrites the member who had it", async (context) => {
  const { db, client, former, change, scan } = await fixture(context);
  await change("m-a", { memberId: "2001" });
  const added = { members: [{ memberId: "1001", firstName: "Test Student", lastName: "New" }] };
  const refused = await client.call("/admin/members", added);
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { error: "1001 used to be Test Student A's member ID. Scans and roster files that still use it count for them.", code: "member_id_was_anothers", formerHolder: "Test Student A" });
  assert.deepEqual(db.rows("SELECT external_id AS memberId, last_name AS lastName FROM members WHERE id = 'm-a'"), [{ memberId: "2001", lastName: "A" }]);
  assert.equal((await client.call("/admin/members", { ...added, formerIds: "bogus" })).status, 400);
  const taken = await client.call("/admin/members", { ...added, formerIds: "take" });
  assert.equal(taken.status, 201, await taken.clone().text());
  assert.deepEqual(db.rows("SELECT external_id AS memberId, last_name AS lastName FROM members WHERE external_id IN ('1001','2001') ORDER BY external_id"), [{ memberId: "1001", lastName: "New" }, { memberId: "2001", lastName: "A" }]);
  assert.deepEqual(former(), [], "the ID is no longer A's former ID");
  const scanned = await scan("1001");
  assert.notEqual((await scanned.json() as { member: { id: string } }).member.id, "m-a");
  // Roster lists each member's former IDs for the import preview.
  await change("m-b", { memberId: "3002" });
  const roster = await (await client.call("/admin/members")).json() as { members: { id: string; formerIds: string[] }[] };
  assert.deepEqual(roster.members.filter((row) => row.formerIds.length).map((row) => [row.id, row.formerIds]), [["m-b", ["1002"]]]);
});

test("the attendance start date can be saved through a former ID", async (context) => {
  const { db, client, change } = await fixture(context);
  await change("m-a", { memberId: "2001" });
  const saved = await client.call("/admin/attendance/members/1001", { attendanceRequiredFrom: "2026-02-01", expected: null }, "PATCH");
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.deepEqual(db.rows("SELECT attendance_required_from AS start FROM members WHERE id = 'm-a'"), [{ start: "2026-02-01" }]);
});

const names = (db: BackupDatabase) => db.rows<{ id: string; memberId: string; lastName: string; active: number }>("SELECT id, external_id AS memberId, last_name AS lastName, active FROM members WHERE id IN ('m-a','m-b') ORDER BY id");
const restoreRoster = (client: ReturnType<typeof backupClient>, backup: unknown) => client.call("/admin/data/restore", { scope: "roster", confirmation: "RESTORE ROSTER", backup });

for (const [label, changes] of [
  ["a simple change", [["m-a", "2001"]]],
  ["a swap", [["m-a", "tmp"], ["m-b", "1001", true], ["m-a", "1002", true]]],
  ["a chain", [["m-a", "2001"], ["m-b", "1001", true]]],
] as [string, [string, string, boolean?][]][]) {
  test(`a roster restore puts each member's ID back on their own record after ${label}`, async (context) => {
    const { db, client, former, change } = await fixture(context);
    const backup = await client.backup("roster");
    for (const [id, memberId, take] of changes) assert.equal((await change(id, { memberId, ...(take ? { takeFormerId: true } : {}) })).status, 200, JSON.stringify(changes));
    const restored = await restoreRoster(client, backup);
    assert.equal(restored.status, 200, await restored.clone().text());
    assert.deepEqual(names(db), [{ id: "m-a", memberId: "1001", lastName: "A", active: 1 }, { id: "m-b", memberId: "1002", lastName: "B", active: 1 }], JSON.stringify(changes));
    assert.deepEqual(former(), [], "a restore clears former IDs");
    assert.equal(db.rows("SELECT 1 FROM members WHERE external_id LIKE '%restore:%'").length, 0, "no parked ID is left");
  });
}

test("a roster restore is refused before it writes when a member it does not move holds an ID the backup gives back", async (context) => {
  const { db, client, former, change } = await fixture(context);
  const backup = await client.backup("roster");
  await change("m-a", { memberId: "2001" });
  assert.equal((await client.call("/admin/members", { members: [{ memberId: "1001", firstName: "Test Student", lastName: "New" }], formerIds: "take" })).status, 201);
  const refused = await restoreRoster(client, backup);
  assert.equal(refused.status, 409);
  assert.match(JSON.stringify(await refused.json()), /The backup gives member ID 1001 to Test Student A, whose ID was changed after the backup\. Test Student New has that ID now\./);
  assert.deepEqual(names(db), [{ id: "m-a", memberId: "2001", lastName: "A", active: 1 }, { id: "m-b", memberId: "1002", lastName: "B", active: 1 }], "nothing was written");
  assert.deepEqual(db.rows("SELECT last_name AS lastName, active FROM members WHERE external_id = '1001'"), [{ lastName: "New", active: 1 }]);
  assert.deepEqual(former(), []);
});

test("Delete roster data forgets former IDs", async (context) => {
  const { db, client, former, change } = await fixture(context);
  await change("m-a", { memberId: "2001" });
  assert.equal(former().length, 1);
  const routes = await client.call("/admin/data", { scope: "roster", confirmation: "DELETE ROSTER" }, "DELETE");
  assert.equal(routes.status, 200, await routes.clone().text());
  assert.equal(db.rows("SELECT 1 FROM members").length, 0);
  assert.deepEqual(former(), []);
});

// Migration 0120: the fingerprint triggers that revoke a member's stored templates fire when the member is deactivated,
// no longer when their ID changes. Migration 0122 dropped the relay table, and with it fingerprint_member_revoked.
test("the fingerprint revocation triggers fire on deactivation only, not on an ID change", async (context) => {
  const { db, change } = await fixture(context);
  const triggers = db.rows<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name IN ('fingerprint_member_revoked','fingerprint_vault_member_revoked','fingerprint_review_member_revoked') ORDER BY name");
  assert.deepEqual(triggers.map((row) => row.name), ["fingerprint_review_member_revoked", "fingerprint_vault_member_revoked"]);
  for (const { name, sql } of triggers) { assert.match(sql, /AFTER UPDATE OF active ON members\s+WHEN NEW\.active=0\s/, name); assert.doesNotMatch(sql, /external_id/, name); }
  // Their bodies are what migrations 0057 and 0059 gave them.
  assert.deepEqual(triggers.map((row) => /BEGIN (.+?) END/s.exec(row.sql)?.[1]), [
    "UPDATE kiosk_fingerprint_review_slots SET status='changed',grant_id=NULL WHERE roster_id=OLD.id;",
    "DELETE FROM kiosk_fingerprint_vault_templates WHERE member_id=OLD.id;",
  ]);
  assert.equal((await change("m-a", { memberId: "2001" })).status, 200, "an ID change runs with the new triggers in place");
  assert.equal((await change("m-a", { active: false })).status, 200);
});
