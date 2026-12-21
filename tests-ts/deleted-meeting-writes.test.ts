// Rows written for a meeting after it was deleted (ledger N24), and a partly delivered absence notice left in Discord when
// its meeting or the meeting's data is deleted (N25), on a real migrated SQLite database. The delete lands between a
// request's read of the live meeting and its write. Discord is a stub that records requests. All data is synthetic.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import worker, { type Env } from "../apps/api/src/index.ts";
import { createSessionCodec } from "../apps/api/src/runtime-security.ts";
import { encryptIntegration } from "../apps/api/src/integration-crypto.ts";
import { processDiscordAttendanceNotifications, sendDiscordAttendanceNotification } from "../apps/api/src/worker/discord-notifications.ts";
import { Statement } from "./fixtures/d1-database.ts";
import { BackupDatabase, sessionSecret } from "./fixtures/backup-database.ts";

const channel = "223456789012345678";
const origin = "https://dashboard.example.test";

/** Runs `inject` once, just before the first write whose SQL matches `pattern`, in a batch or on its own. */
class RaceDatabase extends BackupDatabase {
  private pending: { pattern: RegExp; inject: () => void } | undefined;
  injected = false;
  before(pattern: RegExp, inject: () => void) { this.pending = { pattern, inject }; }
  fire(sqls: string[]) {
    const pending = this.pending;
    if (!pending || !sqls.some((sql) => pending.pattern.test(sql))) return;
    this.pending = undefined; this.injected = true; pending.inject();
  }
  override prepare(sql: string) { return new RaceStatement(this, sql); }
  override async batch(statements: Parameters<BackupDatabase["batch"]>[0]) { this.fire(statements.map((statement) => (statement as Statement).sql)); return super.batch(statements); }
}
class RaceStatement extends Statement {
  readonly owner: RaceDatabase;
  constructor(owner: RaceDatabase, sql: string, values: unknown[] = []) { super(owner.sqlite, sql, values); this.owner = owner; }
  override bind(...values: unknown[]) { return new RaceStatement(this.owner, this.sql, values); }
  override async run() { this.owner.fire([this.sql]); return super.run(); }
}

type DiscordCall = { method: string; path: string };
async function fixture(context: TestContext) {
  const db = new RaceDatabase(); context.after(() => db.raw.close());
  const encrypted = await encryptIntegration({ botToken: "synthetic-bot-token", guildId: "123456789012345678", channelId: channel }, sessionSecret);
  db.raw.prepare("INSERT INTO encrypted_integrations (id, installation_id, provider, ciphertext, iv, verified_at, updated_at) VALUES ('discord-1', 'primary', 'discord', ?, ?, '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')").run(encrypted.ciphertext, encrypted.iv);
  db.raw.exec("UPDATE installations SET discord_enabled = 1");
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: origin, SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: db } as unknown as Env;
  // Discord: posts get the next synthetic message ID, deletions succeed. `onPost` runs before a post is answered.
  const discord: DiscordCall[] = []; let posted = 0; let onPost: ((count: number) => void) | undefined;
  context.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input)); assert.equal(url.host, "discord.com", "no other provider is called");
    const call = { method: init?.method ?? "GET", path: url.pathname.replace("/api/v10", "") }; discord.push(call);
    if (call.method === "POST" && call.path === `/channels/${channel}/messages`) { posted += 1; onPost?.(posted); return Response.json({ id: `90000000000000000${posted}` }); }
    if (call.method === "DELETE") return new Response(null, { status: 204 });
    throw new Error(`Unexpected Discord request ${call.method} ${call.path}`);
  });
  const cookie = `lancerlogin_session=${await createSessionCodec(sessionSecret).issue({ userId: "admin", role: "admin" })}`;
  const call = async (path: string, body?: unknown, method?: string, token?: string) => {
    const response = await worker.fetch(new Request(`https://api.example.test${path}`, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: { ...(body === undefined ? {} : { "content-type": "application/json", origin }), ...(token ? { authorization: `Bearer ${token}` } : { cookie }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env);
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  await call("/health");
  return { db, env, call, discord, onPost: (handler: (count: number) => void) => { onPost = handler; } };
}

const hour = 3_600_000;
const deleteMeeting = (db: RaceDatabase, id: string) => () => db.raw.prepare("UPDATE meetings SET deleted_at = ? WHERE id = ?").run(new Date().toISOString(), id);
const addMeeting = (db: RaceDatabase, id: string, startsAt: number, endsAt: number) => db.raw.prepare("INSERT INTO meetings(id,installation_id,title,starts_at,ends_at,required,created_by,created_at) VALUES (?,'primary',?,?,?,1,'admin','2026-01-01')").run(id, `Test Meeting ${id}`, new Date(startsAt).toISOString(), new Date(endsAt).toISOString());

test("N24: a kiosk scan whose meeting is deleted after the scan read it is refused as no meeting taking scans, and records nothing", async (context) => {
  const { db, call } = await fixture(context);
  addMeeting(db, "test-open", Date.now() - hour, Date.now() + hour);
  const created = await call("/admin/pairing-codes", { kioskName: "Test Kiosk A", kind: "web" }); assert.equal(created.status, 201, JSON.stringify(created.body));
  const kiosk = await call("/kiosk/pair", { code: created.body.code }); assert.equal(kiosk.status, 201, JSON.stringify(kiosk.body));
  const scan = (eventId: string) => call("/kiosk/attendance", { eventId, memberId: "001", occurredAt: new Date().toISOString(), pairingId: kiosk.body.pairingId }, undefined, kiosk.body.kioskToken);
  db.before(/INSERT OR IGNORE INTO attendance_events/, deleteMeeting(db, "test-open"));
  const refused = await scan("test-scan-1");
  assert.ok(db.injected, "the delete landed between the scan's read of the meeting and its insert");
  assert.deepEqual(refused, { status: 409, body: { error: "No meeting is accepting attendance scans at this time", code: "no_eligible_meeting" } });
  assert.equal(db.count("SELECT COUNT(*) AS n FROM attendance_events"), 0);
  assert.equal(db.count("SELECT COUNT(*) AS n FROM kiosk_accepted_scans"), 0);
});

test("N24: a scan recorded by hand whose meeting is deleted before its insert is refused too; a live meeting still records it", async (context) => {
  const { db, call } = await fixture(context);
  addMeeting(db, "test-open", Date.now() - hour, Date.now() + hour);
  const record = (eventId: string) => call("/attendance", { eventId, memberId: "member", meetingId: "test-open", occurredAt: new Date().toISOString() });
  const recorded = await record("test-manual-1");
  assert.equal(recorded.status, 202, JSON.stringify(recorded.body)); assert.equal(recorded.body.accepted, true);
  db.raw.exec("DELETE FROM attendance_events");
  db.before(/INSERT OR IGNORE INTO attendance_events/, deleteMeeting(db, "test-open"));
  const refused = await record("test-manual-2");
  assert.ok(db.injected);
  assert.equal(refused.status, 409); assert.equal(refused.body.code, "no_eligible_meeting");
  assert.equal(db.count("SELECT COUNT(*) AS n FROM attendance_events"), 0);
});

/** 101 linked members absent from a closed required meeting: their notice takes two messages (100 mentions each at most). */
function absentMeeting(db: RaceDatabase, id = "test-closed") {
  addMeeting(db, id, Date.now() - 6 * hour, Date.now() - 4 * hour);
  const insert = db.raw.prepare("INSERT INTO members(id,installation_id,external_id,first_name,last_name,active,discord_user_id,created_at) VALUES (?,'primary',?,'Test Student',?,1,?,'2026-01-01')");
  for (let index = 0; index < 101; index += 1) insert.run(`test-${index}`, `T-${index}`, `Absent ${index}`, `7000000000000${String(index).padStart(5, "0")}`);
  return { id, title: `Test Meeting ${id}` };
}
const notice = (db: RaceDatabase, id: string) => db.rows<{ status: string; messageId: string | null; deletedAt: string | null; expiresAt: string | null }>("SELECT status, message_id AS messageId, deleted_at AS deletedAt, expires_at AS expiresAt FROM discord_attendance_notifications WHERE meeting_id = ?", id)[0];
const recipients = (db: RaceDatabase, id: string) => db.rows<{ messageId: string }>("SELECT DISTINCT message_id AS messageId FROM discord_attendance_recipients WHERE meeting_id = ? ORDER BY message_id", id).map((row) => row.messageId);
const deletes = (discord: DiscordCall[]) => discord.filter((call) => call.method === "DELETE").map((call) => call.path);

test("N24: a notice whose meeting is deleted while its first message is posted records nothing and takes the message back", async (context) => {
  const { db, env, discord, onPost } = await fixture(context);
  const meeting = absentMeeting(db);
  onPost((count) => { if (count === 1) deleteMeeting(db, meeting.id)(); });
  await assert.rejects(sendDiscordAttendanceNotification(env, meeting), /meeting was deleted/);
  assert.deepEqual(discord.filter((call) => call.method === "POST").length, 1, "no further message is posted");
  assert.deepEqual(deletes(discord), [`/channels/${channel}/messages/900000000000000001`]);
  assert.deepEqual(recipients(db, meeting.id), []);
  assert.equal(notice(db, meeting.id)?.messageId, null);
});

test("N24 and N25: a notice whose meeting is deleted between its messages takes back the unrecorded one; the next pass removes the rest", async (context) => {
  const { db, env, discord, onPost } = await fixture(context);
  const meeting = absentMeeting(db);
  onPost((count) => { if (count === 2) deleteMeeting(db, meeting.id)(); });
  await assert.rejects(sendDiscordAttendanceNotification(env, meeting), /meeting was deleted/);
  assert.deepEqual(deletes(discord), [`/channels/${channel}/messages/900000000000000002`], "the second message, which no record points to, is deleted at once");
  assert.deepEqual(recipients(db, meeting.id), ["900000000000000001"], "nothing is recorded for the second message");
  assert.deepEqual({ status: notice(db, meeting.id)?.status, messageId: notice(db, meeting.id)?.messageId }, { status: "failed", messageId: "900000000000000001" });
  discord.length = 0;
  await processDiscordAttendanceNotifications(env);
  assert.deepEqual(deletes(discord), [`/channels/${channel}/messages/900000000000000001`], "the recorded message is deleted; an unfinished notice has no thread");
  assert.equal(notice(db, meeting.id), undefined); assert.deepEqual(recipients(db, meeting.id), []);
});

/** A notice that posted two messages and then failed: `failed` (or `pending`) with a message, and both messages recorded. */
function partlyDelivered(db: RaceDatabase, id: string, status: "failed" | "pending") {
  addMeeting(db, id, Date.now() - 6 * hour, Date.now() - 4 * hour);
  db.raw.exec(`INSERT INTO discord_attendance_notifications(installation_id,meeting_id,status,message_id,attempts,updated_at,channel_id,delivery_id) VALUES('primary','${id}','${status}','800000000000000001',1,'2026-10-28T00:00:00.000Z','${channel}','delivery-${id}');
    INSERT INTO discord_attendance_recipients(installation_id,meeting_id,member_id,discord_user_id,message_id,delivered_at,delivery_id) VALUES('primary','${id}','member','700000000000000001','800000000000000001','2026-10-28','delivery-${id}');
    INSERT INTO members(id,installation_id,external_id,first_name,last_name,active,created_at) VALUES('test-b-${id}','primary','TB-${id}','Test Student','B',1,'2026-01-01');
    INSERT INTO discord_attendance_recipients(installation_id,meeting_id,member_id,discord_user_id,message_id,delivered_at,delivery_id) VALUES('primary','${id}','test-b-${id}','700000000000000002','800000000000000002','2026-10-28','delivery-${id}');`);
}

test("N25: deleting a meeting's data keeps a partly delivered notice's records until the notice job has deleted its messages", async (context) => {
  const { db, env, call, discord } = await fixture(context);
  for (const [id, status] of [["test-failed", "failed"], ["test-pending", "pending"]] as const) {
    partlyDelivered(db, id, status);
    assert.equal((await call(`/meetings/${id}`, { scope: "occurrence" }, "DELETE")).status, 200);
    const purged = await call(`/meetings/${id}/delete-data`, { confirmation: "DELETE" });
    assert.equal(purged.status, 200, JSON.stringify(purged.body));
    assert.deepEqual(discord, [], "the deletion request itself makes no Discord request");
    assert.ok(notice(db, id)?.expiresAt, `${status}: the notice is kept and expires now`);
    assert.deepEqual(recipients(db, id), ["800000000000000001", "800000000000000002"], "the job still needs the message IDs");
  }
  await processDiscordAttendanceNotifications(env);
  assert.deepEqual(deletes(discord).sort(), [1, 2].flatMap(() => [`/channels/${channel}/messages/800000000000000001`, `/channels/${channel}/messages/800000000000000002`]).sort());
  for (const id of ["test-failed", "test-pending"]) { assert.equal(notice(db, id), undefined, id); assert.deepEqual(recipients(db, id), [], id); }
});

test("N25: a partly delivered notice of a meeting deleted the ordinary way is removed from Discord on the next pass; a live meeting's is left to finish", async (context) => {
  const { db, env, call, discord } = await fixture(context);
  partlyDelivered(db, "test-deleted", "failed");
  partlyDelivered(db, "test-live", "failed");
  // Not due for a retry yet, so the pass leaves the live meeting's notice to its backoff.
  db.raw.exec(`UPDATE discord_attendance_notifications SET updated_at = '${new Date().toISOString()}' WHERE meeting_id = 'test-live'`);
  assert.equal((await call("/meetings/test-deleted", { scope: "occurrence" }, "DELETE")).status, 200);
  assert.deepEqual(discord, [], "the delete request itself makes no Discord request");
  await processDiscordAttendanceNotifications(env);
  assert.deepEqual(deletes(discord), [`/channels/${channel}/messages/800000000000000001`, `/channels/${channel}/messages/800000000000000002`]);
  assert.equal(notice(db, "test-deleted"), undefined); assert.deepEqual(recipients(db, "test-deleted"), []);
  assert.equal(notice(db, "test-live")?.status, "failed"); assert.deepEqual(recipients(db, "test-live"), ["800000000000000001", "800000000000000002"]);
});
