// quick-check: covers apps/api/migrations/**
// Require check-out on a real migrated SQLite database: the 0114 upgrade, the organization default and each meeting's own
// choice, finished meetings keeping their results when the default changes, the historical impact preview, and backup
// schema 56. All data is synthetic.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import worker, { type Env } from "../apps/api/src/index.ts";
import { attendanceDisposition } from "../apps/api/src/attendance-lifecycle.ts";
import { createSessionCodec } from "../apps/api/src/runtime-security.ts";
import { applyCoreMigrations, readCoreMigrations } from "./fixtures/d1-database.ts";
import { BackupDatabase, backupClient } from "./fixtures/backup-database.ts";
import { omitContestResubmissionFields } from "./fixtures/backup-versions.ts";

const secret = "A".repeat(43);

test("a check-in alone is present only when check-out is not required", () => {
  const checkIn = [{ action: "check_in" as const, occurredAt: "2026-09-30T18:00:00.000Z" }];
  const both = [...checkIn, { action: "check_out" as const, occurredAt: "2026-09-30T20:00:00.000Z" }];
  assert.equal(attendanceDisposition(checkIn), "active", "required by default");
  assert.equal(attendanceDisposition(checkIn, null, 1), "active");
  assert.equal(attendanceDisposition(checkIn, null, false), "present");
  assert.equal(attendanceDisposition(checkIn, null, 0), "present");
  assert.equal(attendanceDisposition(both, null, true), "present");
  assert.equal(attendanceDisposition([], null, false), "absent", "no check-in is still absent");
  assert.equal(attendanceDisposition(checkIn, "excused", false), "excused", "a correction still decides");
  assert.equal(attendanceDisposition(checkIn, "absent", false), "absent");
});

test("migration 0114 keeps check-out required for existing installations and every meeting on the default", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const migrations = readCoreMigrations(); const index = migrations.findIndex((file) => file.name === "0114_require_check_out.sql");
    assert.ok(index > 0);
    applyCoreMigrations(sqlite, migrations.slice(0, index));
    sqlite.exec(`INSERT INTO installations(id,created_at,auth_mode) VALUES ('primary','2026-01-01','local');
      INSERT INTO organization_settings(installation_id,time_zone) VALUES ('primary','UTC');
      INSERT INTO users(id,installation_id,local_username,role,created_at) VALUES ('admin','primary','admin','admin','2026-01-01');
      INSERT INTO meetings(id,installation_id,title,starts_at,ends_at,created_by,created_at) VALUES ('old','primary','Test Build','2026-09-30T18:00:00.000Z','2026-09-30T20:00:00.000Z','admin','2026-01-01');`);
    applyCoreMigrations(sqlite, migrations.slice(index));
    assert.equal(sqlite.prepare("SELECT require_check_out AS value FROM organization_settings").get()?.value, 1);
    assert.equal(sqlite.prepare("SELECT require_check_out AS value FROM meetings").get()?.value, null);
    assert.throws(() => sqlite.exec("UPDATE organization_settings SET require_check_out = 2"), /CHECK/);
    assert.throws(() => sqlite.exec("UPDATE organization_settings SET require_check_out = NULL"), /NOT NULL/);
    assert.throws(() => sqlite.exec("UPDATE meetings SET require_check_out = 2"), /CHECK/);
    sqlite.exec("UPDATE meetings SET require_check_out = 0");
  } finally { sqlite.close(); }
});

test("the organization default applies to open and future meetings; closed meetings keep their results", async (context) => {
  const { call, scan, disposition, setDefault, database } = await fixture(context);
  // Test Student A checked in to the finished evening meeting and never checked out: absent.
  assert.equal((await scan("SYN-001", "evening-in", "2026-09-30T18:00:00.000Z", "evening")).status, 202);
  assert.equal(await disposition("evening", "SYN-001"), "absent", "attendance has closed");
  assert.equal(await history("SYN-001", "evening"), "absent", "the member profile counts it as absent too"); 

  // A meeting still open: Test Student B checks in now.
  const created = await call("/meetings", { title: "Test Late Session", startsAt: "2026-09-30T20:50:00.000Z", endsAt: "2026-09-30T22:00:00.000Z", required: true });
  assert.equal(created.status, 201, await created.clone().text());
  const late = (await created.json() as { meeting: { id: string; requireCheckOut: boolean | null } }).meeting;
  assert.equal(late.requireCheckOut, null, "a new meeting uses the default");
  assert.equal((await scan("SYN-002", "late-in", "2026-09-30T21:00:00.000Z", late.id)).status, 202);
  assert.equal(await disposition(late.id, "SYN-002"), "active");

  assert.equal((await call("/meeting-defaults")).status, 200);
  assert.deepEqual(await (await call("/meeting-defaults")).json(), { requireCheckOut: true, discordCheckIn: "off" });
  await setDefault(false);
  assert.deepEqual(await (await call("/meeting-defaults")).json(), { requireCheckOut: false, discordCheckIn: "off" });
  assert.equal(await disposition(late.id, "SYN-002"), "present", "the open meeting follows the new default");
  assert.equal(await disposition("evening", "SYN-001"), "absent", "the closed meeting keeps check-out required");
  assert.equal(await history("SYN-001", "evening"), "absent");
  assert.deepEqual(database.sqlite.prepare("SELECT id, require_check_out AS value FROM meetings ORDER BY starts_at").all().map((row) => ({ ...row })), [{ id: "evening", value: 1 }, { id: late.id, value: null }], "only the closed meeting had the old default written onto it");

  // Saving the same default again changes nothing.
  await setDefault(false);
  assert.equal(database.sqlite.prepare("SELECT require_check_out AS value FROM meetings WHERE id = 'evening'").get()?.value, 1);
  const audit = database.sqlite.prepare("SELECT metadata_json AS metadata FROM audit_log WHERE action = 'branding.updated' ORDER BY created_at").all().map((row) => JSON.parse(String(row.metadata)) as { requireCheckOut?: boolean });
  assert.equal(audit.at(-1)?.requireCheckOut, false);

  // A branding save that predates the setting leaves it alone.
  const settings = (await (await call("/admin/branding")).json() as { settings: Record<string, unknown> }).settings;
  const { requireCheckOut: _omit, ...older } = settings;
  assert.equal((await call("/admin/branding", { ...older, appearance: "dark", logoBackdrop: "auto" }, "PATCH")).status, 200);
  assert.equal(database.sqlite.prepare("SELECT require_check_out AS value FROM organization_settings").get()?.value, 0);
  assert.equal((await call("/admin/branding", { ...settings, requireCheckOut: "no" }, "PATCH")).status, 400);
});

test("a meeting's own choice overrides the default and is refused when malformed", async (context) => {
  const { call, scan, disposition } = await fixture(context);
  const created = await call("/meetings", { title: "Test Online Session", startsAt: "2026-09-30T20:50:00.000Z", endsAt: "2026-09-30T22:00:00.000Z", required: true, requireCheckOut: false });
  assert.equal(created.status, 201, await created.clone().text());
  const meeting = (await created.json() as { meeting: { id: string; requireCheckOut: boolean | null } }).meeting;
  assert.equal(meeting.requireCheckOut, false);
  assert.equal((await scan("SYN-001", "online-in", "2026-09-30T21:00:00.000Z", meeting.id)).status, 202);
  assert.equal(await disposition(meeting.id, "SYN-001"), "present");
  const detail = await (await call(`/meetings/${meeting.id}`)).json() as { meeting: { requireCheckOut: boolean | null; checkOutRequired: boolean } };
  assert.deepEqual([detail.meeting.requireCheckOut, detail.meeting.checkOutRequired], [false, false]);
  const listed = await (await call("/meetings")).json() as { requireCheckOut: boolean; meetings: { id: string; requireCheckOut: boolean | null }[] };
  assert.equal(listed.requireCheckOut, true, "the list carries the organization default");
  assert.deepEqual(listed.meetings.map((item) => [item.id, item.requireCheckOut]), [[meeting.id, false], ["evening", null]]);

  // The meeting is still open, so switching it back saves without a preview.
  const back = await call(`/meetings/${meeting.id}`, { title: "Test Online Session", startsAt: "2026-09-30T20:50:00.000Z", endsAt: "2026-09-30T22:00:00.000Z", required: true, requireCheckOut: null }, "PATCH");
  assert.equal(back.status, 200, await back.clone().text());
  assert.equal(await disposition(meeting.id, "SYN-001"), "active");
  // Omitting it keeps the meeting's choice, as older dashboards send.
  await call(`/meetings/${meeting.id}`, { title: "Test Online Session", startsAt: "2026-09-30T20:50:00.000Z", endsAt: "2026-09-30T22:00:00.000Z", required: true, requireCheckOut: true }, "PATCH");
  await call(`/meetings/${meeting.id}`, { title: "Test Online Session renamed", startsAt: "2026-09-30T20:50:00.000Z", endsAt: "2026-09-30T22:00:00.000Z", required: true }, "PATCH");
  assert.deepEqual((await (await call(`/meetings/${meeting.id}`)).json() as { meeting: { requireCheckOut: boolean | null } }).meeting.requireCheckOut, true);

  for (const requireCheckOut of ["no", 1]) {
    const refused = await call("/meetings", { title: "Test Refused", startsAt: "2026-10-01T18:00:00.000Z", endsAt: "2026-10-01T20:00:00.000Z", requireCheckOut });
    assert.equal(refused.status, 400);
  }
});

test("changing a finished meeting's Require check-out needs the historical impact preview", async (context) => {
  const { call, scan, disposition } = await fixture(context);
  assert.equal((await scan("SYN-001", "evening-in", "2026-09-30T18:00:00.000Z", "evening")).status, 202);
  const body = { title: "Test Evening", startsAt: "2026-09-30T18:00:00.000Z", endsAt: "2026-09-30T20:00:00.000Z", required: true, requireCheckOut: false };
  const preview = await call("/meetings/evening/impact", body);
  assert.equal(preview.status, 200, await preview.clone().text());
  const impact = await preview.json() as { changed: boolean; completed: boolean; impact: { memberId: string; beforeRate: number | null; afterRate: number | null }[]; previewToken: string };
  assert.deepEqual([impact.changed, impact.completed], [true, true]);
  assert.deepEqual(impact.impact.map((item) => [item.memberId, item.beforeRate, item.afterRate]), [["SYN-001", 0, 100]], "Test Student A goes from absent to present");
  assert.equal((await call("/meetings/evening", body, "PATCH")).status, 409, "refused without the preview");
  const saved = await call("/meetings/evening", { ...body, impactToken: impact.previewToken }, "PATCH");
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.equal(await disposition("evening", "SYN-001"), "present");
  assert.equal(await history("SYN-001", "evening"), "present");
  // The same choice again is no change, so no preview is needed.
  assert.equal((await call("/meetings/evening", body, "PATCH")).status, 200);
});

test("schema 56 backups carry Require check-out and older backups restore the defaults", async (context) => {
  const db = new BackupDatabase(); context.after(() => db.raw.close()); const client = backupClient(worker, db);
  db.raw.exec(`UPDATE organization_settings SET require_check_out = 0;
    INSERT INTO meetings(id,installation_id,title,starts_at,ends_at,created_by,created_at,require_check_out) VALUES ('own','primary','Test Build','2026-01-05T18:00:00.000Z','2026-01-05T20:00:00.000Z','admin','2026-01-01',1);
    INSERT INTO meetings(id,installation_id,title,starts_at,ends_at,created_by,created_at) VALUES ('default','primary','Test Online','2026-01-06T18:00:00.000Z','2026-01-06T20:00:00.000Z','admin','2026-01-01');
    INSERT INTO meetings(id,installation_id,title,starts_at,ends_at,created_by,created_at) VALUES ('later','primary','Test Later','2099-01-06T18:00:00.000Z','2099-01-06T20:00:00.000Z','admin','2026-01-01');`);
  const meetingIds = ["own", "default", "later"];
  const backup = await client.backup("installation");
  assert.equal(backup.schemaVersion, 58);
  assert.equal(backup.tables.organization_settings[0].require_check_out, 0);
  assert.equal(backup.tables.meetings.find((row: { id: string }) => row.id === meetingIds[0]).require_check_out, 1);
  assert.equal(backup.tables.meetings.find((row: { id: string }) => row.id === meetingIds[1]).require_check_out, null, "an entire-installation backup keeps meetings as stored");
  const meetingsOnly = await client.backup("meetings");
  assert.equal(meetingsOnly.tables.meetings.find((row: { id: string }) => row.id === meetingIds[0]).require_check_out, 1, "a meeting's own choice travels with meetings");
  assert.equal(meetingsOnly.tables.meetings.find((row: { id: string }) => row.id === meetingIds[1]).require_check_out, 0, "a finished meeting on the default carries the default it finished under");
  assert.equal(meetingsOnly.tables.meetings.find((row: { id: string }) => row.id === meetingIds[2]).require_check_out, null, "a meeting still to come stays on the default");
  // Restored where the default is on, the finished meeting keeps the result it had under the default that was off.
  db.raw.exec("UPDATE organization_settings SET require_check_out = 1; UPDATE meetings SET require_check_out = NULL");
  const meetingsRestored = await client.restore(meetingsOnly, { scope: "meetings", confirmation: "RESTORE MEETINGS" }); assert.equal(meetingsRestored.status, 200, await meetingsRestored.clone().text());
  assert.deepEqual(db.rows("SELECT id, require_check_out AS value FROM meetings ORDER BY id").map((row) => [row.id, row.value]), [["default", 0], ["later", null], ["own", 1]]);

  db.raw.exec("UPDATE organization_settings SET require_check_out = 1; UPDATE meetings SET require_check_out = NULL");
  const restored = await client.restore(backup); assert.equal(restored.status, 200, await restored.clone().text());
  assert.equal(db.rows("SELECT require_check_out AS value FROM organization_settings")[0].value, 0);
  assert.equal(db.rows("SELECT require_check_out AS value FROM meetings WHERE id = ?", meetingIds[0])[0].value, 1);

  for (const [table, value] of [["organization_settings", 2], ["organization_settings", null], ["meetings", "yes"]] as const) {
    const invalid = structuredClone(backup); invalid.tables[table][0].require_check_out = value;
    assert.equal((await client.restore(invalid)).status, 400, `${table} ${String(value)}`);
  }

  const legacy = structuredClone(backup); legacy.schemaVersion = 55; omitContestResubmissionFields(legacy);
  assert.equal("require_check_out" in legacy.tables.organization_settings[0], false);
  const older = await client.restore(legacy); assert.equal(older.status, 200, await older.clone().text());
  assert.equal(db.rows("SELECT require_check_out AS value FROM organization_settings")[0].value, 1, "an older backup restores check-out required");
  assert.deepEqual(db.rows("SELECT DISTINCT require_check_out AS value FROM meetings").map((row) => row.value), [null], "and every meeting on that default");

  // A schema 55 meetings backup carries no default: meetings finished when it was made keep requiring a check-out, and
  // meetings still to come follow the default here.
  db.raw.exec("UPDATE organization_settings SET require_check_out = 0");
  const olderMeetings = structuredClone(meetingsOnly); olderMeetings.schemaVersion = 55; omitContestResubmissionFields(olderMeetings);
  const olderMeetingsRestored = await client.restore(olderMeetings, { scope: "meetings", confirmation: "RESTORE MEETINGS" }); assert.equal(olderMeetingsRestored.status, 200, await olderMeetingsRestored.clone().text());
  assert.deepEqual(db.rows("SELECT id, require_check_out AS value FROM meetings ORDER BY id").map((row) => [row.id, row.value]), [["default", 1], ["later", null], ["own", 1]]);
});

let historyOf: (externalId: string, meetingId: string) => Promise<string | undefined>;
const history = (externalId: string, meetingId: string) => historyOf(externalId, meetingId);

async function fixture(context: TestContext) {
  context.mock.timers.enable({ apis: ["Date"], now: new Date("2026-09-30T21:00:00Z") });
  context.mock.method(globalThis, "fetch", () => { throw new Error("No live provider access is permitted in this fixture"); });
  const database = new Database(); context.after(() => database.sqlite.close());
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: secret, DB: database } as unknown as Env;
  const cookie = `lancerlogin_session=${await createSessionCodec(secret).issue({ userId: "admin", role: "admin" })}`;
  const call = (path: string, body?: unknown, method?: string, token?: string) => worker.fetch(new Request(`https://api.example.test${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { ...(body === undefined ? {} : { "content-type": "application/json", origin: env.ALLOWED_ORIGIN }), ...(token ? { authorization: `Bearer ${token}` } : { cookie }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env);
  const created = await call("/admin/pairing-codes", { kioskName: "Test Front Kiosk" }); assert.equal(created.status, 201);
  const paired = await call("/kiosk/pair", { code: (await created.json() as { code: string }).code, kioskName: "Test Front Kiosk" }); assert.equal(paired.status, 201);
  const kiosk = await paired.json() as { kioskToken: string; pairingId: string };
  const scan = (memberId: string, eventId: string, occurredAt: string, meetingId?: string) => call("/kiosk/attendance", { memberId, eventId, occurredAt, pairingId: kiosk.pairingId, ...(meetingId ? { meetingId } : {}) }, "POST", kiosk.kioskToken);
  const disposition = async (meetingId: string, externalId: string) => {
    const result = await call(`/attendance?meetingId=${encodeURIComponent(meetingId)}`); assert.equal(result.status, 200, await result.clone().text());
    return (await result.json() as { attendance: { externalId: string; disposition: string }[] }).attendance.find((row) => row.externalId === externalId)?.disposition;
  };
  historyOf = async (externalId, meetingId) => {
    const result = await call(`/admin/members/${externalId}/history`); assert.equal(result.status, 200, await result.clone().text());
    return (await result.json() as { history: { meetingId: string; disposition: string }[] }).history.find((row) => row.meetingId === meetingId)?.disposition;
  };
  const setDefault = async (requireCheckOut: boolean) => {
    const settings = (await (await call("/admin/branding")).json() as { settings: Record<string, unknown> }).settings;
    const saved = await call("/admin/branding", { ...settings, appearance: "dark", logoBackdrop: "auto", requireCheckOut }, "PATCH");
    assert.equal(saved.status, 200, await saved.clone().text());
  };
  return { database, call, scan, disposition, setDefault };
}

// Real SQLite with D1's atomic batch semantics, migrated from apps/api/migrations. All data is synthetic.
type Statement = { execute(): unknown };
class Database {
  sqlite = new DatabaseSync(":memory:");
  constructor() {
    applyCoreMigrations(this.sqlite);
    this.sqlite.exec(`
      INSERT INTO installations(id,created_at,auth_mode) VALUES ('primary','2026-01-01','local');
      INSERT INTO users(id,installation_id,local_username,role,created_at) VALUES ('admin','primary','admin','admin','2026-01-01');
      INSERT INTO organization_settings(installation_id,organization_name,primary_color,secondary_color,time_zone) VALUES ('primary','Test Robotics','#146c5b','#dba72d','UTC');
      INSERT INTO platform_module_administration(installation_id,revision,selection_completed) VALUES ('primary',0,1);
      INSERT INTO platform_module_administration_epochs(installation_id,revision) VALUES ('primary',0);
      INSERT INTO platform_module_epochs(installation_id,module_id,generation) VALUES ('primary','attendance',1);
      INSERT INTO platform_modules(installation_id,module_id,contract_version,generation,phase,setup_version,setup_complete) VALUES ('primary','attendance',1,1,'enabled',2,1);
      INSERT INTO members(id,installation_id,external_id,first_name,last_name,email,created_at) VALUES ('member','primary','SYN-001','Test Student','A','student.a@example.test','2026-01-01');
      INSERT INTO members(id,installation_id,external_id,first_name,last_name,email,created_at) VALUES ('member-b','primary','SYN-002','Test Student','B','student.b@example.test','2026-01-01');
      INSERT INTO meetings(id,installation_id,title,starts_at,ends_at,created_by,created_at) VALUES ('evening','primary','Test Evening','2026-09-30T18:00:00.000Z','2026-09-30T20:00:00.000Z','admin','2026-01-01');
    `);
  }
  prepare(sql: string) {
    let params: unknown[] = []; const database = this;
    return {
      bind(...values: unknown[]) { params = values; return this; },
      async first<T>() { return (database.sqlite.prepare(sql).get(...params as []) ?? null) as T | null; },
      async all<T>() { return { results: database.sqlite.prepare(sql).all(...params as []) as T[] }; },
      async run() { return this.execute(); },
      execute() {
        const query = database.sqlite.prepare(sql);
        const before = Number(database.sqlite.prepare("SELECT total_changes() AS n").get()?.n);
        const results = query.columns().length ? query.all(...params as []) : (query.run(...params as []), []);
        const after = Number(database.sqlite.prepare("SELECT total_changes() AS n").get()?.n);
        return { success: true, results, meta: { changes: after - before } };
      },
    };
  }
  async batch(statements: Statement[]) {
    this.sqlite.exec("BEGIN");
    try { const result = statements.map(statement => statement.execute()); this.sqlite.exec("COMMIT"); return result; }
    catch (error) { this.sqlite.exec("ROLLBACK"); throw error; }
  }
}
