// quick-check: covers apps/api/migrations/**
// Discord check-in on a real migrated SQLite database: the 0115 upgrade, /checkin and /checkout in Discord under each
// setting, the meeting's check-in code and its wrong-code limit, the meeting page's code endpoint and Discord tags, the
// organization default and each meeting's choice, and backup schema 57. All data here is synthetic.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { generateKeyPairSync, sign } from "node:crypto";
import worker, { type Env } from "../apps/api/src/index.ts";
import { createSessionCodec } from "../apps/api/src/runtime-security.ts";
import { encryptIntegration } from "../apps/api/src/integration-crypto.ts";
import { DISCORD_CHECK_IN_CODE_TRIES } from "../apps/api/src/discord-check-in.ts";
import { applyCoreMigrations, readCoreMigrations } from "./fixtures/d1-database.ts";
import { BackupDatabase, backupClient } from "./fixtures/backup-database.ts";
import { omitContestResubmissionFields } from "./fixtures/backup-versions.ts";

const secret = "A".repeat(43);
const guildId = "123456789012345678";
const discordA = "323456789012345678", discordB = "423456789012345678", discordUnlinked = "523456789012345678";

test("migration 0115 keeps Discord check-in off for existing installations and marks no event as Discord", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const migrations = readCoreMigrations(); const index = migrations.findIndex((file) => file.name === "0115_discord_check_in.sql");
    assert.ok(index > 0);
    applyCoreMigrations(sqlite, migrations.slice(0, index));
    sqlite.exec(`INSERT INTO installations(id,created_at,auth_mode) VALUES ('primary','2026-01-01','local');
      INSERT INTO organization_settings(installation_id,time_zone) VALUES ('primary','UTC');
      INSERT INTO users(id,installation_id,local_username,role,created_at) VALUES ('admin','primary','admin','admin','2026-01-01');
      INSERT INTO members(id,installation_id,external_id,first_name,last_name,created_at) VALUES ('test-a','primary','TEST-A','Test Student','A','2026-01-01');
      INSERT INTO meetings(id,installation_id,title,starts_at,ends_at,created_by,created_at) VALUES ('old','primary','Test Build','2026-09-30T18:00:00.000Z','2026-09-30T20:00:00.000Z','admin','2026-01-01');
      INSERT INTO attendance_events(id,installation_id,member_id,meeting_id,source,occurred_at,kiosk_event_id,action) VALUES ('e1','primary','test-a','old','kiosk','2026-09-30T18:00:00.000Z','k1','check_in');`);
    applyCoreMigrations(sqlite, migrations.slice(index));
    assert.equal(sqlite.prepare("SELECT discord_check_in AS value FROM organization_settings").get()?.value, "off");
    assert.equal(sqlite.prepare("SELECT discord_check_in AS value FROM meetings").get()?.value, null);
    assert.equal(sqlite.prepare("SELECT via FROM attendance_events").get()?.via, null);
    for (const sql of ["UPDATE organization_settings SET discord_check_in = 'maybe'", "UPDATE meetings SET discord_check_in = 'yes'", "UPDATE attendance_events SET via = 'kiosk'", "INSERT INTO discord_check_in_codes(installation_id,meeting_id,code,created_at) VALUES ('primary','old','12345','2026-01-01')"]) assert.throws(() => sqlite.exec(sql), /CHECK/, sql);
    sqlite.exec("INSERT INTO discord_check_in_codes(installation_id,meeting_id,code,created_at) VALUES ('primary','old','0042','2026-01-01')");
    sqlite.exec("PRAGMA foreign_keys = ON; DELETE FROM attendance_events; DELETE FROM meetings");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM discord_check_in_codes").get()?.n, 0, "a deleted meeting's code goes with it");
  } finally { sqlite.close(); }
});

test("with Discord check-in off, /checkin is refused and nothing is recorded", async (context) => {
  const { checkin, events } = await fixture(context);
  assert.equal(await checkin(discordA), "Test Meeting A doesn't allow Discord check-in. Check in at the kiosk.");
  assert.deepEqual(events(), []);
});

test("with Discord check-in on, members check in and out through Discord, and the meeting page shows it", async (context) => {
  const { call, checkin, checkout, events, setMeeting } = await fixture(context);
  await setMeeting({ discordCheckIn: "on" });
  assert.equal(await checkout(discordA), "You haven't checked in to the meeting that is open now. Run /checkin first.");
  assert.equal(await checkin(discordA), "Checked in to **Test Meeting A** at 12:00 PM. Run /checkout when you leave.");
  assert.equal(await checkin(discordA), "You're already checked in to the meeting that is open now.");
  assert.equal(await checkout(discordA), "Checked out of **Test Meeting A** at 12:00 PM.");
  assert.equal(await checkout(discordA), "You've already checked out of this meeting.");
  assert.equal(await checkin(discordUnlinked), "Link your Discord account first: run /pair with your member ID.");
  assert.deepEqual(events(), [{ member: "test-a", action: "check_in", via: "discord", source: "manual" }, { member: "test-a", action: "check_out", via: "discord", source: "manual" }]);
  const page = await (await call("/attendance?meetingId=test-meeting")).json() as { attendance: { externalId: string; disposition: string; checkedInVia: string | null; checkedOutVia: string | null }[] };
  const a = page.attendance.find((row) => row.externalId === "TEST-A")!;
  assert.deepEqual([a.disposition, a.checkedInVia, a.checkedOutVia], ["present", "discord", "discord"]);
});

test("a Discord retry of the same interaction records nothing twice", async (context) => {
  const { interaction, events, setMeeting } = await fixture(context);
  await setMeeting({ discordCheckIn: "on" });
  const payload = { id: "900000000000000001", type: 2, guild_id: guildId, data: { name: "checkin" }, member: { user: { id: discordA } } };
  assert.equal((await interaction(payload)).status, 200); assert.equal((await interaction(payload)).status, 200);
  assert.equal(events().length, 1);
});

test("a meeting that doesn't require a check-out says so, and a check-in alone is present", async (context) => {
  const { call, checkin, setMeeting } = await fixture(context);
  await setMeeting({ discordCheckIn: "on", requireCheckOut: false });
  assert.equal(await checkin(discordA), "Checked in to **Test Meeting A** at 12:00 PM.");
  const page = await (await call("/attendance?meetingId=test-meeting")).json() as { attendance: { externalId: string; disposition: string }[] };
  assert.equal(page.attendance.find((row) => row.externalId === "TEST-A")!.disposition, "present");
});

test("with a meeting code, check-in needs the current code; wrong codes are limited and a new code clears them", async (context) => {
  const { call, checkin, checkout, events, setMeeting } = await fixture(context);
  await setMeeting({ discordCheckIn: "code" });
  assert.equal(await checkin(discordA), "Test Meeting A needs its check-in code. Run /checkin with the code the host shared.");
  const first = await call("/meetings/test-meeting/discord-code"); assert.equal(first.status, 200, await first.clone().text());
  const { code } = await first.json() as { code: string }; assert.match(code, /^\d{4}$/);
  assert.equal((await (await call("/meetings/test-meeting/discord-code")).json() as { code: string }).code, code, "the same code until the host makes a new one");
  const wrong = code === "0000" ? "0001" : "0000";
  for (let attempt = 0; attempt < DISCORD_CHECK_IN_CODE_TRIES; attempt += 1) assert.equal(await checkin(discordB, wrong), "That isn't the check-in code for Test Meeting A. Check the code the host shared.");
  assert.equal(await checkin(discordB, code), "Too many wrong codes for Test Meeting A. Ask the host for a new code.", "even the right code, after the limit");
  assert.equal(await checkin(discordA, ` ${code.slice(0, 2)} ${code.slice(2)} `), "Checked in to **Test Meeting A** at 12:00 PM. Run /checkout when you leave.", "spaces are ignored; other members are unaffected");
  assert.equal(await checkout(discordA), "Checked out of **Test Meeting A** at 12:00 PM.", "check-out needs no code");
  const replaced = await (await call("/meetings/test-meeting/discord-code", {})).json() as { code: string };
  if (replaced.code !== code) assert.equal(await checkin(discordB, code), "That isn't the check-in code for Test Meeting A. Check the code the host shared.", "the old code stops working");
  assert.match(await checkin(discordB, replaced.code), /^Checked in to \*\*Test Meeting A\*\*/, "a new code clears the wrong-code count");
  assert.equal(events().filter((event) => event.action === "check_in").length, 2);
});

test("the code endpoint is only for code meetings while attendance is open", async (context) => {
  const { call, setMeeting, database } = await fixture(context);
  assert.equal((await call("/meetings/test-meeting/discord-code")).status, 409, "the meeting doesn't use a code");
  await setMeeting({ discordCheckIn: "code" });
  database.raw.exec("UPDATE meetings SET starts_at = '2026-09-30T15:00:00.000Z', ends_at = '2026-09-30T17:00:00.000Z' WHERE id = 'test-meeting'");
  assert.equal((await call("/meetings/test-meeting/discord-code")).status, 409, "not yet open");
  assert.equal((await call("/meetings/missing/discord-code")).status, 404);
});

test("the organization default applies to meetings on it, and each meeting's own choice wins", async (context) => {
  const { call, checkin, setMeeting } = await fixture(context);
  const settings = (await (await call("/admin/branding")).json() as { settings: Record<string, unknown> }).settings;
  assert.equal(settings.discordCheckIn, "off");
  assert.equal((await call("/admin/branding", { ...settings, appearance: "dark", logoBackdrop: "auto", discordCheckIn: "on" }, "PATCH")).status, 200);
  assert.deepEqual(await (await call("/meeting-defaults")).json(), { requireCheckOut: true, discordCheckIn: "on" });
  assert.equal((await (await call("/setup/status")).json() as { settings: { discordCheckIn: string } }).settings.discordCheckIn, "on");
  assert.match(await checkin(discordA), /^Checked in to/);
  await setMeeting({ discordCheckIn: "off" });
  assert.match(await checkin(discordB), /doesn't allow Discord check-in/);
  const detail = await (await call("/meetings/test-meeting")).json() as { meeting: { discordCheckIn: string | null; discordCheckInMode: string } };
  assert.deepEqual([detail.meeting.discordCheckIn, detail.meeting.discordCheckInMode], ["off", "off"]);
  for (const discordCheckIn of ["maybe", 1]) {
    assert.equal((await call("/admin/branding", { ...settings, appearance: "dark", logoBackdrop: "auto", discordCheckIn }, "PATCH")).status, 400);
    assert.equal((await call("/meetings", { title: "Test Refused", startsAt: "2026-10-01T18:00:00.000Z", endsAt: "2026-10-01T20:00:00.000Z", discordCheckIn })).status, 400);
  }
});

test("schema 57 backups carry Discord check-in and older backups restore it off", async (context) => {
  const db = new BackupDatabase(); context.after(() => db.raw.close()); const client = backupClient(worker, db);
  db.raw.exec(`UPDATE organization_settings SET discord_check_in = 'code';
    INSERT INTO members(id,installation_id,external_id,first_name,last_name,created_at) VALUES ('test-a','primary','TEST-A','Test Student','A','2026-01-01');
    INSERT INTO meetings(id,installation_id,title,starts_at,ends_at,created_by,created_at,discord_check_in) VALUES ('online','primary','Test Online','2026-01-05T18:00:00.000Z','2026-01-05T20:00:00.000Z','admin','2026-01-01','on');
    INSERT INTO attendance_events(id,installation_id,member_id,meeting_id,source,occurred_at,kiosk_event_id,action,via) VALUES ('e1','primary','test-a','online','manual','2026-01-05T18:00:00.000Z','discord:1','check_in','discord');
    INSERT INTO discord_check_in_codes(installation_id,meeting_id,code,created_at) VALUES ('primary','online','4821','2026-01-05T18:00:00.000Z');`);
  const backup = await client.backup("installation");
  assert.equal(backup.schemaVersion, 58);
  assert.equal(backup.tables.organization_settings[0].discord_check_in, "code");
  assert.equal(backup.tables.meetings.find((row: { id: string }) => row.id === "online").discord_check_in, "on");
  assert.equal(backup.tables.attendance_events.find((row: { id: string }) => row.id === "e1").via, "discord");
  assert.equal("discord_check_in_codes" in backup.tables, false, "codes never travel");
  db.raw.exec("UPDATE organization_settings SET discord_check_in = 'off'; UPDATE meetings SET discord_check_in = NULL; UPDATE attendance_events SET via = NULL");
  const restored = await client.restore(backup); assert.equal(restored.status, 200, await restored.clone().text());
  assert.deepEqual([db.rows("SELECT discord_check_in AS v FROM organization_settings")[0].v, db.rows("SELECT discord_check_in AS v FROM meetings WHERE id = 'online'")[0].v, db.rows("SELECT via AS v FROM attendance_events WHERE id = 'e1'")[0].v], ["code", "on", "discord"]);
  for (const [table, column, value] of [["organization_settings", "discord_check_in", "maybe"], ["meetings", "discord_check_in", "yes"], ["attendance_events", "via", "kiosk"]] as const) {
    const invalid = structuredClone(backup); const row = invalid.tables[table].find((item: Record<string, unknown>) => table === "organization_settings" || item.id === (table === "meetings" ? "online" : "e1")); row[column] = value;
    assert.equal((await client.restore(invalid)).status, 400, `${table}.${column} ${value}`);
  }
  const legacy = structuredClone(backup); legacy.schemaVersion = 56; omitContestResubmissionFields(legacy);
  const older = await client.restore(legacy); assert.equal(older.status, 200, await older.clone().text());
  assert.deepEqual([db.rows("SELECT discord_check_in AS v FROM organization_settings")[0].v, db.rows("SELECT discord_check_in AS v FROM meetings WHERE id = 'online'")[0].v, db.rows("SELECT via AS v FROM attendance_events WHERE id = 'e1'")[0].v], ["off", null, null]);
});

async function fixture(context: TestContext) {
  context.mock.timers.enable({ apis: ["Date"], now: new Date("2026-09-30T12:00:00Z") });
  context.mock.method(globalThis, "fetch", () => { throw new Error("No live provider access is permitted in this fixture"); });
  const database = new BackupDatabase(); context.after(() => database.raw.close());
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const encrypted = await encryptIntegration({ botToken: "synthetic-bot-token", guildId, channelId: "223456789012345678", publicKey: publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex") }, secret);
  database.raw.prepare("INSERT INTO encrypted_integrations (id, installation_id, provider, ciphertext, iv, verified_at, updated_at) VALUES ('discord-1', 'primary', 'discord', ?, ?, '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')").run(encrypted.ciphertext, encrypted.iv);
  database.raw.exec(`UPDATE installations SET discord_enabled = 1; UPDATE organization_settings SET time_zone = 'UTC';
    INSERT INTO members(id,installation_id,external_id,first_name,last_name,email,discord_user_id,created_at) VALUES
      ('test-a','primary','TEST-A','Test Student','A','test-student-a@example.test','${discordA}','2026-01-01'),
      ('test-b','primary','TEST-B','Test Student','B','test-student-b@example.test','${discordB}','2026-01-01');
    INSERT INTO meetings(id,installation_id,title,starts_at,ends_at,created_by,created_at) VALUES ('test-meeting','primary','Test Meeting A','2026-09-30T11:00:00.000Z','2026-09-30T13:00:00.000Z','admin','2026-01-01');`);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: secret, INTEGRATION_KEY: secret, DB: database } as unknown as Env;
  const cookie = `lancerlogin_session=${await createSessionCodec(secret).issue({ userId: "admin", role: "admin" })}`;
  const call = (path: string, body?: unknown, method?: string) => worker.fetch(new Request(`https://api.example.test${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { ...(body === undefined ? {} : { "content-type": "application/json", origin: env.ALLOWED_ORIGIN }), cookie },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env);
  await call("/health");
  const interaction = (payload: unknown) => {
    const body = JSON.stringify(payload); const timestamp = String(Math.floor(Date.now() / 1000));
    return worker.fetch(new Request("https://api.example.test/discord/interactions", { method: "POST", headers: { "content-type": "application/json", "x-signature-ed25519": sign(null, Buffer.from(timestamp + body), privateKey).toString("hex"), "x-signature-timestamp": timestamp }, body }), env);
  };
  let interactions = 0;
  const command = async (name: string, discordUserId: string, code?: string) => {
    const result = await interaction({ id: String(800000000000000000n + BigInt(interactions += 1)), type: 2, guild_id: guildId, data: { name, ...(code === undefined ? {} : { options: [{ name: "code", type: 3, value: code }] }) }, member: { user: { id: discordUserId } } });
    assert.equal(result.status, 200, await result.clone().text());
    return (await result.json() as { data: { content: string } }).data.content;
  };
  const setMeeting = async (fields: Record<string, unknown>) => {
    const saved = await call("/meetings/test-meeting", { title: "Test Meeting A", startsAt: "2026-09-30T11:00:00.000Z", endsAt: "2026-09-30T13:00:00.000Z", required: true, ...fields }, "PATCH");
    assert.equal(saved.status, 200, await saved.clone().text());
  };
  const events = () => database.rows<{ member: string; action: string; via: string | null; source: string }>("SELECT member_id AS member, action, via, source FROM attendance_events ORDER BY occurred_at, action, id");
  return { database, call, interaction, setMeeting, events, checkin: (user: string, code?: string) => command("checkin", user, code), checkout: (user: string) => command("checkout", user) };
}
