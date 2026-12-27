// quick-check: covers apps/api/src/worker/report-activity.ts packages/shared/src/report-dashboard-activity.ts
// The Activity feed: audit log entries as sentences, and who may see which. Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import worker from "../apps/api/src/index.ts";
import { createSessionCodec } from "../apps/api/src/runtime-security.ts";
import { dashboardActivityEvents, defaultDashboardActivity, type DashboardActivity } from "../packages/shared/src/report-dashboard-activity.ts";
import { BackupDatabase, sessionSecret } from "./fixtures/backup-database.ts";

const db = new BackupDatabase(); test.after(() => db.raw.close());
const time = (minute: number) => new Date(Date.UTC(2026, 9, 1, 12, minute)).toISOString(); let minute = 0;
const run = (sql: string, ...values: (string | number | null)[]) => db.raw.prepare(sql).run(...values);
const log = (action: string, targetId: string | null, metadata: unknown = {}, actor: string | null = "test-admin") => run("INSERT INTO audit_log (id, installation_id, actor_user_id, action, target_type, target_id, metadata_json, created_at) VALUES (?, 'primary', ?, ?, 'test', ?, ?, ?)", crypto.randomUUID(), actor, action, targetId, typeof metadata === "string" ? metadata : JSON.stringify(metadata), time(minute++));
run("INSERT INTO users (id, installation_id, email, local_username, role, active, created_at) VALUES ('test-admin', 'primary', 'admin@example.test', NULL, 'admin', 1, ?), ('test-operator', 'primary', NULL, 'Test Operator', 'operator', 1, ?)", time(0), time(0));
run("INSERT INTO members (id, installation_id, external_id, first_name, last_name, active, created_at) VALUES ('m1', 'primary', 'TEST-001', 'Test', 'Student A', 1, ?)", time(0));
run("INSERT INTO meetings (id, installation_id, title, starts_at, ends_at, created_by, created_at) VALUES ('meet1', 'primary', 'Test Build Night', ?, ?, 'test-admin', ?)", time(0), time(30), time(0));
async function feed(user: "test-admin" | "test-operator", events: string[], limit: number | string = 25) {
  const cookie = "lancerlogin_session=" + await createSessionCodec(sessionSecret).issue({ userId: user, role: user === "test-admin" ? "admin" : "operator" });
  const answer = await worker.fetch(new Request(`https://fixture.test/reports/activity?${new URLSearchParams({ events: events.join(","), limit: String(limit) })}`, { headers: { cookie } }), { DB: db, SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, APP_MODE: "configured" } as never);
  return { status: answer.status, ...await answer.json() as DashboardActivity };
}
const texts = async (...input: Parameters<typeof feed>) => (await feed(...input)).entries.map((entry) => entry.text);

test("every action in the list is one LancerLogin records, and each has its own sentence", async () => {
  const root = new URL("../apps/api/src/", import.meta.url);
  const source = readdirSync(root, { recursive: true }).map(String).filter((file) => file.endsWith(".ts") && !file.endsWith("report-activity.ts")).map((file) => readFileSync(new URL(file.replaceAll("\\", "/"), root), "utf8")).join("\n");
  const actions = dashboardActivityEvents.flatMap((event) => event.actions); assert.equal(new Set(actions).size, actions.length);
  for (const action of actions) assert.ok(source.includes(`"${action}"`) || source.includes(`'${action}'`), `${action} is never recorded`);
  assert.ok(defaultDashboardActivity.every((id) => dashboardActivityEvents.some((event) => event.id === id && !event.admin)));
  // Nothing the entries name exists, and their details are missing or unreadable.
  for (const action of actions) log(action, "gone", action === "roster.imported" ? "not json" : action.startsWith("report.") ? { scope: "shared" } : {});
  for (const event of dashboardActivityEvents) {
    const { entries } = await feed("test-admin", [event.id]); assert.equal(entries.length, event.actions.length, event.id);
    for (const entry of entries) { assert.doesNotMatch(entry.text, /made a change|undefined|null|NaN|\bgone\b|\bthe an?\b|\ba a\b/, entry.text); assert.equal(entry.href, undefined); }
  }
  run("DELETE FROM audit_log");
});

test("entries read as sentences with current names, newest first, and link to what they're about", async () => {
  log("meeting.created", "meet1", { occurrences: 1 }); log("attendance.corrected", "c1", { memberId: "m1", meetingId: "meet1", disposition: "excused" }, "test-operator");
  log("discord.contest_resolved", "m1", { meetingId: "meet1", resolution: "approved", reviewNote: "Test private note" }); log("roster.imported", null, { count: 1200 });
  const { entries, omitted } = await feed("test-admin", ["meeting.added", "attendance.corrected", "contest.resolved", "roster.added"]);
  assert.deepEqual(entries.map(({ text, href }) => [text, href]), [
    ["admin@example.test added or updated 1,200 members", undefined],
    ["admin@example.test approved Test Student A's contest for “Test Build Night”", "/meetings/meet1"],
    ["Test Operator marked Test Student A excused for “Test Build Night”", "/meetings/meet1"],
    ["admin@example.test added the meeting “Test Build Night”", "/meetings/meet1"],
  ]);
  assert.equal(omitted, false); assert.equal((await texts("test-admin", ["meeting.added", "roster.added"], 1)).length, 1);
  assert.equal(JSON.stringify(entries).includes("private note"), false);
});

test("an Operator never sees Admin activity, an Admin's email address or another person's private report", async () => {
  log("user.created", "test-operator", { role: "operator" }); log("member_pin.locked", "m1", {}, null);
  log("report.created", "r1", { name: "Test shared report", scope: "shared" }); log("report.created", "r2", { name: "Test private report", scope: "personal" }); log("report.created", "r3", { name: "Test own report", scope: "personal" }, "test-operator");
  const operator = await feed("test-operator", ["user.changed", "pin.changed", "report.changed"]);
  assert.deepEqual(operator.entries.map((entry) => entry.text), ["Test Operator created the report “Test own report”", "An Admin created the report “Test shared report”"]); assert.equal(operator.omitted, true);
  assert.deepEqual(await feed("test-operator", ["user.changed"]), { status: 200, entries: [], omitted: true });
  assert.deepEqual(await texts("test-admin", ["user.changed", "pin.changed"]), ["LancerLogin locked Test Student A's kiosk PIN after too many wrong tries", "admin@example.test added the user Test Operator"]);
  assert.deepEqual(await texts("test-admin", ["report.changed"]), ["admin@example.test created the report “Test private report”", "admin@example.test created the report “Test shared report”"]);
});

test("bulk changes give their count, and ones that changed nothing are left out", async () => {
  run("DELETE FROM audit_log");
  log("meeting.restored", "meet1", { restored: 12, meetingIds: ["meet1"] }); log("meeting.restored", "meet1", { restored: 1, meetingIds: ["meet1"] });
  log("meetings.bulk_deleted", null, { selected: 2, deleted: 0 }); log("roster.bulk_status_changed", null, { active: true, changed: 0 }); log("roster.bulk_status_changed", null, { active: false, changed: 1 });
  assert.deepEqual(await texts("test-admin", ["meeting.changed", "meeting.removed", "roster.changed"]), ["admin@example.test marked 1 member inactive", "admin@example.test restored the meeting “Test Build Night”", "admin@example.test restored 12 meetings"]);
  // First-Admin setup accepts an email address as a username.
  run("UPDATE users SET local_username = 'admin-login@example.test' WHERE id = 'test-admin'");
  assert.deepEqual(await texts("test-operator", ["roster.changed"]), ["An Admin marked 1 member inactive"]); assert.deepEqual(await texts("test-admin", ["roster.changed"]), ["admin-login@example.test marked 1 member inactive"]);
});

test("a request needs known limits, and activity this version doesn't know is left out", async () => {
  for (const [events, limit] of [[[], 5], [["meeting.added"], 0], [["meeting.added"], 26], [["meeting.added"], "x"], [Array.from({ length: 21 }, (_, index) => `test.${index}`), 5]] as const) assert.equal((await feed("test-admin", [...events], limit)).status, 400);
  assert.deepEqual(await feed("test-admin", ["later.event"]), { status: 200, entries: [], omitted: true });
});
