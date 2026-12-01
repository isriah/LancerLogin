// quick-check: covers apps/api/migrations/**
// Deleting a meeting's attendance data on request: Admin only, typed confirmation, counts in the audit log, no names,
// another meeting's data untouched, and no Undo afterwards. Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import worker, { type Env } from "../apps/api/src/index.ts";
import { createSessionCodec } from "../apps/api/src/runtime-security.ts";
import { deletedWithData, meetingDataDeletionStatements, purgedNoticeCleanup } from "../apps/api/src/meeting-data-deletion.ts";
import { seriesDataDeletionCap } from "../apps/api/src/worker/meetings.ts";
import { TestD1Database } from "./fixtures/d1-database.ts";

const tables = ["attendance_events", "attendance_corrections", "discord_attendance_contests", "discord_attendance_notifications"] as const;

class Database extends TestD1Database {
  constructor() {
    super({ seed: `INSERT INTO installations(id,created_at,auth_mode) VALUES('primary','2026-10-18','local');
      INSERT INTO organization_settings(installation_id,time_zone) VALUES('primary','UTC');
      INSERT INTO users(id,installation_id,local_username,role,created_at) VALUES('admin','primary','admin','admin','2026-10-18'),('operator','primary','operator','operator','2026-10-18');
      INSERT INTO platform_module_administration VALUES('primary',0,1); INSERT INTO platform_module_administration_epochs VALUES('primary',0);
      INSERT INTO platform_module_epochs VALUES('primary','attendance',1);
      INSERT INTO platform_modules(installation_id,module_id,contract_version,generation,phase,setup_version,setup_complete,deletion_cursor) VALUES('primary','attendance',1,1,'enabled',2,1,0);
      INSERT INTO platform_module_assignment_epochs VALUES('primary','operator',0); INSERT INTO platform_module_assignment_revisions VALUES('primary','operator',0);
      INSERT INTO platform_module_assignments VALUES('primary','operator','attendance','["attendance.manage"]');
      INSERT INTO members(id,installation_id,external_id,first_name,last_name,active,created_at) VALUES('member-a','primary','T-A','Test Student','A',1,'2026-10-18'),('member-b','primary','T-B','Test Student','B',1,'2026-10-18');` });
    // Two meetings of one series a week apart, and one unrelated meeting whose data must survive everything.
    for (const [id, day, series] of [["meeting-1", "20", "series-1"], ["meeting-2", "27", "series-1"], ["other", "22", null]] as const) {
      this.sqlite.prepare("INSERT INTO meetings(id,installation_id,title,starts_at,ends_at,required,created_by,created_at,series_id) VALUES(?,'primary',?,?,?,1,'admin','2026-10-18',?)").run(id, id, `2026-10-${day}T15:00:00.000Z`, `2026-10-${day}T17:00:00.000Z`, series);
      this.sqlite.exec(`INSERT INTO attendance_events(id,installation_id,member_id,meeting_id,occurred_at,source,action) VALUES('scan-${id}','primary','member-a','${id}','2026-10-${day}T15:05:00.000Z','kiosk','check_in');
        INSERT INTO attendance_corrections(id,installation_id,member_id,meeting_id,disposition,reason,created_by,created_at) VALUES('fix-${id}','primary','member-b','${id}','excused','Synthetic','admin','2026-10-28');
        INSERT INTO discord_attendance_contests(installation_id,meeting_id,member_id,message_id,status,created_at) VALUES('primary','${id}','member-a','synthetic-1','open','2026-10-28'),('primary','${id}','member-b','synthetic-2','approved','2026-10-28');
        INSERT INTO integration_deliveries(id,installation_id,provider,delivery_key,status,created_at,updated_at) VALUES('mail-${id}','primary','resend','missed:${id}:member-a','delivered','2026-10-28','2026-10-28');
        INSERT INTO discord_attendance_notifications(installation_id,meeting_id,status,message_id,attempts,processed_at,updated_at,channel_id,delivery_id) VALUES('primary','${id}','delivered','800000000000000001',1,'2026-10-28','2026-10-28','223456789012345678','delivery-${id}');
        INSERT INTO discord_attendance_recipients(installation_id,meeting_id,member_id,discord_user_id,message_id,delivered_at,delivery_id) VALUES('primary','${id}','member-a','700000000000000001','800000000000000002','2026-10-28','delivery-${id}');`);
    }
  }
  count(table: string, meetingId: string) { return (this.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE meeting_id = ?`).get(meetingId) as { n: number }).n; }
  counts(meetingId: string) { return Object.fromEntries(tables.map((table) => [table, this.count(table, meetingId)])); }
  missedEmails() { return (this.sqlite.prepare("SELECT delivery_key AS key FROM integration_deliveries ORDER BY delivery_key").all() as { key: string }[]).map((row) => row.key); }
  notice(id: string) { return this.sqlite.prepare("SELECT expires_at AS expiresAt, deleted_at AS deletedAt FROM discord_attendance_notifications WHERE meeting_id = ?").get(id) as { expiresAt: string | null; deletedAt: string | null } | undefined; }
  recipients(id: string) { return this.count("discord_attendance_recipients", id); }
  meeting(id: string) { return this.sqlite.prepare("SELECT deleted_at AS deletedAt FROM meetings WHERE id = ?").get(id) as { deletedAt: string | null }; }
  audit(action: string) { return this.sqlite.prepare("SELECT target_id AS targetId, actor_user_id AS actor, metadata_json AS metadata FROM audit_log WHERE action = ? ORDER BY target_id").all(action) as { targetId: string; actor: string; metadata: string }[]; }
}
const full = { attendance_events: 1, attendance_corrections: 1, discord_attendance_contests: 2, discord_attendance_notifications: 1 };
// These installations have no Discord set up, so no job could remove a posted notice: its records go at once.
const empty = { attendance_events: 0, attendance_corrections: 0, discord_attendance_contests: 0, discord_attendance_notifications: 0 };
const secret = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
async function call(db: Database, path: string, method: string, body?: unknown, role: "admin" | "operator" = "admin") {
  const cookie = `lancerlogin_session=${await createSessionCodec(secret).issue({ userId: role, role })}`;
  const response = await worker.fetch(new Request(`https://api.example.test${path}`, { method, headers: { "content-type": "application/json", cookie }, body: body ? JSON.stringify(body) : undefined }), { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: secret, DB: db } as Env);
  return { status: response.status, body: await response.json() as Record<string, any> };
}

test("an Admin sees what deleting a meeting's data would remove, for one meeting or the rest of its series", async () => {
  const db = new Database();
  const one = await call(db, "/meetings/meeting-1/data", "GET");
  assert.deepEqual(one, { status: 200, body: { deleted: false, scans: 1, corrections: 1, contests: 2, openContests: 1, notices: 1 } });
  const series = await call(db, "/meetings/meeting-1/data?scope=future", "GET");
  assert.deepEqual(series.body, { deleted: false, scans: 2, corrections: 2, contests: 4, openContests: 2, notices: 2 });
  assert.equal((await call(db, "/meetings/meeting-1/data", "GET", undefined, "operator")).status, 403);
  assert.equal((await call(db, "/meetings/missing/data", "GET")).status, 404);
});

test("deleting a meeting without the option keeps its data and offers Undo, as before", async () => {
  const db = new Database();
  const deleted = await call(db, "/meetings/meeting-1", "DELETE", { scope: "occurrence" }, "operator");
  assert.equal(deleted.status, 200);
  assert.deepEqual(deleted.body.deletion.meetingIds, ["meeting-1"]);
  assert.deepEqual(db.counts("meeting-1"), full);
  assert.deepEqual(db.audit("meeting.data_deleted"), []);
});

test("deleting a meeting with its data needs an Admin and the typed confirmation, and changes nothing when refused", async () => {
  const db = new Database();
  const refusals = [
    await call(db, "/meetings/meeting-1", "DELETE", { scope: "occurrence", deleteData: true, confirmation: "DELETE" }, "operator"),
    await call(db, "/meetings/meeting-1", "DELETE", { scope: "occurrence", deleteData: true }),
    await call(db, "/meetings/meeting-1", "DELETE", { scope: "occurrence", deleteData: true, confirmation: "delete" }),
  ];
  assert.deepEqual(refusals.map((item) => item.status), [403, 400, 400]);
  assert.equal(db.meeting("meeting-1").deletedAt, null);
  assert.deepEqual(db.counts("meeting-1"), full);
});

test("deleting one meeting with its data removes that meeting's records only, records counts without names, and cannot be undone", async () => {
  const db = new Database();
  const deleted = await call(db, "/meetings/meeting-1", "DELETE", { scope: "occurrence", deleteData: true, confirmation: "DELETE" });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.equal(deleted.body.dataDeleted, true);
  assert.equal(deleted.body.deletion, undefined, "no Undo is offered");
  const deletedAt = db.meeting("meeting-1").deletedAt;
  assert.ok(deletedAt, "the meeting is deleted");
  assert.deepEqual(db.counts("meeting-1"), empty);
  assert.deepEqual(db.counts("meeting-2"), full);
  assert.deepEqual(db.counts("other"), full);
  // The record of who was emailed about missing it goes too; a meeting whose ID merely starts the same keeps its own.
  assert.deepEqual(db.missedEmails(), ["missed:meeting-2:member-a", "missed:other:member-a"]);
  const audit = db.audit("meeting.data_deleted");
  assert.deepEqual(audit.map((row) => [row.targetId, row.actor, JSON.parse(row.metadata)]), [["meeting-1", "admin", { scans: 1, corrections: 1, contests: 2, openContests: 1, notices: 1 }]]);
  assert.doesNotMatch(JSON.stringify(audit), /member-a|member-b|Test Student|T-A/);
  // The exact deletion a client could rebuild is refused, and the meeting stays deleted.
  const undo = await call(db, "/meetings/meeting-1/restore", "POST", { scope: "occurrence", deletion: { meetingIds: ["meeting-1"], deletedAt } });
  assert.equal(undo.status, 409);
  assert.equal(db.meeting("meeting-1").deletedAt, deletedAt);
});

test("deleting this and future meetings with their data covers exactly the deleted occurrences", async () => {
  const db = new Database();
  const deleted = await call(db, "/meetings/meeting-1", "DELETE", { scope: "future", deleteData: true, confirmation: "DELETE" });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.equal(deleted.body.deleted, 2); assert.equal(deleted.body.deletion, undefined);
  assert.deepEqual([db.counts("meeting-1"), db.counts("meeting-2"), db.counts("other")], [empty, empty, full]);
  assert.deepEqual(db.audit("meeting.data_deleted").map((row) => row.targetId), ["meeting-1", "meeting-2"]);
});

test("a meeting deleted earlier can have its data deleted later, and the Undo it was given stops working", async () => {
  const db = new Database();
  assert.equal((await call(db, "/meetings/meeting-1/delete-data", "POST", { confirmation: "DELETE" })).status, 409, "a live meeting is deleted from its own page");
  const deleted = await call(db, "/meetings/meeting-1", "DELETE", { scope: "occurrence" }, "operator");
  assert.deepEqual((await call(db, "/meetings/meeting-1/data", "GET")).body, { deleted: true, scans: 1, corrections: 1, contests: 2, openContests: 1, notices: 1 });
  assert.equal((await call(db, "/meetings/meeting-1/delete-data", "POST", { confirmation: "DELETE" }, "operator")).status, 403);
  assert.equal((await call(db, "/meetings/meeting-1/delete-data", "POST", {})).status, 400);
  assert.deepEqual(db.counts("meeting-1"), full);
  const purged = await call(db, "/meetings/meeting-1/delete-data", "POST", { confirmation: "DELETE" });
  assert.deepEqual(purged, { status: 200, body: { dataDeleted: true, removed: { scans: 1, corrections: 1, contests: 2, openContests: 1, notices: 1 } } });
  assert.deepEqual([db.counts("meeting-1"), db.counts("meeting-2"), db.counts("other")], [empty, full, full]);
  assert.equal((await call(db, "/meetings/meeting-1/restore", "POST", { scope: "occurrence", deletion: deleted.body.deletion }, "operator")).status, 409);
  assert.ok(db.meeting("meeting-1").deletedAt);
  // Asking again removes nothing more and still succeeds.
  assert.deepEqual((await call(db, "/meetings/meeting-1/delete-data", "POST", { confirmation: "DELETE" })).body.removed, { scans: 0, corrections: 0, contests: 0, openContests: 0, notices: 0 });
});

test("an undo that includes one meeting whose data was deleted restores none of them", async () => {
  const db = new Database();
  const deleted = await call(db, "/meetings/meeting-1", "DELETE", { scope: "future" }, "operator");
  assert.equal((await call(db, "/meetings/meeting-2/delete-data", "POST", { confirmation: "DELETE" })).status, 200);
  assert.equal((await call(db, "/meetings/meeting-1/restore", "POST", { scope: "future", deletion: deleted.body.deletion }, "operator")).status, 409);
  assert.ok(db.meeting("meeting-1").deletedAt); assert.ok(db.meeting("meeting-2").deletedAt);
  assert.deepEqual(db.counts("meeting-1"), full, "the meeting whose data was kept still has it");
});

const channel = "223456789012345678";
const purge = (db: Database, ids: string[], noticeChannelId: string | null) => db.batch(meetingDataDeletionStatements(db, "admin", { sql: "SELECT value FROM json_each(?)", values: [JSON.stringify(ids)] }, new Date().toISOString(), noticeChannelId));
// What the notice job does once Discord has deleted a notice's messages: mark it deleted and run the cleanup, in one batch.
const jobDeleted = (db: Database, id: string) => db.batch([db.prepare("UPDATE discord_attendance_notifications SET deleted_at = ? WHERE installation_id = 'primary' AND meeting_id = ?").bind("2026-10-30T00:00:00.000Z", id), ...purgedNoticeCleanup(db, id)]);

test("a notice still posted in Discord expires at once and its records go after the notice job removes it; a settled notice goes with the data", async () => {
  const db = new Database();
  // meeting-2's notice was already removed from Discord; meeting-1's is still posted in the configured channel.
  db.sqlite.exec("UPDATE discord_attendance_notifications SET deleted_at = '2026-10-29T00:00:00.000Z' WHERE meeting_id = 'meeting-2'");
  assert.equal((await call(db, "/meetings/meeting-1", "DELETE", { scope: "future" }, "operator")).status, 200);
  const before = Date.now();
  await purge(db, ["meeting-1", "meeting-2"], channel);
  assert.equal(db.notice("meeting-2"), undefined); assert.equal(db.recipients("meeting-2"), 0);
  const live = db.notice("meeting-1");
  assert.ok(live && live.expiresAt && Date.parse(live.expiresAt) >= before - 1000 && Date.parse(live.expiresAt) <= Date.now(), "it expires now, so the next pass deletes it from Discord");
  assert.equal(live.deletedAt, null); assert.equal(db.recipients("meeting-1"), 1, "the job still needs the message IDs");
  assert.deepEqual([db.count("attendance_events", "meeting-1"), db.count("discord_attendance_contests", "meeting-1")], [0, 0]);
  // Before the job has deleted the messages the cleanup removes nothing.
  await db.batch(purgedNoticeCleanup(db, "meeting-1"));
  assert.ok(db.notice("meeting-1")); assert.equal(db.recipients("meeting-1"), 1);
  await jobDeleted(db, "meeting-1");
  assert.equal(db.notice("meeting-1"), undefined); assert.equal(db.recipients("meeting-1"), 0);
  // A meeting whose data was not deleted keeps its notice records when its notice expires in the ordinary way.
  await jobDeleted(db, "other");
  assert.equal(db.notice("other")?.deletedAt, "2026-10-30T00:00:00.000Z"); assert.equal(db.recipients("other"), 1);
});

test("a notice the job could never reach is deleted with the data: Discord off, or posted in another channel", async () => {
  for (const reachable of [null, "999999999999999999"]) {
    const db = new Database();
    assert.equal((await call(db, "/meetings/meeting-1", "DELETE", { scope: "occurrence" }, "operator")).status, 200);
    await purge(db, ["meeting-1"], reachable);
    assert.equal(db.notice("meeting-1"), undefined, String(reachable)); assert.equal(db.recipients("meeting-1"), 0);
    assert.ok(db.notice("meeting-2"), "another meeting's notice is untouched"); assert.equal(db.recipients("meeting-2"), 1);
  }
});

test("a purged meeting that a meetings restore brought back keeps its notice records, so the notice is not posted again", async () => {
  const db = new Database();
  assert.equal((await call(db, "/meetings/meeting-1", "DELETE", { scope: "occurrence" }, "operator")).status, 200);
  await purge(db, ["meeting-1"], channel);
  // A restore of an older meetings backup: the meeting is live again, its notice is back, and the audit row is still there.
  db.sqlite.exec("UPDATE meetings SET deleted_at = NULL WHERE id = 'meeting-1'; UPDATE discord_attendance_notifications SET expires_at = NULL WHERE meeting_id = 'meeting-1'");
  await jobDeleted(db, "meeting-1");
  assert.equal(db.notice("meeting-1")?.deletedAt, "2026-10-30T00:00:00.000Z"); assert.equal(db.recipients("meeting-1"), 1);
});

// The Deleted meetings card (ledger N27): its list, and deleting the data of a whole series of deleted meetings.
const deleteAt = (db: Database, id: string, deletedAt: string) => db.sqlite.prepare("UPDATE meetings SET deleted_at = ? WHERE id = ?").run(deletedAt, id);
const addMeeting = (db: Database, id: string, startsAt: string, series: string | null, scans = 1) => {
  db.sqlite.prepare("INSERT INTO meetings(id,installation_id,title,starts_at,ends_at,required,created_by,created_at,series_id) VALUES(?,'primary',?,?,?,1,'admin','2026-10-18',?)").run(id, `Test Meeting ${id}`, startsAt, new Date(Date.parse(startsAt) + 7_200_000).toISOString(), series);
  for (let index = 0; index < scans; index += 1) db.sqlite.prepare("INSERT INTO attendance_events(id,installation_id,member_id,meeting_id,occurred_at,source,action) VALUES(?,'primary','member-a',?,?,'kiosk','check_in')").run(`scan-${id}-${index}`, id, startsAt);
};
const ids = (body: Record<string, any>) => (body.meetings as { id: string }[]).map((row) => row.id);

test("the deleted-meetings list shows deleted meetings that still have data, newest deletion first, for Admins only", async () => {
  const db = new Database();
  deleteAt(db, "meeting-1", "2026-11-02T10:00:00.000Z"); deleteAt(db, "other", "2026-11-03T10:00:00.000Z");
  addMeeting(db, "empty", "2026-10-24T15:00:00.000Z", null, 0); deleteAt(db, "empty", "2026-11-04T10:00:00.000Z");
  addMeeting(db, "purged", "2026-10-25T15:00:00.000Z", null); deleteAt(db, "purged", "2026-11-01T10:00:00.000Z");
  assert.equal((await call(db, "/meetings/purged/delete-data", "POST", { confirmation: "DELETE" })).status, 200);
  const list = await call(db, "/meetings/deleted-with-data", "GET");
  assert.equal(list.status, 200, JSON.stringify(list.body));
  // meeting-2 is live, "empty" has no data and "purged" already had its data deleted.
  assert.deepEqual(list.body, { more: false, meetings: [
    { id: "other", title: "other", startsAt: "2026-10-22T15:00:00.000Z", deletedAt: "2026-11-03T10:00:00.000Z", seriesId: null, counts: { scans: 1, corrections: 1, contests: 2, openContests: 1, notices: 1 }, otherRecords: 1 },
    { id: "meeting-1", title: "meeting-1", startsAt: "2026-10-20T15:00:00.000Z", deletedAt: "2026-11-02T10:00:00.000Z", seriesId: "series-1", counts: { scans: 1, corrections: 1, contests: 2, openContests: 1, notices: 1 }, otherRecords: 1 },
  ] });
  // The deletion the dashboard can still Undo is left out until that Undo is gone.
  assert.deepEqual(ids((await call(db, "/meetings/deleted-with-data?undoable=2026-11-03T10:00:00.000Z", "GET")).body), ["meeting-1"]);
  assert.equal((await call(db, "/meetings/deleted-with-data?undoable=yesterday", "GET")).status, 400);
  assert.equal((await call(db, "/meetings/deleted-with-data", "GET", undefined, "operator")).status, 403);
});

test("a deleted meeting whose only data is an anomaly report or a missed-meeting email record is listed, as other records", async () => {
  const db = new Database();
  addMeeting(db, "flagged", "2026-10-24T15:00:00.000Z", null, 0); deleteAt(db, "flagged", "2026-11-04T10:00:00.000Z");
  addMeeting(db, "mailed", "2026-10-25T15:00:00.000Z", null, 0); deleteAt(db, "mailed", "2026-11-03T10:00:00.000Z");
  // A key that only starts with the meeting's ID belongs to another meeting.
  addMeeting(db, "mail", "2026-10-26T15:00:00.000Z", null, 0); deleteAt(db, "mail", "2026-11-02T10:00:00.000Z");
  db.sqlite.exec(`INSERT INTO discord_anomaly_reports(installation_id,meeting_id,channel_id,status,nonce,updated_at) VALUES('primary','flagged','223456789012345678','delivered','synthetic','2026-10-28');
    INSERT INTO integration_deliveries(id,installation_id,provider,delivery_key,status,created_at,updated_at) VALUES('mail-mailed','primary','resend','missed:mailed:member-a','delivered','2026-10-28','2026-10-28');`);
  const list = await call(db, "/meetings/deleted-with-data", "GET");
  assert.deepEqual(list.body.meetings.map((row: { id: string; otherRecords: number }) => [row.id, row.otherRecords]), [["flagged", 1], ["mailed", 1]]);
  // Deleting the data removes them, and the meeting leaves the list.
  assert.equal((await call(db, "/meetings/mailed/delete-data", "POST", { confirmation: "DELETE" })).status, 200);
  assert.deepEqual(ids((await call(db, "/meetings/deleted-with-data", "GET")).body), ["flagged"]);
});

test("the list's check for data already deleted reads the audit log once, not once per deleted meeting", () => {
  const db = new Database();
  const plan = db.sqlite.prepare(`EXPLAIN QUERY PLAN SELECT m.id FROM meetings m WHERE m.installation_id = 'primary' AND ${deletedWithData("m")}`).all() as { id: number; parent: number; detail: string }[];
  const auditReads = plan.filter((row) => /audit_log/.test(row.detail));
  assert.ok(auditReads.length > 0, JSON.stringify(plan));
  for (const read of auditReads) {
    const parent = plan.find((row) => row.id === read.parent);
    assert.doesNotMatch(parent?.detail ?? "", /CORRELATED/, JSON.stringify(plan));
  }
});

test("the deleted-meetings list stops at its row limit and says there are more", async () => {
  const db = new Database();
  for (let index = 0; index < 51; index += 1) { addMeeting(db, `bulk-${index}`, new Date(Date.parse("2026-09-01T15:00:00.000Z") + index * 86_400_000).toISOString(), null); deleteAt(db, `bulk-${index}`, "2026-11-05T10:00:00.000Z"); }
  const list = await call(db, "/meetings/deleted-with-data", "GET");
  assert.equal(list.body.meetings.length, 50); assert.equal(list.body.more, true);
});

test("deleting a series' data removes the data of that series' deleted meetings only, never a live meeting's", async () => {
  const db = new Database();
  addMeeting(db, "meeting-3", "2026-11-03T15:00:00.000Z", "series-1"); addMeeting(db, "elsewhere", "2026-10-21T15:00:00.000Z", "series-2");
  deleteAt(db, "meeting-1", "2026-11-02T10:00:00.000Z"); deleteAt(db, "elsewhere", "2026-11-02T10:00:00.000Z");
  // A live meeting is refused, as for one meeting, and so is a meeting outside any series.
  assert.equal((await call(db, "/meetings/meeting-2/delete-data", "POST", { confirmation: "DELETE", scope: "series" })).status, 409);
  deleteAt(db, "other", "2026-11-02T10:00:00.000Z");
  assert.equal((await call(db, "/meetings/other/delete-data", "POST", { confirmation: "DELETE", scope: "series" })).status, 400);
  assert.equal((await call(db, "/meetings/meeting-1/delete-data", "POST", { confirmation: "DELETE", scope: "series" }, "operator")).status, 403);
  assert.equal((await call(db, "/meetings/meeting-1/delete-data", "POST", { scope: "series" })).status, 400);
  assert.equal((await call(db, "/meetings/meeting-1/delete-data", "POST", { confirmation: "DELETE", scope: "everything" })).status, 400);
  deleteAt(db, "meeting-2", "2026-11-04T10:00:00.000Z");
  // meeting-3 is still live: the series counts and the deletion cover meeting-1 and meeting-2 only.
  const preview = await call(db, "/meetings/meeting-1/data?scope=series", "GET");
  assert.deepEqual(preview.body, { deleted: true, scans: 2, corrections: 2, contests: 4, openContests: 2, notices: 2, meetings: 2 });
  assert.equal((await call(db, "/meetings/meeting-1/data?scope=series", "GET", undefined, "operator")).status, 403);
  const deleted = await call(db, "/meetings/meeting-1/delete-data", "POST", { confirmation: "DELETE", scope: "series" });
  assert.deepEqual(deleted, { status: 200, body: { dataDeleted: true, scope: "series", meetings: 2, remaining: 0, removed: { scans: 2, corrections: 2, contests: 4, openContests: 2, notices: 2 } } });
  assert.deepEqual([db.counts("meeting-1"), db.counts("meeting-2"), db.counts("other")], [empty, empty, full]);
  assert.equal(db.count("attendance_events", "meeting-3"), 1, "the live meeting of the series keeps its data");
  assert.equal(db.count("attendance_events", "elsewhere"), 1, "another series' deleted meeting keeps its data");
  assert.deepEqual(db.audit("meeting.data_deleted").map((row) => row.targetId), ["meeting-1", "meeting-2"]);
  assert.deepEqual(ids((await call(db, "/meetings/deleted-with-data", "GET")).body), ["other", "elsewhere"]);
});

test("a series deletion racing another Admin's deletion of one meeting's data counts and audits that meeting once", async () => {
  const db = new Database();
  deleteAt(db, "meeting-1", "2026-11-02T10:00:00.000Z"); deleteAt(db, "meeting-2", "2026-11-04T10:00:00.000Z");
  // Just before this request's batch runs, another Admin deletes meeting-2's data.
  const batch = db.batch.bind(db); let raced = false;
  db.batch = async (statements) => {
    if (!raced && statements.some((statement) => /INSERT INTO audit_log[^]*meeting.data_deleted/.test((statement as { sql?: string }).sql ?? ""))) { raced = true; await batch(meetingDataDeletionStatements(db, "operator", { sql: "SELECT ?", values: ["meeting-2"] }, new Date().toISOString(), null)); }
    return batch(statements);
  };
  const deleted = await call(db, "/meetings/meeting-1/delete-data", "POST", { confirmation: "DELETE", scope: "series" });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.deepEqual([deleted.body.meetings, deleted.body.remaining], [1, 0]);
  assert.deepEqual(deleted.body.removed, { scans: 1, corrections: 1, contests: 2, openContests: 1, notices: 1 });
  assert.deepEqual(db.audit("meeting.data_deleted").map((row) => row.targetId), ["meeting-1", "meeting-2"], "one audit row per meeting");
  assert.deepEqual([db.counts("meeting-1"), db.counts("meeting-2")], [empty, empty]);
});

test("an Undo refused because a meeting's data was deleted says so", async () => {
  const db = new Database();
  const deleted = await call(db, "/meetings/meeting-1", "DELETE", { scope: "future" }, "operator");
  assert.equal((await call(db, "/meetings/meeting-2/delete-data", "POST", { confirmation: "DELETE" })).status, 200);
  const undo = await call(db, "/meetings/meeting-1/restore", "POST", { scope: "future", deletion: deleted.body.deletion }, "operator");
  assert.equal(undo.status, 409);
  assert.match(undo.body.error, /The data of one of these meetings was deleted, so they can't be restored/);
});

test("a series deletion leaves out the deletion Undo can still restore, and goes past its cap one request at a time", async () => {
  const db = new Database();
  deleteAt(db, "meeting-1", "2026-11-02T10:00:00.000Z"); deleteAt(db, "meeting-2", "2026-11-04T10:00:00.000Z");
  const kept = await call(db, "/meetings/meeting-1/delete-data", "POST", { confirmation: "DELETE", scope: "series", undoable: "2026-11-04T10:00:00.000Z" });
  assert.deepEqual([kept.body.meetings, kept.body.remaining], [1, 0]);
  assert.deepEqual([db.counts("meeting-1"), db.counts("meeting-2")], [empty, full]);
  for (let index = 0; index < seriesDataDeletionCap + 1; index += 1) { addMeeting(db, `long-${index}`, new Date(Date.parse("2026-01-01T15:00:00.000Z") + index * 86_400_000).toISOString(), "series-1"); deleteAt(db, `long-${index}`, "2026-11-05T10:00:00.000Z"); }
  const first = await call(db, "/meetings/meeting-1/delete-data", "POST", { confirmation: "DELETE", scope: "series" });
  assert.deepEqual([first.body.meetings, first.body.remaining, first.body.removed.scans], [seriesDataDeletionCap, 2, seriesDataDeletionCap]);
  const second = await call(db, "/meetings/meeting-1/delete-data", "POST", { confirmation: "DELETE", scope: "series" });
  assert.deepEqual([second.body.meetings, second.body.remaining], [2, 0]);
  assert.deepEqual(db.counts("meeting-2"), empty);
  assert.equal((await call(db, "/meetings/deleted-with-data", "GET")).body.meetings.length, 0);
});
