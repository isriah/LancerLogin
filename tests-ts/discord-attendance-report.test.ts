// quick-check: covers apps/api/migrations/**
// The private attendance report's options and message builder (discord-attendance-report.ts), the settings endpoint and
// backup schema 58. All data here is synthetic.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import worker from "../apps/api/src/index.ts";
import { DISCORD_REPORT_MAX_PARTS, defaultDiscordReportOptions, discordAttendanceReportParts, discordReportOptionErrors, parseDiscordReportOptions, type DiscordReportEntry, type DiscordReportOptions } from "../apps/api/src/discord-attendance-report.ts";
import { applyCoreMigrations, readCoreMigrations } from "./fixtures/d1-database.ts";
import { BackupDatabase, backupClient } from "./fixtures/backup-database.ts";
import { omitContestResubmissionFields } from "./fixtures/backup-versions.ts";

const member = (id: string, last: string, labelIds: string[] = []) => ({ id, memberId: `TS${id.toUpperCase()}`, firstName: "Test Student", lastName: last, labelIds });
const a = member("a", "A", ["build"]), b = member("b", "B", ["code"]), c = member("c", "C", ["build", "code"]), d = member("d", "D"), e = member("e", "E", ["build"]);
const labels = new Map([["build", "Test Build Team"], ["code", "Test Programming Team"], ["mentors", "Test Mentors"]]);
const time = (iso: string) => iso.slice(11, 16);
const when = "Meeting date: Dec 8, 2026 · 6:00 PM – 8:00 PM";
const sections = () => ({
  present: [{ member: a, checkedInAt: "2026-12-08T17:58:00Z", checkedOutAt: "2026-12-08T20:02:00Z" }, { member: c, checkedInAt: "2026-12-08T18:20:00Z", discord: true }, { member: d, checkedInAt: "2026-12-08T18:00:00Z", checkedOutAt: "2026-12-08T20:00:00Z", discord: true }] as DiscordReportEntry[],
  absent: [{ member: e }] as DiscordReportEntry[],
  excused: [{ member: b }] as DiscordReportEntry[],
  anomalies: [{ member: c, lateMinutes: 20 }, { member: b, earlyMinutes: 30.25 }] as DiscordReportEntry[],
});
const build = (options: Partial<DiscordReportOptions>, data = sections()) => discordAttendanceReportParts({ title: "Test Build Meeting" }, when, data, { ...defaultDiscordReportOptions, ...options }, labels, time);

test("the default report is today's: anomalies only, under the new name", () => {
  assert.deepEqual(parseDiscordReportOptions("{}"), defaultDiscordReportOptions);
  assert.deepEqual(build({}), [`**Attendance report · Test Build Meeting**\n${when}\n**Anomalies (2)**\n• Test Student B (TSB) · left 30.3 min early\n• Test Student C (TSC) · arrived 20 min late`]);
});

test("chosen sections list their members, say none when empty, and nothing is sent when all are empty", () => {
  const [message] = build({ present: true, absent: true, excused: true });
  assert.match(message!, /\*\*Present \(3\)\*\*\n• Test Student A \(TSA\) · 17:58 – 20:02\n• Test Student C \(TSC\) · 18:20 \(Discord\)\n• Test Student D \(TSD\) · 18:00 – 20:00 \(Discord\)/);
  assert.match(message!, /\*\*Absent \(1\)\*\*\n• Test Student E \(TSE\)\n\*\*Excused \(1\)\*\*\n• Test Student B \(TSB\)\n\*\*Anomalies \(2\)\*\*/);
  assert.match(build({ present: true, excused: true }, { ...sections(), excused: [] })[0]!, /\*\*Excused\*\* · none/);
  assert.deepEqual(build({ anomalies: true }, { ...sections(), anomalies: [] }), [], "no anomalies: nothing is sent, as before");
  assert.deepEqual(build({ present: false, absent: false, excused: false, anomalies: false }), [], "no section chosen");
  assert.deepEqual(build({ absent: true, anomalies: false }, { ...sections(), absent: [] }), []);
});

test("details: times and the Discord mark can each be turned off", () => {
  const [plain] = build({ present: true, anomalies: false, showTimes: false, markDiscord: false });
  assert.match(plain!, /\*\*Present \(3\)\*\*\n• Test Student A \(TSA\)\n• Test Student C \(TSC\)\n• Test Student D \(TSD\)$/);
  assert.match(build({ present: true, anomalies: false, showTimes: false })[0]!, /• Test Student C \(TSC\) \(Discord\)/);
});

test("grouping by chosen labels puts members under each label they hold and the rest under Other", () => {
  const [message] = build({ present: true, absent: true, groupByLabels: true, groupLabelIds: ["build", "code", "gone"] });
  const groups = message!.split("\n\n");
  assert.deepEqual(groups.map((group) => group.split("\n").find((line) => line.startsWith("**__"))), ["**__Test Build Team__**", "**__Test Programming Team__**", "**__Other__**"], "a label that no longer exists is skipped");
  assert.match(groups[0]!, /Present \(2\)\*\*\n• Test Student A[^\n]*\n• Test Student C/);
  assert.match(groups[0]!, /\*\*Absent \(1\)\*\*\n• Test Student E/);
  assert.match(groups[1]!, /Present \(1\)\*\*\n• Test Student C[^\n]*\n\*\*Absent\*\* · none\n\*\*Anomalies \(2\)\*\*\n• Test Student B[^\n]*\n• Test Student C/);
  assert.match(groups[2]!, /\*\*Present \(1\)\*\*\n• Test Student D[^\n]*\n\*\*Absent\*\* · none\n\*\*Anomalies\*\* · none$/);
  assert.equal(build({ present: true, groupByLabels: true, groupLabelIds: [] })[0]!.includes("__Other__"), false, "no chosen labels: not grouped");
});

test("names never carry Discord formatting or mentions, and long reports split into at most five parts", () => {
  const hostile = { member: { ...member("x", "@everyone **bold** <@123> `code`"), firstName: "#channel" }, checkedInAt: "2026-12-08T18:00:00Z" };
  const [message] = build({ present: true, anomalies: false }, { ...sections(), present: [hostile] });
  assert.doesNotMatch(message!, /@|<|`|\*\*bold|#channel/);
  const many = Array.from({ length: 400 }, (_, index) => ({ member: member(`m${index}`, `Member ${String(index).padStart(3, "0")} with a long synthetic name`), checkedInAt: "2026-12-08T18:00:00Z" }));
  const parts = build({ present: true, anomalies: false }, { ...sections(), present: many });
  assert.equal(parts.length, DISCORD_REPORT_MAX_PARTS);
  for (const part of parts) assert.ok(part.length <= 2_000, String(part.length));
  assert.match(parts[1]!, /^\*\*Attendance report · Test Build Meeting \(continued\)\*\*/);
  assert.match(parts.at(-1)!, /… \d+ more lines not shown\.$/);
  const fits = build({ present: true, anomalies: false }, { ...sections(), present: many.slice(0, 60) });
  assert.ok(fits.length > 1 && fits.length < DISCORD_REPORT_MAX_PARTS);
  assert.equal(fits.join("\n").match(/^• /gm)!.length, 60, "every line once, none lost between parts");
});

test("options are parsed leniently and validated strictly", () => {
  assert.deepEqual(parseDiscordReportOptions("not json"), defaultDiscordReportOptions);
  assert.deepEqual(parseDiscordReportOptions({ present: "yes", groupLabelIds: ["a", "a", 3, "b"] }), { ...defaultDiscordReportOptions, groupLabelIds: ["a", "b"] });
  const known = new Set(["a", "b"]);
  assert.deepEqual(discordReportOptionErrors({ present: true, groupLabelIds: ["a"] }, known), []);
  assert.deepEqual(discordReportOptionErrors({ present: "yes" }, known), ["present must be true or false"]);
  assert.deepEqual(discordReportOptionErrors({ groupLabelIds: ["c"] }, known), ["A label to group by no longer exists"]);
  assert.deepEqual(discordReportOptionErrors({ extra: 1 }, known), ["Unknown report option: extra"]);
  assert.deepEqual(discordReportOptionErrors([], known), ["Report options must be an object"]);
  assert.equal(discordReportOptionErrors({ groupLabelIds: Array.from({ length: 26 }, (_, index) => `l${index}`) }, new Set(Array.from({ length: 26 }, (_, index) => `l${index}`))).length, 1);
});

test("migration 0116 gives existing installations today's report and refuses anything but a JSON object", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const migrations = readCoreMigrations(); const index = migrations.findIndex((file) => file.name === "0116_discord_report_options.sql");
    assert.ok(index > 0);
    applyCoreMigrations(sqlite, migrations.slice(0, index));
    sqlite.exec("INSERT INTO installations(id,created_at,auth_mode) VALUES ('primary','2026-01-01','local'); INSERT INTO organization_settings(installation_id,time_zone) VALUES ('primary','UTC');");
    applyCoreMigrations(sqlite, migrations.slice(index));
    assert.equal(sqlite.prepare("SELECT discord_report_options AS value FROM organization_settings").get()?.value, "{}");
    for (const value of ["[]", "not json", "1"]) assert.throws(() => sqlite.prepare("UPDATE organization_settings SET discord_report_options = ?").run(value), /CHECK/, value);
  } finally { sqlite.close(); }
});

test("the settings endpoint keeps the report options, refuses bad ones, and schema 58 backups carry them", async (context) => {
  context.mock.method(globalThis, "fetch", () => { throw new Error("No live provider access is permitted in this fixture"); });
  const db = new BackupDatabase(); context.after(() => db.raw.close()); const client = backupClient(worker, db);
  db.raw.exec("INSERT INTO member_labels(id,installation_id,name,active,created_at) VALUES ('build','primary','Test Build Team',1,'2026-01-01')");
  const read = async () => (await (await client.call("/admin/integrations/discord/anomaly-reports")).json() as { options: DiscordReportOptions }).options;
  assert.deepEqual(await read(), defaultDiscordReportOptions);
  const save = (options: unknown) => client.call("/admin/integrations/discord/anomaly-reports", { enabled: false, options }, "PATCH");
  const saved = await save({ present: true, groupByLabels: true, groupLabelIds: ["build"] }); assert.equal(saved.status, 200, await saved.clone().text());
  assert.deepEqual(await read(), { ...defaultDiscordReportOptions, present: true, groupByLabels: true, groupLabelIds: ["build"] });
  assert.equal((await client.call("/admin/integrations/discord/anomaly-reports", { enabled: false }, "PATCH")).status, 200);
  assert.equal((await read()).present, true, "a save without options keeps them");
  for (const bad of [{ present: "yes" }, { groupLabelIds: ["missing"] }, { surprise: true }]) assert.equal((await save(bad)).status, 400, JSON.stringify(bad));

  const backup = await client.backup("installation");
  assert.equal(backup.schemaVersion, 58);
  assert.deepEqual(JSON.parse(backup.tables.organization_settings[0].discord_report_options), { ...defaultDiscordReportOptions, present: true, groupByLabels: true, groupLabelIds: ["build"] });
  db.raw.exec("UPDATE organization_settings SET discord_report_options = '{}'");
  const restored = await client.restore(backup); assert.equal(restored.status, 200, await restored.clone().text());
  assert.equal((await read()).present, true);
  const invalid = structuredClone(backup); invalid.tables.organization_settings[0].discord_report_options = '{"present":"yes"}';
  assert.equal((await client.restore(invalid)).status, 400);
  const legacy = structuredClone(backup); legacy.schemaVersion = 57; omitContestResubmissionFields(legacy);
  const older = await client.restore(legacy); assert.equal(older.status, 200, await older.clone().text());
  assert.equal(db.rows("SELECT discord_report_options AS value FROM organization_settings")[0].value, "{}", "an older backup restores today's report");
});

test("a report resumed after a failed part posts the parts it first built, even when attendance changed since", async (context) => {
  const { generateKeyPairSync } = await import("node:crypto");
  const { encryptIntegration } = await import("../apps/api/src/integration-crypto.ts");
  const { processDiscordAnomalyReports } = await import("../apps/api/src/worker/discord-notifications.ts");
  const { sessionSecret } = await import("./fixtures/backup-database.ts");
  context.mock.timers.enable({ apis: ["Date"], now: new Date("2026-09-30T20:00:00Z") });
  const db = new BackupDatabase(); context.after(() => db.raw.close());
  const { publicKey } = generateKeyPairSync("ed25519");
  const encrypted = await encryptIntegration({ botToken: "synthetic-bot-token", guildId: "123456789012345678", channelId: "223456789012345678", publicKey: publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex") }, sessionSecret);
  db.raw.prepare("INSERT INTO encrypted_integrations (id, installation_id, provider, ciphertext, iv, verified_at, updated_at) VALUES ('discord-1', 'primary', 'discord', ?, ?, '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')").run(encrypted.ciphertext, encrypted.iv);
  db.raw.exec(`UPDATE installations SET discord_enabled = 1;
    UPDATE organization_settings SET time_zone = 'UTC', discord_anomaly_reports_enabled = 1, discord_anomaly_report_channel_id = '323456789012345678', discord_anomaly_reports_enabled_at = '2026-09-01T00:00:00.000Z', discord_report_options = '{"present":true,"anomalies":false}';
    INSERT INTO meetings(id,installation_id,title,starts_at,ends_at,created_by,created_at) VALUES ('m1','primary','Test Meeting','2026-09-30T17:00:00.000Z','2026-09-30T19:00:00.000Z','admin','2026-01-01');
    WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<60) INSERT INTO members(id,installation_id,external_id,first_name,last_name,created_at) SELECT 'm'||x,'primary','TS'||printf('%03d',x),'Test Student','Member '||printf('%03d',x)||' with a long synthetic surname','2026-01-01' FROM n;
    INSERT INTO attendance_events(id,installation_id,member_id,meeting_id,source,occurred_at,kiosk_event_id,action) SELECT 'e'||id,'primary',id,'m1','kiosk','2026-09-30T17:00:00.000Z','k'||id,'check_in' FROM members WHERE id LIKE 'm%';
    INSERT INTO attendance_events(id,installation_id,member_id,meeting_id,source,occurred_at,kiosk_event_id,action) SELECT 'o'||id,'primary',id,'m1','kiosk','2026-09-30T19:00:00.000Z','ko'||id,'check_out' FROM members WHERE id LIKE 'm%';`);
  const env = { APP_MODE: "configured", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: db } as unknown as Parameters<typeof processDiscordAnomalyReports>[0];
  const posted: string[] = []; let failSecond = true;
  context.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    if (!String(input).endsWith("/channels/323456789012345678/messages")) return Response.json({});
    const content = String(JSON.parse(String(init?.body)).content);
    if (failSecond && posted.length === 1) throw new TypeError("network down");
    posted.push(content); return Response.json({ id: String(1000 + posted.length) });
  });
  await processDiscordAnomalyReports(env, Date.parse("2026-09-30T20:00:00Z"));
  const first = db.rows<{ status: string; messageId: string; partsJson: string }>("SELECT status, message_id AS messageId, parts_json AS partsJson FROM discord_anomaly_reports")[0]!;
  const built = JSON.parse(first.partsJson) as string[];
  assert.ok(built.length > 1, String(built.length)); assert.equal(first.status, "failed"); assert.equal(first.messageId, "1001"); assert.deepEqual(posted, [built[0]]);
  // Attendance changes before the retry: half the members are now absent, which would rebuild a much shorter report.
  db.raw.exec("DELETE FROM attendance_events WHERE member_id IN (SELECT id FROM members WHERE id LIKE 'm%' AND CAST(substr(id, 2) AS INTEGER) > 30); UPDATE discord_anomaly_reports SET updated_at = '2026-09-30T00:00:00.000Z'");
  failSecond = false;
  await processDiscordAnomalyReports(env, Date.parse("2026-09-30T20:00:00Z"));
  assert.deepEqual(posted, built, "every part exactly once, as first built");
  assert.equal(db.rows("SELECT status FROM discord_anomaly_reports")[0]!.status, "delivered");
});

test("a saved group label deleted since never blocks a save, and names cannot become links", async (context) => {
  context.mock.method(globalThis, "fetch", () => { throw new Error("No live provider access is permitted in this fixture"); });
  const db = new BackupDatabase(); context.after(() => db.raw.close()); const client = backupClient(worker, db);
  db.raw.exec(`INSERT INTO member_labels(id,installation_id,name,active,created_at) VALUES ('build','primary','Test Build Team',1,'2026-01-01');
    UPDATE organization_settings SET discord_report_options = '{"groupByLabels":true,"groupLabelIds":["build","gone"]}'`);
  const saved = await client.call("/admin/integrations/discord/anomaly-reports", { enabled: false, options: { groupByLabels: true, groupLabelIds: ["build", "gone"] } }, "PATCH");
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.deepEqual((await saved.json() as { options: DiscordReportOptions }).options.groupLabelIds, ["build"], "the deleted label is dropped");
  assert.equal((await client.call("/admin/integrations/discord/anomaly-reports", { enabled: false, options: { groupLabelIds: ["build", "new-unknown"] } }, "PATCH")).status, 400, "a newly added unknown label is still refused");
  const [message] = build({ present: true, anomalies: false }, { ...sections(), present: [{ member: { ...member("z", "[Test Student](https://evil.example.test)") } }] });
  assert.doesNotMatch(message!, /\[|\]|\(https/);
});
