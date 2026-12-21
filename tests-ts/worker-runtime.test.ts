// Worker runtime routes, settings, Discord, kiosks, calendars and backups that need no plugin, run without composing one. The Outreach-dependent cases are the Outreach plugin's own, in its core-tests/tests-ts/outreach/worker-runtime.ts, overlaid when it is composed (scripts/plugin-core-tests.mjs).
import { defaultDiscordReportOptions } from "../apps/api/src/discord-attendance-report.ts";
import { omitContestResubmissionFields } from "./fixtures/backup-versions.ts";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import worker, { registeredCoreSchedulerJobs, registeredModuleSchedulerJobs, type Env } from "../apps/api/src/index.ts";
import { resetReleaseCaches } from "../apps/api/src/release-discovery.ts";
const schedulerJobIds = [...registeredCoreSchedulerJobs, ...registeredModuleSchedulerJobs].map((job) => job.id);
/** A scheduledTime whose pass starts with this job. */
const schedulerSlotFor = (jobId: string) => schedulerJobIds.indexOf(jobId) * 300_000;
import { createSessionCodec, createSignedStateCodec } from "../apps/api/src/runtime-security.ts";
import { localSignIn, passwordCredential, randomKey, storedPassword } from "./fixtures/passwords.ts";
import { encryptIntegration } from "../apps/api/src/integration-crypto.ts";
import { defaultReportDefinition } from "../apps/api/src/report-builder.ts";
import { FakeDatabase, request, seedInstallationBackupFoundation, sessionCookie, sessionSecret, sessionUserLookup, setupCode, setupCodeHash } from "./fixtures/worker-fake-database.ts";

/** Every statement the fake ran: on its own, or inside a batch that writes. */
const everyCall = (database: FakeDatabase) => [...database.calls, ...database.batches.flat()];
function seedPolicy(database: FakeDatabase, options: {
  members?: Record<string, unknown>[]; meetings?: Record<string, unknown>[]; labels?: Record<string, unknown>[];
  changes?: Record<string, unknown>[]; targets?: Record<string, unknown>[]; rules?: Record<string, unknown>[]; audience?: Record<string, unknown>[];
  events?: Record<string, unknown>[]; corrections?: Record<string, unknown>[]; baseline?: string | null;
} = {}) {
  database.lists.set("SELECT id, external_id AS memberId, first_name AS firstName", options.members ?? []);
  database.lists.set("SELECT id, name, active, formula_enabled AS formulaEnabled FROM member_labels", options.labels ?? []);
  database.lists.set("SELECT l.id, l.name, l.active, l.formula_enabled AS formulaEnabled, (SELECT printf", options.labels ?? []);
  database.lists.set("SELECT member_id AS memberId, label_id AS labelId, action, effective_date AS effectiveDate", options.changes ?? []);
  database.lists.set("rule_type AS ruleType, threshold_percent AS thresholdPercent", options.rules ?? []);
  database.lists.set("SELECT id, label_id AS labelId, starts_on AS startsOn", options.targets ?? []);
  database.lists.set("SELECT id, title, starts_at AS startsAt, ends_at AS endsAt, required, attendance_weight AS attendanceWeight", options.meetings ?? []);
  database.lists.set("SELECT meeting_id AS meetingId, label_id AS labelId FROM meeting_audience_labels", options.audience ?? []);
  database.lists.set("SELECT e.meeting_id AS meetingId, e.member_id AS memberId", options.events ?? []);
  database.lists.set("SELECT c.meeting_id AS meetingId, c.member_id AS memberId", options.corrections ?? []);
  database.rows.set("SELECT time_zone AS timeZone, late_scan_minutes AS lateScanMinutes, attendance_reporting_starts_on AS baseline", { timeZone: "UTC", lateScanMinutes: 30, baseline: options.baseline ?? null });
  database.rows.set("SELECT attendance_reporting_starts_on AS baseline, time_zone AS timeZone", { timeZone: "UTC", baseline: options.baseline ?? null });
}


const calendarClock = (context: TestContext) => context.mock.timers.enable({ apis: ["Date"], now: new Date("2026-09-30T12:00:00Z") });
// Meeting routes only queue calendar work; the scheduled jobs attendance.google-calendar and attendance.discord-calendar
// deliver it. A cron pass runs every due job, so these tests stub fetch for the other Discord jobs too and assert only the
// calendar requests (Discord's /scheduled-events, Google's calendar API).
const isDiscordCalendarRequest = (url: string) => url.includes("/scheduled-events");
/** One cron pass whose slot starts with this calendar job, the way the scheduler delivers queued calendar work. */
async function calendarDeliveryPass(env: Env, jobId: "attendance.google-calendar" | "attendance.discord-calendar") {
  const originalLog = console.log; console.log = () => {};
  try { await worker.scheduled({ cron: "*/5 * * * *", scheduledTime: schedulerSlotFor(jobId) } as never, env); } finally { console.log = originalLog; }
}
/** A verified, enabled Discord integration, with the channel manager off so the pass's other Discord jobs stay quiet. */
async function configureDiscordCalendar(database: FakeDatabase) {
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678", publicKey: "a".repeat(64) }, sessionSecret);
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, updatedAt: "2026-08-30T00:00:00Z", verifiedAt: "2026-08-30T00:01:00Z", enabled: 1 });
  database.rows.set("discord_channel_manager_enabled AS enabled", { enabled: 0 });
}
/**
 * POST /discord/calendar for meeting-1: the route queues the meeting's Discord upsert in one batch and reports it queued,
 * without any Discord calendar request (`calendarRequests` counts those made so far).
 */
async function queueDiscordCalendarSync(env: Env, database: FakeDatabase, calendarRequests: () => number) {
  const before = calendarRequests();
  const result = await worker.fetch(request("/discord/calendar", { meetingId: "meeting-1" }, { cookie: await sessionCookie("operator") }), env);
  assert.equal(result.status, 200);
  const body = await result.json() as { synced: number; queued: number; skipped: number; failed: number; outcomes: Array<{ meetingId: string; status: string }> };
  assert.deepEqual({ synced: body.synced, queued: body.queued, skipped: body.skipped, failed: body.failed }, { synced: 0, queued: 1, skipped: 0, failed: 0 });
  assert.deepEqual(body.outcomes.map(({ meetingId, status }) => ({ meetingId, status })), [{ meetingId: "meeting-1", status: "queued" }]);
  assert.ok(database.batches.at(-1)?.some((call) => call.sql.startsWith("INSERT INTO discord_calendar_operations") && call.sql.includes("'upsert'") && call.values.includes('["meeting-1"]')), "the upsert is queued for the meeting");
  assert.equal(calendarRequests(), before, "the route sends nothing to Discord");
  return body;
}
/** What delivery recorded for each failed Discord calendar operation: markDiscordCalendarFailure's operation update binds the retry time and last_error. */
const discordCalendarFailures = (database: FakeDatabase) => database.batches.flat()
  .filter((call) => call.sql.startsWith("UPDATE discord_calendar_operations SET status = CASE WHEN revision = ? THEN 'failed'"))
  .map((call) => ({ meetingId: call.values[9], retryAt: call.values[3], lastError: call.values[7] }));
/** The claims of Discord calendar operations a delivery made (one UPDATE ... SET status = 'processing' each). */
const discordCalendarClaims = (database: FakeDatabase) => database.calls.filter((call) => call.sql.startsWith("UPDATE discord_calendar_operations SET status = 'processing'"));
const signedDiscordInteraction = (payload: unknown, privateKey: KeyObject, rawBody?: string) => {
  const body = rawBody ?? JSON.stringify(payload); const timestamp = String(Math.floor(Date.now() / 1000)); const signature = sign(null, Buffer.from(timestamp + body), privateKey).toString("hex");
  return new Request("https://api.example.test/discord/interactions", { method: "POST", headers: { "content-type": "application/json", "x-signature-ed25519": signature, "x-signature-timestamp": timestamp }, body });
};

test("Worker bootstrap validates input before writing D1", async () => {
  const database = new FakeDatabase();
  const env = { APP_MODE: "unconfigured", ALLOWED_ORIGIN: "https://dashboard.example.test", BOOTSTRAP_CODE_HASH: setupCodeHash, DB: database } as unknown as Env;
  const result = await worker.fetch(request("/setup/bootstrap", { organizationName: "Example" }), env);
  assert.equal(result.status, 400);
  assert.equal(database.batches.length, 0);
});

test("Worker rejects an oversized body even without a content-length header", async () => {
  const database = new FakeDatabase();
  const env = { APP_MODE: "unconfigured", ALLOWED_ORIGIN: "https://dashboard.example.test", BOOTSTRAP_CODE_HASH: setupCodeHash, DB: database } as unknown as Env;
  const oversized = new Request("https://api.example.test/setup/bootstrap", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ organizationName: "x".repeat(262_145) }) });
  assert.equal(oversized.headers.has("content-length"), false);
  assert.equal((await worker.fetch(oversized, env)).status, 413);
  assert.equal(database.batches.length, 0);
});

test("first setup rejects simple cross-origin media types before any D1 write", async () => {
  const database = new FakeDatabase();
  const env = { APP_MODE: "unconfigured", ALLOWED_ORIGIN: "https://dashboard.example.test", BOOTSTRAP_CODE_HASH: setupCodeHash, DB: database } as unknown as Env;
  const hostile = new Request("https://api.example.test/setup/bootstrap", {
    method: "POST",
    headers: { "content-type": "text/plain", origin: "https://hostile.example.test" },
    body: JSON.stringify({ organizationName: "Taken over", timeZone: "UTC", authMode: "local", localUsername: "attacker", localPassword: "attacker password long enough" }),
  });
  const result = await worker.fetch(hostile, env);
  assert.equal(result.status, 415);
  assert.equal(result.headers.get("access-control-allow-origin"), null);
  assert.equal(database.batches.length, 0);
});

test("first-Admin bootstrap requires the private one-time setup code", async () => {
  const database = new FakeDatabase();
  const env = { APP_MODE: "unconfigured", ALLOWED_ORIGIN: "https://dashboard.example.test", BOOTSTRAP_CODE_HASH: setupCodeHash, DB: database } as unknown as Env;
  const input = { setupCode: "incorrect setup code", organizationName: "Example Club", timeZone: "UTC", authMode: "local", localUsername: "admin", localPasswordKey: await passwordCredential("correct horse battery staple") };
  const result = await worker.fetch(request("/setup/bootstrap", input), env);
  assert.equal(result.status, 403);
  assert.equal(database.batches.length, 0);
});

test("local login applies generic constant-work failure and temporary account locking", async () => {
  const database = new FakeDatabase();
  database.user = { id: "admin-1", role: "admin", passwordHash: await storedPassword("correct horse battery staple"), failedLoginCount: 4 };
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const failed = await worker.fetch(request("/auth/local", { username: "director", key: randomKey() }), env);
  assert.equal(failed.status, 401);
  assert.equal((await failed.json() as { error: string }).error, "Invalid username or password");
  // The count is incremented in SQL, so concurrent failures cannot overwrite each other; the fifth one locks.
  const lock = database.calls.find((call) => call.sql.includes("UPDATE users SET failed_login_count = failed_login_count + 1"));
  assert.ok(lock);
  assert.match(lock.sql, /failed_login_count \+ 1 >= 5 THEN \? ELSE locked_until/);
  assert.ok(Date.parse(String(lock.values[0])) > Date.now());
  assert.equal(lock.values[1], "admin-1");

  const lockedDatabase = new FakeDatabase();
  lockedDatabase.user = { id: "admin-1", role: "admin", passwordHash: "scrypt$unused", lockedUntil: new Date(Date.now() + 60_000).toISOString() };
  const locked = await worker.fetch(request("/auth/local", { username: "director", key: randomKey(), salt: "AQEBAQEBAQEBAQEBAQEBAQ", password: "correct horse battery staple" }), { ...env, DB: lockedDatabase } as unknown as Env);
  assert.equal(locked.status, 401);
  assert.equal((await locked.json() as { error: string }).error, "Invalid username or password");
  assert.equal(lockedDatabase.calls.some((call) => call.sql.startsWith("UPDATE users")), false, "a locked account is refused before hashing or counting");

  const unknownDatabase = new FakeDatabase();
  const unknown = await worker.fetch(request("/auth/local", { username: "unknown", key: randomKey() }), { ...env, DB: unknownDatabase } as unknown as Env);
  assert.equal(unknown.status, 401);
  assert.equal(unknownDatabase.calls.some((call) => call.sql.includes("UPDATE users SET failed_login_count")), false);
});

test("successful local login clears prior failed-login state", async () => {
  const database = new FakeDatabase();
  database.user = { id: "admin-1", role: "admin", passwordHash: await storedPassword("correct horse battery staple"), failedLoginCount: 2 };
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await localSignIn((path, body) => worker.fetch(request(path, body), env), "director", "correct horse battery staple");
  assert.equal(result.status, 200);
  assert.match(result.headers.get("set-cookie") ?? "", /lancerlogin_session=/);
  assert.ok(database.calls.some((call) => call.sql.includes("failed_login_count = 0")));
});

test("Debug mode and scheduler visibility have no server preference: the endpoints are gone and sessions omit debugMode", async () => {
  const database = new FakeDatabase();
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  for (const role of ["admin", "operator"] as const) {
    const cookie = await sessionCookie(role);
    assert.equal((await worker.fetch(request("/auth/preferences", { debugMode: true }, { method: "PATCH", cookie }), env)).status, 404);
    assert.equal((await worker.fetch(request("/admin/preferences", undefined, { cookie }), env)).status, 404);
    assert.equal((await worker.fetch(request("/admin/preferences", { developerSchedulerEnabled: true, expectedRevision: 0 }, { method: "PUT", cookie }), env)).status, 404);
    const session = await worker.fetch(request("/auth/session", undefined, { cookie }), env);
    assert.equal(session.status, 200);
    assert.equal(Object.hasOwn(((await session.json()) as { user: Record<string, unknown> }).user, "debugMode"), false);
  }
  assert.equal(database.calls.some((call) => /debug_mode|user_preferences/.test(call.sql)), false);
});

test("scheduler controls are Admin-only, accept no fields, and work with or without the Durable Object", async () => {
  const database = new FakeDatabase();
  const base = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const admin = await sessionCookie("admin");
  // A cron-only deployment (no binding) reports its status instead of 503.
  const cron = await worker.fetch(request("/admin/scheduler", undefined, { cookie: admin }), base);
  assert.equal(cron.status, 200); assert.equal((await cron.json() as { mode: string }).mode, "cron");
  assert.equal((await worker.fetch(request("/admin/scheduler", undefined, { cookie: await sessionCookie("operator") }), base)).status, 403);
  const seen: string[] = [];
  const env = { ...base, PLATFORM_SCHEDULER: { idFromName(name: string) { assert.equal(name, "primary"); return name; }, get() { return { fetch: async (input: Request) => { seen.push(`${input.method} ${new URL(input.url).pathname}`); return Response.json({ alarm: 1 }); } }; } } } as unknown as Env;
  assert.equal((await worker.fetch(request("/admin/scheduler/start", { interval: 1 }, { method: "POST", cookie: admin }), env)).status, 400);
  const started = await worker.fetch(request("/admin/scheduler/start", {}, { method: "POST", cookie: admin }), env);
  assert.equal(started.status, 200); assert.equal((await started.json() as { enabled: boolean; mode: string }).mode, "durable");
  const status = await worker.fetch(request("/admin/scheduler", undefined, { cookie: admin }), env);
  // Start pokes every job so work the Stop held goes out now; each status read re-arms a lost alarm.
  assert.equal(status.status, 200); assert.deepEqual(seen, ["POST /poke", "POST /watchdog", "POST /watchdog"]);
  assert.ok(database.batches.flat().some((call) => call.values.includes("scheduler.start")), "the Start and its audit row are one batch");
});

test("Google-only bootstrap encrypts OAuth credentials before the first sign-in", async () => {
  const database = new FakeDatabase();
  const env = { APP_MODE: "unconfigured", ALLOWED_ORIGIN: "https://dashboard.example.test", BOOTSTRAP_CODE_HASH: setupCodeHash, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await worker.fetch(request("/setup/bootstrap", { organizationName: "Example Classroom", timeZone: "America/New_York", authMode: "google", adminEmail: "teacher@example.test", googleClientId: "google-client-id", googleClientSecret: "google-client-secret", telemetryAccepted: false }), env);
  assert.equal(result.status, 201);
  const integration = database.batches[0].find((statement) => statement.sql.includes("INSERT INTO encrypted_integrations"));
  assert.ok(integration);
  assert.equal(integration.values.some((value) => String(value).includes("google-client-secret")), false);
  assert.ok(database.batches[0].some((statement) => statement.sql.includes("integration.saved")));
  const installation = database.batches[0].find((statement) => statement.sql.includes("INSERT INTO installations"));
  assert.equal(installation?.values.at(-1), 1);
  assert.equal((await result.text()).includes("google-client-secret"), false);
});

test("Google bootstrap fails before writes when encryption or credentials are unavailable", async () => {
  const database = new FakeDatabase();
  const base = { organizationName: "Example Classroom", timeZone: "America/New_York", authMode: "google", adminEmail: "teacher@example.test", googleClientId: "google-client-id", googleClientSecret: "google-client-secret" };
  const missingKey = await worker.fetch(request("/setup/bootstrap", base), { APP_MODE: "unconfigured", ALLOWED_ORIGIN: "https://dashboard.example.test", BOOTSTRAP_CODE_HASH: setupCodeHash, DB: database } as unknown as Env);
  assert.equal(missingKey.status, 503);
  const missingCredentials = await worker.fetch(request("/setup/bootstrap", { ...base, googleClientSecret: "" }), { APP_MODE: "unconfigured", ALLOWED_ORIGIN: "https://dashboard.example.test", BOOTSTRAP_CODE_HASH: setupCodeHash, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env);
  assert.equal(missingCredentials.status, 400);
  assert.equal(database.batches.length, 0);
});

test("protected setup routes reject anonymous and Operator access", async () => {
  const database = new FakeDatabase();
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  assert.equal((await worker.fetch(request("/admin/branding"), env)).status, 401);
  assert.equal((await worker.fetch(request("/admin/branding", undefined, { cookie: await sessionCookie("operator") }), env)).status, 403);
});

test("only an Admin can read the Discord users not on the roster, with or without Debug mode", async () => {
  const database = new FakeDatabase();
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const path = "/admin/integrations/discord/label-roles/unmatched";
  assert.equal((await worker.fetch(request(path), env)).status, 401);
  assert.equal((await worker.fetch(request(path, undefined, { cookie: await sessionCookie("operator") }), env)).status, 403);
  // The Labels page reads it for any Admin: the route takes no Debug mode flag and makes no Discord call.
  const result = await worker.fetch(request(path, undefined, { cookie: await sessionCookie("admin") }), env);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { labels: [] });
});

test("only an Admin can discover the private deployment updater", async () => {
  const database = new FakeDatabase();
  const workflowUrl = "https://github.com/example/private-deployment/actions/workflows/provision-template.yml";
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, UPDATE_WORKFLOW_URL: workflowUrl, DB: database } as unknown as Env;
  assert.equal((await worker.fetch(request("/admin/update-info"), env)).status, 401);
  assert.equal((await worker.fetch(request("/admin/update-info", undefined, { cookie: await sessionCookie("operator") }), env)).status, 403);
  const result = await worker.fetch(request("/admin/update-info", undefined, { cookie: await sessionCookie("admin") }), env);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { releaseVersion: "development", workflowUrl });
  // An installation with no deployment workflow still says which release it runs. Its dashboard reads this on every
  // page, so "not set up" is an ordinary answer without a workflow address, not a server error.
  const unconfigured = await worker.fetch(request("/admin/update-info", undefined, { cookie: await sessionCookie("admin") }), { ...env, UPDATE_WORKFLOW_URL: undefined } as unknown as Env);
  assert.equal(unconfigured.status, 200);
  assert.deepEqual(await unconfigured.json(), { releaseVersion: "development" });
});

test("only an Admin can change settings, dashboard access, or queue kiosk updates", async () => {
  const database = new FakeDatabase();
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const cookie = await sessionCookie("operator");
  const branding = { organizationName: "Example Arts Club", primaryColor: "#123456", secondaryColor: "#abcdef", appearance: "dark", logoBackdrop: "auto", lateScanMinutes: 30, discordContestWindowHours: 24 };
  assert.equal((await worker.fetch(request("/admin/branding", branding, { method: "PATCH", cookie }), env)).status, 403);
  assert.equal((await worker.fetch(request("/admin/users", undefined, { cookie }), env)).status, 403);
  assert.equal((await worker.fetch(request("/admin/kiosks/kiosk-1/commands", { command: "install_latest" }, { cookie }), env)).status, 403);
});

test("protected routes immediately honor account deactivation and role changes", async () => {
  const deactivated = new FakeDatabase();
  deactivated.rows.set(sessionUserLookup, null);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: deactivated } as unknown as Env;
  assert.equal((await worker.fetch(request("/meetings", undefined, { cookie: await sessionCookie("operator") }), env)).status, 401);

  const changed = new FakeDatabase();
  changed.rows.set(sessionUserLookup, { id: "admin-1", role: "operator" });
  const staleAdmin = await sessionCookie("admin");
  assert.equal((await worker.fetch(request("/admin/branding", undefined, { cookie: staleAdmin }), { ...env, DB: changed } as unknown as Env)).status, 403);
  assert.equal((await worker.fetch(request("/meetings", undefined, { cookie: staleAdmin }), { ...env, DB: changed } as unknown as Env)).status, 200);
});

test("stored meeting templates remain readable but template mutations are unavailable", async () => {
  const database = new FakeDatabase();
  database.lists.set("FROM meeting_templates", [{ id: "template-1", name: "Practice", title: "Practice meeting" }]);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const cookie = await sessionCookie("operator");
  const stored = await worker.fetch(request("/meeting-templates", undefined, { cookie }), env);
  assert.equal(stored.status, 200);
  assert.deepEqual(await stored.json(), { templates: [{ id: "template-1", name: "Practice", title: "Practice meeting" }] });
  assert.equal((await worker.fetch(request("/meeting-templates", { name: "New template" }, { cookie }), env)).status, 404);
  assert.equal((await worker.fetch(request("/meeting-templates/template-1", undefined, { method: "DELETE", cookie }), env)).status, 404);
  assert.equal(database.calls.some((call) => /(?:INSERT INTO|UPDATE|DELETE FROM) meeting_templates/.test(call.sql)), false);
});

test("branding stores a bounded image asset in D1 and rejects remote logo URLs", async () => {
  const database = new FakeDatabase();
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const cookie = await sessionCookie("admin");
  const base = { organizationName: "Example Arts Club", subtitle: "Create together", primaryColor: "#123456", secondaryColor: "#abcdef", appearance: "dark", logoBackdrop: "auto", lateScanMinutes: 30, discordContestWindowHours: 24 };
  const remote = await worker.fetch(request("/admin/branding", { ...base, logoData: "https://example.test/logo.png" }, { method: "PATCH", cookie }), env);
  assert.equal(remote.status, 400);
  const logoData = `data:image/png;base64,${Buffer.from("small-logo").toString("base64")}`;
  const saved = await worker.fetch(request("/admin/branding", { ...base, logoData }, { method: "PATCH", cookie }), env);
  assert.equal(saved.status, 200);
  const update = database.batches.flat().find((call) => call.sql.includes("UPDATE organization_settings SET"));
  assert.ok(update?.sql.includes("logo_data"));
  assert.ok(update?.values.includes(logoData));
});

test("Admin can set a dated attendance reporting baseline and it is returned with meetings", async () => {
  const database = new FakeDatabase();
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const cookie = await sessionCookie("admin");
  const base = { organizationName: "Example Arts Club", primaryColor: "#123456", secondaryColor: "#abcdef", appearance: "dark", logoBackdrop: "auto", lateScanMinutes: 30, discordContestWindowHours: 24 };
  const invalid = await worker.fetch(request("/admin/branding", { ...base, attendanceReportingStartsOn: "08/26/2026" }, { method: "PATCH", cookie }), env);
  assert.equal(invalid.status, 400);
  const saved = await worker.fetch(request("/admin/branding", { ...base, attendanceReportingStartsOn: "2026-08-26" }, { method: "PATCH", cookie }), env);
  assert.equal(saved.status, 200);
  assert.ok(database.batches.flat().some((call) => call.values.includes("2026-08-26")));
  assert.ok(database.batches.flat().some((call) => call.values.includes("branding.updated")));
  const meetings = await worker.fetch(request("/meetings", undefined, { cookie: await sessionCookie("operator") }), env);
  assert.equal(meetings.status, 200);
  assert.ok(database.calls.some((call) => call.sql.includes("attendance_reporting_starts_on")));
});

test("Admin can configure bounded attendance anomaly thresholds with audit history", async () => {
  const database = new FakeDatabase();
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const cookie = await sessionCookie("admin");
  const base = { organizationName: "Example Arts Club", primaryColor: "#123456", secondaryColor: "#abcdef", appearance: "dark", logoBackdrop: "auto", lateScanMinutes: 30, discordContestWindowHours: 24 };
  assert.equal((await worker.fetch(request("/admin/branding", { ...base, anomalyLateThresholdMinutes: -1, anomalyEarlyThresholdMinutes: 10 }, { method: "PATCH", cookie }), env)).status, 400);
  assert.equal((await worker.fetch(request("/admin/branding", { ...base, anomalyLateThresholdMinutes: 10, anomalyEarlyThresholdMinutes: 1441 }, { method: "PATCH", cookie }), env)).status, 400);
  const saved = await worker.fetch(request("/admin/branding", { ...base, anomalyLateThresholdMinutes: 12, anomalyEarlyThresholdMinutes: 18 }, { method: "PATCH", cookie }), env);
  assert.equal(saved.status, 200);
  const update = database.batches.flat().find((call) => call.sql.includes("anomaly_late_threshold_minutes = COALESCE"));
  assert.ok(update?.values.includes(12));
  assert.ok(update?.values.includes(18));
  const audit = database.batches.flat().find((call) => call.values.includes("branding.updated"));
  assert.match(String(audit?.values.find((value) => typeof value === "string" && value.includes("anomalyLateThresholdMinutes"))), /"anomalyLateThresholdMinutes":12/);
});

test("retired guided-setup checklist routes are no longer served", async () => {
  // The legacy setup wizard was removed; Attendance setup progress lives in platform_module_setup_progress.
  const database = new FakeDatabase();
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const admin = await sessionCookie("admin");
  assert.equal((await worker.fetch(request("/admin/setup/progress", undefined, { method: "GET", cookie: admin }), env)).status, 404);
  assert.equal((await worker.fetch(request("/admin/setup/progress", { step: "branding", completed: true }, { method: "PATCH", cookie: admin }), env)).status, 404);
  assert.equal((await worker.fetch(request("/admin/setup/reset", { confirmation: "RESET ONBOARDING" }, { cookie: admin }), env)).status, 404);
  assert.equal(database.calls.some((call) => /(^|[^_])setup_progress/.test(call.sql)), false);
});

test("Admin roster import is bounded, installation-scoped, and audited", async () => {
  const database = new FakeDatabase();
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await worker.fetch(request("/admin/members", { members: [{ memberId: "A-1", firstName: "Avery", lastName: "Stone", email: "avery@example.test" }] }, { cookie: await sessionCookie("admin") }), env);
  assert.equal(result.status, 201);
  const memberInsert = database.batches.flat().find((call) => call.sql.includes("INSERT INTO members"));
  assert.ok(memberInsert);
  assert.equal(memberInsert.sql.includes("attendance_required_from"), false, "Core roster imports do not own Attendance participation dates");
  assert.equal(database.batches.at(-1)?.length, 2);
  assert.ok(database.batches.at(-1)?.[0].sql.includes("installation_id"));
  assert.ok(database.batches.at(-1)?.[1].sql.includes("roster.imported"));
});

test("pairing returns a one-time code while D1 receives only its hash", async () => {
  const database = new FakeDatabase();
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await worker.fetch(request("/admin/pairing-codes", { kioskName: "Front desk" }, { cookie: await sessionCookie("admin") }), env);
  assert.equal(result.status, 201);
  const body = await result.json() as { code: string; workerApiUrl: string };
  assert.equal(body.workerApiUrl, "https://api.example.test");
  const insert = database.batches.at(-1)?.find((statement) => statement.sql.includes("INSERT INTO pairing_codes"));
  assert.ok(insert);
  assert.notEqual(insert.values[1], body.code);
  assert.match(String(insert.values[1]), /^[A-Za-z0-9_-]{43}$/);
});

test("multi-kiosk pairing preserves existing credentials and rejects duplicate active names", async () => {
  const database = new FakeDatabase();
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const created = await worker.fetch(request("/admin/pairing-codes", { kioskName: "Workshop entrance" }, { cookie: await sessionCookie("admin") }), env);
  assert.equal(created.status, 201);

  const code = (await created.json() as { code: string }).code;
  database.rows.set("FROM pairing_codes", { id: "pairing-1" });
  const redeemed = await worker.fetch(request("/kiosk/pair", { code, kioskName: "Workshop entrance" }), env);
  assert.equal(redeemed.status, 201);
  assert.equal((await redeemed.clone().json() as { pairingId: string }).pairingId, "pairing-1");
  const batch = database.batches.at(-1) ?? [];
  assert.equal(batch.some((statement) => statement.sql.includes("UPDATE kiosks SET active = 0")), false);
  const insertIndex = batch.findIndex((statement) => statement.sql.includes("INSERT INTO kiosks"));
  assert.ok(insertIndex >= 0);
  assert.match(batch[insertIndex]!.sql, /pairing_bound/); assert.ok(batch[insertIndex]!.sql.includes(", 1 WHERE"));

  const duplicateDatabase = new FakeDatabase();
  duplicateDatabase.rows.set("active = 1 AND lower(name) = lower(?)", { id: "kiosk-existing", name: "Workshop entrance", lastSeenAt: new Date().toISOString() });
  const duplicateEnv = { ...env, DB: duplicateDatabase } as unknown as Env;
  const duplicate = await worker.fetch(request("/admin/pairing-codes", { kioskName: "Workshop entrance" }, { cookie: await sessionCookie("admin") }), duplicateEnv);
  assert.equal(duplicate.status, 409);
  assert.deepEqual(await duplicate.json(), { error: "An active kiosk already uses that name. Choose a distinct device name.", code: "kiosk_name_in_use" });
});

test("web kiosk codes are 8 characters, carry their name and kind, and cancel only earlier web codes", async () => {
  const database = new FakeDatabase();
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const created = await worker.fetch(request("/admin/pairing-codes", { kioskName: "Test Web Kiosk A", kind: "web" }, { cookie: await sessionCookie("admin") }), env);
  assert.equal(created.status, 201);
  const body = await created.json() as { code: string; displayCode: string; kind: string; kioskName: string; expiresAt: string; workerApiUrl?: string };
  assert.match(body.code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
  assert.equal(body.displayCode, `${body.code.slice(0, 4)}-${body.code.slice(4)}`);
  assert.equal(body.kind, "web"); assert.equal(body.kioskName, "Test Web Kiosk A"); assert.ok(Date.parse(body.expiresAt) > Date.now()); assert.equal(body.workerApiUrl, undefined);
  const batch = database.batches.at(-1) ?? [];
  const insert = batch.find((statement) => statement.sql.includes("INSERT INTO pairing_codes"));
  assert.equal(insert?.values[1], createHash("sha256").update(body.code).digest("base64url"));
  assert.deepEqual(insert?.values.slice(5, 8), ["hardware", "web", "Test Web Kiosk A"]);
  const cancel = batch.find((statement) => statement.sql.startsWith("DELETE FROM pairing_codes"));
  assert.match(cancel!.sql, /kiosk_kind = \?/); assert.deepEqual(cancel?.values.slice(0, 2), ["hardware", "web"]);
  const pi = await (await worker.fetch(request("/admin/pairing-codes", { kioskName: "Test Pi Kiosk B" }, { cookie: await sessionCookie("admin") }), env)).json() as { code: string; kind: string; displayCode?: string };
  assert.equal(pi.kind, "pi"); assert.equal(pi.code.length, 12); assert.equal(pi.displayCode, undefined);
  assert.deepEqual(database.batches.at(-1)?.find((statement) => statement.sql.includes("INSERT INTO pairing_codes"))?.values.slice(5, 8), ["hardware", "pi", null]);
  assert.equal((await worker.fetch(request("/admin/pairing-codes", { kioskName: "Test Web Kiosk C", kind: "tablet" }, { cookie: await sessionCookie("admin") }), env)).status, 400);
  assert.equal((await worker.fetch(request("/admin/pairing-codes", { kioskName: "Test Web Kiosk C", kind: "web", purpose: "simulator" }, { cookie: await sessionCookie("admin") }), env)).status, 400);
});

test("web pairing takes only the code, case and dash insensitive, and creates a web kiosk on member ID entry", async () => {
  const database = new FakeDatabase();
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  database.rows.set("FROM pairing_codes WHERE", (sql: string, values: unknown[]) => sql.includes("kiosk_kind = ?") && values[0] === "web" && values[1] === createHash("sha256").update("K7Q2M9XD").digest("base64url") ? { id: "pairing-web", kioskName: "Test Web Kiosk A" } : undefined);
  const paired = await worker.fetch(request("/kiosk/pair", { code: " k7q2-m9xd " }), env);
  assert.equal(paired.status, 201, await paired.clone().text());
  const body = await paired.json() as { kioskId: string; kioskToken: string; pairingId: string; name: string; kind: string };
  assert.equal(body.pairingId, "pairing-web"); assert.equal(body.name, "Test Web Kiosk A"); assert.equal(body.kind, "web"); assert.ok(body.kioskToken.length >= 40);
  const insert = database.batches.at(-1)?.find((statement) => statement.sql.includes("INSERT INTO kiosks"));
  assert.match(insert!.sql, /kind, configured_authentication_method, authentication_method, member_lookup\) SELECT \?, 'primary', \?, \?, \?, \?, 1, 'web', 'member_id', 'member_id', 'entry'/);
  assert.equal(insert?.values[2], "Test Web Kiosk A");
  // A Pi sends its name, and is matched only against Pi codes, so the web code is invalid for it.
  const piWithWebCode = await worker.fetch(request("/kiosk/pair", { code: "K7Q2M9XD", kioskName: "Test Pi Kiosk B" }), env);
  assert.equal(piWithWebCode.status, 401);
  assert.equal(database.calls.filter((call) => call.sql.includes("FROM pairing_codes WHERE")).at(-1)?.values[0], "pi");
  // A web kiosk never matches a Pi code: Pi codes are 12 characters, and the lookup asks only for web codes.
  const before = database.calls.length;
  assert.equal((await worker.fetch(request("/kiosk/pair", { code: "ABCDEFGHJKLM" }), env)).status, 401);
  assert.equal(database.calls.slice(before).some((call) => call.sql.includes("FROM pairing_codes WHERE")), false);
  assert.equal((await worker.fetch(request("/kiosk/pair", { code: "K7Q2-M9XE" }), env)).status, 401);
  assert.equal((await worker.fetch(request("/kiosk/pair", { code: "K7Q2M9XD", kioskName: "" }), env)).status, 400);
});

test("a name in use offers Retire and replace only for a kiosk that stopped checking in", async () => {
  const cookie = await sessionCookie("admin");
  const setup = (lastSeenAt: string | null) => {
    const database = new FakeDatabase();
    database.rows.set("active = 1 AND lower(name) = lower(?)", { id: "kiosk-old", name: "Test Web Kiosk A", lastSeenAt });
    return { database, env: { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env };
  };
  const create = (env: Env, input: Record<string, unknown>) => worker.fetch(request("/admin/pairing-codes", { kioskName: "test web kiosk a", kind: "web", ...input }, { cookie }), env);
  const recent = setup(new Date(Date.now() - 9 * 60_000).toISOString());
  const live = await create(recent.env, {});
  assert.equal(live.status, 409); assert.deepEqual(await live.json(), { error: "An active kiosk already uses that name. Choose a distinct device name.", code: "kiosk_name_in_use" });
  const refused = await create(recent.env, { replaceKioskId: "kiosk-old" });
  assert.equal(refused.status, 409); assert.equal((await refused.json() as { code: string }).code, "kiosk_not_replaceable");
  assert.equal(recent.database.batches.length, 0);

  for (const lastSeenAt of [null, new Date(Date.now() - 11 * 60_000).toISOString()]) {
    const stale = setup(lastSeenAt);
    const offered = await create(stale.env, {});
    assert.equal(offered.status, 409); assert.deepEqual(await offered.json(), { error: "An active kiosk already uses that name. Choose a distinct device name.", code: "kiosk_name_in_use", replaceableKioskId: "kiosk-old" });
    assert.equal((await create(stale.env, { replaceKioskId: "kiosk-other" })).status, 409);
    assert.equal(stale.database.batches.length, 0);
    const replaced = await create(stale.env, { replaceKioskId: "kiosk-old" });
    assert.equal(replaced.status, 201, await replaced.clone().text());
    const batch = stale.database.batches.at(-1) ?? [];
    // The old kiosk is retired as Retire kiosk does, in the same batch, and only while it is still silent.
    assert.match(batch[0]!.sql, /^UPDATE kiosks SET active = 0, fingerprint_link_review = NULL WHERE installation_id = 'primary' AND id = \? AND active = 1 AND \(last_seen_at IS NULL OR last_seen_at < \?\)/); assert.equal(batch[0]!.values[0], "kiosk-old");
    assert.ok(batch[1]!.sql.includes("INSERT INTO audit_log") && batch[1]!.values.includes("kiosk.replaced") && batch[1]!.values.includes("kiosk-old"));
    assert.ok(batch.slice(2).every((statement) => statement.values.includes("kiosk-old") || statement.sql.includes("'pairing_code.created'")));
    assert.ok(batch.some((statement) => statement.sql.includes("INSERT INTO pairing_codes")));
  }
  // A kiosk that checks in between the check and the batch keeps its name, and no code is created.
  const raced = setup(null); raced.database.runChangeHandler = (sql) => sql.includes("INSERT INTO pairing_codes") ? 0 : 1;
  const lost = await create(raced.env, { replaceKioskId: "kiosk-old" });
  assert.equal(lost.status, 409); assert.equal((await lost.json() as { code: string }).code, "kiosk_not_replaceable");
});

test("the browser simulator is gone: simulator pairing codes are refused and its route is not found", async () => {
  const database = new FakeDatabase();
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const cookie = await sessionCookie("admin");
  assert.equal((await worker.fetch(request("/admin/pairing-codes", { kioskName: "Browser test", purpose: "simulator" }, { cookie }), env)).status, 400);
  assert.equal(database.batches.length, 0);
  assert.equal((await worker.fetch(request("/admin/simulator", { action: "scan", memberId: "ROSTER-001", meetingId: "meeting-1" }, { cookie }), env)).status, 404);
  assert.equal(database.calls.some((call) => call.sql.includes("simulated_kiosk_sessions")), false);
});

test("invalid optional Discord IDs do not block core roster import", async () => {
  const database = new FakeDatabase();
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await worker.fetch(request("/admin/members", { members: [{ memberId: "1", firstName: "Test Student", lastName: "A", discordUserId: "bad" }] }, { cookie: await sessionCookie("admin") }), env);
  assert.equal(result.status, 201);
  const body = await result.json() as { warnings: string[] };
  assert.match(body.warnings[0], /ignored/);
  const insert = database.batches.at(-1)?.find((call) => call.sql.includes("INSERT INTO members"));
  assert.equal(insert?.values[5], null);
});

test("Admin can rename and retire a kiosk without returning to onboarding", async () => {
  const database = new FakeDatabase(); database.rows.set("SELECT id, name, active FROM kiosks", { id: "kiosk-1", name: "Front desk", active: 1 });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const cookie = await sessionCookie("admin");
  const renamed = await worker.fetch(request("/admin/kiosks/kiosk-1", { name: "Event entrance" }, { method: "PATCH", cookie }), env);
  assert.equal(renamed.status, 200);
  assert.ok(database.calls.some((call) => call.sql.includes("UPDATE kiosks SET name") && call.values.includes("Event entrance")));
  const retired = await worker.fetch(request("/admin/kiosks/kiosk-1", { confirmation: "RETIRE KIOSK" }, { method: "DELETE", cookie }), env);
  assert.equal(retired.status, 200);
  const retirement = database.batches.at(-1) ?? [];
  assert.ok(retirement.some((call) => call.sql.includes("UPDATE kiosks SET active = 0") && call.values.includes("kiosk-1")));
  assert.ok(retirement.some((call) => call.sql.includes("INSERT INTO audit_log") && call.values.includes("kiosk.retired") && call.values.includes("kiosk-1")));

  const duplicateDatabase = new FakeDatabase();
  duplicateDatabase.rows.set("SELECT id, name, active FROM kiosks", { id: "kiosk-1", name: "Front desk", active: 1 });
  duplicateDatabase.rows.set("active = 1 AND id <> ? AND lower(name) = lower(?)", { id: "kiosk-2" });
  const duplicateEnv = { ...env, DB: duplicateDatabase } as unknown as Env;
  const duplicate = await worker.fetch(request("/admin/kiosks/kiosk-1", { name: "Workshop" }, { method: "PATCH", cookie }), duplicateEnv);
  assert.equal(duplicate.status, 409);
  assert.equal(duplicateDatabase.calls.some((call) => call.sql.includes("UPDATE kiosks SET name")), false);
});

test("kiosk authentication configuration is Admin-only, validated, audited, and reported separately from the applied method", async () => {
  const database = new FakeDatabase();
  database.rows.set("SELECT id, kind, configured_authentication_method AS authenticationMethod", { id: "kiosk-1", kind: "pi", authenticationMethod: "qr", memberLookup: "entry" });
  database.lists.set("SELECT id, name, active, last_seen_at AS lastSeenAt", [{ id: "kiosk-1", name: "Front desk", active: 1, authenticationMethod: "fingerprint", configuredAuthenticationMethod: "qr", pairedAt: "2026-09-01T00:00:00.000Z" }]);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const status = await worker.fetch(request("/admin/kiosks", undefined, { cookie: await sessionCookie("admin") }), env);
  assert.equal(status.status, 200);
  assert.deepEqual(await status.json(), { kiosks: [{ id: "kiosk-1", name: "Front desk", active: 1, authenticationMethod: "fingerprint", configuredAuthenticationMethod: "qr", pairedAt: "2026-09-01T00:00:00.000Z", storageDiagnostics: null, fingerprintLinkReview: null, requirePin: false, discordCode: false, discordCodeBackup: "offline" }] });
  assert.equal((await worker.fetch(request("/admin/kiosks/kiosk-1/authentication-method", { authenticationMethod: "nfc" }, { method: "PATCH", cookie: await sessionCookie("operator") }), env)).status, 403);
  assert.equal((await worker.fetch(request("/admin/kiosks/kiosk-1/authentication-method", { authenticationMethod: "camera" }, { method: "PATCH", cookie: await sessionCookie("admin") }), env)).status, 400);
  const updated = await worker.fetch(request("/admin/kiosks/kiosk-1/authentication-method", { authenticationMethod: "nfc" }, { method: "PATCH", cookie: await sessionCookie("admin") }), env);
  assert.equal(updated.status, 200);
  assert.deepEqual(await updated.json(), { kioskId: "kiosk-1", authenticationMethod: "nfc", memberLookup: "entry", requirePin: false, discordCode: false, discordCodeBackup: "offline" });
  assert.ok(database.calls.some((call) => call.sql.includes("UPDATE kiosks SET configured_authentication_method") && call.values[0] === "nfc"));
  assert.ok(database.calls.some((call) => call.sql.includes("INSERT INTO audit_log") && call.values.includes("kiosk.authentication_method_updated") && call.values.every((value) => value !== "raw-private-token")));
});

test("member search is a lookup of the member ID method, and web kiosks accept only member ID", async () => {
  const cookie = await sessionCookie("admin");
  const setup = (kind: "pi" | "web") => {
    const database = new FakeDatabase();
    database.rows.set("SELECT id, kind, configured_authentication_method AS authenticationMethod", { id: "kiosk-1", kind, authenticationMethod: "member_id", memberLookup: "entry" });
    return { database, env: { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env };
  };
  const patch = (env: Env, input: Record<string, unknown>) => worker.fetch(request("/admin/kiosks/kiosk-1/authentication-method", input, { method: "PATCH", cookie }), env);
  const saved = (database: FakeDatabase) => database.calls.filter((call) => call.sql.includes("UPDATE kiosks SET configured_authentication_method")).map((call) => call.values.slice(0, 2));

  const pi = setup("pi");
  const search = await patch(pi.env, { authenticationMethod: "member_id", memberLookup: "search" });
  assert.equal(search.status, 200); assert.deepEqual(await search.json(), { kioskId: "kiosk-1", authenticationMethod: "member_id", memberLookup: "search", requirePin: false, discordCode: false, discordCodeBackup: "offline" });
  assert.deepEqual(await (await patch(pi.env, { authenticationMethod: "member_id" })).json(), { kioskId: "kiosk-1", authenticationMethod: "member_id", memberLookup: "entry", requirePin: false, discordCode: false, discordCodeBackup: "offline" });
  assert.equal((await patch(pi.env, { authenticationMethod: "fingerprint", memberLookup: "search" })).status, 400);
  assert.equal((await patch(pi.env, { authenticationMethod: "fingerprint", memberLookup: "entry" })).status, 400);
  assert.equal((await patch(pi.env, { authenticationMethod: "member_id", memberLookup: "email" })).status, 400);
  assert.equal((await patch(pi.env, { authenticationMethod: "fingerprint" })).status, 200);
  assert.deepEqual(saved(pi.database), [["member_id", "search"], ["member_id", "entry"], ["fingerprint", "entry"]]);
  assert.ok(pi.database.calls.some((call) => call.sql.includes("INSERT INTO audit_log") && String(call.values.find((value) => typeof value === "string" && value.includes("memberLookup"))).includes('"memberLookup":"search"')));

  const web = setup("web");
  for (const authenticationMethod of ["fingerprint", "rfid", "nfc", "qr"]) {
    const refused = await patch(web.env, { authenticationMethod });
    assert.equal(refused.status, 400); assert.equal((await refused.json() as { error: string }).error, "Web kiosks identify members by Discord code, member ID or member search.");
  }
  assert.equal((await patch(web.env, { authenticationMethod: "member_id", memberLookup: "search" })).status, 200);
  assert.deepEqual(saved(web.database), [["member_id", "search"]]);
});

test("paired kiosk receives configured authentication method without credential material", async () => {
  const database = new FakeDatabase();
  database.rows.set("FROM kiosks", { id: "kiosk-1", name: "Front desk", pairingId: "pairing-1", pairingBound: 1, configuredAuthenticationMethod: "member_id" });
  database.rows.set("SELECT organization_name AS organizationName", { organizationName: "Example" });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await worker.fetch(new Request("https://api.example.test/kiosk/config", { headers: { authorization: "Bearer very-secret" } }), env);
  assert.equal(result.status, 200);
  const body = await result.json() as { settings: Record<string, unknown> };
  assert.equal(body.settings.authenticationMethod, "member_id");
  assert.equal("credential" in body.settings, false);
  assert.equal("token" in body.settings, false);
});

test("Admin queues only fixed recovery and latest-stable update commands", async () => {
  const database = new FakeDatabase();
  // The command read names kiosks too (Remove link waits for a held list), so its fragment is matched first.
  database.rows.set("FROM kiosk_commands", { id: "command-1", type: "reload_display", createdAt: "2026-09-01T20:00:00.000Z" });
  database.rows.set("FROM kiosks", { id: "kiosk-1", name: "Front desk", active: 1, releaseVersion: "0.21.0", lastSeenAt: "2026-09-05T12:00:00.000Z" });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const operator = await worker.fetch(request("/admin/kiosks/kiosk-1/commands", { command: "reboot" }, { cookie: await sessionCookie("operator") }), env);
  assert.equal(operator.status, 403);
  const unsupported = await worker.fetch(request("/admin/kiosks/kiosk-1/commands", { command: "run_shell" }, { cookie: await sessionCookie("admin") }), env);
  assert.equal(unsupported.status, 400);
  const queued = await worker.fetch(request("/admin/kiosks/kiosk-1/commands", { command: "reload_display" }, { cookie: await sessionCookie("admin") }), env);
  assert.equal(queued.status, 202);
  assert.ok(database.batches.at(-1)?.some((call) => call.sql.includes("INSERT INTO kiosk_commands") && call.values.includes("reload_display")));
  assert.ok(database.batches.at(-1)?.some((call) => call.sql.includes("'kiosk.command_queued'")));
  const originalFetch = globalThis.fetch;
  resetReleaseCaches();
  globalThis.fetch = async (input, init) => {
    if (String(input) === "https://api.github.com/repos/isriah/LancerLogin/commits/v0.22.0") return Response.json({ sha: "b".repeat(40) });
    assert.equal(String(input), "https://api.github.com/repos/isriah/LancerLogin/releases/latest");
    // GitHub rejects requests without an application User-Agent before returning releases.
    if (!new Headers(init?.headers).get("user-agent")) return new Response("User-Agent required", { status: 403 });
    return new Response(JSON.stringify({ tag_name: "v0.22.0", draft: false, prerelease: false, assets: ["install-lancerlogin.sh", "install-lancerlogin.sh.sha256", "lancerlogin-kiosk-0.22.0-linux-arm64.tar.gz", "lancerlogin-kiosk-0.22.0-linux-arm64.tar.gz.sha256", "lancerlogin-kiosk-0.22.0-linux-armv7.tar.gz", "lancerlogin-kiosk-0.22.0-linux-armv7.tar.gz.sha256"].map(name => ({ name })) }), { headers: { "content-type": "application/json" } });
  };
  try {
    const rejected = await worker.fetch(request("/admin/kiosks/kiosk-1/commands", { command: "install_latest", targetVersion: "v9.9.9", shell: "must-not-store" }, { cookie: await sessionCookie("admin") }), env);
    assert.equal(rejected.status, 400);
    const update = await worker.fetch(request("/admin/kiosks/kiosk-1/commands", { command: "install_latest" }, { cookie: await sessionCookie("admin") }), env);
    assert.equal(update.status, 202);
    const insert = database.batches.at(-1)?.find((call) => call.sql.includes("INSERT INTO kiosk_commands"));
    assert.ok(insert?.values.includes("install_latest"));
    assert.ok(insert?.values.includes("v0.22.0"));
    assert.ok(insert?.values.includes("0.21.0"));
    assert.equal(insert?.values.includes("v9.9.9"), false);
    assert.equal(insert?.values.includes("must-not-store"), false);
  } finally { globalThis.fetch = originalFetch; }

  const headers = { authorization: "Bearer paired-secret" };
  const pending = await worker.fetch(new Request("https://api.example.test/kiosk/commands", { headers }), env);
  assert.deepEqual(await pending.json(), { command: { id: "command-1", type: "reload_display", createdAt: "2026-09-01T20:00:00.000Z" } });
  const completed = await worker.fetch(new Request("https://api.example.test/kiosk/commands/command-1/result", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ success: true, message: "Display reload requested" }) }), env);
  assert.equal(completed.status, 200);
  assert.ok(database.calls.some((call) => call.sql.includes("UPDATE kiosk_commands SET completed_at") && call.values.includes("kiosk-1") && call.values.includes("command-1")));
});

test("web kiosks take only display reload and settings PIN reset commands, and the kiosk list reports kind and lookup", async () => {
  const database = new FakeDatabase();
  database.rows.set("FROM kiosks", { id: "kiosk-web", name: "Test Web Kiosk A", kind: "web", active: 1, releaseVersion: "2.0.0-beta.20" });
  database.lists.set("SELECT id, name, active, last_seen_at AS lastSeenAt", [{ id: "kiosk-web", name: "Test Web Kiosk A", active: 1, kind: "web", memberLookup: "search" }]);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const cookie = await sessionCookie("admin");
  for (const command of ["restart_service", "reboot", "install_latest", "erase_unlinked_fingerprints"]) {
    const refused = await worker.fetch(request("/admin/kiosks/kiosk-web/commands", { command }, { cookie }), env);
    assert.equal(refused.status, 409); assert.equal((await refused.json() as { error: string }).error, "Web kiosks can only reload their display or reset their settings PIN.");
  }
  assert.equal(database.batches.length, 0);
  for (const command of ["reload_display", "reset_network_pin"]) {
    assert.equal((await worker.fetch(request("/admin/kiosks/kiosk-web/commands", { command }, { cookie }), env)).status, 202);
    assert.ok(database.batches.at(-1)?.some((call) => call.sql.includes("INSERT INTO kiosk_commands") && call.values.includes(command)));
  }
  const listed = await (await worker.fetch(request("/admin/kiosks", undefined, { cookie }), env)).json() as { kiosks: { kind: string; memberLookup: string }[] };
  assert.deepEqual(listed.kiosks.map(({ kind, memberLookup }) => ({ kind, memberLookup })), [{ kind: "web", memberLookup: "search" }]);
});

test("latest kiosk update accepts strict stable majors and rejects incomplete releases without fallback", async () => {
  const cookie = await sessionCookie("admin");
  const originalFetch = globalThis.fetch;
  const release = (tag: string) => ({ tag_name: tag, draft: false, prerelease: false, assets: ["install-lancerlogin.sh", "install-lancerlogin.sh.sha256", ...["arm64", "armv7"].flatMap(arch => {
    const archive = `lancerlogin-kiosk-${tag.slice(1)}-linux-${arch}.tar.gz`;
    return [archive, `${archive}.sha256`];
  })].map(name => ({ name })) });
  const cases = [
    ...["v0.24.0", "v1.0.0", "v12.3.45"].map(tag => ({ payload: release(tag), status: 202 })),
    ...["v01.0.0", "v1.00.0", "v1.0.00", "v1.0", "1.0.0", "v1.0.0-beta", "v1.0.0+build", "v1.0.0\n", "v1.0.0/evil"].map(tag => ({ payload: release(tag), status: 503 })),
    { payload: { ...release("v1.0.0"), draft: true }, status: 503 },
    { payload: { ...release("v1.0.0"), prerelease: true }, status: 503 },
    { payload: { ...release("v1.0.0"), draft: undefined }, status: 503 },
    { payload: { ...release("v1.0.0"), prerelease: "false" }, status: 503 },
    { payload: { ...release("v1.0.0"), assets: [] }, status: 503 },
    ...release("v1.0.0").assets.map(missing => ({ payload: { ...release("v1.0.0"), assets: release("v1.0.0").assets.filter(asset => asset.name !== missing.name) }, status: 503 })),
  ];
  try {
    for (const item of cases) {
      const database = new FakeDatabase();
      database.rows.set("FROM kiosks", { id: "kiosk-1", name: "Front desk", active: 1, releaseVersion: "0.23.2" });
      const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, WEB_UPDATE_TOKEN: "synthetic-token", WEB_UPDATE_TOKEN_EXPIRES_AT: new Date(Date.now() + 86_400_000).toISOString(), DB: database } as unknown as Env;
      let calls = 0;
      // Each case starts as a new Worker isolate would: nothing cached, so the feed and the commit are both read.
      resetReleaseCaches();
      globalThis.fetch = async (input, init) => { calls++; assert.equal(String(input), calls === 1 ? "https://api.github.com/repos/isriah/LancerLogin/releases/latest" : `https://api.github.com/repos/isriah/LancerLogin/commits/${item.payload.tag_name}`); assert.equal(new Headers(init?.headers).get("authorization"), "Bearer synthetic-token"); assert.equal(init?.redirect, "manual"); return Response.json(calls === 1 ? item.payload : { sha: "b".repeat(40) }); };
      const result = await worker.fetch(request("/admin/kiosks/kiosk-1/commands", { command: "install_latest" }, { cookie }), env);
      assert.equal(result.status, item.status, JSON.stringify(item.payload));
      assert.equal(calls, item.status === 202 ? 2 : 1);
      const insert = database.batches.at(-1)?.find(call => call.sql.includes("INSERT INTO kiosk_commands"));
      if (item.status === 202) assert.ok(insert?.values.includes(item.payload.tag_name));
      else assert.equal(insert, undefined);
    }
  } finally { globalThis.fetch = originalFetch; }
});

test("a kiosk update that cannot read GitHub says why instead of claiming no release exists", async () => {
  const cookie = await sessionCookie("admin");
  const originalFetch = globalThis.fetch;
  const start = async (answer: () => Response | Promise<Response>) => {
    const database = new FakeDatabase();
    database.rows.set("FROM kiosks", { id: "kiosk-1", name: "Front desk", active: 1, releaseVersion: "0.21.0" });
    const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
    resetReleaseCaches();
    let calls = 0;
    globalThis.fetch = async () => { calls++; return answer(); };
    const result = await worker.fetch(request("/admin/kiosks/kiosk-1/commands", { command: "install_latest" }, { cookie }), env);
    assert.equal(result.status, 503);
    assert.equal(calls, 1);
    assert.equal(database.batches.some(batch => batch.some(call => call.sql.includes("INSERT INTO kiosk_commands"))), false);
    return await result.json() as { error: string; code: string; retryAfterSeconds?: number };
  };
  try {
    const reset = String(Math.floor(Date.now() / 1000) + 30 * 60);
    const quota = await start(() => Response.json({ message: "API rate limit exceeded" }, { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset } }));
    assert.equal(quota.code, "kiosk_release_rate_limited");
    assert.match(quota.error, /^GitHub is limiting release checks right now, so the kiosk update was not started\. Nothing is wrong with the kiosk\. Try again in about (29|30) minutes\. Setting up or refreshing the optional web update token \(Settings > Updates\) signs this server's release checks, which avoids this shared limit\.$/);
    assert.ok(quota.retryAfterSeconds! > 29 * 60 && quota.retryAfterSeconds! <= 30 * 60);
    const throttled = await start(() => new Response("slow down", { status: 429 }));
    assert.equal(throttled.code, "kiosk_release_rate_limited");
    assert.match(throttled.error, /Try again in about a minute\./);
    const offline = await start(() => { throw new TypeError("fetch failed"); });
    assert.equal(offline.code, "kiosk_release_unreachable");
    assert.match(offline.error, /^This server could not reach GitHub to check the release/);
    const malformed = await start(() => new Response("not-json", { status: 200 }));
    assert.equal(malformed.code, "kiosk_release_unreadable");
    assert.match(malformed.error, /^GitHub's answer to the release check could not be read/);
    const none = await start(() => Response.json({ tag_name: "v1.0.0", draft: false, prerelease: false, assets: [] }));
    assert.deepEqual(none, { error: "GitHub's release list was read, but it has no complete official kiosk release on the Stable track, so there is nothing to install yet.", code: "kiosk_release_none" });
    for (const body of [quota, throttled, offline, malformed]) assert.doesNotMatch(body.error, /No compatible|no complete official/i);
  } finally { globalThis.fetch = originalFetch; resetReleaseCaches(); }
});

test("starting kiosk updates costs at most the two GitHub subrequests it did before, and none once the release is cached", async () => {
  const cookie = await sessionCookie("admin");
  const originalFetch = globalThis.fetch;
  const assets = ["install-lancerlogin.sh", "install-lancerlogin.sh.sha256", ...["arm64", "armv7"].flatMap(arch => { const archive = `lancerlogin-kiosk-1.3.0-linux-${arch}.tar.gz`; return [archive, `${archive}.sha256`]; })].map(name => ({ name }));
  const requested: string[] = [];
  globalThis.fetch = async (input) => { requested.push(String(input)); return String(input).includes("/commits/") ? Response.json({ sha: "d".repeat(40) }) : Response.json({ tag_name: "v1.3.0", draft: false, prerelease: false, assets }); };
  const update = async (kioskId: string) => {
    const database = new FakeDatabase();
    database.rows.set("FROM kiosks", { id: kioskId, name: "Front desk", active: 1, releaseVersion: "1.2.0" });
    const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
    const result = await worker.fetch(request(`/admin/kiosks/${kioskId}/commands`, { command: "install_latest" }, { cookie }), env);
    assert.equal(result.status, 202);
    const insert = database.batches.at(-1)?.find(call => call.sql.includes("INSERT INTO kiosk_commands"));
    assert.ok(insert?.values.includes("v1.3.0") && insert.values.includes("d".repeat(40)));
  };
  try {
    resetReleaseCaches();
    await update("kiosk-1");
    assert.deepEqual(requested, ["https://api.github.com/repos/isriah/LancerLogin/releases/latest", "https://api.github.com/repos/isriah/LancerLogin/commits/v1.3.0"]);
    // Updating the rest of the room's kiosks pins the same release and commit without asking GitHub again.
    for (const kioskId of ["kiosk-2", "kiosk-3", "kiosk-4"]) await update(kioskId);
    assert.equal(requested.length, 2);
  } finally { globalThis.fetch = originalFetch; resetReleaseCaches(); }
});

test("kiosk heartbeats durably reconcile requested update releases", async () => {
  const cases = [
    { reported: "0.22.0", before: "0.21.0", requested: "v0.22.0", completedAt: new Date().toISOString(), expected: "succeeded" },
    { reported: "0.23.0", before: "0.21.0", requested: "v0.22.0", completedAt: new Date().toISOString(), expected: "mismatch" },
    { reported: "0.21.0", before: "0.21.0", requested: "v0.22.0", completedAt: new Date(Date.now() - 6 * 60_000).toISOString(), expected: "unchanged" },
  ];
  for (const item of cases) {
    const database = new FakeDatabase();
    database.rows.set("FROM kiosks", { id: "kiosk-1", name: "Front desk" });
    database.rows.set("command_type = 'install_latest'", { id: `update-${item.expected}`, completedAt: item.completedAt, requestedReleaseVersion: item.requested, releaseVersionBefore: item.before });
    const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
    const heartbeat = new Request("https://api.example.test/kiosk/heartbeat", { method: "POST", headers: { authorization: "Bearer very-secret", "content-type": "application/json" }, body: JSON.stringify({ readerOnline: true, releaseVersion: item.reported, pendingEvents: 0, errorCategory: null }) });
    assert.equal((await worker.fetch(heartbeat, env)).status, 200);
    const resolution = database.calls.find((call) => call.sql.includes("SET resolution_status"));
    assert.equal(resolution?.values[0], item.expected);
    assert.equal(resolution?.values[1], item.reported);
  }
});

test("replace roster deactivates omitted members without changing dashboard users", async () => {
  const database = new FakeDatabase();
  database.lists.set("SELECT external_id AS memberId", [{ memberId: "OLD", active: 1 }]);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await worker.fetch(request("/admin/members", { mode: "replace", members: [{ memberId: "NEW", firstName: "New", lastName: "Member" }] }, { cookie: await sessionCookie("admin") }), env);
  assert.equal(result.status, 201);
  const body = await result.json() as { deactivated: number; mode: string };
  assert.equal(body.deactivated, 1);
  assert.equal(body.mode, "replace");
  const batch = database.batches.at(-1) ?? [];
  assert.ok(batch.some((call) => call.sql.includes("UPDATE members SET inactive_periods_json") && call.sql.includes("active = 0")));
  assert.equal(batch.some((call) => call.sql.includes("UPDATE users")), false);
});

test("kiosk heartbeat hashes bearer credentials before D1 lookup", async () => {
  const database = new FakeDatabase();
  database.rows.set("FROM kiosks", { id: "kiosk-1", name: "Front desk" });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const heartbeat = new Request("https://api.example.test/kiosk/heartbeat", { method: "POST", headers: { authorization: "Bearer very-secret", "content-type": "application/json" }, body: JSON.stringify({ readerOnline: true, authenticationMethod: "rfid", releaseVersion: "0.1.0", uptimeSeconds: 3600, networkType: "wifi", networkSignal: 71, lastWifiScanAt: "2026-09-01T19:00:00.000Z", pendingEvents: 2, lastSyncAt: "2026-09-01T20:00:00.000Z", errorCategory: null, rawScan: "must-not-store", credential: "must-not-store" }) });
  const result = await worker.fetch(heartbeat, env);
  assert.equal(result.status, 200);
  const lookup = database.calls.find((call) => call.sql.includes("FROM kiosks"));
  assert.ok(lookup);
  assert.notEqual(lookup.values[0], "very-secret");
  assert.ok(database.calls.some((call) => call.sql.includes("UPDATE kiosks SET last_seen_at")));
  assert.equal(database.calls.some((call) => call.values.includes("must-not-store")), false);
  const healthUpdate = database.calls.find((call) => call.sql.includes("reader_online = ?"));
  assert.deepEqual(healthUpdate?.values.slice(1, 4), [1, "rfid", "0.1.0"]);
  const invalid = new Request("https://api.example.test/kiosk/heartbeat", { method: "POST", headers: { authorization: "Bearer very-secret", "content-type": "application/json" }, body: JSON.stringify({ readerOnline: true, authenticationMethod: "camera", releaseVersion: "0.1.0" }) });
  assert.equal((await worker.fetch(invalid, env)).status, 400);
});

test("the scheduler maintains one multi-device Discord status message, heartbeats do no status work, and reconciliation marks devices offline", async () => {
  const database = new FakeDatabase();
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678" }, sessionSecret);
  database.rows.set("FROM kiosks", { id: "kiosk-1", name: "Front desk", lastSeenAt: new Date().toISOString(), readerOnline: 1, releaseVersion: "0.1.3" });
  database.lists.set("FROM kiosks WHERE installation_id", [
    { id: "kiosk-1", name: "Front desk", lastSeenAt: new Date().toISOString(), readerOnline: 1, releaseVersion: "0.1.3" },
    { id: "kiosk-2", name: "Workshop", lastSeenAt: new Date().toISOString(), readerOnline: 1, releaseVersion: "0.1.3" },
  ]);
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, updatedAt: "2026-08-30T00:00:00Z", verifiedAt: "2026-08-30T00:01:00Z" });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; const outbound: Array<{ input: string; init?: RequestInit }> = [];
  globalThis.fetch = async (input, init) => { outbound.push({ input: String(input), init }); return new Response(JSON.stringify({ id: "message-1" }), { headers: { "content-type": "application/json" } }); };
  try {
    const background: Promise<unknown>[] = [];
    const heartbeat = new Request("https://api.example.test/kiosk/heartbeat", { method: "POST", headers: { authorization: "Bearer very-secret", "content-type": "application/json" }, body: JSON.stringify({ readerOnline: true, releaseVersion: "0.1.3", pendingEvents: 0, lastSyncAt: "2026-09-01T20:00:00.000Z", errorCategory: null }) });
    const result = await worker.fetch(heartbeat, env, { waitUntil: (promise) => background.push(promise) });
    assert.equal(result.status, 200);
    assert.equal(background.length, 1, "the isolate's first module check only: a heartbeat starts no Discord status update");
    await Promise.all(background);
    assert.equal(outbound.length, 0, "a heartbeat sends nothing to Discord");
    assert.equal(database.calls.some((call) => /integration_state|encrypted_integrations|platform_scheduler_state/.test(call.sql)), false, "and reads nothing for the status message");
    // The channel job posts the message on the scheduler's next pass.
    await worker.scheduled({ cron: "*/5 * * * *" }, env);
    assert.equal(outbound.length, 1);
    assert.match(outbound[0].input, /channels\/223456789012345678\/messages$/);
    assert.equal(outbound[0].init?.method, "POST");
    assert.match(String(outbound[0].init?.body), /2 of 2 online.*Front desk.*online.*Workshop.*online/s);
    assert.deepEqual(JSON.parse(String(outbound[0].init?.body)).allowed_mentions, { parse: [] });
    assert.equal(JSON.parse(String(outbound[0].init?.body)).enforce_nonce, true, "a repeated post of the same status is the same message to Discord");
    const stateWrite = everyCall(database).find((call) => call.sql.includes("INSERT INTO integration_state") && call.values.includes("message-1"));
    assert.ok(stateWrite);

    // The tracked row as that write left it; the fake keeps no rows of its own.
    database.rows.set("FROM integration_state", { externalId: "message-1", contentHash: stateWrite.values[2], updatedAt: new Date().toISOString() });
    const manual = await worker.fetch(request("/discord/kiosk-status", {}, { cookie: await sessionCookie("operator") }), env);
    assert.equal(manual.status, 200);
    assert.deepEqual(await manual.json(), { changed: false, messageId: "message-1", online: true, messageUrl: "https://discord.com/channels/123456789012345678/223456789012345678/message-1" });
    assert.ok(database.calls.some((call) => call.values.includes("discord.kiosk_status_updated")));
    const beforeIdlePass = outbound.length;
    await worker.scheduled({ cron: "*/5 * * * *" }, env);
    assert.equal(outbound.length, beforeIdlePass, "an unchanged status checked within the hour sends nothing to Discord");

    database.lists.set("FROM kiosks WHERE installation_id", [
      { id: "kiosk-1", name: "Front desk", lastSeenAt: "2026-08-29T00:00:00Z", readerOnline: 1, releaseVersion: "0.1.3" },
      { id: "kiosk-2", name: "Workshop", lastSeenAt: new Date().toISOString(), readerOnline: 1, releaseVersion: "0.1.3" },
    ]);
    await worker.scheduled({ cron: "*/5 * * * *" }, env);
    assert.equal(outbound.filter(call => call.init?.method !== "GET").length, 2);
    assert.equal(outbound.at(-1)?.init?.method, "PATCH");
    assert.match(String(outbound.at(-1)?.init?.body), /1 of 2 online.*Front desk.*offline.*last seen 2026-08-29.*Workshop.*online/s);
  } finally { globalThis.fetch = originalFetch; }
});

test("missing tracked Discord kiosk status messages are replaced and the new mapping is idempotent", async () => {
  const database = new FakeDatabase();
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678" }, sessionSecret);
  database.lists.set("FROM kiosks WHERE installation_id", [{ id: "kiosk-1", name: "Front desk", lastSeenAt: "2026-08-29T00:00:00Z", readerOnline: 1, releaseVersion: "0.1.3" }]);
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, updatedAt: "2026-08-30T00:00:00Z", verifiedAt: "2026-08-30T00:01:00Z" });
  database.rows.set("FROM integration_state", { externalId: "deleted-message", contentHash: "stale-content" });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; const outbound: Array<{ input: string; init?: RequestInit }> = []; let replacements = 0;
  globalThis.fetch = async (input, init) => {
    outbound.push({ input: String(input), init });
    if (init?.method === "GET") return new Response(JSON.stringify({ id: "replacement-message-1" }), { headers: { "content-type": "application/json" } });
    if (init?.method === "PATCH") return new Response(JSON.stringify({ code: 10_008, message: "Unknown Message" }), { status: 404, headers: { "content-type": "application/json" } });
    replacements += 1;
    return new Response(JSON.stringify({ id: `replacement-message-${replacements}` }), { headers: { "content-type": "application/json" } });
  };
  try {
    const recovered = await worker.fetch(request("/discord/kiosk-status", {}, { cookie: await sessionCookie("operator") }), env);
    assert.equal(recovered.status, 200);
    assert.deepEqual(await recovered.json(), { changed: true, messageId: "replacement-message-1", online: false, messageUrl: "https://discord.com/channels/123456789012345678/223456789012345678/replacement-message-1" });
    assert.equal(outbound.length, 2);
    assert.match(outbound[0].input, /channels\/223456789012345678\/messages\/deleted-message$/);
    assert.equal(outbound[0].init?.method, "PATCH");
    assert.match(outbound[1].input, /channels\/223456789012345678\/messages$/);
    assert.equal(outbound[1].init?.method, "POST");
    assert.deepEqual(JSON.parse(String(outbound[1].init?.body)).allowed_mentions, { parse: [] });

    const replacementWrite = everyCall(database).find((call) => call.sql.includes("INSERT INTO integration_state") && call.values.includes("replacement-message-1"));
    assert.ok(replacementWrite);
    database.rows.set("FROM integration_state", { externalId: "replacement-message-1", contentHash: replacementWrite.values[2], updatedAt: new Date().toISOString() });
    const unchanged = await worker.fetch(request("/discord/kiosk-status", {}, { cookie: await sessionCookie("operator") }), env);
    assert.equal(unchanged.status, 200);
    assert.deepEqual(await unchanged.json(), { changed: false, messageId: "replacement-message-1", online: false, messageUrl: "https://discord.com/channels/123456789012345678/223456789012345678/replacement-message-1" });
    assert.equal(outbound.length, 3, "the persisted replacement should be verified without another write");
    assert.equal(outbound[2].init?.method, "GET");

    database.lists.set("FROM kiosks WHERE installation_id", [{ id: "kiosk-1", name: "Front desk", lastSeenAt: new Date().toISOString(), readerOnline: 1, releaseVersion: "0.1.3" }]);
    await worker.scheduled({ cron: "*/5 * * * *" }, env);
    assert.equal(outbound.length, 5, "scheduled reconciliation should also replace one missing tracked message");
    assert.equal(outbound[3].init?.method, "PATCH");
    assert.equal(outbound[4].init?.method, "POST");
    assert.ok(everyCall(database).some((call) => call.sql.includes("INSERT INTO integration_state") && call.values.includes("replacement-message-2")));
  } finally { globalThis.fetch = originalFetch; }
});

test("Discord kiosk status does not recreate a message for unrelated Discord failures", async () => {
  for (const failure of [
    { status: 404, body: { code: 10_003, message: "Unknown Channel" } },
    { status: 500, body: { message: "Internal Server Error" } },
  ]) {
    const database = new FakeDatabase();
    const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678" }, sessionSecret);
    database.lists.set("FROM kiosks WHERE installation_id", [{ id: "kiosk-1", name: "Front desk", lastSeenAt: "2026-08-29T00:00:00Z", readerOnline: 1, releaseVersion: "0.1.3" }]);
    database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, updatedAt: "2026-08-30T00:00:00Z", verifiedAt: "2026-08-30T00:01:00Z" });
    database.rows.set("FROM integration_state", { externalId: "tracked-message", contentHash: "stale-content" });
    const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
    const originalFetch = globalThis.fetch; let outbound = 0;
    globalThis.fetch = async () => { outbound += 1; return new Response(JSON.stringify(failure.body), { status: failure.status, headers: { "content-type": "application/json" } }); };
    try {
      const result = await worker.fetch(request("/discord/kiosk-status", {}, { cookie: await sessionCookie("operator") }), env);
      assert.equal(result.status, 502);
      assert.match((await result.json() as { error: string }).error, new RegExp(`\\(${failure.status}\\)`));
      assert.equal(outbound, 1);
      assert.equal(database.calls.some((call) => call.sql.includes("INSERT INTO integration_state")), false);
    } finally { globalThis.fetch = originalFetch; }
  }
});

test("Admins manage ordered meeting-weight categories while Operators receive only active choices", async () => {
  const database = new FakeDatabase(); const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env; const admin = await sessionCookie("admin"); const operator = await sessionCookie("operator");
  database.lists.set("SELECT id, name, weight, minimum_duration_minutes AS minimumDurationMinutes", [{ id: "weight-2", name: "Long", weight: 2, minimumDurationMinutes: 180, position: 0, active: 1 }]);
  assert.equal((await worker.fetch(request("/meeting-weight-categories", undefined, { cookie: operator }), env)).status, 200);
  assert.equal((await worker.fetch(request("/admin/meeting-weight-categories", { name: "Blocked", weight: 2 }, { cookie: operator }), env)).status, 403);
  assert.equal((await worker.fetch(request("/admin/meeting-weight-categories", { name: "Invalid", weight: 0 }, { cookie: admin }), env)).status, 400);
  database.rows.set("COALESCE(MAX(position)", { position: 0 });
  const created = await worker.fetch(request("/admin/meeting-weight-categories", { name: "Extended rehearsal", weight: 2.5, minimumDurationMinutes: 180 }, { cookie: admin }), env);
  assert.equal(created.status, 201); const createBatch = database.batches.at(-1) ?? []; const insert = createBatch.find((call) => call.sql.includes("INSERT INTO meeting_weight_categories")); assert.ok(insert); assert.deepEqual(insert.values.slice(1, 5), ["Extended rehearsal", 2.5, 180, 1]); assert.ok(createBatch.some((call) => call.sql.includes("meeting_weight_category.created")));
  database.lists.set("SELECT id FROM meeting_weight_categories", [{ id: "weight-2" }, { id: "weight-3" }]);
  const reordered = await worker.fetch(request("/admin/meeting-weight-categories/order", { orderedIds: ["weight-3", "weight-2"] }, { method: "PATCH", cookie: admin }), env); assert.equal(reordered.status, 200); assert.equal(database.batches.at(-1)?.filter((call) => call.sql.includes("UPDATE meeting_weight_categories SET position")).length, 2);
});

test("category edits and retirement do not rewrite historical meeting snapshots", async () => {
  const database = new FakeDatabase(); database.rows.set("SELECT id, name, weight, minimum_duration_minutes AS minimumDurationMinutes, position, active FROM meeting_weight_categories", { id: "weight-2", name: "Long", weight: 2, minimumDurationMinutes: 180, position: 0, active: 1 });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env; const admin = await sessionCookie("admin");
  const edited = await worker.fetch(request("/admin/meeting-weight-categories/weight-2", { name: "Extended", weight: 3, minimumDurationMinutes: 240 }, { method: "PATCH", cookie: admin }), env); assert.equal(edited.status, 200);
  const writes = () => [...database.calls, ...database.batches.flat()];
  const update = writes().find((call) => call.sql.includes("UPDATE meeting_weight_categories SET name")); assert.deepEqual(update?.values.slice(0, 3), ["Extended", 3, 240]); assert.equal(writes().some((call) => call.sql.includes("UPDATE meetings")), false);
  const retired = await worker.fetch(request("/admin/meeting-weight-categories/weight-2", { active: false }, { method: "PATCH", cookie: admin }), env); assert.equal(retired.status, 200); assert.ok(writes().some((call) => call.values.includes("meeting_weight_category.retired"))); assert.equal(writes().some((call) => call.sql.includes("UPDATE meetings")), false);
});

test("meeting creation uses the first matching weight rule and permits an explicit default", async () => {
  const database = new FakeDatabase(); database.rows.set("time_zone AS timeZone", { timeZone: "UTC", lateScanMinutes: 30 }); database.rows.set("SELECT id, name, weight FROM meeting_weight_categories", { id: "weight-long", name: "Long meeting", weight: 2 });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env; const cookie = await sessionCookie("operator");
  const automatic = await worker.fetch(request("/meetings", { title: "Long rehearsal", startsAt: "2026-09-10T18:00:00.000Z", endsAt: "2026-09-10T22:00:00.000Z", required: true }, { cookie }), env); assert.equal(automatic.status, 201);
  const weightedInsert = database.batches.at(-1)?.find((call) => call.sql.includes("INSERT INTO meetings")); assert.deepEqual(weightedInsert?.values.slice(-6, -2), ["weight-long", "Long meeting", 2, "all"]);
  const explicitDefault = await worker.fetch(request("/meetings", { title: "Manual default", startsAt: "2026-09-11T18:00:00.000Z", endsAt: "2026-09-11T22:00:00.000Z", required: true, weightCategoryId: null }, { cookie }), env); assert.equal(explicitDefault.status, 201);
  const defaultInsert = database.batches.at(-1)?.find((call) => call.sql.includes("INSERT INTO meetings")); assert.deepEqual(defaultInsert?.values.slice(-6, -2), [null, null, 1, "all"]);
  assert.ok(database.calls.find((call) => call.sql.includes("minimum_duration_minutes <= ?"))?.values.includes(240));
});

test("Operator can create meetings and attendance corrections with or without a reason", async () => {
  const database = new FakeDatabase();
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const operator = await sessionCookie("operator");
  const meeting = await worker.fetch(request("/meetings", { title: "Rehearsal", startsAt: "2026-09-01T20:00:00.000Z", endsAt: "2026-09-01T22:00:00.000Z", required: true }, { cookie: operator }), env);
  assert.equal(meeting.status, 201);
  assert.ok(database.batches.at(-1)?.some((call) => call.sql.includes("meeting.created")));
  database.rows.set("AS meetingActive", { member: 1, meetingActive: 1 });
  const corrected = await worker.fetch(request("/attendance/corrections", { memberId: "member-1", meetingId: "meeting-1", disposition: "excused", reason: "School event" }, { cookie: operator }), env);
  assert.equal(corrected.status, 201);
  assert.ok(database.batches.at(-1)?.some((call) => call.sql.includes("attendance.corrected")));
  // The reason is optional: an absence or excuse with none stores an empty reason, as a Present correction always could.
  for (const disposition of ["absent", "excused"]) {
    const unexplained = await worker.fetch(request("/attendance/corrections", { memberId: "member-1", meetingId: "meeting-1", disposition }, { cookie: operator }), env);
    assert.equal(unexplained.status, 201);
    assert.equal((await unexplained.json() as { correction: { reason: string } }).correction.reason, "");
    assert.deepEqual(database.batches.at(-1)?.find((call) => call.sql.includes("INSERT INTO attendance_corrections"))?.values.slice(3, 5), [disposition, ""]);
  }
  const tooLong = await worker.fetch(request("/attendance/corrections", { memberId: "member-1", meetingId: "meeting-1", disposition: "absent", reason: "x".repeat(301) }, { cookie: operator }), env);
  assert.equal(tooLong.status, 400);
});

test("canonical meeting detail is role-protected, durable, and reports its attendance close", async () => {
  const database = new FakeDatabase();
  database.rows.set("SELECT id, title, starts_at AS startsAt, ends_at AS endsAt, required, notes, is_test AS isTest", { id: "meeting-older-than-list", title: "Archived rehearsal", startsAt: "2026-09-01T20:00:00.000Z", endsAt: "2026-09-01T22:00:00.000Z", required: 1, notes: "Historical context", recurrenceFrequency: "monthly", recurrenceSequence: 12 });
  database.rows.set("SELECT late_scan_minutes AS lateScanMinutes", { lateScanMinutes: 45 });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await worker.fetch(request("/meetings/meeting-older-than-list", undefined, { cookie: await sessionCookie("operator") }), env);
  assert.equal(result.status, 200);
  const body = await result.json() as { meeting: { id: string; attendanceClosesAt: string } };
  assert.equal(body.meeting.id, "meeting-older-than-list");
  assert.equal(body.meeting.attendanceClosesAt, "2026-09-01T22:45:00.000Z");
  assert.ok(database.calls.some((call) => call.sql.includes("id = ? AND deleted_at IS NULL") && call.values.includes("meeting-older-than-list")));

  const missing = await worker.fetch(request("/meetings/missing", undefined, { cookie: await sessionCookie("operator") }), { ...env, DB: new FakeDatabase() } as unknown as Env);
  assert.equal(missing.status, 404);
  assert.equal((await worker.fetch(request("/meetings/meeting-older-than-list"), env)).status, 401);
});

test("Reports may request inactive roster history without changing the default attendance roster", async () => {
  const database = new FakeDatabase();
  database.rows.set("FROM meetings WHERE installation_id = 'primary' AND id = ?", { startsAt: "2026-09-01T20:00:00.000Z", endsAt: "2026-09-01T22:00:00.000Z" });
  database.rows.set("SELECT late_scan_minutes", { lateScanMinutes: 30 });
  database.lists.set("SELECT m.id AS memberId", [{ memberId: "inactive-member", externalId: "OLD-1", firstName: "Former", lastName: "Member" }]);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await worker.fetch(request("/attendance?meetingId=meeting-1&includeInactive=1", undefined, { cookie: await sessionCookie("operator") }), env);
  assert.equal(result.status, 200);
  const attendanceQuery = database.calls.find((call) => call.sql.includes("SELECT m.id AS memberId"));
  assert.ok(attendanceQuery?.sql.includes("m.active = 1 OR ? = 1"));
  assert.equal(attendanceQuery?.values.at(-1), 1);
});

test("a new report defaults to all history while the operational baseline is still in the future", async () => {
  const database = new FakeDatabase(); seedPolicy(database, { baseline: "2999-01-01" });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env; const cookie = await sessionCookie("admin");
  const catalog = await worker.fetch(request("/reports/catalog", undefined, { cookie }), env); assert.equal(catalog.status, 200);
  const body = await catalog.json() as { baseline: string; defaultDefinition: { period: { type: string } } };
  assert.equal(body.baseline, "2999-01-01"); assert.equal(body.defaultDefinition.period.type, "all");
  const queried = await worker.fetch(request("/reports/query", { definition: defaultReportDefinition(true), page: 1, pageSize: 25 }, { cookie }), env); assert.equal(queried.status, 200);
  assert.match((await queried.json() as { warnings: string[] }).warnings.join(" "), /2999-01-01\) is after today/);
});

test("report catalog and paginated queries are authenticated for both dashboard roles", async () => {
  for (const role of ["admin", "operator"] as const) {
    const database = new FakeDatabase(); seedPolicy(database, { baseline: "2026-09-01" });
    const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env; const cookie = await sessionCookie(role);
    const catalog = await worker.fetch(request("/reports/catalog", undefined, { cookie }), env); assert.equal(catalog.status, 200); assert.equal((await catalog.json() as { defaultDefinition: { period: { type: string } } }).defaultDefinition.period.type, "baseline");
    const queried = await worker.fetch(request("/reports/query", { definition: defaultReportDefinition(true), page: 1, pageSize: 25 }, { cookie }), env); assert.equal(queried.status, 200); assert.deepEqual((await queried.json() as { pagination: { totalRows: number; pageSize: number } }).pagination, { page: 1, pageSize: 25, totalRows: 0, totalPages: 1, rangeStart: 0, rangeEnd: 0 });
  }
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: new FakeDatabase() } as unknown as Env;
  assert.equal((await worker.fetch(request("/reports/catalog"), env)).status, 401); assert.equal((await worker.fetch(request("/reports/query", { definition: defaultReportDefinition(false) }), env)).status, 401);
});

test("personal report isolation and revision checks reject unauthorized or stale edits", async () => {
  const personal = new FakeDatabase(); personal.rows.set("SELECT id, owner_user_id AS ownerUserId", (_sql, values) => values[1] === "admin-1" ? { id: "private-1", ownerUserId: "admin-1", scope: "personal", name: "Private", definitionJson: JSON.stringify(defaultReportDefinition(false)), revision: 1, createdBy: "admin-1", updatedBy: "admin-1", createdAt: "2026-09-25", updatedAt: "2026-09-25" } : undefined);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: personal } as unknown as Env;
  assert.equal((await worker.fetch(request("/reports/views/private-1", { name: "Changed", scope: "personal", definition: defaultReportDefinition(false), revision: 1 }, { method: "PATCH", cookie: await sessionCookie("operator") }), env)).status, 404);
  const shared = new FakeDatabase(); shared.rows.set("SELECT id, owner_user_id AS ownerUserId", { id: "shared-1", ownerUserId: "admin-1", scope: "shared", name: "Shared", definitionJson: JSON.stringify(defaultReportDefinition(false)), revision: 5, createdBy: "admin-1", updatedBy: "admin-1", createdAt: "2026-09-25", updatedAt: "2026-09-25" });
  assert.equal((await worker.fetch(request("/reports/views/shared-1", { name: "Changed", scope: "shared", definition: defaultReportDefinition(false), revision: 4 }, { method: "PATCH", cookie: await sessionCookie("operator") }), { ...env, DB: shared } as unknown as Env)).status, 409);
});

test("member history is stable by roster ID and available to Operators", async () => {
  const database = new FakeDatabase();
  database.rows.set("external_id = ?", { id: "member-1", memberId: "A-101", firstName: "Avery", lastName: "Stone", discordUserId: "123456789012", active: 0, attendanceRequiredFrom: "2026-09-02", rosterAddedAt: "2026-08-20T08:00:00Z", inactivePeriodsJson: "[]" });
  database.rows.set("anomaly_late_threshold_minutes AS anomalyLateThresholdMinutes", { lateScanMinutes: 30, anomalyLateThresholdMinutes: 10, anomalyEarlyThresholdMinutes: 10 });
  database.lists.set("FROM meetings meeting", [{ meetingId: "meeting-1", title: "Pre-start meeting", startsAt: "2026-09-01T20:00:00.000Z", endsAt: "2026-09-01T22:00:00.000Z", checkedInAt: "2026-09-01T20:05:00.000Z", checkedOutAt: "2026-09-01T21:10:00.000Z" }, { meetingId: "meeting-2", title: "Practice", startsAt: "2026-09-02T20:00:00.000Z", endsAt: "2026-09-02T22:00:00.000Z", correction: "excused", reason: "Medical appointment" }, { meetingId: "meeting-3", title: "Build", startsAt: "2026-09-03T20:00:00.000Z", endsAt: "2026-09-03T22:00:00.000Z", checkedInAt: "2026-09-03T20:12:00.000Z", checkedOutAt: "2026-09-03T21:42:00.000Z" }]);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await worker.fetch(request("/admin/members/A-101/history", undefined, { cookie: await sessionCookie("operator") }), env);
  assert.equal(result.status, 200);
  const body = await result.json() as { member: { active: boolean; memberId: string; discordUserId?: string; attendanceRequiredFrom?: string; rosterAddedAt?: string }; history: Array<{ disposition: string; checkedInAt?: string; checkedOutAt?: string; reason?: string }>; meanAnomalyMinutes: number|null };
  assert.deepEqual(body.member, { id: "member-1", memberId: "A-101", firstName: "Avery", lastName: "Stone", discordUserId: "123456789012", active: false, attendanceRequiredFrom: "2026-09-02", rosterAddedAt: "2026-08-20T08:00:00Z" }, "the roster-added date is returned and inactive periods stay private");
  assert.doesNotMatch(JSON.stringify(body), /token|ciphertext|publicKey|guildId|channelId/i);
  assert.equal(body.history.length, 2);
  assert.equal(body.history[0].disposition, "excused");
  assert.equal(body.history[0].reason, "Medical appointment");
  assert.equal(body.meanAnomalyMinutes, 15);
  const settingsQuery = database.calls.find((call) => call.sql.includes("anomaly_late_threshold_minutes AS anomalyLateThresholdMinutes"));
  assert.doesNotMatch(settingsQuery?.sql ?? "", /attendance_reporting_starts_on/);

  const unauthorized = await worker.fetch(request("/admin/members/A-101/history"), env);
  assert.equal(unauthorized.status, 401);
});

test("authenticated kiosk configuration returns current display branding", async () => {
  const database = new FakeDatabase();
  database.rows.set("FROM kiosks", { id: "kiosk-1", name: "Front desk" });
  database.rows.set("organization_name AS organizationName", { organizationName: "Example Arts", subtitle: "Studio", logoData: null, primaryColor: "#123456", secondaryColor: "#abcdef", logoBackdrop: "auto" });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await worker.fetch(new Request("https://api.example.test/kiosk/config", { headers: { authorization: "Bearer very-secret" } }), env);
  assert.equal(result.status, 200);
  assert.equal((await result.json() as { settings: { organizationName: string } }).settings.organizationName, "Example Arts");
});

test("authenticated kiosk can fetch active roster labels without biometric data", async () => {
  const database = new FakeDatabase(); database.rows.set("FROM kiosks", { id: "kiosk-1", name: "Front desk" }); database.lists.set("SELECT id AS rosterId, external_id AS memberId", [{ rosterId: "member-1", memberId: "R-1", firstName: "Avery", lastName: "Stone" }]);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await worker.fetch(new Request("https://api.example.test/kiosk/roster", { headers: { authorization: "Bearer very-secret" } }), env);
  assert.equal(result.status, 200); const text = await result.text(); assert.match(text, /Avery/); assert.match(text, /"rosterId":"member-1"/); assert.doesNotMatch(text, /fingerprint|template|biometric/i);
});

test("only a kiosk set to member search receives roster email, under its own ETag, and config reports kind and lookup", async () => {
  const members = [{ rosterId: "member-a", memberId: "1001", firstName: "Test Student", lastName: "A", email: "test-student-a@example.test" }, { rosterId: "member-b", memberId: "1002", firstName: "Test Student", lastName: "B", email: null }];
  const read = async (kiosk: Record<string, unknown>, etag?: string) => {
    const database = new FakeDatabase();
    database.rows.set("FROM kiosks", { id: "kiosk-1", name: "Test Web Kiosk A", pairingId: "pairing-1", pairingBound: 1, rosterRevision: 7, ...kiosk });
    database.rows.set("organization_name AS organizationName", { organizationName: "Test Robotics" });
    database.lists.set("SELECT id AS rosterId, external_id AS memberId", members);
    const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
    const headers = { authorization: "Bearer synthetic-web-kiosk", ...(etag ? { "if-none-match": etag } : {}) };
    const roster = await worker.fetch(new Request("https://api.example.test/kiosk/roster", { headers }), env);
    const config = await (await worker.fetch(new Request("https://api.example.test/kiosk/config", { headers }), env)).json() as { settings: Record<string, unknown> };
    return { status: roster.status, etag: roster.headers.get("etag"), body: roster.status === 200 ? await roster.json() as { members: Record<string, unknown>[] } : undefined, settings: config.settings };
  };
  const entry = await read({ kioskKind: "web", configuredAuthenticationMethod: "member_id", memberLookup: "entry" });
  assert.equal(entry.etag, '"kiosk-roster-v1-7"'); assert.equal(entry.body!.members.some((member) => "email" in member), false);
  assert.equal(entry.settings.kind, "web"); assert.equal(entry.settings.memberLookup, "entry"); assert.equal(entry.settings.authenticationMethod, "member_id");
  const search = await read({ kioskKind: "web", configuredAuthenticationMethod: "member_id", memberLookup: "search" });
  assert.equal(search.etag, '"kiosk-roster-v1-search-7"'); assert.equal(search.settings.memberLookup, "search");
  assert.deepEqual(search.body!.members, [{ rosterId: "member-a", memberId: "1001", firstName: "Test Student", lastName: "A", email: "test-student-a@example.test" }, { rosterId: "member-b", memberId: "1002", firstName: "Test Student", lastName: "B" }]);
  // A switch of lookup changes the ETag, so a kiosk holding the other version always refetches.
  assert.equal((await read({ kioskKind: "web", configuredAuthenticationMethod: "member_id", memberLookup: "search" }, entry.etag!)).status, 200);
  assert.equal((await read({ kioskKind: "web", configuredAuthenticationMethod: "member_id", memberLookup: "search" }, search.etag!)).status, 304);
  // A lookup left on a kiosk using another method never sends email; older rows default to a Pi on entry.
  const fingerprint = await read({ configuredAuthenticationMethod: "fingerprint", memberLookup: "search" });
  assert.equal(fingerprint.etag, '"kiosk-roster-v1-7"'); assert.equal(fingerprint.body!.members.some((member) => "email" in member), false);
  const legacy = await read({ configuredAuthenticationMethod: "fingerprint" });
  assert.equal(legacy.settings.kind, "pi"); assert.equal(legacy.settings.memberLookup, "entry");
});

test("member PIN routes check roles and the dashboard origin, and lockout settings are validated before any write", async () => {
  const database = new FakeDatabase();
  database.rows.set("FROM members m LEFT JOIN member_pins p", { rosterId: "member-a", memberId: "1001", firstName: "Test Student", lastName: "A", pinHash: null, pinSalt: null });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const send = async (path: string, method: string, role: "admin" | "operator" | undefined, body?: unknown, origin: string | undefined = "https://dashboard.example.test") => worker.fetch(new Request(`https://api.example.test${path}`, { method, headers: { ...(role ? { cookie: await sessionCookie(role) } : {}), ...(origin ? { origin } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env);
  const writes = () => [...database.calls, ...database.batches.flat()].filter((call) => /^\s*(?:INSERT|UPDATE|DELETE)/i.test(call.sql) && /member_pins|pin_setup_requests|pin_lockout/.test(call.sql));

  for (const [path, method] of [["/admin/members/member-a/pin", "GET"], ["/admin/members/member-a/pin", "DELETE"], ["/admin/members/member-a/pin/unlock", "POST"], ["/admin/pin-requests/request-1/approve", "POST"], ["/admin/pin-requests/request-1/decline", "POST"], ["/admin/settings/pin-lockout", "GET"], ["/admin/settings/pin-lockout", "PUT"]] as const) {
    assert.equal((await send(path, method, undefined, method === "GET" ? undefined : {})).status, 401, `${method} ${path} needs a session`);
  }
  for (const [path, method] of [["/admin/members/member-a/pin", "DELETE"], ["/admin/members/member-a/pin/unlock", "POST"], ["/admin/pin-requests/request-1/approve", "POST"], ["/admin/pin-requests/request-1/decline", "POST"]] as const) {
    assert.equal((await send(path, method, "operator", {}, "")).status, 403, `${method} ${path} needs the dashboard origin`);
    assert.equal((await send(path, method, "operator", {}, "https://other.example.test")).status, 403);
  }
  assert.equal((await send("/admin/settings/pin-lockout", "GET", "operator")).status, 403);
  assert.equal((await send("/admin/settings/pin-lockout", "PUT", "operator", { enabled: true, attempts: 5, minutes: 15 })).status, 403);
  assert.equal((await send("/admin/settings/pin-lockout", "PUT", "admin", { enabled: true, attempts: 5, minutes: 15 }, "")).status, 403);
  // Lockout reads default safely when the settings row is not set up.
  assert.deepEqual(await (await send("/admin/settings/pin-lockout", "GET", "admin")).json(), { enabled: false, attempts: 5, minutes: 15 });
  for (const invalid of [{}, { enabled: true }, { enabled: true, attempts: 3 }, { enabled: 1, attempts: 5, minutes: 15 }, { enabled: true, attempts: 2, minutes: 15 }, { enabled: true, attempts: 21, minutes: 15 }, { enabled: true, attempts: 5, minutes: 0 }, { enabled: true, attempts: 5, minutes: 1441 }, { enabled: true, attempts: "5", minutes: 15 }, { enabled: true, attempts: 5, minutes: 15, scope: "all" }]) {
    const refused = await send("/admin/settings/pin-lockout", "PUT", "admin", invalid); assert.equal(refused.status, 400, JSON.stringify(invalid));
    assert.equal((await refused.json() as { code?: string }).code, "invalid_pin_lockout");
  }
  assert.deepEqual(writes(), []);
  // An Operator reads a member's PIN state; it never includes the hash.
  const state = await send("/admin/members/member-a/pin", "GET", "operator");
  assert.equal(state.status, 200); assert.deepEqual(await state.json(), { pin: { set: false, setAt: null, setKioskName: null, failedAttempts: 0, lockedUntil: null } });
  const unlock = await send("/admin/members/member-a/pin/unlock", "POST", "operator", {}); assert.equal(unlock.status, 409); assert.equal((await unlock.json() as { code: string }).code, "pin_not_set");
  const saved = await send("/admin/settings/pin-lockout", "PUT", "admin", { enabled: false, attempts: 20, minutes: 1440 });
  assert.equal(saved.status, 200); assert.deepEqual(await saved.json(), { enabled: false, attempts: 20, minutes: 1440 });
  const batch = database.batches.find((statements) => statements.some((call) => call.sql.includes("UPDATE organization_settings SET pin_lockout_enabled")))!;
  assert.deepEqual(batch[0]!.values, [0, 20, 1440]);
  assert.ok(batch.some((call) => call.sql.includes("UPDATE member_pins SET locked_until = NULL")), "turning lockout off ends current locks");
  assert.ok(batch.some((call) => call.values.includes("settings.pin_lockout_updated")));
});

test("only a member ID kiosk with Require PIN receives PIN hashes and checks a PIN before recording a scan", async () => {
  const pins = [{ rosterId: "member-a", hash: "c3ludGhldGljLWhhc2g=", salt: "c3ludGhldGljLXNhbHQ=", iterations: 100000, lockedUntil: null }];
  const members = [{ rosterId: "member-a", memberId: "1001", firstName: "Test Student", lastName: "A", email: "test-student-a@example.test" }, { rosterId: "member-b", memberId: "1002", firstName: "Test Student", lastName: "B", email: null }];
  const setup = (kiosk: Record<string, unknown>) => {
    const database = new FakeDatabase();
    database.rows.set("FROM kiosks", { id: "kiosk-1", name: "Test Web Kiosk A", pairingId: "pairing-1", pairingBound: 0, rosterRevision: 7, kioskKind: "web", ...kiosk });
    database.rows.set("organization_name AS organizationName", { organizationName: "Test Robotics" });
    database.lists.set("SELECT id AS rosterId, external_id AS memberId", members);
    database.lists.set("FROM member_pins WHERE installation_id", pins);
    return { database, env: { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env };
  };
  const headers = { authorization: "Bearer synthetic-web-kiosk" };
  const read = async (kiosk: Record<string, unknown>) => {
    const { env } = setup(kiosk);
    const roster = await worker.fetch(new Request("https://api.example.test/kiosk/roster", { headers }), env);
    const config = await (await worker.fetch(new Request("https://api.example.test/kiosk/config", { headers }), env)).json() as { settings: Record<string, unknown> };
    return { etag: roster.headers.get("etag"), members: (await roster.json() as { members: Record<string, unknown>[] }).members, settings: config.settings };
  };
  const pinKiosk = await read({ configuredAuthenticationMethod: "member_id", memberLookup: "entry", requirePin: 1 });
  assert.equal(pinKiosk.etag, '"kiosk-roster-v1-pin-7"');
  assert.deepEqual(pinKiosk.members, [
    { rosterId: "member-a", memberId: "1001", firstName: "Test Student", lastName: "A", pin: { hash: "c3ludGhldGljLWhhc2g=", salt: "c3ludGhldGljLXNhbHQ=", iterations: 100000 }, pinLockedUntil: null },
    { rosterId: "member-b", memberId: "1002", firstName: "Test Student", lastName: "B", pin: null, pinLockedUntil: null },
  ]);
  assert.equal(pinKiosk.settings.requirePin, true); assert.deepEqual(pinKiosk.settings.pinLockout, { enabled: false, attempts: 5, minutes: 15 });
  const searchPin = await read({ configuredAuthenticationMethod: "member_id", memberLookup: "search", requirePin: 1 });
  assert.equal(searchPin.etag, '"kiosk-roster-v1-search-pin-7"'); assert.equal(searchPin.members[0]!.email, "test-student-a@example.test"); assert.ok(searchPin.members[0]!.pin);
  // A stale flag on a kiosk using another method, or a kiosk without Require PIN, never receives PIN data.
  for (const kiosk of [{ configuredAuthenticationMethod: "fingerprint", requirePin: 1 }, { configuredAuthenticationMethod: "member_id", requirePin: 0 }, { configuredAuthenticationMethod: "member_id" }]) {
    const plain = await read(kiosk);
    assert.equal(plain.etag, '"kiosk-roster-v1-7"'); assert.equal(plain.settings.requirePin, false);
    assert.equal(plain.members.some((member) => "pin" in member || "pinLockedUntil" in member), false);
  }

  const scan = async (kiosk: Record<string, unknown>, body: Record<string, unknown>) => {
    const { database, env } = setup(kiosk);
    database.rows.set("FROM members m LEFT JOIN member_pins p", { rosterId: "member-a", memberId: "1001", firstName: "Test Student", lastName: "A", pinHash: null, pinSalt: null });
    const result = await worker.fetch(new Request("https://api.example.test/kiosk/attendance", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ eventId: "test-scan-1", memberId: "1001", occurredAt: "2026-09-30T12:00:00Z", ...body }) }), env);
    return { status: result.status, code: (await result.json() as { code?: string }).code, recorded: [...database.calls, ...database.batches.flat()].some((call) => call.sql.includes("INSERT OR IGNORE INTO attendance_events")) };
  };
  const pinMethod = { configuredAuthenticationMethod: "member_id", requirePin: 1 };
  assert.deepEqual(await scan(pinMethod, {}), { status: 400, code: "pin_required", recorded: false });
  assert.deepEqual(await scan(pinMethod, { pin: 1234 }), { status: 400, code: "invalid_pin", recorded: false });
  assert.deepEqual(await scan(pinMethod, { pin: "1234567" }), { status: 400, code: "invalid_pin", recorded: false });
  assert.deepEqual(await scan(pinMethod, { pinCheck: "trusted" }), { status: 400, code: "invalid_pin_check", recorded: false });
  assert.deepEqual(await scan(pinMethod, { pin: "1234" }), { status: 409, code: "pin_not_set", recorded: false });
  assert.deepEqual(await scan(pinMethod, { memberId: 1001, pin: "1234" }), { status: 400, code: "invalid_member", recorded: false }, "a numeric member ID cannot skip the PIN check");
  // Kiosks without Require PIN ignore pin and pinCheck and go straight to the scan checks.
  assert.notEqual((await scan({ configuredAuthenticationMethod: "member_id" }, { pinCheck: "trusted" })).code, "invalid_pin_check");
  assert.notEqual((await scan({ configuredAuthenticationMethod: "member_id" }, {})).code, "pin_required");
});

test("Require PIN is saved only with the member ID method and cleared by any other method", async () => {
  const database = new FakeDatabase();
  database.rows.set("SELECT id, kind, configured_authentication_method AS authenticationMethod", { id: "kiosk-1", kind: "pi", authenticationMethod: "member_id", memberLookup: "entry", requirePin: 1 });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const cookie = await sessionCookie("admin");
  const patch = (input: Record<string, unknown>) => worker.fetch(request("/admin/kiosks/kiosk-1/authentication-method", input, { method: "PATCH", cookie }), env);
  const saved = () => database.calls.filter((call) => call.sql.includes("UPDATE kiosks SET configured_authentication_method")).map((call) => call.values.slice(0, 3));
  for (const input of [{ authenticationMethod: "fingerprint", requirePin: true }, { authenticationMethod: "qr", requirePin: true }, { authenticationMethod: "member_id", requirePin: "true" }, { authenticationMethod: "member_id", requirePin: 1 }]) assert.equal((await patch(input)).status, 400, JSON.stringify(input));
  assert.equal((await worker.fetch(request("/admin/kiosks/kiosk-1/authentication-method", { authenticationMethod: "member_id", requirePin: true }, { method: "PATCH", cookie: await sessionCookie("operator") }), env)).status, 403);
  assert.deepEqual(await (await patch({ authenticationMethod: "member_id", requirePin: true })).json(), { kioskId: "kiosk-1", authenticationMethod: "member_id", memberLookup: "entry", requirePin: true, discordCode: false, discordCodeBackup: "offline" });
  assert.deepEqual(await (await patch({ authenticationMethod: "member_id", memberLookup: "search" })).json(), { kioskId: "kiosk-1", authenticationMethod: "member_id", memberLookup: "search", requirePin: true, discordCode: false, discordCodeBackup: "offline" });
  assert.deepEqual(await (await patch({ authenticationMethod: "fingerprint" })).json(), { kioskId: "kiosk-1", authenticationMethod: "fingerprint", memberLookup: "entry", requirePin: false, discordCode: false, discordCodeBackup: "offline" });
  assert.deepEqual(await (await patch({ authenticationMethod: "fingerprint", requirePin: false })).json(), { kioskId: "kiosk-1", authenticationMethod: "fingerprint", memberLookup: "entry", requirePin: false, discordCode: false, discordCodeBackup: "offline" });
  assert.deepEqual(saved(), [["member_id", "entry", 1], ["member_id", "search", 1], ["fingerprint", "entry", 0], ["fingerprint", "entry", 0]]);
  assert.ok(database.calls.some((call) => call.sql.includes("INSERT INTO audit_log") && String(call.values.find((value) => typeof value === "string" && value.includes("requirePin"))).includes('"requirePin":true')));
});

test("kiosk PIN routes need a kiosk credential and refuse PIN setup at kiosks without Require PIN", async () => {
  const database = new FakeDatabase();
  database.rows.set("FROM kiosks", { id: "kiosk-1", name: "Test Web Kiosk B", pairingId: "pairing-1", pairingBound: 1, kioskKind: "web", configuredAuthenticationMethod: "member_id", requirePin: 0 });
  database.rows.set("FROM members m LEFT JOIN member_pins p", { rosterId: "member-a", memberId: "1001", firstName: "Test Student", lastName: "A", pinHash: null, pinSalt: null });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const kiosk = (path: string, body?: unknown, token: string | undefined = "synthetic-web-kiosk") => worker.fetch(new Request(`https://api.example.test${path}`, { method: body === undefined ? "GET" : "POST", headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env);
  for (const [path, body] of [["/kiosk/pin-requests", { memberId: "1001" }], ["/kiosk/pin-requests/request-1", undefined], ["/kiosk/pin-requests/request-1/pin", { pin: "2468" }], ["/kiosk/pins", { memberId: "1001", pin: "2468" }], ["/kiosk/pins/1001/reset", {}], ["/kiosk/pin-failures", { failures: [] }]] as const) {
    assert.equal((await kiosk(path, body, "")).status, 401, path);
  }
  for (const [path, body] of [["/kiosk/pin-requests", { memberId: "1001" }], ["/kiosk/pins", { memberId: "1001", pin: "2468" }], ["/kiosk/pins/1001/reset", {}]] as const) {
    const refused = await kiosk(path, body); assert.equal(refused.status, 409, path); assert.equal((await refused.json() as { code: string }).code, "pin_not_required");
  }
  assert.deepEqual(await (await kiosk("/kiosk/pin-failures", { failures: [{ memberId: "1001", count: 2, lastAt: "2026-09-30T12:00:00Z" }] })).json(), { recorded: 0 });
  for (const failures of [undefined, "1001", [{ memberId: "1001", count: 0, lastAt: "2026-09-30T12:00:00Z" }], [{ memberId: "1001", count: 1001, lastAt: "2026-09-30T12:00:00Z" }], [{ memberId: "1001", count: 1, lastAt: "yesterday" }], [{ memberId: "", count: 1, lastAt: "2026-09-30T12:00:00Z" }], Array.from({ length: 201 }, () => ({ memberId: "1001", count: 1, lastAt: "2026-09-30T12:00:00Z" }))]) {
    assert.equal((await kiosk("/kiosk/pin-failures", { failures })).status, 400);
  }
  assert.equal((await kiosk("/kiosk/pins/1001", {})).status, 404);
  assert.equal([...database.calls, ...database.batches.flat()].some((call) => /^\s*(?:INSERT|UPDATE|DELETE)/i.test(call.sql) && /member_pins|pin_setup_requests/.test(call.sql)), false);
});

test("Operator can create a bounded recurring meeting series", async () => {
  const database = new FakeDatabase();
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await worker.fetch(request("/meetings", { title: "Weekly rehearsal", startsAt: "2026-09-01T20:00:00.000Z", endsAt: "2026-09-01T22:00:00.000Z", required: true, recurrence: { frequency: "weekly", until: "2026-09-22T23:59:59.000Z" } }, { cookie: await sessionCookie("operator") }), env);
  assert.equal(result.status, 201);
  const body = await result.json() as { meetings: unknown[]; seriesId: string };
  assert.equal(body.meetings.length, 4);
  assert.ok(body.seriesId);
  const batch = database.batches.at(-1) ?? [];
  assert.equal(batch.filter((call) => call.sql.includes("INSERT INTO meetings")).length, 4);
  assert.ok(batch.some((call) => call.values.includes("weekly")));
});

test("meeting creation rejects overlap with an existing attendance window before writing", async () => {
  const database = new FakeDatabase();
  database.rows.set("late_scan_minutes AS lateScanMinutes", { lateScanMinutes: 30 });
  database.lists.set("SELECT id, title, starts_at AS startsAt, ends_at AS endsAt FROM meetings", [{ id: "existing", title: "Build", startsAt: "2026-09-01T18:00:00.000Z", endsAt: "2026-09-01T20:00:00.000Z" }]);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await worker.fetch(request("/meetings", { title: "Rehearsal", startsAt: "2026-09-01T20:15:00.000Z", endsAt: "2026-09-01T22:00:00.000Z", required: true }, { cookie: await sessionCookie("operator") }), env);
  assert.equal(result.status, 409);
  assert.match((await result.json() as { error: string }).error, /cannot overlap.*Build.*Rehearsal/i);
  assert.equal(database.batches.length, 0);
});

test("recurring meetings preserve organization-local time across daylight saving changes", async () => {
  const database = new FakeDatabase(); database.rows.set("time_zone AS timeZone", { timeZone: "America/New_York" });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await worker.fetch(request("/meetings", { title: "Sunday rehearsal", startsAt: "2026-10-25T18:00:00.000Z", endsAt: "2026-10-25T20:00:00.000Z", required: true, recurrence: { frequency: "weekly", until: "2026-11-08T23:59:59.000Z" } }, { cookie: await sessionCookie("operator") }), env);
  assert.equal(result.status, 201);
  const body = await result.json() as { meetings: { startsAt: string }[] };
  assert.deepEqual(body.meetings.map((meeting) => meeting.startsAt), ["2026-10-25T18:00:00.000Z", "2026-11-01T19:00:00.000Z", "2026-11-08T19:00:00.000Z"]);
});

test("Operator can update meeting details without destructive access", async () => {
  const database = new FakeDatabase();
  database.rows.set("SELECT required, audience_mode AS audienceMode", { required: 1, audienceMode: "all", startsAt: "2026-09-02T20:00:00.000Z", endsAt: "2026-09-02T22:00:00.000Z" });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await worker.fetch(request("/meetings/meeting-1", { title: "Updated rehearsal", startsAt: "2026-09-02T20:00:00.000Z", endsAt: "2026-09-02T22:00:00.000Z", required: true, notes: "Bring supplies" }, { method: "PATCH", cookie: await sessionCookie("operator") }), env);
  assert.equal(result.status, 200);
  assert.ok(database.batches.some((batch) => batch.some((call) => call.sql.includes("UPDATE meetings SET") && call.values.includes("meeting-1") && call.values.includes("Bring supplies"))));
  assert.ok(database.batches.some((batch) => batch.some((call) => call.sql.includes("'meeting.updated'"))));
  assert.equal((await worker.fetch(request("/meetings/meeting-1", { title: "Too much", startsAt: "2026-09-02T20:00:00.000Z", endsAt: "2026-09-02T22:00:00.000Z", notes: "x".repeat(2_001) }, { method: "PATCH", cookie: await sessionCookie("operator") }), env)).status, 400);
  assert.equal((await worker.fetch(request("/admin/data", { scope: "attendance", confirmation: "DELETE ATTENDANCE" }, { method: "DELETE", cookie: await sessionCookie("operator") }), env)).status, 403);
});

test("Operator can update only an occurrence or this and future series occurrences", async () => {
  const future = new FakeDatabase();
  future.rows.set("series_id = ? AND id = ?", { startsAt: "2026-09-08T20:00:00.000Z" });
  future.lists.set("series_id = ? AND starts_at >= ?", [
    { id: "meeting-2", startsAt: "2026-09-08T20:00:00.000Z" },
    { id: "meeting-3", startsAt: "2026-09-15T20:00:00.000Z" },
  ]);
  future.rows.set("SELECT id, name, weight FROM meeting_weight_categories", { id: "weight-3", name: "Major event", weight: 3 });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: future } as unknown as Env;
  const result = await worker.fetch(request("/meeting-series/series-1", { meetingId: "meeting-2", title: "Updated series", startsAt: "2026-09-08T21:00:00.000Z", endsAt: "2026-09-08T23:00:00.000Z", required: false, notes: "Shifted", weightCategoryId: "weight-3" }, { method: "PATCH", cookie: await sessionCookie("operator") }), env);
  assert.equal(result.status, 200);
  const updates = future.batches.at(-1)?.filter((call) => call.sql.includes("UPDATE meetings SET")) ?? [];
  assert.equal(updates.length, 2);
  assert.deepEqual(updates.map((call) => call.values.at(-1)), ["meeting-2", "meeting-3"]);
  assert.ok(updates.every((call) => call.sql.includes("weight_category_id") && call.values.includes("weight-3") && call.values.includes(3)));
  assert.ok(future.batches.at(-1)?.some((call) => call.sql.includes("meeting.series_updated")));
});

test("Operator can hide one meeting or this and future series occurrences", async () => {
  const single = new FakeDatabase();
  single.rows.set("series_id AS seriesId", { id: "meeting-1", seriesId: null, startsAt: "2026-09-01T20:00:00.000Z" });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: single } as unknown as Env;
  const occurrence = await worker.fetch(request("/meetings/meeting-1", { scope: "occurrence" }, { method: "DELETE", cookie: await sessionCookie("operator") }), env);
  assert.equal(occurrence.status, 200);
  // The soft delete opens the batch that queues both calendars' deletes for the meetings it deleted at that time.
  const hidden = single.batches.find((batch) => batch[0]?.sql.startsWith("UPDATE meetings SET deleted_at"));
  assert.ok(hidden && hidden[0]!.values.includes("meeting-1"));
  assert.ok(hidden.some((call) => call.sql.startsWith("INSERT INTO google_calendar_operations") && call.sql.includes("'delete'") && call.values.includes('["meeting-1"]')));
  assert.ok(hidden.some((call) => call.sql.startsWith("INSERT INTO discord_calendar_operations") && call.sql.includes("'delete'") && call.values.includes('["meeting-1"]')));
  assert.ok(single.calls.some((call) => call.values.includes("meeting.deleted")));
  assert.deepEqual((await occurrence.json() as { calendarSync: unknown }).calendarSync, { synced: 0, queued: 1, failed: 0 });

  const future = new FakeDatabase();
  future.rows.set("series_id AS seriesId", { id: "meeting-3", seriesId: "series-1", startsAt: "2026-09-15T20:00:00.000Z" });
  future.lists.set("UPDATE meetings SET deleted_at", [{ id: "meeting-3" }]);
  const futureResult = await worker.fetch(request("/meetings/meeting-3", { scope: "future" }, { method: "DELETE", cookie: await sessionCookie("operator") }), { ...env, DB: future } as unknown as Env);
  assert.equal(futureResult.status, 200, await futureResult.clone().text());
  const series = future.batches.find((batch) => batch[0]?.sql.startsWith("UPDATE meetings SET deleted_at"));
  assert.ok(series && series[0]!.sql.includes("series_id = ?") && series[0]!.sql.includes("starts_at >= ?") && series[0]!.sql.includes("RETURNING id") && series[0]!.values.includes("series-1"));
  // The series' calendar deletes target the occurrences that carry this deletion time.
  assert.ok(series.some((call) => call.sql.startsWith("INSERT INTO google_calendar_operations") && call.sql.includes("series_id = ? AND deleted_at = ?") && call.values.includes("series-1")));
  assert.ok(future.calls.some((call) => call.values.includes("meeting.series_deleted")));
  assert.deepEqual((await futureResult.json() as { deleted: number; deletion: { meetingIds: string[] } }).deletion.meetingIds, ["meeting-3"]);
});

test("Operator can immediately restore a soft-deleted meeting or future series occurrences", async () => {
  const single = new FakeDatabase();
  single.rows.set("deleted_at IS NOT NULL", { id: "meeting-1", seriesId: null, startsAt: "2026-09-01T20:00:00.000Z" });
  single.rows.set("SELECT m.generation", { generation: 1, startsAt: "2026-09-01T20:00:00.000Z", endsAt: "2026-09-01T22:00:00.000Z" });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: single } as unknown as Env;
  const occurrence = await worker.fetch(request("/meetings/meeting-1/restore", { scope: "occurrence", deletion: { meetingIds: ["meeting-1"], deletedAt: "2026-10-01T12:00:00.000Z" } }, { method: "POST", cookie: await sessionCookie("operator") }), env);
  assert.equal(occurrence.status, 200);
  assert.ok(single.batches.flat().some((call) => call.sql.includes("SET deleted_at = NULL") && call.values.includes('["meeting-1"]')));
  assert.ok(single.calls.some((call) => call.values.includes("meeting.restored")));
  assert.deepEqual((await occurrence.json() as { calendarSync: unknown }).calendarSync, { synced: 0, queued: 1, failed: 0 });
  assert.ok(single.batches.some((batch) => batch.some((call) => call.sql.includes("google_calendar_operations") && call.sql.includes("'upsert'"))));

  const future = new FakeDatabase();
  future.rows.set("deleted_at IS NOT NULL", { id: "meeting-3", seriesId: "series-1", startsAt: "2026-09-15T20:00:00.000Z" });
  future.lists.set("UPDATE meetings SET deleted_at", [{ id: "meeting-3" }]);
  const restored = await worker.fetch(request("/meetings/meeting-3/restore", { scope: "future", deletion: { meetingIds: ["meeting-3"], deletedAt: "2026-10-01T12:00:00.000Z" } }, { method: "POST", cookie: await sessionCookie("operator") }), { ...env, DB: future } as unknown as Env);
  assert.equal(restored.status, 200, await restored.clone().text());
  assert.ok(future.batches.flat().some((call) => call.sql.includes("SET deleted_at = NULL") && call.values.includes('["meeting-3"]')));
  assert.ok(future.calls.some((call) => call.values.includes("meeting.series_restored")));
});

test("kiosk attendance is installation-scoped and idempotent by event ID", async () => {
  const database = new FakeDatabase();
  database.rows.set("FROM kiosks", { id: "kiosk-1", name: "Front desk", pairingId: "legacy-pairing", pairingBound: 0 });
  database.rows.set("FROM members", { id: "member-1" });
  database.rows.set("FROM meetings", { id: "meeting-1", startsAt: "2026-09-01T20:00:00.000Z", endsAt: "2026-09-01T22:00:00.000Z" });
  database.rows.set("late_scan_minutes AS lateScanMinutes", { lateScanMinutes: 30 });
  database.lists.set("FROM attendance_events", []);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const attendanceRequest = new Request("https://api.example.test/kiosk/attendance", { method: "POST", headers: { authorization: "Bearer very-secret", "content-type": "application/json" }, body: JSON.stringify({ eventId: "offline-event-1", memberId: "ROSTER-001", meetingId: "meeting-1", occurredAt: "2026-09-01T20:02:00.000Z" }) });
  const result = await worker.fetch(attendanceRequest, env);
  assert.equal(result.status, 202);
  // Kiosk scans are inserted in one batch with the kiosk that recorded them.
  const insert = [...database.calls, ...database.batches.flat()].find((call) => call.sql.includes("INSERT OR IGNORE INTO attendance_events"));
  assert.ok(insert);
  assert.ok(insert.sql.includes("installation_id"));
  assert.ok(database.calls.some((call) => call.sql.includes("external_id = ?1") && call.sql.includes("COLLATE NOCASE") && call.values.filter((value) => value === "ROSTER-001").length === 1));
  assert.ok(insert.values.includes("member-1"));
  assert.equal(insert.values.includes("ROSTER-001"), false);
  assert.ok(insert.values.includes("offline-event-1"));
});

test("new kiosk credentials accept only scans captured under their exact pairing", async () => {
  const database = new FakeDatabase();
  database.rows.set("FROM kiosks", { id: "kiosk-2", name: "Replacement", pairingId: "pairing-2", pairingBound: 1 });
  database.rows.set("FROM members", { id: "member-1" });
  database.rows.set("FROM meetings", { id: "meeting-1", startsAt: "2026-09-01T20:00:00.000Z", endsAt: "2026-09-01T22:00:00.000Z" });
  database.rows.set("late_scan_minutes AS lateScanMinutes", { lateScanMinutes: 30 });
  database.lists.set("FROM attendance_events", []);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const scan = (eventId: string, pairingId?: string) => new Request("https://api.example.test/kiosk/attendance", { method: "POST", headers: { authorization: "Bearer new-secret", "content-type": "application/json" }, body: JSON.stringify({ eventId, memberId: "ROSTER-001", meetingId: "meeting-1", occurredAt: "2026-09-01T20:02:00.000Z", ...(pairingId ? { pairingId } : {}) }) });
  const stale = await worker.fetch(scan("stale-queue-event"), env); assert.equal(stale.status, 409); assert.match(await stale.text(), /different kiosk pairing/i);
  assert.equal(database.calls.some((call) => call.sql.includes("INSERT OR IGNORE INTO attendance_events")), false);
  const accepted = await worker.fetch(scan("current-queue-event", "pairing-2"), env); assert.equal(accepted.status, 202, await accepted.clone().text());
  assert.ok([...database.calls, ...database.batches.flat()].some((call) => call.sql.includes("INSERT OR IGNORE INTO attendance_events") && call.values.includes("current-queue-event")));
});

test("attendance export is authenticated, quoted, and safe to open in spreadsheet software", async () => {
  const database = new FakeDatabase();
  seedPolicy(database, { members: [{ id: "member-1", memberId: "=HYPERLINK(\"https://example.test\")", firstName: "+Avery", lastName: "Stone", active: 1, attendanceRequiredFrom: "2026-01-01" }], meetings: [{ id: "meeting-1", title: "Studio, weekly", startsAt: "2026-09-01T20:00:00Z", endsAt: "2026-09-01T22:00:00Z", required: 1, attendanceWeight: 2.5, audienceMode: "all", isTest: 0 }], events: [{ meetingId: "meeting-1", memberId: "member-1", action: "check_in", occurredAt: "2026-09-01T20:02:00Z" }, { meetingId: "meeting-1", memberId: "member-1", action: "check_out", occurredAt: "2026-09-01T21:58:00Z" }] });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  assert.equal((await worker.fetch(request("/exports/attendance.csv"), env)).status, 401);
  const result = await worker.fetch(request("/exports/attendance.csv", undefined, { cookie: await sessionCookie("operator") }), env);
  assert.equal(result.status, 200);
  assert.match(result.headers.get("content-type") ?? "", /text\/csv/);
  const csv = await result.text();
  assert.match(csv, /"Studio, weekly"/);
  assert.match(csv, /"'=HYPERLINK\(""https:\/\/example\.test""\)"/);
  assert.match(csv, /'\+Avery/);
  assert.match(csv, /audience,required,attendanceWeight/); assert.match(csv, /regularEligible,regularWeight,regularWeightedPresent,regularRate,regularAttended,regularRequired,regularFrom,regularTo/); assert.match(csv, /policyLabel,policyRuleType,policyExcusedHandling,policyStatus/); assert.match(csv, /All,true,2\.5/); assert.match(csv, /present,required,true,2\.5,2\.5,100,2\.5,2\.5/);
  assert.ok(database.calls.some((call) => call.sql.includes("FROM attendance_events e JOIN meetings mt")));
  assert.ok(database.calls.some((call) => call.sql.includes("FROM attendance_corrections c JOIN meetings mt")));
});

test("first integration save encrypts secrets and requires verification", async () => {
  const database = new FakeDatabase();
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await worker.fetch(request("/admin/integrations/resend", { apiKey: "re_super_secret", fromEmail: "attendance@example.test" }, { method: "PUT", cookie: await sessionCookie("admin") }), env);
  assert.equal(result.status, 200);
  const text = await result.text();
  assert.equal(text.includes("re_super_secret"), false);
  const saved = database.batches.at(-1)?.find((call) => call.sql.includes("INSERT INTO encrypted_integrations"));
  assert.ok(saved);
  assert.equal(saved.values.some((value) => String(value).includes("re_super_secret")), false);
  assert.deepEqual(await new Response(text).json(), { saved: true, configured: false, created: true, provider: "resend", state: "verification_required", updatedAt: JSON.parse(text).updatedAt });
  assert.ok(database.calls.some((call) => call.values.includes("integration.saved")));
});

test("integration status exposes enablement without credentials and capabilities are role-safe", async () => {
  const database = new FakeDatabase();
  database.rows.set("google_enabled AS googleEnabled", { googleEnabled: 1, resendEnabled: 0, discordEnabled: 1 });
  // Saved credentials the installation's key can read: capabilities count a provider as configured only then.
  const google = await encryptIntegration({ clientId: "test-client-id", clientSecret: "test-client-secret" }, sessionSecret);
  database.lists.set("SELECT i.provider", [{ provider: "google", ...google, updatedAt: "2026-09-03T00:00:00Z", verifiedAt: "2026-09-03T00:01:00Z", verificationPending: 0 }]);
  database.lists.set("SELECT provider, verified_at AS verifiedAt", [{ provider: "google", verifiedAt: "2026-09-03T00:01:00Z", ...google }]);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const status = await worker.fetch(request("/admin/integrations", undefined, { cookie: await sessionCookie("admin") }), env);
  assert.equal(status.status, 200);
  assert.deepEqual((await status.json() as { integrations: Array<{ provider: string; enabled: boolean; configured: boolean; state: string }> }).integrations.map(({ provider, enabled, configured, state }) => ({ provider, enabled, configured, state })), [
    { provider: "google", enabled: true, configured: true, state: "configured" },
    { provider: "resend", enabled: false, configured: false, state: "disabled" },
    { provider: "discord", enabled: true, configured: false, state: "not_configured" },
    { provider: "google_calendar", enabled: false, configured: false, state: "disabled" },
  ]);
  assert.equal((await worker.fetch(request("/integrations/capabilities"), env)).status, 401);
  const capabilities = await worker.fetch(request("/integrations/capabilities", undefined, { cookie: await sessionCookie("operator") }), env);
  assert.equal(capabilities.status, 200);
  const text = await capabilities.text();
  assert.deepEqual(JSON.parse(text), { integrations: { google: { enabled: true, configured: true }, resend: { enabled: false, configured: false }, discord: { enabled: true, configured: false }, google_calendar: { enabled: false, configured: false } } });
  assert.equal(text.includes("test-client") || text.includes(google.ciphertext), false, "no credential material leaves capabilities");
});

test("Admins can persist enablement and disabled providers cannot start workflows", async () => {
  const database = new FakeDatabase();
  database.rows.set("google_enabled AS googleEnabled", { googleEnabled: 0, resendEnabled: 0, discordEnabled: 0 });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const enabled = await worker.fetch(request("/admin/integrations/discord", { enabled: true }, { method: "PATCH", cookie: await sessionCookie("admin") }), env);
  assert.equal(enabled.status, 200);
  assert.deepEqual(await enabled.json(), { provider: "discord", enabled: true });
  assert.ok([...database.calls, ...database.batches.flat()].some((call) => call.sql.includes("discord_enabled = ?") && call.values[0] === 1));
  assert.ok(database.calls.some((call) => call.values.includes("integration.enabled")));
  const resend = await worker.fetch(request("/admin/integrations/resend/verify/start", { email: "admin@example.test" }, { cookie: await sessionCookie("admin") }), env);
  assert.equal(resend.status, 409);
  const discord = await worker.fetch(request("/discord/kiosk-status", {}, { cookie: await sessionCookie("operator") }), env);
  assert.equal(discord.status, 503);
  assert.equal((await worker.fetch(request("/discord/kiosk-status", {}), env)).status, 401);
});

test("Google disablement requires an active Admin local credential and updates sign-in mode", async () => {
  const blockedDatabase = new FakeDatabase();
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: blockedDatabase } as unknown as Env;
  const blocked = await worker.fetch(request("/admin/integrations/google", { enabled: false }, { method: "PATCH", cookie: await sessionCookie("admin") }), env);
  assert.equal(blocked.status, 409);
  assert.match((await blocked.json() as { error: string }).error, /no active Admin has a username and password/);
  assert.equal(blockedDatabase.batches.length, 0);

  const database = new FakeDatabase();
  database.rows.set("password_hash IS NOT NULL", { id: "admin-1" });
  const allowed = await worker.fetch(request("/admin/integrations/google", { enabled: false }, { method: "PATCH", cookie: await sessionCookie("admin") }), { ...env, DB: database } as unknown as Env);
  assert.equal(allowed.status, 200);
  assert.ok(database.batches[0].some((call) => call.sql.includes("google_enabled = ?") && call.values[0] === 0));
  assert.ok(database.batches[0].some((call) => call.sql.includes("auth_mode = CASE")));
  assert.ok(database.calls.some((call) => call.values.includes("integration.disabled")));
});

test("kiosk attendance automatically resolves the one eligible meeting from the scan time", async () => {
  const database = new FakeDatabase();
  database.rows.set("FROM kiosks", { id: "kiosk-1", name: "Front desk" });
  database.rows.set("FROM members", { id: "member-1", externalId: "ROSTER-001", firstName: "Avery", lastName: "Stone" });
  database.lists.set("starts_at <= ?", [{ id: "meeting-1", title: "Build session", startsAt: "2026-09-01T20:00:00.000Z", endsAt: "2026-09-01T22:00:00.000Z" }]);
  database.rows.set("late_scan_minutes AS lateScanMinutes", { lateScanMinutes: 30 });
  database.lists.set("FROM attendance_events", []);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await worker.fetch(new Request("https://api.example.test/kiosk/attendance", { method: "POST", headers: { authorization: "Bearer very-secret", "content-type": "application/json" }, body: JSON.stringify({ eventId: "automatic-1", memberId: "ROSTER-001", occurredAt: "2026-09-01T20:02:00.000Z" }) }), env);
  assert.equal(result.status, 202);
  const payload = await result.json() as { action: string; meeting: { id: string; title: string }; member: { displayName: string } };
  assert.equal(payload.action, "check_in");
  assert.deepEqual(payload.meeting, { id: "meeting-1", title: "Build session" });
  assert.equal(payload.member.displayName, "Avery Stone");
  assert.ok([...database.calls, ...database.batches.flat()].find((call) => call.sql.includes("INSERT OR IGNORE INTO attendance_events"))?.values.includes("meeting-1"));
});

test("kiosk accepts a delayed scan using its original time after the meeting has ended", async () => {
  const database = new FakeDatabase();
  database.rows.set("FROM kiosks", { id: "kiosk-1", name: "Front desk" });
  database.rows.set("FROM members", { id: "member-1", externalId: "SYNTHETIC-001", firstName: "Avery", lastName: "Stone" });
  database.lists.set("starts_at <= ?", [{ id: "meeting-1", title: "Synthetic meeting", startsAt: "2026-09-19T12:00:00.000Z", endsAt: "2026-09-19T22:00:00.000Z" }]);
  database.rows.set("late_scan_minutes AS lateScanMinutes", { lateScanMinutes: 30 });
  database.lists.set("FROM attendance_events", []);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await worker.fetch(new Request("https://api.example.test/kiosk/attendance", { method: "POST", headers: { authorization: "Bearer very-secret", "content-type": "application/json" }, body: JSON.stringify({ eventId: "delayed-scan-1", memberId: "SYNTHETIC-001", occurredAt: "2026-09-19T14:00:00.000Z" }) }), env);
  assert.equal(result.status, 202);
  const payload = await result.json() as { accepted: boolean; member: { displayName: string }; meeting: { id: string } };
  assert.equal(payload.accepted, true);
  assert.equal(payload.member.displayName, "Avery Stone");
  assert.equal(payload.meeting.id, "meeting-1");
  assert.ok([...database.calls, ...database.batches.flat()].find((call) => call.sql.includes("INSERT OR IGNORE INTO attendance_events"))?.values.includes("2026-09-19T14:00:00.000Z"));
});

test("Resend becomes configured only after an actual email and one-time code", async () => {
  const database = new FakeDatabase();
  database.rows.set("google_enabled AS googleEnabled", { googleEnabled: 0, resendEnabled: 1, discordEnabled: 0 });
  const encrypted = await encryptIntegration({ apiKey: "resend-secret", fromEmail: "attendance@example.test" }, sessionSecret);
  database.rows.set("FROM encrypted_integrations", { id: "resend-1", ...encrypted, updatedAt: "2026-08-30T00:00:00Z", verifiedAt: null });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; let outbound: RequestInit | undefined;
  globalThis.fetch = async (_input, init) => { outbound = init; return new Response(JSON.stringify({ id: "verification-email-1" }), { headers: { "content-type": "application/json" } }); };
  try {
    const started = await worker.fetch(request("/admin/integrations/resend/verify/start", { email: "admin@example.test" }, { cookie: await sessionCookie("admin") }), env);
    assert.equal(started.status, 202);
    const publicResult = JSON.stringify(await started.json());
    const email = JSON.parse(String(outbound?.body)); const code = String(email.text).match(/\b\d{6}\b/)?.[0];
    assert.ok(code); assert.equal(publicResult.includes(code), false); assert.deepEqual(email.to, ["admin@example.test"]);
    const challengeWrite = database.calls.find((call) => call.sql.includes("INSERT INTO integration_verification_challenges"));
    assert.ok(challengeWrite); assert.equal(challengeWrite.values[0], createHash("sha256").update(code).digest("base64url")); assert.equal(challengeWrite.values.includes(code), false);
    database.rows.set("FROM integration_verification_challenges", { challengeHash: challengeWrite.values[0], target: "admin@example.test", expiresAt: new Date(Date.now() + 60_000).toISOString() });
    const completed = await worker.fetch(request("/admin/integrations/resend/verify/complete", { code }, { cookie: await sessionCookie("admin") }), env);
    assert.equal(completed.status, 200); assert.equal((await completed.json() as { configured: boolean }).configured, true);
    assert.ok(database.batches.at(-1)?.some((call) => call.sql.includes("UPDATE encrypted_integrations SET verified_at")));
  } finally { globalThis.fetch = originalFetch; }
});

test("saved but unverified Resend credentials cannot send attendance email", async () => {
  const database = new FakeDatabase(); const encrypted = await encryptIntegration({ apiKey: "resend-secret", fromEmail: "attendance@example.test" }, sessionSecret);
  database.rows.set("FROM encrypted_integrations", { id: "resend-1", ...encrypted, updatedAt: "2026-08-30T00:00:00Z", verifiedAt: null });
  database.rows.set("FROM members", { id: "member-1", firstName: "Avery", lastName: "Stone", email: "avery@example.test" }); database.rows.set("FROM meetings", { id: "meeting-1", title: "Studio", startsAt: "2026-09-01T20:00:00Z" });
  seedPolicy(database, { members: [{ id: "member-1", memberId: "A-101", firstName: "Avery", lastName: "Stone", active: 1, attendanceRequiredFrom: "2026-01-01" }], meetings: [{ id: "meeting-1", title: "Studio", startsAt: "2026-09-01T20:00:00Z", endsAt: "2026-09-01T22:00:00Z", required: 1, attendanceWeight: 1, audienceMode: "all", isTest: 0 }] });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await worker.fetch(request("/communications/email", { kind: "missed-meeting", memberId: "member-1", meetingId: "meeting-1" }, { cookie: await sessionCookie("operator") }), env);
  assert.equal(result.status, 503); assert.match((await result.json() as { error: string }).error, /verification is required/);
});

test("signed /label offers an exact active match only to a paired Admin and confirms once", async () => {
  const database = new FakeDatabase(); const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const guildId = "123456789012345678", roleId = "423456789012345678", botId = "523456789012345678", botRoleId = "623456789012345678", adminId = "723456789012345678";
  const publicKeyHex = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...await encryptIntegration({ botToken: "secret", guildId, publicKey: publicKeyHex }, sessionSecret), verifiedAt: new Date().toISOString(), enabled: 1 });
  database.rows.set("u.id AS userId, u.role", { userId: "admin-1", role: "admin" });
  database.rows.set("SELECT id, name FROM member_labels", (_sql: string, values: unknown[]) => String(values[0]).toLowerCase() === "frc 321" || values[0] === "label-1" ? { id: "label-1", name: "FRC 321" } : null);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  let roleName = "frc 321", roleManaged = false, rolePosition = 2, rolePermissions = "0"; const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/roles")) return Response.json([{ id: guildId, name: "@everyone", position: 0, permissions: "0" }, { id: botRoleId, name: "Bot", position: 10, permissions: String(1 << 28) }, { id: roleId, name: roleName, position: rolePosition, permissions: rolePermissions, managed: roleManaged }]);
    if (url.endsWith("/users/@me")) return Response.json({ id: botId });
    if (url.endsWith(`/members/${botId}`)) return Response.json({ user: { id: botId }, roles: [botRoleId] });
    throw new Error(`Unexpected Discord request: ${url}`);
  };
  try {
    const command = { type: 2, guild_id: guildId, member: { user: { id: adminId } }, data: { name: "label", options: [{ name: "role", value: roleId }] } };
    const offered = await worker.fetch(signedDiscordInteraction(command, privateKey), env);
    const body = await offered.json() as { data: { flags: number; components: { components: { custom_id: string }[] }[] } };
    assert.equal(body.data.flags, 64); const customId = body.data.components[0].components[0].custom_id;
    assert.match(customId, /^lancerlogin-label:/);
    const challengeWrite = database.calls.find((call) => call.sql.includes("INSERT INTO discord_label_role_challenges")); assert.ok(challengeWrite);
    assert.equal(challengeWrite.values[0], createHash("sha256").update(customId.slice("lancerlogin-label:".length)).digest("base64url"));
    database.rows.set("FROM discord_label_role_challenges", { labelId: "label-1", guildId, roleId, discordUserId: adminId, expiresAt: new Date(Date.now() + 60_000).toISOString() });
    const confirmation = { type: 3, guild_id: guildId, member: { user: { id: adminId } }, data: { custom_id: customId } };
    assert.match(JSON.stringify(await (await worker.fetch(signedDiscordInteraction(confirmation, privateKey), env)).json()), /Associated/);
    assert.ok(database.calls.some((call) => call.sql.includes("INSERT INTO discord_label_role_mappings") && call.values.includes(roleId)));
    database.runChangeHandler = (sql) => sql.includes("UPDATE discord_label_role_challenges") ? 0 : 1;
    assert.match(JSON.stringify(await (await worker.fetch(signedDiscordInteraction(confirmation, privateKey), env)).json()), /already used/);
    roleName = "Unmatched";
    assert.match(JSON.stringify(await (await worker.fetch(signedDiscordInteraction(command, privateKey), env)).json()), /No active LancerLogin label/);
    roleName = "FRC 321"; roleManaged = true;
    assert.match(JSON.stringify(await (await worker.fetch(signedDiscordInteraction(command, privateKey), env)).json()), /can't manage the FRC 321 role: Managed by a bot or integration\. Choose a role that no bot or integration controls\./);
    roleManaged = false; rolePermissions = String(1 << 28);
    assert.match(JSON.stringify(await (await worker.fetch(signedDiscordInteraction(command, privateKey), env)).json()), /Has Administrator or Manage Roles permission\. Remove Administrator and Manage Roles/);
    rolePermissions = "0"; rolePosition = 11;
    assert.match(JSON.stringify(await (await worker.fetch(signedDiscordInteraction(command, privateKey), env)).json()), /Above the bot's highest role\. In Server Settings > Roles, drag the LancerLogin bot's role above it\./);
    rolePosition = 2;
    database.rows.set("u.id AS userId, u.role", null);
    assert.match(JSON.stringify(await (await worker.fetch(signedDiscordInteraction(command, privateKey), env)).json()), /Pair a roster member/);
  } finally { globalThis.fetch = originalFetch; }
});

test("Discord role preview reconciles the whole server and rejects a stale apply", async () => {
  const database = new FakeDatabase(); const guildId = "123456789012345678", roleId = "423456789012345678", botId = "523456789012345678", botRoleId = "623456789012345678";
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...await encryptIntegration({ botToken: "secret", guildId }, sessionSecret), verifiedAt: new Date().toISOString(), enabled: 1 });
  database.rows.set("FROM discord_label_role_mappings x JOIN", { labelId: "label-1", labelName: "FRC 321", active: 1, guildId, roleId, roleName: "FRC 321", createdAt: new Date().toISOString() });
  database.rows.set("SELECT time_zone AS timeZone", { timeZone: "UTC" });
  const roster = [
    { id: "m1", memberId: "A1", firstName: "Ada", lastName: "One", discordUserId: "111111111111111111", active: 1, labelAction: "add" },
    { id: "m2", memberId: "A2", firstName: "Bo", lastName: "Two", active: 1, labelAction: "add" },
    { id: "m3", memberId: "A3", firstName: "Cy", lastName: "Three", discordUserId: "555555555555555555", active: 1, labelAction: "add" },
    { id: "m4", memberId: "A4", firstName: "Di", lastName: "Four", discordUserId: "333333333333333333", active: 0, labelAction: "add" },
    { id: "m5", memberId: "A5", firstName: "Ed", lastName: "Five", discordUserId: "444444444444444444", active: 1, labelAction: null },
  ];
  database.lists.set("FROM members m WHERE m.installation_id", roster);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; let denyMemberList = false, paginate = false;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/roles")) return Response.json([{ id: guildId, name: "@everyone", position: 0, permissions: "0" }, { id: botRoleId, name: "Bot", position: 10, permissions: String(1 << 28) }, { id: roleId, name: "FRC 321", position: 2, permissions: "0" }]);
    if (url.endsWith("/users/@me")) return Response.json({ id: botId });
    if (url.endsWith(`/members/${botId}`)) return Response.json({ user: { id: botId }, roles: [botRoleId] });
    if (url.includes("/members?limit=1000")) {
      if (denyMemberList) return Response.json({ message: "Missing intent" }, { status: 403 });
      if (paginate) return Response.json(url.endsWith("after=0") ? Array.from({ length: 1000 }, (_, index) => ({ user: { id: String(100000000000000000n + BigInt(index)) }, roles: [] })) : [{ user: { id: "100000000000001000" }, roles: [roleId] }]);
      return Response.json([{ user: { id: "111111111111111111", username: "Ada" }, roles: [] }, { user: { id: "222222222222222222", username: "Unpaired" }, roles: [roleId] }, { user: { id: "333333333333333333", username: "Di" }, roles: [roleId] }, { user: { id: "444444444444444444", username: "Ed" }, roles: [roleId] }]);
    }
    throw new Error(`Unexpected Discord request: ${url}`);
  };
  try {
    assert.equal((await worker.fetch(request("/admin/integrations/discord/label-roles/preview", { labelId: "label-1" }, { cookie: await sessionCookie("operator") }), env)).status, 403);
    const result = await worker.fetch(request("/admin/integrations/discord/label-roles/preview", { labelId: "label-1" }, { cookie: await sessionCookie("admin") }), env);
    assert.equal(result.status, 200);
    const body = await result.json() as { previewId: string; additions: unknown[]; removals: unknown[]; unpaired: unknown[]; absent: unknown[]; inactive: unknown[] };
    assert.equal(body.additions.length, 1); assert.equal(body.removals.length, 3); assert.equal(body.unpaired.length, 1); assert.equal(body.absent.length, 1); assert.equal(body.inactive.length, 1);
    const previewWrite = database.calls.find((call) => call.sql.includes("INSERT INTO discord_label_role_previews")); assert.ok(previewWrite);
    database.rows.set("FROM discord_label_role_previews", { id: body.previewId, labelId: "label-1", guildId, roleId, fingerprint: previewWrite.values[4], actorUserId: "admin-1", expiresAt: new Date(Date.now() + 60_000).toISOString() });
    const applied = await worker.fetch(request("/admin/integrations/discord/label-roles/apply", { previewId: body.previewId }, { cookie: await sessionCookie("admin") }), env);
    assert.equal(applied.status, 202, await applied.clone().text());
    assert.equal(database.batches.at(-1)?.filter((call) => call.sql.includes("INSERT INTO discord_label_role_job_items")).length, 4);
    const batchesBeforeStale = database.batches.length;
    database.rows.set("FROM discord_label_role_previews", { id: "preview-stale", labelId: "label-1", guildId, roleId, fingerprint: previewWrite.values[4], actorUserId: "admin-1", expiresAt: new Date(Date.now() + 60_000).toISOString() });
    roster[0].discordUserId = "666666666666666666";
    const stale = await worker.fetch(request("/admin/integrations/discord/label-roles/apply", { previewId: "preview-stale" }, { cookie: await sessionCookie("admin") }), env);
    assert.equal(stale.status, 409); assert.equal(database.batches.length, batchesBeforeStale);
    denyMemberList = true;
    const unavailable = await worker.fetch(request("/admin/integrations/discord/label-roles/preview", { labelId: "label-1" }, { cookie: await sessionCookie("admin") }), env);
    assert.equal(unavailable.status, 502); assert.match((await unavailable.json() as { error: string }).error, /Server Members Intent/);
    denyMemberList = false; paginate = true;
    const multiPage = await worker.fetch(request("/admin/integrations/discord/label-roles/preview", { labelId: "label-1" }, { cookie: await sessionCookie("admin") }), env);
    assert.equal(multiPage.status, 200);
    const large = await multiPage.json() as { memberCount: number; removals: unknown[] };
    assert.equal(large.memberCount, 1001); assert.equal(large.removals.length, 1);
    // A two-way label paused after a restore changes nobody's role until an Admin reviews it again.
    database.rows.set("FROM discord_label_role_mappings x JOIN", { labelId: "label-1", labelName: "FRC 321", active: 1, guildId, roleId, roleName: "FRC 321", createdAt: new Date().toISOString(), syncDirection: "to_discord", twoWayError: "restore_review_required" });
    const batchesBeforePaused = database.batches.length;
    for (const [path, input] of [["/admin/integrations/discord/label-roles/preview", { labelId: "label-1" }], ["/admin/integrations/discord/label-roles/apply", { previewId: body.previewId }]] as const) {
      const paused = await worker.fetch(request(path, input, { cookie: await sessionCookie("admin") }), env);
      assert.equal(paused.status, 409); assert.match((await paused.json() as { error: string }).error, /paused after a restore/);
    }
    assert.equal(database.batches.length, batchesBeforePaused);
  } finally { globalThis.fetch = originalFetch; }
});

test("dashboard role picker lists roles, links a label, imports roles as labels, and previews every linked label", async () => {
  const database = new FakeDatabase(); const guildId = "123456789012345678", roleId = "423456789012345678", managedId = "433456789012345678", botId = "523456789012345678", botRoleId = "623456789012345678", lowercaseId = "443456789012345678";
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...await encryptIntegration({ botToken: "secret", guildId }, sessionSecret), verifiedAt: new Date().toISOString(), enabled: 1 });
  database.rows.set("SELECT time_zone AS timeZone", { timeZone: "UTC" });
  database.lists.set("x.role_id AS roleId, x.label_id AS labelId", [{ roleId: managedId, labelId: "label-9", labelName: "Old" }]);
  database.rows.set("SELECT id, name FROM member_labels", { id: "label-1", name: "Build Team" });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; const requests: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input); requests.push(url);
    if (url.endsWith("/roles")) return Response.json([{ id: guildId, name: "@everyone", position: 0, permissions: "0" }, { id: botRoleId, name: "Bot", position: 10, permissions: String(1 << 28) }, { id: roleId, name: "Robotics", position: 2, permissions: "0" }, { id: managedId, name: "Integration", position: 3, permissions: "0", managed: true }, { id: lowercaseId, name: "art crew", position: 1, permissions: "0" }]);
    if (url.endsWith("/users/@me")) return Response.json({ id: botId });
    if (url.endsWith(`/members/${botId}`)) return Response.json({ user: { id: botId }, roles: [botRoleId] });
    if (url.includes("/members?limit=1000")) return Response.json([{ user: { id: "111111111111111111", username: "Ada" }, roles: [] }]);
    throw new Error(`Unexpected Discord request: ${url}`);
  };
  const admin = async (path: string, body?: unknown) => worker.fetch(body === undefined ? new Request(`https://example.test${path}`, { headers: { cookie: await sessionCookie("admin") } }) : request(path, body, { cookie: await sessionCookie("admin") }), env);
  try {
    assert.equal((await worker.fetch(new Request("https://example.test/admin/integrations/discord/roles", { headers: { cookie: await sessionCookie("operator") } }), env)).status, 403);
    const listed = await (await admin("/admin/integrations/discord/roles")).json() as { roles: { id: string; manageable: boolean; problem?: string; labelName?: string }[] };
    assert.deepEqual(listed.roles.map((role) => role.id), [lowercaseId, botRoleId, managedId, roleId], "alphabetical ignoring case, without @everyone");
    assert.match(listed.roles[1].problem ?? "", /Manage Roles/); assert.match(listed.roles[2].problem ?? "", /Managed by a bot/); assert.equal(listed.roles[2].labelName, "Old");
    assert.equal(listed.roles[3].manageable, true);

    // A role whose name differs from the label still links, and linking writes no role changes.
    const linked = await admin("/admin/integrations/discord/label-roles", { labelId: "label-1", roleId });
    assert.equal(linked.status, 201, await linked.clone().text());
    assert.ok(database.calls.some((call) => call.sql.includes("INSERT INTO discord_label_role_mappings") && call.values.includes(roleId) && call.values.includes("label-1")));
    assert.ok(database.calls.some((call) => call.sql.includes("INSERT INTO audit_log") && JSON.stringify(call.values).includes("dashboard")));
    assert.ok(!database.calls.some((call) => call.sql.includes("discord_label_role_jobs")));
    assert.equal((await admin("/admin/integrations/discord/label-roles", { labelId: "label-1", roleId: managedId })).status, 409, "managed roles cannot be linked");
    database.rows.set("SELECT label_id AS labelId FROM discord_label_role_mappings", { labelId: "label-1" });
    assert.match((await (await admin("/admin/integrations/discord/label-roles", { labelId: "label-1", roleId })).json() as { error: string }).error, /already linked/);
    database.rows.delete("SELECT label_id AS labelId FROM discord_label_role_mappings");

    // Importing a role creates its label and link; a retired label with that name stops the whole import first.
    const imported = await admin("/admin/integrations/discord/label-roles/from-roles", { roleIds: [roleId] });
    assert.equal(imported.status, 201, await imported.clone().text());
    assert.ok(database.batches.at(-1)?.some((call) => call.sql.includes("INSERT INTO member_labels") && call.values.includes("Robotics")));
    database.lists.set("SELECT l.id, l.name, l.active FROM json_each", [{ id: "label-2", name: "Robotics", active: 0 }]);
    const inserts = () => database.calls.filter((call) => /^\s*INSERT/.test(call.sql)).length + database.batches.length;
    const before = inserts();
    assert.match((await (await admin("/admin/integrations/discord/label-roles/from-roles", { roleIds: [roleId] })).json() as { error: string }).error, /Restore the retired label/);
    assert.equal(inserts(), before, "no writes after a rejected import");
    assert.equal((await admin("/admin/integrations/discord/label-roles/from-roles", { roleIds: [] })).status, 400);

    // Sync all loads the server's roles and members once for every linked label.
    database.lists.set("SELECT x.label_id AS labelId, l.name AS labelName FROM discord_label_role_mappings", [{ labelId: "label-1", labelName: "Build Team" }, { labelId: "label-3", labelName: "Pit Crew" }]);
    database.lists.set("AND x.label_id IN (", ["label-1", "label-3"].map((labelId) => ({ labelId, labelName: labelId === "label-1" ? "Build Team" : "Pit Crew", active: 1, guildId, roleId, roleName: "Robotics", createdAt: new Date().toISOString() })));
    database.lists.set("FROM members m WHERE m.installation_id", [{ id: "m1", memberId: "TEST-001", firstName: "Test", lastName: "Student A", discordUserId: "111111111111111111", active: 1 }]);
    database.lists.set("FROM member_label_changes c WHERE", [{ labelId: "label-1", memberId: "m1", action: "add", effectiveDate: "2026-01-01" }]);
    requests.length = 0;
    const previewed = await admin("/admin/integrations/discord/label-roles/preview-all", {});
    assert.equal(previewed.status, 200, await previewed.clone().text());
    const all = await previewed.json() as { previews: { additions: unknown[] }[]; skipped: unknown[] };
    assert.equal(all.previews.length, 2); assert.equal(all.previews[0].additions.length, 1);
    assert.equal(requests.filter((url) => url.endsWith("/roles")).length, 1); assert.equal(requests.filter((url) => url.includes("/members?limit=1000")).length, 1);
  } finally { globalThis.fetch = originalFetch; }
});

test("manual Discord role job applies only its mapped role and reports completed outcomes", async () => {
  const database = new FakeDatabase(); const guildId = "123456789012345678", roleId = "423456789012345678", botId = "523456789012345678", botRoleId = "623456789012345678";
  const roster = [{ id: "m1", memberId: "A1", firstName: "Ada", lastName: "One", discordUserId: "111111111111111111", active: 1, labelAction: "add" }];
  const today = new Date().toISOString().slice(0, 10);
  const sourceFingerprint = createHash("sha256").update(JSON.stringify({ labelId: "label-1", roleId, guildId, today, active: 1, roster })).digest("base64url");
  const job = { id: "job-1", labelId: "label-1", guildId, roleId, status: "pending", sourceFingerprint, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  const items = [{ discordUserId: "111111111111111111", action: "add", status: "pending", attempts: 0 }, { discordUserId: "222222222222222222", action: "remove", status: "pending", attempts: 0 }];
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...await encryptIntegration({ botToken: "secret", guildId }, sessionSecret), verifiedAt: new Date().toISOString(), enabled: 1 });
  database.rows.set("SELECT id FROM discord_label_role_jobs", (sql: string) => sql.includes("label_id =") ? null : { id: job.id });
  database.rows.set("source_fingerprint AS sourceFingerprint", () => ["pending", "running"].includes(job.status) ? job : null);
  database.rows.set("SELECT id, label_id AS labelId, guild_id AS guildId, role_id AS roleId, status", job);
  database.rows.set("FROM discord_label_role_mappings x JOIN", { labelId: "label-1", labelName: "FRC 321", active: 1, guildId, roleId, roleName: "FRC 321", createdAt: new Date().toISOString() });
  database.rows.set("SELECT time_zone AS timeZone", { timeZone: "UTC" });
  database.rows.set("SUM(CASE WHEN status = 'pending'", () => ({ pending: items.filter((item) => item.status === "pending").length, failed: 0 }));
  database.lists.set("FROM members m WHERE m.installation_id", roster);
  database.lists.set("status = 'pending' ORDER BY discord_user_id", () => items.filter((item) => item.status === "pending"));
  database.lists.set("ORDER BY action, discord_user_id", items);
  database.runChangeHandler = (sql, values) => { if (sql.includes("UPDATE discord_label_role_job_items SET status = 'completed'")) items.find((item) => item.discordUserId === values[1])!.status = "completed"; if (sql.includes("UPDATE discord_label_role_jobs SET status = ?")) job.status = String(values[0]); return 1; };
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; const writes: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/roles")) return Response.json([{ id: guildId, name: "@everyone", position: 0, permissions: "0" }, { id: botRoleId, name: "Bot", position: 10, permissions: String(1 << 28) }, { id: roleId, name: "FRC 321", position: 2, permissions: "0" }]);
    if (url.endsWith("/users/@me")) return Response.json({ id: botId });
    if (url.endsWith(`/members/${botId}`)) return Response.json({ user: { id: botId }, roles: [botRoleId] });
    if (url.includes(`/roles/${roleId}`)) { writes.push(`${init?.method} ${url}`); return new Response(null, { status: 204 }); }
    throw new Error(`Unexpected Discord request: ${url}`);
  };
  try {
    assert.equal((await worker.fetch(request(`/admin/integrations/discord/label-role-jobs/${job.id}/advance`, {}, { method: "POST", cookie: await sessionCookie("operator") }), env)).status, 403);
    const advanced = await worker.fetch(request(`/admin/integrations/discord/label-role-jobs/${job.id}/advance`, {}, { method: "POST", cookie: await sessionCookie("admin") }), env);
    assert.equal(advanced.status, 200, await advanced.clone().text()); assert.equal((await advanced.json() as { status: string }).status, "completed");
    assert.deepEqual(writes.map((entry) => entry.split(" ")[0]).sort(), ["DELETE", "PUT"]);
    await worker.fetch(request(`/admin/integrations/discord/label-role-jobs/${job.id}/advance`, {}, { method: "POST", cookie: await sessionCookie("admin") }), env);
    assert.equal(writes.length, 2, "repeated advance must not resend completed changes");
  } finally { globalThis.fetch = originalFetch; }
});

test("Discord role jobs apply eight members per pass and finish on a later pass", async () => {
  const database = new FakeDatabase(); const guildId = "123456789012345678", roleId = "423456789012345678", botId = "523456789012345678", botRoleId = "623456789012345678";
  const roster = [{ id: "m1", memberId: "A1", firstName: "Ada", lastName: "One", discordUserId: "111111111111111111", active: 1, labelAction: "add" }];
  const today = new Date().toISOString().slice(0, 10);
  const sourceFingerprint = createHash("sha256").update(JSON.stringify({ labelId: "label-1", roleId, guildId, today, active: 1, roster })).digest("base64url");
  const job = { id: "job-1", labelId: "label-1", guildId, roleId, status: "pending", sourceFingerprint, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  const items = Array.from({ length: 12 }, (_, index) => ({ discordUserId: `7000000000000000${String(index).padStart(2, "0")}`, action: "add", status: "pending", attempts: 0 }));
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...await encryptIntegration({ botToken: "secret", guildId }, sessionSecret), verifiedAt: new Date().toISOString(), enabled: 1 });
  database.rows.set("SELECT id FROM discord_label_role_jobs", (sql: string) => sql.includes("label_id =") ? null : { id: job.id });
  database.rows.set("source_fingerprint AS sourceFingerprint", () => ["pending", "running"].includes(job.status) ? job : null);
  database.rows.set("SELECT id, label_id AS labelId, guild_id AS guildId, role_id AS roleId, status", job);
  database.rows.set("FROM discord_label_role_mappings x JOIN", { labelId: "label-1", labelName: "FRC 321", active: 1, guildId, roleId, roleName: "FRC 321", createdAt: new Date().toISOString() });
  database.rows.set("SELECT time_zone AS timeZone", { timeZone: "UTC" });
  database.rows.set("SUM(CASE WHEN status = 'pending'", () => ({ pending: items.filter((item) => item.status === "pending").length, failed: 0 }));
  database.lists.set("FROM members m WHERE m.installation_id", roster);
  database.lists.set("status = 'pending' ORDER BY discord_user_id", (_sql: string, values: unknown[]) => items.filter((item) => item.status === "pending").slice(0, Number(values.at(-1))));
  database.lists.set("ORDER BY action, discord_user_id", items);
  database.runChangeHandler = (sql, values) => { if (sql.includes("UPDATE discord_label_role_job_items SET status = 'completed'")) items.find((item) => item.discordUserId === values[1])!.status = "completed"; if (sql.includes("UPDATE discord_label_role_jobs SET status = ?")) job.status = String(values[0]); return 1; };
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; const writes: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/roles")) return Response.json([{ id: guildId, name: "@everyone", position: 0, permissions: "0" }, { id: botRoleId, name: "Bot", position: 10, permissions: String(1 << 28) }, { id: roleId, name: "FRC 321", position: 2, permissions: "0" }]);
    if (url.endsWith("/users/@me")) return Response.json({ id: botId });
    if (url.endsWith(`/members/${botId}`)) return Response.json({ user: { id: botId }, roles: [botRoleId] });
    if (url.includes(`/roles/${roleId}`)) { writes.push(url); return new Response(null, { status: 204 }); }
    throw new Error(`Unexpected Discord request: ${url}`);
  };
  try {
    const first = await worker.fetch(request(`/admin/integrations/discord/label-role-jobs/${job.id}/advance`, {}, { method: "POST", cookie: await sessionCookie("admin") }), env);
    assert.equal((await first.json() as { status: string }).status, "pending");
    assert.equal(writes.length, 8);
    const second = await worker.fetch(request(`/admin/integrations/discord/label-role-jobs/${job.id}/advance`, {}, { method: "POST", cookie: await sessionCookie("admin") }), env);
    assert.equal((await second.json() as { status: string }).status, "completed");
    assert.equal(writes.length, 12);
    assert.equal(new Set(writes).size, 12, "a later pass continues with the members the first pass left");
  } finally { globalThis.fetch = originalFetch; }
});

test("Discord role jobs defer rate limits and retry only unresolved failed changes", async () => {
  const database = new FakeDatabase(); const guildId = "123456789012345678", roleId = "423456789012345678", botId = "523456789012345678", botRoleId = "623456789012345678", userId = "111111111111111111";
  const roster = [{ id: "m1", memberId: "A1", firstName: "Ada", lastName: "One", discordUserId: userId, active: 1, labelAction: "add" }];
  const sourceFingerprint = createHash("sha256").update(JSON.stringify({ labelId: "label-1", roleId, guildId, today: new Date().toISOString().slice(0, 10), active: 1, roster })).digest("base64url");
  const job = { id: "job-1", labelId: "label-1", guildId, roleId, status: "pending", sourceFingerprint, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  const item = { discordUserId: userId, action: "add", status: "pending", attempts: 0, lastError: "" };
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...await encryptIntegration({ botToken: "secret", guildId }, sessionSecret), verifiedAt: new Date().toISOString(), enabled: 1 });
  database.rows.set("SELECT id FROM discord_label_role_jobs", (sql: string) => sql.includes("label_id =") ? null : { id: job.id });
  database.rows.set("source_fingerprint AS sourceFingerprint", () => ["pending", "running"].includes(job.status) ? job : null);
  database.rows.set("SELECT id, label_id AS labelId, guild_id AS guildId, role_id AS roleId, status", job);
  database.rows.set("SELECT id, label_id AS labelId, role_id AS roleId, status", job);
  database.rows.set("FROM discord_label_role_mappings x JOIN", { labelId: "label-1", labelName: "FRC 321", active: 1, guildId, roleId, roleName: "FRC 321", createdAt: new Date().toISOString() });
  database.rows.set("SELECT time_zone AS timeZone", { timeZone: "UTC" });
  database.rows.set("SUM(CASE WHEN status = 'pending'", () => ({ pending: item.status === "pending" ? 1 : 0, failed: item.status === "failed" ? 1 : 0 }));
  database.lists.set("FROM members m WHERE m.installation_id", roster);
  database.lists.set("status = 'pending' ORDER BY discord_user_id", () => item.status === "pending" ? [item] : []);
  database.lists.set("ORDER BY action, discord_user_id", [item]);
  database.lists.set("status = 'failed'", () => item.status === "failed" ? [item] : []);
  database.runChangeHandler = (sql, values) => { if (sql.includes("UPDATE discord_label_role_job_items SET status = 'failed'")) { item.status = "failed"; item.lastError = String(values[0]); } if (sql.includes("UPDATE discord_label_role_jobs SET status = ?")) job.status = String(values[0]); return 1; };
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; let mutationCount = 0;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/roles")) return Response.json([{ id: guildId, name: "@everyone", position: 0, permissions: "0" }, { id: botRoleId, name: "Bot", position: 10, permissions: String(1 << 28) }, { id: roleId, name: "FRC 321", position: 2, permissions: "0" }]);
    if (url.endsWith("/users/@me")) return Response.json({ id: botId });
    if (url.endsWith(`/members/${botId}`)) return Response.json({ user: { id: botId }, roles: [botRoleId] });
    if (url.includes("/members?limit=1000")) return Response.json([{ user: { id: userId, username: "Ada" }, roles: [] }]);
    if (url.includes(`/members/${userId}/roles/${roleId}`)) return ++mutationCount === 1 ? Response.json({ retry_after: 0.01 }, { status: 429 }) : Response.json({ message: "Missing permissions" }, { status: 403 });
    throw new Error(`Unexpected Discord request: ${url}`);
  };
  try {
    const admin = await sessionCookie("admin");
    const first = await worker.fetch(request(`/admin/integrations/discord/label-role-jobs/${job.id}/advance`, {}, { method: "POST", cookie: admin }), env);
    assert.equal((await first.json() as { status: string }).status, "pending"); assert.equal(item.status, "pending");
    assert.ok(database.calls.some((call) => call.sql.includes("next_attempt_at = ?") && String(call.values[1]) > new Date(Date.now() - 1000).toISOString()));
    const second = await worker.fetch(request(`/admin/integrations/discord/label-role-jobs/${job.id}/advance`, {}, { method: "POST", cookie: admin }), env);
    assert.equal((await second.json() as { status: string }).status, "partial"); assert.equal(item.status, "failed");
    const retried = await worker.fetch(request(`/admin/integrations/discord/label-role-jobs/${job.id}/retry`, {}, { method: "POST", cookie: admin }), env);
    assert.equal(retried.status, 202, await retried.clone().text()); assert.equal((await retried.json() as { retried: number }).retried, 1);
    assert.equal(database.batches.at(-1)?.filter((call) => call.sql.includes("INSERT INTO discord_label_role_job_items")).length, 1);
  } finally { globalThis.fetch = originalFetch; }
});

test("Discord configuration requires and encrypts its application and guild identifiers", async () => {
  const database = new FakeDatabase(); const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const config = { botToken: "discord-secret", applicationId: "103456789012345678", guildId: "123456789012345678", channelId: "223456789012345678", publicKey: "a".repeat(64) };
  assert.equal((await worker.fetch(request("/admin/integrations/discord", config, { method: "PUT", cookie: await sessionCookie("operator") }), env)).status, 403);
  for (const invalid of [{ ...config, applicationId: "" }, { ...config, applicationId: "not-a-snowflake" }, { ...config, guildId: "123" }, { ...config, channelId: "channel" }]) assert.equal((await worker.fetch(request("/admin/integrations/discord", invalid, { method: "PUT", cookie: await sessionCookie("admin") }), env)).status, 400);
  const saved = await worker.fetch(request("/admin/integrations/discord", config, { method: "PUT", cookie: await sessionCookie("admin") }), env); assert.equal(saved.status, 200); const publicBody = await saved.text();
  for (const secret of Object.values(config)) assert.equal(publicBody.includes(secret), false);
  const write = database.batches.at(-1)?.find((call) => call.sql.includes("INSERT INTO encrypted_integrations")); assert.ok(write); for (const secret of Object.values(config)) assert.equal(write.values.some((value) => String(value).includes(secret)), false);
});

test("Discord command repair preserves configured state on identity and verification failures", async () => {
  const config = { botToken: "discord-secret", applicationId: "103456789012345678", guildId: "123456789012345678", channelId: "223456789012345678", publicKey: "a".repeat(64) };
  const run = async (verifiedAt: string | null, returnedApplicationId = "999999999999999999") => {
    const database = new FakeDatabase(); database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...await encryptIntegration(config, sessionSecret), verifiedAt, enabled: 1 });
    const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
    const originalFetch = globalThis.fetch; const outbound: string[] = [];
    globalThis.fetch = async (input) => { outbound.push(String(input)); return Response.json({ id: returnedApplicationId }); };
    try {
      const result = await worker.fetch(request("/admin/integrations/discord/commands/reconcile", {}, { method: "POST", cookie: await sessionCookie("admin") }), env);
      const malformedIdentity = returnedApplicationId === "not-an-application-id";
      assert.equal(result.status, verifiedAt ? malformedIdentity ? 502 : 400 : 503); assert.match(JSON.stringify(await result.json()), !verifiedAt ? /verification is required/ : malformedIdentity ? /did not return the bot application's identity/ : /does not belong to this bot token/);
      assert.equal(outbound.some((url) => url.endsWith("/commands")), false);
      assert.equal(database.batches.length, 0);
      assert.equal(database.calls.some((call) => /UPDATE encrypted_integrations|integration_verification_challenges|discord_calendar_|UPDATE organization_settings|DELETE FROM integration_state/.test(call.sql)), false);
      assert.equal(database.calls.some((call) => call.values.includes("discord.commands_reconciled")), false);
    } finally { globalThis.fetch = originalFetch; }
  };
  await run("2026-09-04T00:01:00Z");
  await run("2026-09-04T00:01:00Z", "not-an-application-id");
  await run(null);
});

test("Discord command setup reports identity, credential, permission, rate-limit, validation, and partial failures safely", async () => {
  const base = { botToken: "discord-secret", applicationId: "103456789012345678", guildId: "123456789012345678", channelId: "223456789012345678", publicKey: "a".repeat(64) };
  const run = async (failure: "application" | "guild" | "channel" | "credential" | "permission" | "rate" | "validation" | "partial" | "message") => {
    const database = new FakeDatabase(); database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...await encryptIntegration(base, sessionSecret), verifiedAt: null }); const calls: string[] = []; const guildCommands: Record<string, unknown>[] = [];
    const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
    const originalFetch = globalThis.fetch; globalThis.fetch = async (input, init) => { const url = String(input); calls.push(url); if (failure === "credential" && url.endsWith("/users/@me")) return Response.json({ message: "401: Unauthorized" }, { status: 401 }); if (url.endsWith("/oauth2/applications/@me")) return Response.json({ id: failure === "application" ? "999999999999999999" : base.applicationId }); if (url.endsWith(`/guilds/${base.guildId}`)) return Response.json({ id: failure === "guild" ? "999999999999999999" : base.guildId }); if (url.endsWith(`/channels/${base.channelId}`)) return Response.json({ guild_id: failure === "channel" ? "999999999999999999" : base.guildId, type: 0 }); if (url.endsWith("/commands")) { if (failure === "permission") return Response.json({ message: "Missing Access" }, { status: 403 }); if (failure === "rate") return Response.json({ message: "rate limited", retry_after: 0 }, { status: 429 }); if (failure === "validation") return Response.json({ message: "Invalid Form Body" }, { status: 400 }); if (init?.method === "GET") return Response.json(guildCommands); const item = JSON.parse(String(init?.body)) as Record<string, unknown>; const confirmed = { ...item, id: `command-${guildCommands.length}`, application_id: base.applicationId, guild_id: base.guildId }; if (failure !== "partial" || guildCommands.length === 0) guildCommands.push(confirmed); return Response.json(confirmed); } if (url.endsWith(`/channels/${base.channelId}/messages`) && failure === "message") return Response.json({ message: "Missing Access" }, { status: 403 }); if (url.includes("/channels/")) return Response.json({ id: "verification-message-1" }); return Response.json({ id: "bot-1" }); };
    try { const result = await worker.fetch(request("/admin/integrations/discord/verify/start", {}, { method: "POST", cookie: await sessionCookie("admin") }), env); return { result, database, calls }; } finally { globalThis.fetch = originalFetch; }
  };
  const expectations = { application: /does not belong to this bot token/, guild: /different server/, channel: /attendance channel must be a text channel/, credential: /rejected the saved bot token/, permission: /denied command management/, rate: /rate limiting command setup/, validation: /rejected the managed command configuration/, partial: /did not confirm the managed commands/, message: /missing a required permission/ } as const;
  for (const [failure, pattern] of Object.entries(expectations) as [keyof typeof expectations, RegExp][]) {
    const { result, database, calls } = await run(failure); assert.ok([400, 502, 503].includes(result.status), failure); const payload = JSON.stringify(await result.json()); assert.match(payload, pattern, failure); assert.doesNotMatch(payload, /discord-secret/, failure); assert.equal(database.calls.some((call) => call.sql.includes("INSERT INTO integration_verification_challenges")), false, failure); if (failure !== "message") assert.equal(calls.some((url) => url.includes(`/channels/${base.channelId}/messages`)), false, failure);
  }
});

test("signed Discord attendance reports match canonical reporting and attendance semantics", async () => {
  const database = new FakeDatabase(); const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyHex = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678", publicKey: publicKeyHex }, sessionSecret);
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, updatedAt: "2026-09-04T00:00:00Z", verifiedAt: "2026-09-04T00:01:00Z", enabled: 1 });
  database.lists.set("discord_user_id = ?", [{ id: "member-1", active: 1, rosterAddedAt: "2026-08-01T00:00:00Z", attendanceRequiredFrom: "2026-08-15" }]);
  database.rows.set("late_scan_minutes AS lateScanMinutes, attendance_reporting_starts_on", { lateScanMinutes: 30, attendanceReportingStartsOn: "2026-09-01" });
  database.lists.set("SELECT mt.title", [
    { title: "Complete attendance", startsAt: "2026-09-07T20:00:00Z", endsAt: "2026-09-07T21:00:00Z", attendanceWeight: 2, checkedInAt: "2026-09-07T20:01:00Z", checkedOutAt: "2026-09-07T20:59:00Z" },
    { title: "No scan", startsAt: "2026-09-06T20:00:00Z", endsAt: "2026-09-06T21:00:00Z", attendanceWeight: 3 },
    { title: "Corrected present", startsAt: "2026-09-05T20:00:00Z", endsAt: "2026-09-05T21:00:00Z", correction: "present" },
    { title: "Excused meeting", startsAt: "2026-09-04T20:00:00Z", endsAt: "2026-09-04T21:00:00Z", correction: "excused" },
    { title: "Optional meetup", startsAt: "2026-09-03T20:00:00Z", endsAt: "2026-09-03T21:00:00Z" },
    { title: "Corrected absent", startsAt: "2026-09-02T20:00:00Z", endsAt: "2026-09-02T21:00:00Z", checkedInAt: "2026-09-02T20:01:00Z", checkedOutAt: "2026-09-02T20:59:00Z", correction: "absent" },
    { title: "Partial scan", startsAt: "2026-09-01T20:00:00Z", endsAt: "2026-09-01T21:00:00Z", checkedInAt: "2026-09-01T20:01:00Z" },
  ]);
  const reportMeetings = [
    ["complete", "Complete attendance", "2026-09-07", 2, 1], ["no-scan", "No scan", "2026-09-06", 3, 1],
    ["corrected-present", "Corrected present", "2026-09-05", 1, 1], ["excused", "Excused meeting", "2026-09-04", 1, 1],
    ["optional", "Optional meetup", "2026-09-03", 1, 0], ["corrected-absent", "Corrected absent", "2026-09-02", 1, 1],
    ["partial", "Partial scan", "2026-09-01", 1, 1],
  ] as const;
  seedPolicy(database, { members: [{ id: "member-1", memberId: "A-101", firstName: "Avery", lastName: "Stone", active: 1, attendanceRequiredFrom: "2026-08-15" }], meetings: reportMeetings.map(([id, title, day, attendanceWeight, required]) => ({ id, title, startsAt: `${day}T20:00:00Z`, endsAt: `${day}T21:00:00Z`, required, attendanceWeight, audienceMode: "all", isTest: 0 })), events: [{ meetingId: "complete", memberId: "member-1", action: "check_in", occurredAt: "2026-09-07T20:01:00Z" }, { meetingId: "complete", memberId: "member-1", action: "check_out", occurredAt: "2026-09-07T20:59:00Z" }, { meetingId: "partial", memberId: "member-1", action: "check_in", occurredAt: "2026-09-01T20:01:00Z" }], corrections: [{ meetingId: "corrected-present", memberId: "member-1", disposition: "present", reason: "Verified" }, { meetingId: "excused", memberId: "member-1", disposition: "excused", reason: "School" }, { meetingId: "corrected-absent", memberId: "member-1", disposition: "absent", reason: "Reviewed" }], baseline: "2026-09-01" });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await worker.fetch(signedDiscordInteraction({ type: 2, guild_id: "123456789012345678", data: { name: "attendance-report" }, member: { user: { id: "323456789012345678" } } }, privateKey), env);
  assert.equal(result.status, 200);
  const body = await result.json() as { type: number; data: { content: string; flags: number; allowed_mentions: { parse: string[] } } };
  assert.equal(body.type, 4); assert.equal(body.data.flags, 64); assert.deepEqual(body.data.allowed_mentions, { parse: [] });
  assert.match(body.data.content, /Overall rate: 33% from 2026-08-15 to \d{4}-\d{2}-\d{2}\. No assigned attendance policy\./);
  for (const expected of ["No scan", "Corrected absent", "Partial scan"]) assert.match(body.data.content, new RegExp(expected));
  assert.doesNotMatch(body.data.content, /Optional meetup|Complete attendance|Corrected present|Excused meeting/);
  assert.ok(database.calls.some((call) => call.sql.includes("FROM attendance_events e JOIN meetings mt")));
});

test("Discord attendance reports handle empty and provider-bounded histories", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519"); const publicKeyHex = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678", publicKey: publicKeyHex }, sessionSecret);
  const run = async (rows: unknown[]) => {
    const database = new FakeDatabase(); database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, verifiedAt: "2026-09-04T00:01:00Z", enabled: 1 }); database.lists.set("discord_user_id = ?", [{ id: "member-1", active: 1, rosterAddedAt: "2026-01-01T00:00:00Z" }]); database.rows.set("late_scan_minutes AS lateScanMinutes, attendance_reporting_starts_on", { lateScanMinutes: 30 }); database.lists.set("SELECT mt.title", rows);
    seedPolicy(database, { members: [{ id: "member-1", memberId: "A-101", firstName: "Avery", lastName: "Stone", active: 1, attendanceRequiredFrom: "2026-01-01" }], meetings: rows.map((row, index) => { const item = row as { title: string; startsAt: string }; return { id: `meeting-${index}`, title: item.title, startsAt: item.startsAt, endsAt: new Date(Date.parse(item.startsAt) + 3_600_000).toISOString(), required: 1, attendanceWeight: 1, audienceMode: "all", isTest: 0 }; }) });
    const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
    const result = await worker.fetch(signedDiscordInteraction({ type: 2, guild_id: "123456789012345678", data: { name: "attendance-report" }, member: { user: { id: "323456789012345678" } } }, privateKey), env);
    return (await result.json() as { data: { content: string } }).data.content;
  };
  const empty = await run([]); assert.match(empty, /Overall rate: N\/A from 2026-01-01 to \d{4}-\d{2}-\d{2}\. No assigned attendance policy\./); assert.match(empty, /No missed required meetings/);
  const long = await run(Array.from({ length: 80 }, (_, index) => ({ title: `Very long required or optional meeting ${index + 1} ${"x".repeat(90)}`, startsAt: `2026-08-${String(index % 28 + 1).padStart(2, "0")}T20:00:00Z`, endsAt: "2020-01-01T21:00:00Z" })));
  assert.ok(long.length <= 2_000); assert.match(long, /More meetings omitted to fit Discord/); assert.ok((long.match(/^• /gm) ?? []).length < 80);
});

test("managed attendance-report button uses the canonical private slash-command response", async () => {
  const database = new FakeDatabase(); const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyHex = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678", publicKey: publicKeyHex }, sessionSecret);
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, verifiedAt: "2026-09-04T00:01:00Z", enabled: 1 });
  database.rows.set("discord_channel_manager_enabled AS enabled", { enabled: 1 });
  database.rows.set("state_key = 'channel-manager-howto'", { externalId: "attendance-help-1" });
  database.rows.set("late_scan_minutes AS lateScanMinutes, attendance_reporting_starts_on", { lateScanMinutes: 30, attendanceReportingStartsOn: "2026-09-01" });
  database.lists.set("discord_user_id = ?", [{ id: "member-1", active: 1, rosterAddedAt: "2026-08-01T00:00:00Z" }]);
  database.lists.set("SELECT mt.title", [{ title: "Missed rehearsal", startsAt: "2026-09-03T20:00:00Z", endsAt: "2026-09-03T21:00:00Z" }]);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const slash = await worker.fetch(signedDiscordInteraction({ type: 2, guild_id: "123456789012345678", data: { name: "attendance-report" }, member: { user: { id: "323456789012345678" } } }, privateKey), env);
  const button = await worker.fetch(signedDiscordInteraction({ type: 3, guild_id: "123456789012345678", channel_id: "223456789012345678", data: { custom_id: "lancerlogin-attendance-report" }, member: { user: { id: "323456789012345678" } }, message: { id: "attendance-help-1" } }, privateKey), env);
  assert.deepEqual(await button.json(), await slash.json());
});

test("managed attendance-report button rejects unavailable, unlinked, stale, and tampered requests privately", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519"); const publicKeyHex = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678", publicKey: publicKeyHex }, sessionSecret);
  const base = { type: 3, guild_id: "123456789012345678", channel_id: "223456789012345678", data: { custom_id: "lancerlogin-attendance-report" }, member: { user: { id: "323456789012345678" } }, message: { id: "attendance-help-1" } };
  const run = async (record: Record<string, unknown>, members: unknown[], payload: unknown, managerEnabled = 1, trackedMessageId = "attendance-help-1") => {
    const database = new FakeDatabase();
    database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, ...record });
    database.rows.set("discord_channel_manager_enabled AS enabled", { enabled: managerEnabled });
    database.rows.set("state_key = 'channel-manager-howto'", trackedMessageId ? { externalId: trackedMessageId } : undefined);
    database.lists.set("discord_user_id = ?", members);
    const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
    const result = await worker.fetch(signedDiscordInteraction(payload, privateKey), env); const body = await result.json() as { data?: { content?: string; flags?: number; allowed_mentions?: { parse: string[] } } };
    assert.equal(body.data?.flags, 64); assert.deepEqual(body.data?.allowed_mentions, { parse: [] }); assert.doesNotMatch(body.data?.content ?? "", /Attendance:|Absent meetings|%/);
    return { content: body.data?.content ?? "", database, env };
  };
  assert.match((await run({ enabled: 1, verifiedAt: "2026-09-04T00:01:00Z" }, [], base)).content, /not linked to exactly one active/);
  assert.match((await run({ enabled: 1, verifiedAt: "2026-09-04T00:01:00Z" }, [{ id: "member-1", active: 0 }], base)).content, /active LancerLogin roster member/);
  const wrongServer = await run({ enabled: 1, verifiedAt: "2026-09-04T00:01:00Z" }, [{ id: "member-1", active: 1 }], { ...base, guild_id: "999999999999999999" }); assert.match(wrongServer.content, /server configured/); assert.equal(wrongServer.database.calls.some((call) => call.sql.includes("discord_user_id = ?")), false);
  assert.match((await run({ enabled: 1, verifiedAt: "2026-09-04T00:01:00Z" }, [], { ...base, channel_id: "999999999999999999" })).content, /invalid or expired/);
  assert.match((await run({ enabled: 1, verifiedAt: "2026-09-04T00:01:00Z" }, [], { ...base, message: { id: "stale-help" } })).content, /invalid or expired/);
  assert.match((await run({ enabled: 1, verifiedAt: "2026-09-04T00:01:00Z" }, [], base, 0)).content, /invalid or expired/);
  assert.match((await run({ enabled: 0, verifiedAt: "2026-09-04T00:01:00Z" }, [], base)).content, /disabled/);
  assert.match((await run({ enabled: 1, verifiedAt: null }, [], base)).content, /not been verified/);
  assert.match((await run({ enabled: 1, verifiedAt: "2026-09-04T00:01:00Z" }, [], { ...base, member: undefined })).content, /invalid or expired/);

  const valid = await run({ enabled: 1, verifiedAt: "2026-09-04T00:01:00Z" }, [], base);
  const unsigned = await worker.fetch(new Request("https://api.example.test/discord/interactions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(base) }), valid.env); assert.equal(unsigned.status, 401);
  const signed = signedDiscordInteraction(base, privateKey); const tampered = new Request(signed.url, { method: "POST", headers: signed.headers, body: JSON.stringify({ ...base, message: { id: "tampered" } }) }); const rejected = await worker.fetch(tampered, valid.env); assert.equal(rejected.status, 401); assert.doesNotMatch(await rejected.text(), /Attendance:|Absent meetings|%/);
});

test("Discord attendance-report failures stay private, actionable, and non-disclosing", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519"); const publicKeyHex = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678", publicKey: publicKeyHex }, sessionSecret);
  const run = async (record: Record<string, unknown>, members: unknown[], payload: unknown) => {
    const database = new FakeDatabase(); database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, ...record }); database.lists.set("discord_user_id = ?", members);
    const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
    const result = await worker.fetch(signedDiscordInteraction(payload, privateKey), env); const body = await result.json() as { data?: { content?: string; flags?: number; allowed_mentions?: { parse: string[] } } };
    assert.equal(body.data?.flags, 64); assert.deepEqual(body.data?.allowed_mentions, { parse: [] }); assert.doesNotMatch(body.data?.content ?? "", /Attendance:|Absent meetings|%/);
    return { content: body.data?.content ?? "", database };
  };
  const base = { type: 2, guild_id: "123456789012345678", data: { name: "attendance-report" }, member: { user: { id: "323456789012345678" } } };
  assert.match((await run({ enabled: 1, verifiedAt: "2026-09-04T00:01:00Z" }, [], base)).content, /not linked to exactly one active/);
  assert.match((await run({ enabled: 1, verifiedAt: "2026-09-04T00:01:00Z" }, [{ id: "member-1", active: 0 }], base)).content, /active LancerLogin roster member/);
  assert.match((await run({ enabled: 1, verifiedAt: "2026-09-04T00:01:00Z" }, [{ id: "member-1", active: 1 }, { id: "member-2", active: 1 }], base)).content, /exactly one active/);
  const wrongServer = await run({ enabled: 1, verifiedAt: "2026-09-04T00:01:00Z" }, [{ id: "member-1", active: 1 }], { ...base, guild_id: "999999999999999999" }); assert.match(wrongServer.content, /server configured/); assert.equal(wrongServer.database.calls.some((call) => call.sql.includes("discord_user_id = ?")), false);
  assert.match((await run({ enabled: 0, verifiedAt: "2026-09-04T00:01:00Z" }, [], base)).content, /disabled/);
  assert.match((await run({ enabled: 1, verifiedAt: null }, [], base)).content, /not been verified/);
  assert.match((await run({ enabled: 1, verifiedAt: "2026-09-04T00:01:00Z" }, [], { ...base, data: { name: "attendance-report", options: [{ name: "member-id", value: "someone-else" }] } })).content, /malformed/);

  const malformedDatabase = new FakeDatabase(); malformedDatabase.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, enabled: 1, verifiedAt: "2026-09-04T00:01:00Z" }); const malformedEnv = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", INTEGRATION_KEY: sessionSecret, DB: malformedDatabase } as unknown as Env;
  const malformed = await worker.fetch(signedDiscordInteraction({}, privateKey, "{not-json"), malformedEnv); assert.equal(malformed.status, 200); assert.match(JSON.stringify(await malformed.json()), /malformed/);
  const nullBody = await worker.fetch(signedDiscordInteraction({}, privateKey, "null"), malformedEnv); assert.equal(nullBody.status, 200); assert.match(JSON.stringify(await nullBody.json()), /malformed/);
  const unsigned = await worker.fetch(new Request("https://api.example.test/discord/interactions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(base) }), malformedEnv); assert.equal(unsigned.status, 401); assert.deepEqual(await unsigned.json(), { error: "Discord interaction signature is invalid" });
  const signed = signedDiscordInteraction(base, privateKey); const tampered = new Request(signed.url, { method: "POST", headers: signed.headers, body: JSON.stringify({ ...base, guild_id: "tampered" }) }); const rejected = await worker.fetch(tampered, malformedEnv); assert.equal(rejected.status, 401); assert.doesNotMatch(await rejected.text(), /Attendance:|Absent meetings|%/);
});

test("Core Discord pairing remains available while disabled Attendance commands fail closed", async () => {
  const database = new FakeDatabase(); const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyHex = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678", publicKey: publicKeyHex }, sessionSecret);
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, enabled: 1, verifiedAt: "2026-09-04T00:01:00Z" });
  database.rows.set("SELECT m.generation FROM platform_modules m", () => undefined);
  database.rows.set("external_id = ?", { id: "member-1", active: 1, discordUserId: null });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const unavailable = await worker.fetch(signedDiscordInteraction({ type: 2, guild_id: "123456789012345678", data: { name: "attendance-report" }, member: { user: { id: "323456789012345678" } } }, privateKey), env);
  assert.match(JSON.stringify(await unavailable.json()), /Attendance is disabled/);
  assert.equal(database.calls.some((call) => call.sql.includes("attendance_events")), false);
  const paired = await worker.fetch(signedDiscordInteraction({ type: 2, guild_id: "123456789012345678", data: { name: "pair", options: [{ name: "member-id", value: "A-101" }] }, member: { user: { id: "323456789012345678" } } }, privateKey), env);
  assert.match(JSON.stringify(await paired.json()), /now paired/);
  assert.ok(database.batches.some((batch) => batch.some((call) => call.sql.includes("UPDATE members SET discord_user_id"))));
});

test("Google-only installations cannot remove their sole sign-in integration", async () => {
  const database = new FakeDatabase();
  database.rows.set("auth_mode AS authMode", { authMode: "google" });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await worker.fetch(request("/admin/integrations/google", {}, { method: "DELETE", cookie: await sessionCookie("admin") }), env);
  assert.equal(result.status, 409);
  assert.equal(database.calls.some((call) => call.sql.includes("DELETE FROM encrypted_integrations")), false);
});

test("removing Google from a dual-auth installation retains local sign-in", async () => {
  const database = new FakeDatabase(); database.rows.set("password_hash IS NOT NULL", { id: "admin-1" });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await worker.fetch(request("/admin/integrations/google", {}, { method: "DELETE", cookie: await sessionCookie("admin") }), env);
  assert.equal(result.status, 200); assert.ok(database.batches.at(-1)?.some((call) => call.sql.includes("SET auth_mode = 'local'")));
});

test("Google OAuth uses signed state and validates identity before issuing a session", async () => {
  const database = new FakeDatabase();
  const encrypted = await encryptIntegration({ clientId: "client-id", clientSecret: "client-secret" }, sessionSecret);
  database.rows.set("FROM installations", { authMode: "google" });
  database.rows.set("FROM encrypted_integrations", { id: "google-1", ...encrypted, updatedAt: "2026-08-30T00:00:00Z" });
  database.user = { id: "admin-1", role: "admin", passwordHash: null };
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const started = await worker.fetch(request("/auth/google/start"), env);
  assert.equal(started.status, 302);
  const location = new URL(started.headers.get("location")!);
  const state = location.searchParams.get("state")!;
  assert.equal(location.searchParams.get("client_id"), "client-id");
  assert.equal(location.searchParams.get("redirect_uri"), "https://dashboard.example.test/api/auth/google/callback");
  assert.equal(location.toString().includes("client-secret"), false);
  assert.match(started.headers.get("set-cookie") ?? "", /Path=\/;/);
  const oauthCookie = started.headers.get("set-cookie")!.split(";")[0];
  assert.ok(await createSignedStateCodec(sessionSecret, "google_sign_in").verify(state));
  assert.equal(await createSessionCodec(sessionSecret).verify(state), undefined, "the sign-in state is never a session token");

  const originalFetch = globalThis.fetch;
  let calls = 0; let tokenRequestBody = "";
  globalThis.fetch = async (_input, init) => {
    calls += 1;
    if (calls === 1) { tokenRequestBody = String(init?.body); return new Response(JSON.stringify({ id_token: "google-token" }), { headers: { "content-type": "application/json" } }); }
    return new Response(JSON.stringify({ aud: "client-id", email: "admin@example.test", email_verified: "true", iss: "https://accounts.google.com" }), { headers: { "content-type": "application/json" } });
  };
  try {
    const callback = await worker.fetch(request(`/auth/google/callback?code=one-time&state=${encodeURIComponent(state)}`, undefined, { cookie: oauthCookie }), env);
    assert.equal(callback.status, 302);
    assert.equal(callback.headers.get("location"), "https://dashboard.example.test");
    assert.match(callback.headers.get("set-cookie") ?? "", /lancerlogin_session=/);
    assert.equal(new URLSearchParams(tokenRequestBody).get("redirect_uri"), "https://dashboard.example.test/api/auth/google/callback");
    assert.ok(database.batches.at(-1)?.some((call) => call.sql.includes("UPDATE encrypted_integrations SET verified_at")));
  } finally { globalThis.fetch = originalFetch; }
});

test("Admin can create a least-privilege local Operator without exposing its hash", async () => {
  const database = new FakeDatabase();
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await worker.fetch(request("/admin/users", { localUsername: "front-desk", localPasswordKey: await passwordCredential("correct horse battery staple"), role: "operator" }, { cookie: await sessionCookie("admin") }), env);
  assert.equal(result.status, 201);
  assert.equal((await result.text()).includes("scrypt"), false);
  const insert = database.batches.at(-1)?.find((call) => call.sql.includes("INSERT INTO users"));
  assert.match(String(insert?.values[3]), /^scrypt-c\$/);
  assert.ok(database.batches.at(-1)?.some((call) => call.sql.includes("user.created")));
});

test("Admin cannot deactivate the current account", async () => {
  const database = new FakeDatabase();
  database.user = { id: "admin-1", role: "admin", passwordHash: null };
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const ownCookie = `lancerlogin_session=${await createSessionCodec(sessionSecret).issue({ userId: "admin-1", role: "admin" })}`;
  const result = await worker.fetch(request("/admin/users/admin-1", { active: false }, { method: "PATCH", cookie: ownCookie }), env);
  assert.equal(result.status, 409);
  assert.equal(database.batches.length, 0);
});

test("missed-meeting email is D1-sourced, escaped, and idempotency keyed", async () => {
  const database = new FakeDatabase();
  const encrypted = await encryptIntegration({ apiKey: "resend-secret", fromEmail: "attendance@example.test" }, sessionSecret);
  database.rows.set("FROM encrypted_integrations", { id: "resend-1", ...encrypted, updatedAt: "2026-08-30T00:00:00Z", verifiedAt: "2026-08-30T00:01:00Z" });
  database.rows.set("FROM members", { id: "member-1", firstName: "<Avery>", lastName: "Stone", email: "avery@example.test" });
  database.rows.set("FROM meetings", { id: "meeting-1", title: "Studio & Safety", startsAt: "2026-09-01T20:00:00Z" });
  seedPolicy(database, { members: [{ id: "member-1", memberId: "A-101", firstName: "<Avery>", lastName: "Stone", active: 1, attendanceRequiredFrom: "2026-01-01" }], meetings: [{ id: "meeting-1", title: "Studio & Safety", startsAt: "2026-09-01T20:00:00Z", endsAt: "2026-09-01T22:00:00Z", required: 1, attendanceWeight: 1, audienceMode: "all", isTest: 0 }] });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; let outbound: RequestInit | undefined;
  globalThis.fetch = async (_input, init) => { outbound = init; return new Response(JSON.stringify({ id: "email-1" }), { headers: { "content-type": "application/json" } }); };
  try {
    const result = await worker.fetch(request("/communications/email", { kind: "missed-meeting", memberId: "member-1", meetingId: "meeting-1" }, { cookie: await sessionCookie("operator") }), env);
    assert.equal(result.status, 202);
    assert.equal(JSON.stringify(await result.json()).includes("resend-secret"), false);
    assert.equal((outbound?.headers as Record<string, string>)["idempotency-key"], "missed:meeting-1:member-1");
    const body = JSON.parse(String(outbound?.body));
    assert.match(body.html, /&lt;Avery&gt;/);
    assert.doesNotMatch(body.html, /<Avery>/);
    assert.ok(database.calls.some((call) => call.sql.includes("integration_deliveries")));
  } finally { globalThis.fetch = originalFetch; }
});

test("Attendance email rechecks module authority immediately before provider delivery", async () => {
  const database = new FakeDatabase();
  const encrypted = await encryptIntegration({ apiKey: "resend-secret", fromEmail: "attendance@example.test" }, sessionSecret);
  database.rows.set("FROM encrypted_integrations", { id: "resend-1", ...encrypted, updatedAt: "2026-08-30T00:00:00Z", verifiedAt: "2026-08-30T00:01:00Z" });
  database.rows.set("FROM members", { id: "member-1", firstName: "Avery", lastName: "Stone", email: "avery@example.test" });
  database.rows.set("FROM meetings", { id: "meeting-1", title: "Studio", startsAt: "2026-09-01T20:00:00Z" });
  seedPolicy(database, { members: [{ id: "member-1", memberId: "A-101", firstName: "Avery", lastName: "Stone", active: 1, attendanceRequiredFrom: "2026-01-01" }], meetings: [{ id: "meeting-1", title: "Studio", startsAt: "2026-09-01T20:00:00Z", endsAt: "2026-09-01T22:00:00Z", required: 1, attendanceWeight: 1, audienceMode: "all", isTest: 0 }] });
  database.denyProviderPreflight = true;
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; let outbound = 0;
  globalThis.fetch = async () => { outbound += 1; return Response.json({ id: "must-not-send" }); };
  try {
    const result = await worker.fetch(request("/communications/email", { kind: "missed-meeting", memberId: "member-1", meetingId: "meeting-1" }, { cookie: await sessionCookie("operator") }), env);
    assert.equal(result.status, 403);
    assert.equal(outbound, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test("Discord rechecks module authority immediately before provider delivery", async () => {
  const database = new FakeDatabase();
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678" }, sessionSecret);
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, verifiedAt: "2026-08-30T00:01:00Z", enabled: 1 });
  database.rows.set("FROM integration_state", { externalId: "managed-status", contentHash: createHash("sha256").update("No kiosk is paired.").digest("base64url") });
  database.denyProviderPreflight = true;
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; let outbound = 0;
  globalThis.fetch = async () => { outbound += 1; return Response.json({ id: "must-not-send" }); };
  try {
    const result = await worker.fetch(request("/discord/kiosk-status", {}, { cookie: await sessionCookie("operator") }), env);
    assert.equal(result.status, 403);
    assert.equal(outbound, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test("Google Calendar rechecks module authority before token and provider delivery", async () => {
  const database = new FakeDatabase();
  const encrypted = await encryptIntegration({ clientId: "calendar-client", clientSecret: "calendar-secret", refreshToken: "calendar-refresh", calendarId: "calendar@example.test" }, sessionSecret);
  database.rows.set("google_calendar_enabled AS enabled", { ...encrypted, enabled: 1, authorizedAt: "2026-09-05", verifiedAt: "2026-09-05" });
  database.lists.set("FROM google_calendar_operations o", [{ meetingId: "meeting-1", eventId: "ll1234", action: "upsert", startsAt: "2026-10-01T20:00:00Z", endsAt: "2026-10-01T21:00:00Z", status: "pending", attempts: 0, generation: 1 }]);
  database.denyProviderPreflight = true;
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; let outbound = 0;
  globalThis.fetch = async () => { outbound += 1; return Response.json({ access_token: "must-not-use" }); };
  try {
    // Retry only makes the failed work due again; the scheduled job delivers, and it is refused before any token request.
    const result = await worker.fetch(request("/admin/integrations/google-calendar/retry", {}, { cookie: await sessionCookie("admin") }), env);
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { synced: 0, queued: 2, failed: 0, waiting: 0, scheduler: "cron", perPass: 5 });
    await calendarDeliveryPass(env, "attendance.google-calendar");
    assert.equal(outbound, 0);
    assert.ok(database.batches.some((batch) => batch.some((call) => call.sql.startsWith("UPDATE google_calendar_operations SET status = 'failed'"))), "the operation is recorded as failed");
  } finally { globalThis.fetch = originalFetch; }
});

test("Discord missing-member workflow mentions only linked absent members and records recipients", async () => {
  const database = new FakeDatabase();
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678" }, sessionSecret);
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, updatedAt: "2026-08-30T00:00:00Z", verifiedAt: "2026-08-30T00:01:00Z" });
  database.rows.set("FROM meetings", { id: "meeting-1", title: "Studio" });
  database.lists.set("FROM members m WHERE", [{ id: "member-1", discordUserId: "323456789012345678" }]);
  database.lists.set("SELECT id, discord_user_id AS discordUserId FROM members", [{ id: "member-1", discordUserId: "323456789012345678" }]);
  seedPolicy(database, { members: [{ id: "member-1", memberId: "A-101", firstName: "Avery", lastName: "Stone", active: 1, attendanceRequiredFrom: "2026-01-01" }], meetings: [{ id: "meeting-1", title: "Studio", startsAt: "2026-09-01T20:00:00Z", endsAt: "2026-09-01T22:00:00Z", required: 1, attendanceWeight: 1, audienceMode: "all", isTest: 0 }] });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; const outbound: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = async (input, init) => { outbound.push({ url: String(input), init }); return new Response(JSON.stringify({ id: "message-1" }), { headers: { "content-type": "application/json" } }); };
  try {
    const result = await worker.fetch(request("/discord/missing", { meetingId: "meeting-1" }, { cookie: await sessionCookie("operator") }), env);
    assert.equal(result.status, 202);
    const payload = JSON.parse(String(outbound.find((call) => call.url.endsWith("/messages"))?.init?.body));
    assert.match(payload.content, /<@323456789012345678>/);
    assert.deepEqual(payload.allowed_mentions, { parse: [], users: ["323456789012345678"] });
    assert.equal(payload.components[0].components[0].custom_id, "lancerlogin-attendance:meeting-1");
    assert.match(payload.content, /Ask general questions in the thread/);
    const thread = outbound.find((call) => call.url.endsWith("/messages/message-1/threads"));
    assert.equal(thread?.init?.method, "POST");
    assert.match(JSON.parse(String(thread?.init?.body)).name, /Attendance questions - Studio/);
    assert.ok(database.calls.some((call) => call.sql.includes("SET thread_created_at = ?")));
  assert.ok(database.batches.at(-1)?.some((call) => call.sql.includes("discord_attendance_recipients")));
  assert.equal(database.batches.at(-1)?.some((call) => call.sql.includes("DELETE FROM discord_attendance_recipients")), false);
  assert.ok(database.batches.at(-1)?.some((call) => call.sql.includes("INSERT OR IGNORE INTO discord_attendance_recipients")));
    assert.equal(database.batches.at(-1)?.some((call) => call.sql.includes("discord_attendance_contests")), false);
    assert.equal(JSON.stringify(await result.json()).includes("discord-secret"), false);
  } finally { globalThis.fetch = originalFetch; }
});

test("Discord absence notices split large recipient lists within provider limits", async () => {
  const database = new FakeDatabase();
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678" }, sessionSecret);
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, updatedAt: "2026-08-30T00:00:00Z", verifiedAt: "2026-08-30T00:01:00Z" });
  database.rows.set("FROM meetings", { id: "meeting-1", title: "Studio" });
  const members = Array.from({ length: 90 }, (_, index) => ({ id: `member-${index + 1}`, memberId: `A-${index + 1}`, firstName: "Member", lastName: String(index + 1), active: 1, attendanceRequiredFrom: "2026-01-01", discordUserId: String(323456789012345000n + BigInt(index)) }));
  database.lists.set("SELECT id, discord_user_id AS discordUserId FROM members", members.map(({ id, discordUserId }) => ({ id, discordUserId })));
  seedPolicy(database, { members, meetings: [{ id: "meeting-1", title: "Studio", startsAt: "2026-09-01T20:00:00Z", endsAt: "2026-09-01T22:00:00Z", required: 1, attendanceWeight: 1, audienceMode: "all", isTest: 0 }] });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; const payloads: Array<{ content: string; allowed_mentions: { users: string[] } }> = []; let messages = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (init?.method === "POST" && url.endsWith("/channels/223456789012345678/messages")) {
      payloads.push(JSON.parse(String(init.body))); messages += 1;
      return new Response(JSON.stringify({ id: `message-${messages}` }), { headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ id: "thread-1" }), { headers: { "content-type": "application/json" } });
  };
  try {
    const result = await worker.fetch(request("/discord/missing", { meetingId: "meeting-1" }, { cookie: await sessionCookie("operator") }), env);
    assert.equal(result.status, 202);
    assert.equal(payloads.length, 2);
    assert.ok(payloads.every((payload) => payload.content.length <= 2_000));
    assert.ok(payloads.every((payload) => payload.allowed_mentions.users.length <= 100));
    assert.deepEqual(payloads.flatMap((payload) => payload.allowed_mentions.users).sort(), members.map((member) => member.discordUserId).sort());
    const recipientBatches = database.batches.filter((batch) => batch.some((call) => call.sql.includes("INSERT OR IGNORE INTO discord_attendance_recipients")));
    assert.equal(recipientBatches.length, 2);
    assert.equal(recipientBatches.flatMap((batch) => batch.filter((call) => call.sql.includes("INSERT OR IGNORE INTO discord_attendance_recipients"))).length, 90);
  } finally { globalThis.fetch = originalFetch; }
});

test("Discord absence notice retries resume after the last successful chunk", async () => {
  const database = new FakeDatabase();
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678" }, sessionSecret);
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, updatedAt: "2026-08-30T00:00:00Z", verifiedAt: "2026-08-30T00:01:00Z" });
  database.rows.set("FROM meetings", { id: "meeting-1", title: "Studio" });
  let notification: { status: string; messageId?: string; attempts: number; deliveryId?: string } | undefined;
  database.rows.set("SELECT status, message_id AS messageId", () => notification);
  const members = Array.from({ length: 90 }, (_, index) => ({ id: `member-${index + 1}`, memberId: `A-${index + 1}`, firstName: "Member", lastName: String(index + 1), active: 1, attendanceRequiredFrom: "2026-01-01", discordUserId: String(423456789012345000n + BigInt(index)) }));
  database.lists.set("SELECT id, discord_user_id AS discordUserId FROM members", members.map(({ id, discordUserId }) => ({ id, discordUserId })));
  seedPolicy(database, { members, meetings: [{ id: "meeting-1", title: "Studio", startsAt: "2026-09-01T20:00:00Z", endsAt: "2026-09-01T22:00:00Z", required: 1, attendanceWeight: 1, audienceMode: "all", isTest: 0 }] });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; const payloads: Array<{ users: string[]; accepted: boolean }> = []; let posts = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (init?.method === "POST" && url.endsWith("/channels/223456789012345678/messages")) {
      posts += 1; const payload = JSON.parse(String(init.body)) as { allowed_mentions: { users: string[] } };
      const accepted = posts !== 2; payloads.push({ users: payload.allowed_mentions.users, accepted });
      if (!accepted) return new Response(JSON.stringify({ code: 50_035, message: "Invalid Form Body" }), { status: 400, headers: { "content-type": "application/json" } });
      return new Response(JSON.stringify({ id: `message-${posts}` }), { headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ id: "thread-1" }), { headers: { "content-type": "application/json" } });
  };
  try {
    const first = await worker.fetch(request("/discord/missing", { meetingId: "meeting-1" }, { cookie: await sessionCookie("operator") }), env);
    assert.equal(first.status, 502);
    const initial = database.calls.find((call) => call.sql.startsWith("INSERT INTO discord_attendance_notifications"));
    const deliveryId = String(initial?.values[3]);
    const successfulRecipients = database.batches[0].filter((call) => call.sql.includes("INSERT OR IGNORE INTO discord_attendance_recipients")).map((call) => ({ memberId: String(call.values[1]), messageId: "message-1" }));
    assert.ok(successfulRecipients.length > 0 && successfulRecipients.length < members.length);
    notification = { status: "failed", messageId: "message-1", attempts: 1, deliveryId };
    database.lists.set("SELECT member_id AS memberId, message_id AS messageId", successfulRecipients);

    const retry = await worker.fetch(request("/discord/missing", { meetingId: "meeting-1" }, { cookie: await sessionCookie("operator") }), env);
    assert.equal(retry.status, 202);
    assert.equal(payloads.length, 3);
    assert.deepEqual(payloads[2].users, payloads[1].users);
    assert.equal(payloads[2].users.some((id) => payloads[0].users.includes(id)), false);
    assert.equal(new Set([...payloads[0].users, ...payloads[2].users]).size, members.length);
    assert.ok(database.calls.some((call) => call.sql.includes("status = 'delivered'") && call.values.includes(deliveryId)));
  } finally { globalThis.fetch = originalFetch; }
});

// N35: sent by hand while attendance is still open, the notice is a check-in reminder that leaves the closing notice alone.
test("a manual Discord notice during the meeting is a check-in reminder: no contest button, no notice record, and the close-time notice still posts", async () => {
  const database = new FakeDatabase();
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678" }, sessionSecret);
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, updatedAt: "2026-08-30T00:00:00Z", verifiedAt: "2026-08-30T00:01:00Z" });
  const startsAt = new Date(Date.now() - 30 * 60_000).toISOString(); const endsAt = new Date(Date.now() + 60 * 60_000).toISOString();
  database.rows.set("FROM meetings", { id: "meeting-1", title: "Studio", startsAt, endsAt, lateScanMinutes: 30 });
  database.lists.set("SELECT id, discord_user_id AS discordUserId FROM members", [{ id: "member-1", discordUserId: "323456789012345678" }]);
  seedPolicy(database, { members: [{ id: "member-1", memberId: "A-101", firstName: "Avery", lastName: "Stone", active: 1, attendanceRequiredFrom: "2026-01-01" }], meetings: [{ id: "meeting-1", title: "Studio", startsAt, endsAt, required: 1, attendanceWeight: 1, audienceMode: "all", isTest: 0 }] });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; const outbound: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = async (input, init) => { outbound.push({ url: String(input), init }); return new Response(JSON.stringify({ id: "message-1" }), { headers: { "content-type": "application/json" } }); };
  try {
    const result = await worker.fetch(request("/discord/missing", { meetingId: "meeting-1" }, { cookie: await sessionCookie("operator") }), env);
    assert.equal(result.status, 202);
    assert.deepEqual(await result.json(), { posted: true, reminder: true, linkedMissingCount: 1, messageId: "message-1" });
    const messages = outbound.filter((call) => call.url.endsWith("/messages"));
    assert.equal(messages.length, 1);
    const payload = JSON.parse(String(messages[0]!.init?.body));
    assert.equal(payload.content, "These members haven't checked in yet for **Studio**: <@323456789012345678>\nIf you're here, check in at the kiosk.");
    assert.deepEqual(payload.allowed_mentions, { parse: [], users: ["323456789012345678"] });
    assert.equal(payload.components, undefined);
    // No thread, and nothing that would make the scheduler skip the notice at the close.
    assert.equal(outbound.some((call) => call.url.includes("/threads")), false);
    const writes = [...database.calls, ...database.batches.flat()].filter((call) => /discord_attendance_(notifications|recipients)/.test(call.sql));
    assert.deepEqual(writes.map((call) => call.sql), []);
    assert.ok([...database.calls, ...database.batches.flat()].some((call) => call.sql.includes("audit_log") && call.values.includes("discord.check_in_reminder_sent")), "the reminder is audited");
  } finally { globalThis.fetch = originalFetch; }
});

test("Discord absence notices remain unavailable before the scheduled meeting start", async () => {
  const database = new FakeDatabase();
  database.rows.set("FROM meetings", { id: "meeting-1", title: "Studio", startsAt: new Date(Date.now() + 60_000).toISOString() });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await worker.fetch(request("/discord/missing", { meetingId: "meeting-1" }, { cookie: await sessionCookie("operator") }), env);
  assert.equal(result.status, 409);
  assert.deepEqual(await result.json(), { error: "Attendance has not started for this meeting" });
  assert.equal(database.calls.some((call) => call.sql.includes("discord_attendance_notifications")), false);
});

test("Discord channel manager settings are Admin-only and audited", async () => {
  const database = new FakeDatabase();
  database.rows.set("discord_channel_manager_enabled AS enabled", { enabled: 1, contestWindowHours: 36 });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const adminCookie = await sessionCookie("admin");
  const read = await worker.fetch(request("/admin/integrations/discord/channel-manager", undefined, { cookie: adminCookie }), env);
  assert.deepEqual(await read.json(), { enabled: true, contestWindowHours: 36, blockRecontestsAfterRejection: false });
  const saved = await worker.fetch(request("/admin/integrations/discord/channel-manager", { enabled: false, contestWindowHours: 48 }, { method: "PATCH", cookie: adminCookie }), env);
  assert.deepEqual(await saved.json(), { enabled: false, contestWindowHours: 48 });
  assert.ok(database.calls.some((call) => call.sql.includes("SET discord_channel_manager_enabled = ?") && call.values[0] === 0 && call.values[1] === 48));
  assert.ok(database.calls.some((call) => call.values.includes("discord.channel_manager_updated")));
  const blocked = await worker.fetch(request("/admin/integrations/discord/channel-manager", { enabled: true, contestWindowHours: 48, blockRecontestsAfterRejection: true }, { method: "PATCH", cookie: adminCookie }), env);
  assert.equal(blocked.status, 200); assert.equal((await blocked.json() as { blockRecontestsAfterRejection: boolean }).blockRecontestsAfterRejection, true);
  assert.ok(database.calls.some(call => call.sql.includes("SET discord_channel_manager_enabled") && call.values[2] === 1));
  assert.equal((await worker.fetch(request("/admin/integrations/discord/channel-manager", { enabled: true, contestWindowHours: 48, blockRecontestsAfterRejection: "yes" }, { method: "PATCH", cookie: adminCookie }), env)).status, 400);
  assert.equal((await worker.fetch(request("/admin/integrations/discord/channel-manager", undefined, { cookie: await sessionCookie("operator") }), env)).status, 403);
});

test("Google Calendar stays separate from sign-in and requests only Calendar access", async () => {
  const database = new FakeDatabase();
  database.rows.set("google_calendar_enabled AS enabled", { enabled: 1 });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const saved = await worker.fetch(request("/admin/integrations/google-calendar", { clientId: "calendar-client", clientSecret: "calendar-secret" }, { method: "PUT", cookie: await sessionCookie("admin") }), env);
  assert.equal(saved.status, 200);
  assert.equal((await saved.text()).includes("calendar-secret"), false);
  assert.ok(database.calls.some((call) => call.sql.includes("INSERT INTO google_calendar_authorizations")));
  assert.equal(database.calls.some((call) => call.sql.includes("encrypted_integrations") && call.values.includes("google")), false);

  const encrypted = await encryptIntegration({ clientId: "calendar-client", clientSecret: "calendar-secret" }, sessionSecret);
  database.rows.set("google_calendar_enabled AS enabled", { ...encrypted, enabled: 1 });
  const authorize = await worker.fetch(request("/admin/integrations/google-calendar/authorize", undefined, { cookie: await sessionCookie("admin") }), env);
  assert.equal(authorize.status, 302);
  const location = new URL(authorize.headers.get("location")!);
  assert.equal(location.origin, "https://accounts.google.com");
  assert.match(location.searchParams.get("scope") ?? "", /calendar\.calendarlist\.readonly/);
  assert.match(location.searchParams.get("scope") ?? "", /calendar\.events/);
  assert.doesNotMatch(location.searchParams.get("scope") ?? "", /openid|profile/);
  assert.equal(location.searchParams.get("access_type"), "offline");
  assert.equal(location.searchParams.get("redirect_uri"), "https://dashboard.example.test/api/admin/integrations/google-calendar/callback");
});

test("Google Calendar enablement is independently audited", async () => {
  const database = new FakeDatabase();
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const enabled = await worker.fetch(request("/admin/integrations/google-calendar", { enabled: true }, { method: "PATCH", cookie: await sessionCookie("admin") }), env);
  assert.equal(enabled.status, 200);
  assert.deepEqual(await enabled.json(), { provider: "google_calendar", enabled: true });
  // Enabling queues what Sync all would in the same batch, for changes made while Google Calendar was off.
  const batch = database.batches.find((item) => item.some((call) => call.sql.includes("google_calendar_enabled = ?") && call.values[0] === 1));
  assert.ok(batch); assert.ok(batch.some((call) => call.sql.startsWith("INSERT INTO google_calendar_operations") && call.sql.includes("'upsert'")));
  assert.ok(database.calls.some((call) => call.values.includes("google_calendar.enabled")));
});

test("meeting creation queues dashboard titles and notes for Google Calendar, and the scheduled job sends them", async () => {
  const database = new FakeDatabase();
  const encrypted = await encryptIntegration({ clientId: "calendar-client", clientSecret: "calendar-secret", refreshToken: "calendar-refresh", calendarId: "calendar@example.test", calendarLabel: "Operations" }, sessionSecret);
  database.rows.set("google_calendar_enabled AS enabled", { ...encrypted, enabled: 1, authorizedAt: "2026-09-05T00:00:00.000Z", verifiedAt: "2026-09-05T00:00:00.000Z" });
  database.rows.set("SELECT id, starts_at AS startsAt", (_sql, values) => ({ id: String(values[0]), startsAt: "2026-09-10T20:00:00.000Z", endsAt: "2026-09-10T22:00:00.000Z" }));
  database.rows.set("SELECT title, notes, required, attendance_weight AS attendanceWeight FROM meetings", { title: "Build planning", notes: "Bring supplies", required: 1, attendanceWeight: 1 });
  // The event id the queue gave the meeting's mapping (`ll` and 48 hex digits, generated in SQL), as delivery reads it back.
  const queuedEventId = `ll${"0123456789abcdef".repeat(3)}`; const queuedAt = "2026-09-09T12:00:00.000Z";
  const meetingBatch = () => database.batches.find((batch) => batch.some((call) => call.sql.startsWith("INSERT INTO meetings")));
  database.lists.set("FROM google_calendar_operations o", (() => [{ meetingId: String(meetingBatch()?.find((call) => call.sql.startsWith("INSERT INTO meetings"))?.values[0]), eventId: queuedEventId, action: "upsert", startsAt: "2026-09-10T20:00:00.000Z", endsAt: "2026-09-10T22:00:00.000Z", status: "pending", attempts: 0, updatedAt: queuedAt, syncedAt: null, generation: 1 }]) as unknown as unknown[]);
  const providerCalls: Array<{ url: string; body?: Record<string, unknown> }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input); providerCalls.push({ url, body: init?.body && url.startsWith("https://www.googleapis.com/calendar/") ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined });
    if (url === "https://oauth2.googleapis.com/token") return new Response(JSON.stringify({ access_token: "short-access-token" }), { status: 200, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ id: "created" }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
    const result = await worker.fetch(request("/meetings", { title: "Build planning", notes: "Bring supplies", startsAt: "2026-09-10T20:00:00.000Z", endsAt: "2026-09-10T22:00:00.000Z", required: true }, { cookie: await sessionCookie("operator") }), env);
    assert.equal(result.status, 201);
    // The route queues the meeting's Google event in the batch that creates the meeting, and sends nothing to Google.
    assert.deepEqual((await result.json() as { calendarSync: unknown }).calendarSync, { synced: 0, queued: 1, failed: 0 });
    assert.deepEqual(providerCalls, []);
    const created = meetingBatch(); const meetingId = String(created?.find((call) => call.sql.startsWith("INSERT INTO meetings"))?.values[0]);
    assert.ok(created?.some((call) => call.sql.startsWith("INSERT OR IGNORE INTO google_calendar_event_mappings") && call.sql.includes("'ll' || lower(hex(randomblob(24)))") && call.values.includes(JSON.stringify([meetingId]))));
    assert.ok(created?.some((call) => call.sql.startsWith("INSERT INTO google_calendar_operations") && call.sql.includes("'upsert'") && call.values.includes(JSON.stringify([meetingId]))));

    // The scheduled job sends the meeting's dashboard title and notes under the queued event id.
    await calendarDeliveryPass(env, "attendance.google-calendar");
    const calendarCall = providerCalls.find((call) => call.url.startsWith("https://www.googleapis.com/calendar/v3/calendars/"));
    assert.ok(calendarCall);
    assert.deepEqual(Object.keys(calendarCall.body ?? {}).sort(), ["description", "end", "id", "start", "summary"]);
    assert.equal(calendarCall.body?.summary, "Build planning");
    assert.equal(calendarCall.body?.description, "Audience: All\nAttendance: Required (weight 1)\n\nBring supplies");
    assert.match(String(calendarCall.body?.id), /^ll[0-9a-f]{48}$/);
    assert.equal(calendarCall.body?.id, queuedEventId);
    // Delivery settles only the operation it read: the update names the updated_at it saw.
    assert.ok(database.batches.flat().some((call) => call.sql.startsWith("UPDATE google_calendar_operations SET status = 'delivered'") && call.values.includes(queuedEventId) && call.values.at(-1) === queuedAt));
  } finally { globalThis.fetch = originalFetch; }
});

test("Discord anomaly reports require an Admin-selected separate text channel in the verified server", async () => {
  const database = new FakeDatabase();
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678" }, sessionSecret);
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, verifiedAt: "2026-08-30T00:01:00Z", enabled: 1 });
  database.rows.set("discord_anomaly_reports_enabled AS enabled", { enabled: 0, channelId: null, enabledAt: null });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const adminCookie = await sessionCookie("admin"); const originalFetch = globalThis.fetch; let channelGuildId = "123456789012345678";
  globalThis.fetch = async () => new Response(JSON.stringify({ id: "323456789012345678", guild_id: channelGuildId, type: 0 }), { headers: { "content-type": "application/json" } });
  try {
    const read = await worker.fetch(request("/admin/integrations/discord/anomaly-reports", undefined, { cookie: adminCookie }), env);
    assert.deepEqual(await read.json(), { enabled: false, channelId: "", options: defaultDiscordReportOptions });
    const saved = await worker.fetch(request("/admin/integrations/discord/anomaly-reports", { enabled: true, channelId: "323456789012345678" }, { method: "PATCH", cookie: adminCookie }), env);
    assert.deepEqual(await saved.json(), { enabled: true, channelId: "323456789012345678", options: defaultDiscordReportOptions });
    const update = database.calls.find((call) => call.sql.includes("SET discord_anomaly_reports_enabled = ?"));
    assert.equal(update?.values[0], 1); assert.equal(update?.values[1], "323456789012345678"); assert.ok(Date.parse(String(update?.values[2])) > 0);
    assert.ok(database.calls.some((call) => call.values.includes("discord.anomaly_reports_updated")));
    const sameChannel = await worker.fetch(request("/admin/integrations/discord/anomaly-reports", { enabled: true, channelId: "223456789012345678" }, { method: "PATCH", cookie: adminCookie }), env);
    assert.equal(sameChannel.status, 400);
    assert.match(String((await sameChannel.json() as { error: string }).error), /separate private channel/);
    channelGuildId = "999999999999999999";
    const wrongServer = await worker.fetch(request("/admin/integrations/discord/anomaly-reports", { enabled: true, channelId: "423456789012345678" }, { method: "PATCH", cookie: adminCookie }), env);
    assert.equal(wrongServer.status, 400);
    assert.match(String((await wrongServer.json() as { error: string }).error), /verified Discord server/);
    const disabled = await worker.fetch(request("/admin/integrations/discord", { enabled: false }, { method: "PATCH", cookie: adminCookie }), env);
    assert.equal(disabled.status, 200);
    assert.ok(database.batches.at(-1)?.some((call) => call.sql.includes("discord_anomaly_reports_enabled = 0")));
    assert.equal((await worker.fetch(request("/admin/integrations/discord/anomaly-reports", undefined, { cookie: await sessionCookie("operator") }), env)).status, 403);
  } finally { globalThis.fetch = originalFetch; }
});

test("enabled Discord channel manager creates status before guidance and pins only the tracked status", async () => {
  const database = new FakeDatabase();
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678", publicKey: "a".repeat(64) }, sessionSecret);
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, updatedAt: "2026-08-30T00:00:00Z", verifiedAt: "2026-08-30T00:01:00Z", enabled: 1 });
  database.rows.set("discord_channel_manager_enabled AS enabled", { enabled: 1 });
  database.rows.set("late_scan_minutes AS lateScanMinutes, discord_contest_window_hours", { lateScanMinutes: 30, contestWindowHours: 24, channelManagerEnabled: 1 });
  database.rows.set("FROM kiosks", { id: "kiosk-1", name: "Front desk", lastSeenAt: new Date().toISOString(), readerOnline: 1, releaseVersion: "0.19.0" });
  database.lists.set("FROM meetings m LEFT JOIN", []);
  database.lists.set("FROM discord_attendance_notifications WHERE", []);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; const outbound: Array<{ url: string; method: string; payload?: Record<string, unknown> }> = []; let created = 0;
  globalThis.fetch = async (input, init) => {
    const payload = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined; outbound.push({ url: String(input), method: String(init?.method), payload });
    if (init?.method === "POST") created += 1;
    return new Response(JSON.stringify({ id: `managed-${created}` }), { headers: { "content-type": "application/json" } });
  };
  try {
    await worker.scheduled({ cron: "*/5 * * * *" }, env);
    const posts = outbound.filter((call) => call.method === "POST");
    assert.equal(posts.length, 2);
    assert.match(String(posts[0].payload?.content), /Front desk/);
    assert.match(String(posts[1].payload?.content), /\/pair/);
    assert.deepEqual(posts.map((call) => call.payload?.allowed_mentions), [{ parse: [] }, { parse: [] }]);
    assert.equal(posts[0].payload?.components, undefined);
    assert.deepEqual(posts[1].payload?.components, [{ type: 1, components: [{ type: 2, style: 1, label: "View my attendance report", custom_id: "lancerlogin-attendance-report" }] }]);
    assert.equal(JSON.stringify(posts[1].payload).match(/lancerlogin-attendance-report/g)?.length, 1);
    assert.deepEqual(outbound.filter((call) => call.method === "PUT").map((call) => call.url), ["https://discord.com/api/v10/channels/223456789012345678/messages/pins/managed-1"]);
    assert.ok(everyCall(database).some((call) => call.values[0] === "kiosk-status" && call.values[1] === "managed-1"));
    assert.ok(everyCall(database).some((call) => call.values[0] === "channel-manager-howto" && call.values[1] === "managed-2"));
  } finally { globalThis.fetch = originalFetch; }
});

test("channel manager reuses its two tracked messages and stays inactive until Discord is verified", async () => {
  const kioskContent = "**Kiosk status** · 1 of 1 online\n• **Front desk** · online · reader online · release 0.19.0";
  const guidance = "**LancerLogin attendance help**\nUse `/pair` with your LancerLogin member ID to link your Discord account. Use **View my attendance report** below or `/attendance-report` to receive your private report. Ask general questions in the thread under each absence notice. Only a mentioned linked member can use **Contest absence** during the configured contest window. A contest requests private review; it does not change attendance until an Operator or Admin approves it.";
  const reportComponents = [{ type: 1, components: [{ type: 2, style: 1, label: "View my attendance report", custom_id: "lancerlogin-attendance-report" }] }];
  const verified = new FakeDatabase();
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678", publicKey: "a".repeat(64) }, sessionSecret);
  verified.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, updatedAt: "2026-08-30T00:00:00Z", verifiedAt: "2026-08-30T00:01:00Z", enabled: 1 });
  verified.rows.set("discord_channel_manager_enabled AS enabled", { enabled: 1 });
  verified.rows.set("late_scan_minutes AS lateScanMinutes, discord_contest_window_hours", { lateScanMinutes: 30, contestWindowHours: 24, channelManagerEnabled: 1 });
  verified.lists.set("FROM kiosks", [{ id: "kiosk-1", name: "Front desk", lastSeenAt: new Date().toISOString(), readerOnline: 1, releaseVersion: "0.19.0" }]);
  verified.rows.set("FROM integration_state", (_sql: string, values: unknown[]) => values[0] === "kiosk-status" ? { externalId: "status-1", contentHash: createHash("sha256").update(kioskContent).digest("base64url") } : { externalId: "howto-1", contentHash: createHash("sha256").update(JSON.stringify({ content: guidance, components: reportComponents })).digest("base64url") });
  verified.lists.set("FROM meetings m LEFT JOIN", []); verified.lists.set("FROM discord_attendance_notifications WHERE", []);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: verified } as unknown as Env;
  const originalFetch = globalThis.fetch; const methods: string[] = [];
  globalThis.fetch = async (_input, init) => { methods.push(String(init?.method)); return new Response(JSON.stringify({ id: "existing" }), { headers: { "content-type": "application/json" } }); };
  try {
    await worker.scheduled({ cron: "*/5 * * * *" }, env);
    assert.equal(methods.filter((method) => method === "POST" || method === "PATCH" || method === "DELETE").length, 0);
    assert.deepEqual(methods, ["GET", "GET", "PUT", "GET"]);
  } finally { globalThis.fetch = originalFetch; }

  for (const record of [{ ...encrypted, verifiedAt: null, enabled: 1 }, { ...encrypted, verifiedAt: "2026-08-30T00:01:00Z", enabled: 0 }]) {
    const unavailable = new FakeDatabase(); unavailable.rows.set("FROM encrypted_integrations", { id: "discord-1", updatedAt: "2026-08-30T00:00:00Z", ...record }); unavailable.rows.set("discord_channel_manager_enabled AS enabled", { enabled: 1 });
    let called = false; globalThis.fetch = async () => { called = true; return new Response(); };
    try { await worker.scheduled({ cron: "*/5 * * * *" }, { ...env, DB: unavailable } as unknown as Env); assert.equal(called, false); } finally { globalThis.fetch = originalFetch; }
  }
});

test("channel manager upgrades an existing attendance-help message with one report button and then reuses it", async () => {
  const database = new FakeDatabase();
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678", publicKey: "a".repeat(64) }, sessionSecret);
  const kioskContent = "**Kiosk status** · 1 of 1 online\n• **Front desk** · online · reader online · release 0.19.0";
  let guideHash = createHash("sha256").update("legacy attendance guide without controls").digest("base64url");
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, verifiedAt: "2026-08-30T00:01:00Z", enabled: 1 });
  database.rows.set("discord_channel_manager_enabled AS enabled", { enabled: 1 });
  database.rows.set("late_scan_minutes AS lateScanMinutes, discord_contest_window_hours", { lateScanMinutes: 30, contestWindowHours: 24, channelManagerEnabled: 1 });
  database.lists.set("FROM kiosks", [{ id: "kiosk-1", name: "Front desk", lastSeenAt: new Date().toISOString(), readerOnline: 1, releaseVersion: "0.19.0" }]);
  database.rows.set("FROM integration_state", (_sql: string, values: unknown[]) => values[0] === "kiosk-status" ? { externalId: "status-1", contentHash: createHash("sha256").update(kioskContent).digest("base64url") } : { externalId: "howto-1", contentHash: guideHash });
  database.lists.set("FROM meetings m LEFT JOIN", []); database.lists.set("FROM discord_attendance_notifications WHERE", []);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; const outbound: Array<{ method: string; payload?: Record<string, unknown> }> = [];
  globalThis.fetch = async (_input, init) => { outbound.push({ method: String(init?.method), payload: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined }); return new Response(JSON.stringify({ id: "howto-1" }), { headers: { "content-type": "application/json" } }); };
  try {
    await worker.scheduled({ cron: "*/5 * * * *" }, env);
    const update = outbound.find((call) => call.method === "PATCH");
    assert.deepEqual(update?.payload?.components, [{ type: 1, components: [{ type: 2, style: 1, label: "View my attendance report", custom_id: "lancerlogin-attendance-report" }] }]);
    assert.equal(JSON.stringify(update?.payload).match(/lancerlogin-attendance-report/g)?.length, 1);
    const stateWrite = database.calls.filter((call) => call.sql.includes("INSERT INTO integration_state") && call.values[0] === "channel-manager-howto").at(-1);
    assert.ok(stateWrite); guideHash = String(stateWrite.values[2]); outbound.length = 0;
    await worker.scheduled({ cron: "*/5 * * * *" }, env);
    assert.equal(outbound.some((call) => call.method === "POST" || call.method === "PATCH" || call.method === "DELETE"), false);
  } finally { globalThis.fetch = originalFetch; }
});

test("channel manager recreates deleted tracked messages with exactly one report button without touching unrelated content", async () => {
  const database = new FakeDatabase();
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678", publicKey: "a".repeat(64) }, sessionSecret);
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, updatedAt: "2026-08-30T00:00:00Z", verifiedAt: "2026-08-30T00:01:00Z", enabled: 1 });
  database.rows.set("discord_channel_manager_enabled AS enabled", { enabled: 1 });
  database.rows.set("late_scan_minutes AS lateScanMinutes, discord_contest_window_hours", { lateScanMinutes: 30, contestWindowHours: 24, channelManagerEnabled: 1 });
  database.rows.set("FROM integration_state", { externalId: "deleted-managed", contentHash: "stale" });
  database.lists.set("FROM meetings m LEFT JOIN", []);
  database.lists.set("FROM discord_attendance_notifications WHERE", []);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; const outbound: Array<{ url: string; method: string; payload?: Record<string, unknown> }> = []; let created = 0;
  globalThis.fetch = async (input, init) => {
    outbound.push({ url: String(input), method: String(init?.method), payload: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined });
    if (init?.method === "PATCH") return new Response(JSON.stringify({ code: 10_008, message: "Unknown Message" }), { status: 404, headers: { "content-type": "application/json" } });
    if (init?.method === "POST") created += 1;
    return new Response(JSON.stringify({ id: `replacement-${created}` }), { headers: { "content-type": "application/json" } });
  };
  try {
    await worker.scheduled({ cron: "*/5 * * * *" }, env);
    assert.equal(outbound.filter((call) => call.method === "PATCH" && call.url.endsWith("/messages/deleted-managed")).length, 2);
    assert.equal(outbound.filter((call) => call.method === "POST").length, 2);
    const recreatedGuide = outbound.filter((call) => call.method === "POST")[1].payload;
    assert.deepEqual(recreatedGuide?.components, [{ type: 1, components: [{ type: 2, style: 1, label: "View my attendance report", custom_id: "lancerlogin-attendance-report" }] }]);
    assert.equal(JSON.stringify(recreatedGuide).match(/lancerlogin-attendance-report/g)?.length, 1);
    assert.deepEqual(outbound.filter((call) => call.method === "PUT").map((call) => call.url), ["https://discord.com/api/v10/channels/223456789012345678/messages/pins/replacement-1"]);
    assert.equal(outbound.some((call) => call.method === "DELETE" || call.url.includes("unrelated")), false);
    assert.ok(everyCall(database).some((call) => call.values[0] === "kiosk-status" && call.values[1] === "replacement-1"));
    assert.ok(everyCall(database).some((call) => call.values[0] === "channel-manager-howto" && call.values[1] === "replacement-2"));
  } finally { globalThis.fetch = originalFetch; }
});

test("scheduled Discord absence delivery waits for the late-scan cutoff and retries failed delivery", async () => {
  async function run(endsAt: string, notificationStatus?: string) {
    const database = new FakeDatabase();
    const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678", publicKey: "a".repeat(64) }, sessionSecret);
    database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, updatedAt: "2026-08-30T00:00:00Z", verifiedAt: "2026-08-30T00:01:00Z", enabled: 1 });
    database.rows.set("discord_channel_manager_enabled AS enabled", { enabled: 0 });
    database.rows.set("late_scan_minutes AS lateScanMinutes, discord_contest_window_hours", { lateScanMinutes: 30, contestWindowHours: 24, channelManagerEnabled: 0 });
    database.rows.set("FROM discord_attendance_notifications WHERE installation_id", notificationStatus ? { status: notificationStatus, attempts: 1 } : undefined);
    database.lists.set("FROM meetings m LEFT JOIN", [{ id: "meeting-1", title: "Studio", endsAt, notificationStatus }]);
    database.lists.set("FROM members m WHERE", [{ id: "member-1", discordUserId: "323456789012345678" }]);
    database.lists.set("SELECT id, discord_user_id AS discordUserId FROM members", [{ id: "member-1", discordUserId: "323456789012345678" }]);
    seedPolicy(database, { members: [{ id: "member-1", memberId: "A-101", firstName: "Avery", lastName: "Stone", active: 1, attendanceRequiredFrom: "2026-01-01" }], meetings: [{ id: "meeting-1", title: "Studio", startsAt: new Date(Date.parse(endsAt) - 3_600_000).toISOString(), endsAt, required: 1, attendanceWeight: 1, audienceMode: "all", isTest: 0 }] });
    const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
    const originalFetch = globalThis.fetch; const payloads: Record<string, unknown>[] = []; let created = 0;
    globalThis.fetch = async (_input, init) => { if (init?.method === "POST") { created += 1; payloads.push(JSON.parse(String(init.body))); } return new Response(JSON.stringify({ id: `message-${created}` }), { headers: { "content-type": "application/json" } }); };
    try { await worker.scheduled({ cron: "*/5 * * * *" }, env); } finally { globalThis.fetch = originalFetch; }
    return { database, payloads };
  }
  const beforeCutoff = await run(new Date(Date.now() - 20 * 60_000).toISOString());
  assert.equal(beforeCutoff.payloads.some((payload) => String(payload.content).includes("Attendance has closed")), false);
  const afterCutoff = await run(new Date(Date.now() - 31 * 60_000).toISOString());
  assert.equal(afterCutoff.payloads.filter((payload) => String(payload.content).includes("Attendance has closed")).length, 1);
  const retry = await run(new Date(Date.now() - 20 * 60_000).toISOString(), "failed");
  assert.equal(retry.payloads.filter((payload) => String(payload.content).includes("Attendance has closed")).length, 1);
  assert.ok(retry.database.calls.some((call) => call.sql.includes("attempts = attempts + 1")));
});

test("a scheduled pass posts at most two absence notices and three anomaly reports, then continues with its backlog", async () => {
  const now = Date.now();
  const database = new FakeDatabase();
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678", publicKey: "a".repeat(64) }, sessionSecret);
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, updatedAt: "2026-08-30T00:00:00Z", verifiedAt: "2026-08-30T00:01:00Z", enabled: 1 });
  database.rows.set("discord_channel_manager_enabled AS enabled", { enabled: 0 });
  database.rows.set("late_scan_minutes AS lateScanMinutes, discord_contest_window_hours", { lateScanMinutes: 30, contestWindowHours: 24, channelManagerEnabled: 0 });
  database.rows.set("anomaly_late_threshold_minutes AS anomalyLateThresholdMinutes", { lateScanMinutes: 30, anomalyLateThresholdMinutes: 10, anomalyEarlyThresholdMinutes: 10, enabled: 1, channelId: "323456789012345678", enabledAt: new Date(now - 24 * 3_600_000).toISOString() });
  const meetings = Array.from({ length: 4 }, (_, index) => ({ id: `meeting-${index + 1}`, title: `Studio ${index + 1}`, startsAt: new Date(now - (4 + index) * 3_600_000).toISOString(), endsAt: new Date(now - (3 + index) * 3_600_000).toISOString() }));
  const posted = new Set<string>();
  database.lists.set("LEFT JOIN discord_attendance_notifications", () => meetings.map((meeting) => ({ ...meeting, notificationStatus: posted.has(`notice:${meeting.id}`) ? "delivered" : undefined })));
  database.lists.set("LEFT JOIN discord_anomaly_reports", () => meetings.filter((meeting) => !posted.has(`report:${meeting.id}`)));
  // Each member arrived 20 minutes late to whichever meeting is being reported.
  database.lists.set("SELECT m.external_id AS memberId", (_sql: string, values: unknown[]) => { const meeting = meetings.find((item) => values.includes(item.id))!; return [{ memberId: "A-101", firstName: "Avery", lastName: "Stone", checkedInAt: new Date(Date.parse(meeting.startsAt) + 20 * 60_000).toISOString(), checkedOutAt: meeting.endsAt }]; });
  database.lists.set("FROM members m WHERE", [{ id: "member-1", discordUserId: "423456789012345678" }]);
  database.lists.set("SELECT id, discord_user_id AS discordUserId FROM members", [{ id: "member-1", discordUserId: "423456789012345678" }]);
  database.lists.set("FROM discord_attendance_notifications WHERE", []);
  seedPolicy(database, { members: [{ id: "member-1", memberId: "A-101", firstName: "Avery", lastName: "Stone", active: 1, attendanceRequiredFrom: "2026-01-01" }], meetings: meetings.map((meeting) => ({ ...meeting, required: 1, attendanceWeight: 1, audienceMode: "all", isTest: 0 })) });
  database.runChangeHandler = (sql, values) => {
    if (sql.includes("UPDATE discord_attendance_notifications SET status = 'delivered'")) posted.add(`notice:${values.find((value) => String(value).startsWith("meeting-"))}`);
    if (sql.includes("UPDATE discord_anomaly_reports SET status = 'delivered'")) posted.add(`report:${values.find((value) => String(value).startsWith("meeting-"))}`);
    return 1;
  };
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; let created = 0; const notices: string[] = []; const reports: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input); const content = init?.body ? String((JSON.parse(String(init.body)) as { content?: string }).content ?? "") : "";
    if (init?.method === "POST" && url.endsWith("/channels/223456789012345678/messages") && content.includes("Attendance has closed")) notices.push(content);
    if (init?.method === "POST" && url.endsWith("/channels/323456789012345678/messages")) reports.push(content);
    created += 1; return Response.json({ id: `message-${created}` });
  };
  try {
    // Consecutive slots: each pass starts one job later, and each stays within its caps and the shared budget.
    const perPass: { notices: number; reports: number }[] = [];
    for (let slot = 0; slot < schedulerJobIds.length && (notices.length < 4 || reports.length < 4); slot += 1) {
      const before = { notices: notices.length, reports: reports.length };
      await worker.scheduled({ cron: "*/5 * * * *", scheduledTime: slot * 300_000 } as ScheduledController, env);
      perPass.push({ notices: notices.length - before.notices, reports: reports.length - before.reports });
    }
    assert.ok(perPass.every((pass) => pass.notices <= 2 && pass.reports <= 3), JSON.stringify(perPass));
    assert.equal(notices.length, 4); assert.equal(reports.length, 4);
    assert.ok(perPass.length > 1, "one pass never sends the whole backlog");
    assert.equal(new Set(reports.map((content) => content.match(/Studio \d/)?.[0])).size, 4, "later passes pick up the reports earlier ones left");
  } finally { globalThis.fetch = originalFetch; }
});

test("scheduled Discord anomaly delivery uses the private channel, separate values, and an enforced retry nonce", async () => {
  const now = Date.now();
  const database = new FakeDatabase();
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678", publicKey: "a".repeat(64) }, sessionSecret);
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, verifiedAt: "2026-08-30T00:01:00Z", enabled: 1 });
  database.rows.set("discord_channel_manager_enabled AS enabled", { enabled: 0 });
  database.rows.set("late_scan_minutes AS lateScanMinutes, discord_contest_window_hours", { lateScanMinutes: 30, contestWindowHours: 24, channelManagerEnabled: 0 });
  database.rows.set("anomaly_late_threshold_minutes AS anomalyLateThresholdMinutes", { lateScanMinutes: 30, anomalyLateThresholdMinutes: 10, anomalyEarlyThresholdMinutes: 10, enabled: 1, channelId: "323456789012345678", enabledAt: new Date(now - 90 * 60_000).toISOString() });
  database.lists.set("LEFT JOIN discord_anomaly_reports", [{ id: "meeting-1", title: "Studio @everyone", startsAt: new Date(now - 150 * 60_000).toISOString(), endsAt: new Date(now - 31 * 60_000).toISOString() }]);
  database.lists.set("LEFT JOIN discord_attendance_notifications", []);
  const anomalyRows = Array.from({ length: 40 }, (_, index) => ({ memberId: index ? `MEMBER-${index.toString().padStart(3, "0")}` : "A-101", firstName: index ? `Member${index}` : "Avery", lastName: index ? "With a deliberately long display name for Discord provider limits" : "Stone", checkedInAt: new Date(now - 137.5 * 60_000).toISOString(), checkedOutAt: new Date(now - 48.25 * 60_000).toISOString() }));
  database.lists.set("SELECT m.external_id AS memberId", anomalyRows);
  database.lists.set("FROM discord_attendance_notifications WHERE", []);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; const outbound: Array<{ url: string; method: string; payload?: Record<string, unknown> }> = []; let created = 0;
  globalThis.fetch = async (input, init) => { const payload = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined; outbound.push({ url: String(input), method: String(init?.method), payload }); if (init?.method === "POST") created += 1; return new Response(JSON.stringify({ id: `message-${created}` }), { headers: { "content-type": "application/json" } }); };
  try {
    await worker.scheduled({ cron: "*/5 * * * *" }, env);
    // A long report goes out in parts, each within Discord's limit and with its own nonce, at most five.
    const reports = outbound.filter((call) => call.method === "POST" && call.url.includes("/channels/323456789012345678/messages"));
    assert.ok(reports.length > 1 && reports.length <= 5, String(reports.length));
    assert.match(String(reports[0]!.payload?.content), /Avery Stone \(A-101\).*arrived 12\.5 min late.*left 17\.3 min early/);
    for (const part of reports) {
      assert.ok(String(part.payload?.content).length <= 2_000);
      assert.doesNotMatch(String(part.payload?.content), /@everyone/);
      assert.deepEqual(part.payload?.allowed_mentions, { parse: [] });
      assert.equal(part.payload?.enforce_nonce, true); assert.equal(String(part.payload?.nonce).length, 25);
    }
    assert.equal(new Set(reports.map((part) => part.payload?.nonce)).size, reports.length);
    // Delivered in this pass, or, when the pass's budget is spent between parts, left for a later pass to finish.
    assert.ok(database.calls.some((call) => call.values.includes("meeting-1") && (call.sql.includes("SET status = 'delivered'") || call.values.includes("The rest of the report is posted on a later pass"))));
  } finally { globalThis.fetch = originalFetch; }
});

test("Discord anomaly scheduling waits for enablement and records empty meetings without posting", async () => {
  async function run(enabledAt: string, verifiedAt: string | null, anomalies: unknown[], integrationEnabled = 1) {
    const database = new FakeDatabase();
    const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678" }, sessionSecret);
    database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, verifiedAt, enabled: integrationEnabled });
    database.rows.set("discord_channel_manager_enabled AS enabled", { enabled: 0 });
    database.rows.set("late_scan_minutes AS lateScanMinutes, discord_contest_window_hours", { lateScanMinutes: 30, contestWindowHours: 24, channelManagerEnabled: 0 });
    database.rows.set("anomaly_late_threshold_minutes AS anomalyLateThresholdMinutes", { lateScanMinutes: 30, anomalyLateThresholdMinutes: 10, anomalyEarlyThresholdMinutes: 10, enabled: 1, channelId: "323456789012345678", enabledAt });
    database.lists.set("LEFT JOIN discord_anomaly_reports", [{ id: "meeting-1", title: "Studio", startsAt: new Date(Date.now() - 120 * 60_000).toISOString(), endsAt: new Date(Date.now() - 31 * 60_000).toISOString() }]);
    database.lists.set("LEFT JOIN discord_attendance_notifications", []); database.lists.set("SELECT m.external_id AS memberId", anomalies); database.lists.set("FROM discord_attendance_notifications WHERE", []);
    const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
    const originalFetch = globalThis.fetch; const urls: string[] = [];
    globalThis.fetch = async (input, init) => { if (init?.method === "POST") urls.push(String(input)); return new Response(JSON.stringify({ id: "message" }), { headers: { "content-type": "application/json" } }); };
    try { await worker.scheduled({ cron: "*/5 * * * *" }, env); } finally { globalThis.fetch = originalFetch; }
    return { database, urls };
  }
  const beforeEnablement = await run(new Date().toISOString(), "2026-08-30T00:01:00Z", [{ memberId: "A-101", firstName: "Avery", lastName: "Stone", checkedInAt: new Date().toISOString() }]);
  assert.equal(beforeEnablement.urls.some((url) => url.includes("323456789012345678")), false);
  const empty = await run(new Date(Date.now() - 90 * 60_000).toISOString(), "2026-08-30T00:01:00Z", []);
  assert.equal(empty.urls.some((url) => url.includes("323456789012345678")), false);
  assert.ok(empty.database.calls.some((call) => call.sql.includes("SET status = 'no_anomalies'") && call.values.includes("meeting-1")));
  const unverified = await run(new Date(Date.now() - 90 * 60_000).toISOString(), null, []);
  assert.equal(unverified.database.calls.some((call) => call.sql.includes("discord_anomaly_reports_enabled AS enabled")), false);
  assert.equal(unverified.urls.some((url) => url.includes("323456789012345678")), false);
  const disabled = await run(new Date(Date.now() - 90 * 60_000).toISOString(), "2026-08-30T00:01:00Z", [], 0);
  assert.equal(disabled.database.calls.some((call) => call.sql.includes("discord_anomaly_reports_enabled AS enabled")), false);
  assert.equal(disabled.urls.some((url) => url.includes("323456789012345678")), false);
});

test("channel manager deletes only an expired tracked absence message and records completion", async () => {
  const database = new FakeDatabase();
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678", publicKey: "a".repeat(64) }, sessionSecret);
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, updatedAt: "2026-08-30T00:00:00Z", verifiedAt: "2026-08-30T00:01:00Z", enabled: 1 });
  database.rows.set("discord_channel_manager_enabled AS enabled", { enabled: 1 });
  database.rows.set("late_scan_minutes AS lateScanMinutes, discord_contest_window_hours", { lateScanMinutes: 30, contestWindowHours: 24 });
  database.lists.set("FROM meetings m LEFT JOIN", []);
  database.lists.set("FROM discord_attendance_notifications WHERE", [{ meetingId: "meeting-1", messageId: "absence-1", channelId: "223456789012345678", processedAt: new Date(Date.now() - 25 * 3_600_000).toISOString(), expiresAt: new Date(Date.now() - 3_600_000).toISOString(), deliveryId: "delivery-1" }]);
  database.lists.set("SELECT DISTINCT message_id AS messageId FROM discord_attendance_recipients", [{ messageId: "absence-1" }, { messageId: "absence-2" }]);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; const deletes: string[] = []; let created = 0;
  globalThis.fetch = async (input, init) => { if (init?.method === "DELETE") deletes.push(String(input)); if (init?.method === "POST") created += 1; return new Response(init?.method === "DELETE" ? null : JSON.stringify({ id: `managed-${created}` }), { status: init?.method === "DELETE" ? 204 : 200, headers: init?.method === "DELETE" ? undefined : { "content-type": "application/json" } }); };
  try {
    await worker.scheduled({ cron: "*/5 * * * *" }, env);
    assert.deepEqual(deletes, ["https://discord.com/api/v10/channels/223456789012345678/messages/absence-1", "https://discord.com/api/v10/channels/223456789012345678/messages/absence-2", "https://discord.com/api/v10/channels/absence-1"]);
    // The notice is marked deleted in one batch with the cleanup for a meeting whose data was deleted.
    assert.ok(everyCall(database).some((call) => call.sql.includes("SET deleted_at = ?") && call.values.includes("meeting-1") && call.values.includes("absence-1")));
    assert.equal(deletes.some((url) => url.includes("unrelated")), false);
  } finally { globalThis.fetch = originalFetch; }
});

test("expired tracked notices are removed without the optional channel manager", async () => {
  const database = new FakeDatabase();
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678" }, sessionSecret);
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, verifiedAt: "2026-08-30T00:01:00Z", enabled: 1 });
  database.rows.set("discord_channel_manager_enabled AS enabled", { enabled: 0 });
  database.rows.set("late_scan_minutes AS lateScanMinutes, discord_contest_window_hours", { lateScanMinutes: 30, contestWindowHours: 24 });
  database.lists.set("FROM meetings m LEFT JOIN", []);
  database.lists.set("FROM discord_attendance_notifications WHERE", [{ meetingId: "meeting-1", messageId: "absence-1", channelId: "223456789012345678", expiresAt: new Date(Date.now() - 60_000).toISOString() }]);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; const deletes: string[] = [];
  globalThis.fetch = async (input, init) => { if (init?.method === "DELETE") deletes.push(String(input)); return new Response(init?.method === "DELETE" ? null : JSON.stringify({ id: "managed-1" }), { status: init?.method === "DELETE" ? 204 : 200, headers: init?.method === "DELETE" ? undefined : { "content-type": "application/json" } }); };
  try {
    await worker.scheduled({ cron: "*/5 * * * *" }, env);
    assert.deepEqual(deletes, ["https://discord.com/api/v10/channels/223456789012345678/messages/absence-1", "https://discord.com/api/v10/channels/absence-1"]);
  } finally { globalThis.fetch = originalFetch; }
});

// Expires one tracked notice on a scheduled pass. The thread deletion answers with the given status and Discord error code.
async function expiredNoticeThreadFixture(threadStatus: number, threadCode?: number) {
  const database = new FakeDatabase();
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678" }, sessionSecret);
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, verifiedAt: "2026-08-30T00:01:00Z", enabled: 1 });
  database.rows.set("discord_channel_manager_enabled AS enabled", { enabled: 0 });
  database.rows.set("late_scan_minutes AS lateScanMinutes, discord_contest_window_hours", { lateScanMinutes: 30, contestWindowHours: 24 });
  database.lists.set("FROM meetings m LEFT JOIN", []);
  database.lists.set("FROM discord_attendance_notifications WHERE", [{ meetingId: "meeting-1", messageId: "absence-1", channelId: "223456789012345678", expiresAt: new Date(Date.now() - 60_000).toISOString() }]);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; const deletes: string[] = [];
  globalThis.fetch = async (input, init) => {
    if (init?.method !== "DELETE") return new Response(JSON.stringify({ id: "managed-1" }), { status: 200, headers: { "content-type": "application/json" } });
    deletes.push(String(input));
    if (!String(input).endsWith("/channels/absence-1")) return new Response(null, { status: 204 });
    return new Response(threadStatus === 204 ? null : JSON.stringify({ message: "Discord error", code: threadCode }), { status: threadStatus, headers: threadStatus === 204 ? undefined : { "content-type": "application/json" } });
  };
  try { await worker.scheduled({ cron: "*/5 * * * *" }, env); } finally { globalThis.fetch = originalFetch; }
  return { database, deletes };
}

test("expired notice cleanup treats an already deleted question thread as removed", async () => {
  const { database, deletes } = await expiredNoticeThreadFixture(404, 10_003);
  assert.ok(deletes.includes("https://discord.com/api/v10/channels/absence-1"));
  assert.ok(everyCall(database).some((call) => call.sql.includes("SET deleted_at = ?") && call.values.includes("absence-1")));
});

test("a refused question thread deletion keeps the expired notice for the next cleanup pass", async () => {
  const { database } = await expiredNoticeThreadFixture(403, 50_013);
  assert.equal(database.calls.some((call) => call.sql.includes("SET deleted_at = ?")), false);
  assert.ok(database.calls.some((call) => call.sql.includes("SET last_error = ?") && call.values.includes("meeting-1")));
});

test("scheduled attendance thread retry recovers an already created thread", async () => {
  const database = new FakeDatabase();
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678" }, sessionSecret);
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, verifiedAt: "2026-08-30T00:01:00Z", enabled: 1 });
  database.rows.set("discord_channel_manager_enabled AS enabled", { enabled: 0 });
  database.rows.set("late_scan_minutes AS lateScanMinutes, discord_contest_window_hours", { lateScanMinutes: 30, contestWindowHours: 24 });
  database.lists.set("FROM meetings m LEFT JOIN", []);
  database.lists.set("FROM discord_attendance_notifications n JOIN", [{ meetingId: "meeting-1", messageId: "absence-1", channelId: "223456789012345678", title: "Studio" }]);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; const calls: string[] = [];
  globalThis.fetch = async (input, init) => {
    calls.push(`${init?.method} ${String(input)}`);
    return new Response(JSON.stringify(init?.method === "POST" && String(input).endsWith("/threads") ? { code: 160004, message: "A thread has already been created" } : { id: "absence-1", parent_id: "223456789012345678" }), { status: init?.method === "POST" && String(input).endsWith("/threads") ? 400 : 200, headers: { "content-type": "application/json" } });
  };
  try {
    await worker.scheduled({ cron: "*/5 * * * *" }, env);
    assert.ok(calls.some((call) => call.includes("POST https://discord.com/api/v10/channels/223456789012345678/messages/absence-1/threads")));
    assert.ok(calls.some((call) => call.includes("GET https://discord.com/api/v10/channels/absence-1")));
    assert.ok(database.calls.some((call) => call.sql.includes("SET thread_created_at = ?")));
  } finally { globalThis.fetch = originalFetch; }
});

test("Discord calendar delivery explains missing scheduled-event permission without exposing credentials", async (context) => {
  calendarClock(context);
  const database = new FakeDatabase(); await configureDiscordCalendar(database);
  database.rows.set("FROM meetings WHERE", { id: "meeting-1", title: "Studio", startsAt: "2026-10-01T20:00:00Z", endsAt: "2026-10-01T21:00:00Z", notes: null });
  database.rows.set("SELECT event_id AS eventId, active FROM discord_calendar_event_mappings", { eventId: null, active: 1 });
  database.lists.set("FROM discord_calendar_operations o", [{ meetingId: "meeting-1", generation: 1, action: "upsert", eventId: null, status: "pending", attempts: 0, revision: 1, actorUserId: "operator-1" }]);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; let calendarCalls = 0;
  globalThis.fetch = async (input) => {
    if (!isDiscordCalendarRequest(String(input))) return Response.json({ id: "message-1" });
    calendarCalls += 1; return new Response(JSON.stringify({ message: "Missing Permissions" }), { status: 403, headers: { "content-type": "application/json" } });
  };
  try {
    const queued = await queueDiscordCalendarSync(env, database, () => calendarCalls);
    assert.doesNotMatch(JSON.stringify(queued), /discord-secret/);
    await calendarDeliveryPass(env, "attendance.discord-calendar");
    assert.equal(calendarCalls, 1);
    // Delivery records the explanation as the operation's last error, with no automatic retry for a missing permission.
    const failures = discordCalendarFailures(database);
    assert.equal(failures.length, 1);
    assert.equal(failures[0]!.meetingId, "meeting-1");
    assert.match(String(failures[0]!.lastError), /Create Events permission/);
    assert.equal(failures[0]!.retryAt, "2026-09-30T12:15:00.000Z", "the refused operation waits out the 15-minute hold; it is not failed for good");
    assert.doesNotMatch(JSON.stringify([...database.calls, ...database.batches.flat()].map((call) => call.values)), /discord-secret/);
  } finally { globalThis.fetch = originalFetch; }
});

test("individual Discord calendar sync stops after the scheduled meeting end", async () => {
  const database = new FakeDatabase();
  database.rows.set("FROM meetings WHERE", { id: "meeting-1", title: "Studio", startsAt: "2020-01-01T20:00:00Z", endsAt: "2020-01-01T21:00:00Z", notes: null });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; let called = false;
  globalThis.fetch = async () => { called = true; return new Response(); };
  try {
    const result = await worker.fetch(request("/discord/calendar", { meetingId: "meeting-1" }, { cookie: await sessionCookie("operator") }), env);
    assert.equal(result.status, 409);
    assert.deepEqual(await result.json(), { error: "Discord calendar sync is unavailable after the scheduled meeting end" });
    assert.equal(called, false);
    assert.equal(database.calls.some((call) => call.sql.includes("discord.calendar_synced")), false);
  } finally { globalThis.fetch = originalFetch; }
});

test("bulk Discord calendar sync queues every meeting, and delivery stops after a permission failure instead of repeating denied requests", async (context) => {
  calendarClock(context);
  const database = new FakeDatabase(); await configureDiscordCalendar(database);
  // Before the meeting row: the count's subquery also reads FROM meetings WHERE.
  database.rows.set("SELECT COUNT(*) AS selected", { selected: 2, deferred: 0 });
  database.rows.set("FROM meetings WHERE", { id: "meeting-1", title: "Studio", startsAt: "2026-10-01T20:00:00Z", endsAt: "2026-10-01T21:00:00Z", notes: null });
  database.rows.set("SELECT event_id AS eventId, active FROM discord_calendar_event_mappings", { eventId: null, active: 1 });
  database.runChangeHandler = (sql) => sql.includes("FROM meetings pm JOIN discord_calendar_event_mappings pd") || sql.includes("action = 'delete' AND status = 'failed'") ? 0 : sql.startsWith("INSERT INTO discord_calendar_operations") && sql.includes("'upsert'") ? 2 : sql.startsWith("INSERT INTO discord_calendar_operations") ? 0 : 1;
  database.lists.set("FROM discord_calendar_operations o", [
    { meetingId: "meeting-1", generation: 1, action: "upsert", eventId: null, status: "pending", attempts: 0, revision: 1, actorUserId: "operator-1" },
    { meetingId: "meeting-2", generation: 1, action: "upsert", eventId: null, status: "pending", attempts: 0, revision: 1, actorUserId: "operator-1" },
  ]);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; let calls = 0;
  globalThis.fetch = async (input) => {
    if (!isDiscordCalendarRequest(String(input))) return Response.json({ id: "message-1" });
    calls += 1; return new Response(JSON.stringify({ message: "Missing Permissions" }), { status: 403, headers: { "content-type": "application/json" } });
  };
  try {
    const result = await worker.fetch(request("/discord/calendar", { all: true }, { cookie: await sessionCookie("operator") }), env);
    assert.equal(result.status, 200);
    const { rule, ...queued } = await result.json() as Record<string, unknown>;
    assert.deepEqual(queued, { synced: 0, queued: 2, skipped: 0, failed: 0, outcomes: [], selected: 2, deferred: 0, deletesQueued: 0, remaining: 0, waiting: 0, perPass: 3, scheduler: "cron" });
    assert.match(String(rule), /current and upcoming/);
    assert.equal(calls, 0, "the route sends nothing to Discord");

    await calendarDeliveryPass(env, "attendance.discord-calendar");
    assert.equal(calls, 1);
    assert.deepEqual(discordCalendarFailures(database), [{ meetingId: "meeting-1", retryAt: "2026-09-30T12:15:00.000Z", lastError: "Discord denied this request because the bot is missing a required permission. Confirm it is in the selected server and has the Create Events permission, which Discord requires to create scheduled events, before syncing the calendar." }]);
    // The second meeting is never claimed: it stays queued for a later pass.
    assert.deepEqual(discordCalendarClaims(database).map((call) => call.values[3]), ["meeting-1"]);
  } finally { globalThis.fetch = originalFetch; }
});

test("Discord calendar delivery retries a rate limit only after Discord's retry delay", async (context) => {
  calendarClock(context);
  const database = new FakeDatabase(); await configureDiscordCalendar(database);
  database.rows.set("FROM meetings WHERE", { id: "meeting-1", title: "Studio", startsAt: "2026-10-01T20:00:00Z", endsAt: "2026-10-01T21:00:00Z", notes: null });
  database.rows.set("SELECT event_id AS eventId, active FROM discord_calendar_event_mappings", { eventId: null, active: 1 });
  database.lists.set("FROM discord_calendar_operations o", [{ meetingId: "meeting-1", generation: 1, action: "upsert", eventId: null, status: "pending", attempts: 0, revision: 1, actorUserId: "operator-1" }]);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; const originalSetTimeout = globalThis.setTimeout; let calls = 0; const waits: unknown[] = [];
  globalThis.fetch = async (input) => {
    if (!isDiscordCalendarRequest(String(input))) return Response.json({ id: "message-1" });
    calls += 1;
    return calls === 1
      ? new Response(JSON.stringify({ retry_after: 1.25 }), { status: 429, headers: { "content-type": "application/json", "retry-after": "10" } })
      : new Response(JSON.stringify({ id: "event-1" }), { headers: { "content-type": "application/json" } });
  };
  try {
    await queueDiscordCalendarSync(env, database, () => calls);
    globalThis.setTimeout = ((callback: () => void, milliseconds?: number) => { waits.push(milliseconds); callback(); return 0; }) as typeof setTimeout;
    try { await calendarDeliveryPass(env, "attendance.discord-calendar"); } finally { globalThis.setTimeout = originalSetTimeout; }
    assert.equal(calls, 2);
    assert.ok(waits.includes(1_250), `waited ${JSON.stringify(waits)}`);
    assert.equal(waits.includes(10_000), false, "the body's precise retry_after wins over the rounded header");
    // The retried create was delivered: the mapping takes the event and nothing is recorded as failed.
    assert.ok(database.batches.flat().some((call) => call.sql.startsWith("UPDATE discord_calendar_event_mappings SET event_id = ?") && call.values[0] === "event-1"));
    assert.deepEqual(discordCalendarFailures(database), []);
  } finally { globalThis.fetch = originalFetch; globalThis.setTimeout = originalSetTimeout; }
});

test("a long Discord calendar rate limit is recorded as calendar sync, not role sync, and is retried later rather than in place", async (context) => {
  calendarClock(context);
  const database = new FakeDatabase(); await configureDiscordCalendar(database);
  database.rows.set("FROM meetings WHERE", { id: "meeting-1", title: "Studio", startsAt: "2026-10-01T20:00:00Z", endsAt: "2026-10-01T21:00:00Z", notes: null });
  database.rows.set("SELECT event_id AS eventId, active FROM discord_calendar_event_mappings", { eventId: null, active: 1 });
  database.lists.set("FROM discord_calendar_operations o", [{ meetingId: "meeting-1", generation: 1, action: "upsert", eventId: null, status: "pending", attempts: 0, revision: 1, actorUserId: "operator-1" }]);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; let calls = 0;
  globalThis.fetch = async (input) => {
    if (!isDiscordCalendarRequest(String(input))) return Response.json({ id: "message-1" });
    calls += 1; return new Response(JSON.stringify({ retry_after: 9.2 }), { status: 429, headers: { "content-type": "application/json" } });
  };
  try {
    await queueDiscordCalendarSync(env, database, () => calls);
    await calendarDeliveryPass(env, "attendance.discord-calendar");
    assert.equal(calls, 1);
    const reason = "Discord is rate limiting calendar sync. Try again in a few seconds.";
    const failures = discordCalendarFailures(database);
    assert.deepEqual(failures.map(({ meetingId, lastError }) => ({ meetingId, lastError })), [{ meetingId: "meeting-1", lastError: reason }]);
    // The operation falls due again no sooner than Discord asked.
    assert.ok(Date.parse(String(failures[0]!.retryAt)) >= Date.now() + 9_200, `retry at ${String(failures[0]!.retryAt)}`);
  } finally { globalThis.fetch = originalFetch; }
});

test("Discord calendar recovery reconciles an ambiguously created event without another POST", async (context) => {
  calendarClock(context);
  const database = new FakeDatabase(); await configureDiscordCalendar(database);
  database.rows.set("FROM meetings WHERE", { id: "meeting-1", title: "Studio", startsAt: "2026-10-01T20:00:00Z", endsAt: "2026-10-01T21:00:00Z", notes: null });
  database.rows.set("SELECT event_id AS eventId, active FROM discord_calendar_event_mappings", { eventId: null, active: 1 });
  database.lists.set("FROM discord_calendar_operations o", [{ meetingId: "meeting-1", generation: 1, action: "upsert", eventId: null, status: "processing", attempts: 0, revision: 2, actorUserId: "operator-1" }]);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; let posts = 0; let patches = 0; let correlationLocation = "";
  globalThis.fetch = async (input, init) => {
    if (!isDiscordCalendarRequest(String(input))) return Response.json({ id: "message-1" });
    if (init?.method === "GET") return new Response(JSON.stringify([{ id: "ambiguous-event-1", entity_metadata: { location: correlationLocation } }]), { headers: { "content-type": "application/json" } });
    const body = JSON.parse(String(init?.body)) as { entity_metadata?: { location?: string } };
    correlationLocation ||= body.entity_metadata?.location ?? "";
    if (init?.method === "POST") posts += 1;
    if (init?.method === "PATCH") patches += 1;
    return new Response(JSON.stringify({ id: "ambiguous-event-1" }), { headers: { "content-type": "application/json" } });
  };
  try {
    // This models a prior successful provider create whose response or D1 persistence was lost: the operation was left
    // in delivery, and the scheduled job picks it up again once its lease has expired.
    correlationLocation = `LancerLogin · ${(await createHash("sha256").update("discord-calendar:primary:meeting-1:1").digest("base64url")).slice(0, 24)}`;
    await calendarDeliveryPass(env, "attendance.discord-calendar");
    assert.equal(posts, 0);
    assert.equal(patches, 1);
    assert.ok(database.batches.some((batch) => batch.some((call) => call.sql.includes("SET event_id = ?") && call.values.includes("ambiguous-event-1"))));
  } finally { globalThis.fetch = originalFetch; }
});

test("concurrent Discord calendar delivery passes claim one create operation", async (context) => {
  calendarClock(context);
  const database = new FakeDatabase(); await configureDiscordCalendar(database);
  database.rows.set("FROM meetings WHERE", { id: "meeting-1", title: "Studio", startsAt: "2026-10-01T20:00:00Z", endsAt: "2026-10-01T21:00:00Z", notes: null });
  database.rows.set("SELECT event_id AS eventId, active FROM discord_calendar_event_mappings", { eventId: null, active: 1 });
  database.lists.set("FROM discord_calendar_operations o", [{ meetingId: "meeting-1", generation: 1, action: "upsert", eventId: null, status: "pending", attempts: 0, revision: 1, actorUserId: "operator-1" }]);
  let claimed = false;
  database.runChangeHandler = (sql) => {
    if (sql.includes("FROM meetings pm JOIN discord_calendar_event_mappings pd") || sql.includes("action = 'delete' AND status = 'failed'")) return 0;
    if (!sql.startsWith("UPDATE discord_calendar_operations SET status = 'processing'")) return 1;
    if (claimed) return 0;
    claimed = true;
    return 1;
  };
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; let posts = 0; let calendarCalls = 0;
  globalThis.fetch = async (input, init) => {
    if (!isDiscordCalendarRequest(String(input))) return Response.json({ id: "message-1" });
    calendarCalls += 1; if (init?.method === "POST") posts += 1;
    return new Response(JSON.stringify({ id: "event-1" }), { headers: { "content-type": "application/json" } });
  };
  try {
    // Two Sync requests only queue the one operation; neither creates the event itself.
    await Promise.all([queueDiscordCalendarSync(env, database, () => calendarCalls), queueDiscordCalendarSync(env, database, () => calendarCalls)]);
    assert.equal(calendarCalls, 0);
    // Two delivery passes running at once both read the due operation; only the one whose claim lands creates the event.
    await Promise.all([calendarDeliveryPass(env, "attendance.discord-calendar"), calendarDeliveryPass(env, "attendance.discord-calendar")]);
    assert.equal(posts, 1);
    assert.equal(discordCalendarClaims(database).length, 2);
  } finally { globalThis.fetch = originalFetch; }
});

test("meeting deletion and restore retain tracked Discord delete work and create a new generation", async (context) => {
  calendarClock(context);
  const deleted = new FakeDatabase();
  deleted.rows.set("FROM meetings WHERE", { id: "meeting-1", seriesId: null, startsAt: "2026-10-01T20:00:00Z" });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: deleted } as unknown as Env;
  const deletion = await worker.fetch(request("/meetings/meeting-1", { scope: "occurrence" }, { method: "DELETE", cookie: await sessionCookie("operator") }), env);
  assert.equal(deletion.status, 200);
  assert.deepEqual((await deletion.json() as { calendarDelivery: { discord: unknown } }).calendarDelivery.discord, { synced: 0, queued: 1, skipped: 0, failed: 0, outcomes: [] });
  // The delete takes the tracked event id from the meeting's mapping, which the batch keeps: it only marks the mapping
  // inactive, and the event's tracking is dropped only once delivery has deleted the event.
  const deleteBatch = deleted.batches.find((batch) => batch[0]?.sql.startsWith("UPDATE meetings SET deleted_at"));
  assert.ok(deleteBatch?.some((call) => call.sql.startsWith("INSERT INTO discord_calendar_operations") && call.sql.includes("'delete', d.event_id") && call.sql.includes("d.event_id IS NOT NULL") && call.values.includes('["meeting-1"]')));
  assert.ok(deleteBatch?.some((call) => call.sql.startsWith("UPDATE discord_calendar_event_mappings SET active = 0")));
  const deletionWrites = [...deleted.calls, ...deleted.batches.flat()];
  assert.equal(deletionWrites.some((call) => call.sql.includes("DELETE FROM integration_state")), false);
  assert.equal(deletionWrites.some((call) => call.sql.includes("discord_calendar_event_mappings SET event_id = NULL")), false);

  const restored = new FakeDatabase();
  const restoredEnv = { ...env, DB: restored } as unknown as Env;
  const restoration = await worker.fetch(request("/meetings/meeting-1/restore", { scope: "occurrence", deletion: { meetingIds: ["meeting-1"], deletedAt: "2026-10-01T12:00:00.000Z" } }, { method: "POST", cookie: await sessionCookie("operator") }), restoredEnv);
  assert.equal(restoration.status, 200);
  assert.equal((await restoration.json() as { calendarDelivery: { discord: { queued: number } } }).calendarDelivery.discord.queued, 1);
  // In the restore's batch: the tracked event of the inactive mapping keeps its delete on the old generation, then the
  // mapping moves to a new generation with no event, then the upsert for that generation is queued.
  const restoreBatch = restored.batches.find((batch) => batch.some((call) => call.sql.includes("SET deleted_at = NULL")));
  assert.ok(restoreBatch);
  const position = (matches: (sql: string) => boolean) => restoreBatch.findIndex((call) => matches(call.sql));
  const keptDelete = position((sql) => sql.startsWith("INSERT INTO discord_calendar_operations") && sql.includes("'delete', event_id") && sql.includes("active = 0 AND event_id IS NOT NULL"));
  const newGeneration = position((sql) => sql.startsWith("UPDATE discord_calendar_event_mappings SET event_id = NULL, generation = generation + 1, active = 1"));
  const upsert = position((sql) => sql.startsWith("INSERT INTO discord_calendar_operations") && sql.includes("'upsert'"));
  assert.ok(keptDelete > 0 && keptDelete < newGeneration && newGeneration < upsert, JSON.stringify({ keptDelete, newGeneration, upsert }));

  // The scheduled job then deletes the tracked event and creates the new generation's event.
  await configureDiscordCalendar(restored);
  restored.rows.set("FROM meetings WHERE", { id: "meeting-1", title: "Studio", startsAt: "2026-10-01T20:00:00Z", endsAt: "2026-10-01T21:00:00Z", notes: null });
  restored.rows.set("SELECT event_id AS eventId, active FROM discord_calendar_event_mappings", { eventId: null, active: 1 });
  restored.lists.set("FROM discord_calendar_operations o", [
    { meetingId: "meeting-1", generation: 1, action: "delete", eventId: "tracked-event-1", status: "pending", attempts: 0, revision: 1, actorUserId: "operator-1" },
    { meetingId: "meeting-1", generation: 2, action: "upsert", eventId: null, status: "pending", attempts: 0, revision: 1, actorUserId: "operator-1" },
  ]);
  const originalFetch = globalThis.fetch; const calendar: Array<{ request: string; body?: { entity_metadata?: { location?: string } } }> = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input); if (!isDiscordCalendarRequest(url)) return Response.json({ id: "message-1" });
    calendar.push({ request: `${init?.method} ${url.replace("https://discord.com/api/v10/guilds/123456789012345678", "")}`, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return init?.method === "DELETE" ? new Response(null, { status: 204 }) : Response.json({ id: "new-event-1" });
  };
  try { await calendarDeliveryPass(restoredEnv, "attendance.discord-calendar"); } finally { globalThis.fetch = originalFetch; }
  assert.deepEqual(calendar.map((call) => call.request), ["DELETE /scheduled-events/tracked-event-1", "POST /scheduled-events"]);
  assert.equal(calendar[1]!.body?.entity_metadata?.location, `LancerLogin · ${createHash("sha256").update("discord-calendar:primary:meeting-1:2").digest("base64url").slice(0, 24)}`);
  const settled = restored.batches.flat();
  assert.ok(settled.some((call) => call.sql.startsWith("UPDATE discord_calendar_event_mappings SET event_id = NULL") && call.values[3] === 1), "the old generation drops its event once Discord deleted it");
  assert.ok(settled.some((call) => call.sql.startsWith("UPDATE discord_calendar_event_mappings SET event_id = ?") && call.values[0] === "new-event-1" && call.values[4] === 2), "the new generation takes the new event");
});

test("one meeting calendar action queues for configured providers separately, and delivery preserves Discord fields", async (context) => {
  calendarClock(context);
  const database = new FakeDatabase(); await configureDiscordCalendar(database);
  database.rows.set("SELECT id FROM meetings", { id: "meeting-1" });
  database.rows.set("FROM meetings WHERE", { id: "meeting-1", title: "Studio night", startsAt: "2026-10-01T20:00:00Z", endsAt: "2026-10-01T21:00:00Z", notes: "Bring tools" });
  database.rows.set("SELECT event_id AS eventId, active FROM discord_calendar_event_mappings", { eventId: null, active: 1 });
  database.lists.set("FROM discord_calendar_operations o", [{ meetingId: "meeting-1", generation: 1, action: "upsert", eventId: null, status: "pending", attempts: 0, revision: 1, actorUserId: "operator-1" }]);
  const providerBodies: Record<string, unknown>[] = []; const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (!isDiscordCalendarRequest(String(input))) return Response.json({ id: "message-1" });
    assert.match(String(input), /^https:\/\/discord\.com\/api\/v10\/guilds\//); providerBodies.push(JSON.parse(String(init?.body))); return new Response(JSON.stringify({ id: "event-1" }), { headers: { "content-type": "application/json" } });
  };
  try {
    const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
    const result = await worker.fetch(request("/calendars/sync", { meetingId: "meeting-1" }, { cookie: await sessionCookie("operator") }), env);
    assert.equal(result.status, 200);
    // Only Discord is configured, so only Discord is reported; the request queues and sends nothing.
    const body = await result.json() as { providers: Array<{ provider: string; synced: number; queued: number }> };
    assert.deepEqual(body.providers.map(({ provider, synced, queued }) => ({ provider, synced, queued })), [{ provider: "discord", synced: 0, queued: 1 }]);
    assert.deepEqual(providerBodies, []);
    const queuedBatch = database.batches.at(-1);
    assert.ok(queuedBatch?.some((call) => call.sql.startsWith("INSERT INTO discord_calendar_operations") && call.sql.includes("'upsert'") && call.values.includes('["meeting-1"]')));
    assert.ok(queuedBatch?.some((call) => call.sql.includes("'calendar.meeting_sync_requested'") && call.values.includes(JSON.stringify({ providers: ["discord"] }))));

    await calendarDeliveryPass(env, "attendance.discord-calendar");
    assert.equal(providerBodies.length, 1);
    const location = (providerBodies[0].entity_metadata as { location: string }).location;
    assert.match(location, /^LancerLogin · [A-Za-z0-9_-]{24}$/);
    assert.deepEqual(providerBodies[0], { name: "Studio night", description: "Audience: All\nAttendance: Optional\n\nBring tools", privacy_level: 2, entity_type: 3, scheduled_start_time: "2026-10-01T20:00:00Z", scheduled_end_time: "2026-10-01T21:00:00Z", entity_metadata: { location } });
  } finally { globalThis.fetch = originalFetch; }
});

test("provider sync-all controls are Admin-only and unverified calendars cannot be manually backfilled", async () => {
  const database = new FakeDatabase(); const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  assert.equal((await worker.fetch(request("/admin/integrations/discord/calendar/sync-all", {}, { cookie: await sessionCookie("operator") }), env)).status, 403);
  assert.equal((await worker.fetch(request("/admin/integrations/google-calendar/sync-all", {}, { cookie: await sessionCookie("operator") }), env)).status, 403);
  database.rows.set("SELECT id FROM meetings", { id: "meeting-1" });
  assert.equal((await worker.fetch(request("/calendars/sync", { meetingId: "meeting-1" }, { cookie: await sessionCookie("operator") }), env)).status, 409);
});

test("Discord sync-all queues a large meeting set in one set-based batch without contacting Discord", async (context) => {
  calendarClock(context);
  const database = new FakeDatabase(); await configureDiscordCalendar(database);
  // 23 current and upcoming meetings, 3 of them beyond the 60-day horizon; 2 deleted meetings still mapped to live events.
  database.rows.set("SELECT COUNT(*) AS selected", { selected: 23, deferred: 3 });
  database.runChangeHandler = (sql) => sql.includes("FROM meetings pm JOIN discord_calendar_event_mappings pd") || sql.includes("action = 'delete' AND status = 'failed'") ? 0 : !sql.startsWith("INSERT INTO discord_calendar_operations") ? 1 : sql.includes("'upsert'") ? 23 : sql.includes("'delete', d.event_id") ? 2 : 0;
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; let providerCalls = 0;
  globalThis.fetch = async () => { providerCalls += 1; return new Response(JSON.stringify({ id: "event" }), { headers: { "content-type": "application/json" } }); };
  try {
    const before = database.batches.length;
    const result = await worker.fetch(request("/admin/integrations/discord/calendar/sync-all", {}, { cookie: await sessionCookie("admin") }), env);
    assert.equal(result.status, 200);
    const { rule, ...body } = await result.json() as Record<string, unknown>;
    // One request covers every meeting: no page, cursor or limit to follow.
    assert.deepEqual(body, { synced: 0, queued: 23, skipped: 0, failed: 0, outcomes: [], selected: 23, deferred: 3, deletesQueued: 2, remaining: 0, waiting: 0, perPass: 3, scheduler: "cron", nextCursor: null });
    assert.match(String(rule), /in one request with no limit/);
    assert.equal(providerCalls, 0);
    // One write batch: the repair of deleted meetings still mapped, the upserts for every current and upcoming meeting, and the count.
    assert.equal(database.batches.length, before + 1);
    const batch = database.batches.at(-1)!;
    assert.ok(batch.some((call) => call.sql.startsWith("INSERT INTO discord_calendar_operations") && call.sql.includes("'delete', d.event_id") && call.sql.includes("xm.deleted_at IS NOT NULL")));
    assert.ok(batch.some((call) => call.sql.startsWith("INSERT INTO discord_calendar_operations") && call.sql.includes("'upsert'") && call.sql.includes("julianday(ends_at) >= julianday(?)")));
    assert.ok(batch.at(-1)!.sql.startsWith("SELECT COUNT(*) AS selected"));
    assert.equal([...database.calls, ...database.batches.flat()].some((call) => call.sql.includes("FROM discord_calendar_operations o")), false, "nothing is delivered by the request");
    assert.ok(database.calls.some((call) => call.values.includes("discord.calendar_sync_all_requested")));
  } finally { globalThis.fetch = originalFetch; }
});

test("a scheduled Discord calendar pass handles three operations and lists scheduled events once", async (context) => {
  calendarClock(context);
  const database = new FakeDatabase();
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678", publicKey: "a".repeat(64) }, sessionSecret);
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, verifiedAt: "2026-08-30T00:01:00Z", enabled: 1 });
  database.rows.set("discord_channel_manager_enabled AS enabled", { enabled: 0 });
  database.rows.set("FROM meetings WHERE", (_sql: string, values: unknown[]) => ({ id: String(values[0]), title: `Meeting ${values[0]}`, startsAt: "2026-10-01T20:00:00Z", endsAt: "2026-10-01T21:00:00Z", notes: null }));
  database.rows.set("SELECT event_id AS eventId, active FROM discord_calendar_event_mappings", { eventId: null, active: 1 });
  // Interrupted creates: each one must be reconciled against the server's events before it is created again.
  database.lists.set("FROM discord_calendar_operations o", ["meeting-1", "meeting-2", "meeting-3"].map((meetingId) => ({ meetingId, generation: 1, action: "upsert", eventId: null, status: "processing", attempts: 1, revision: 1, actorUserId: "admin-1" })));
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; const calendar: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("/scheduled-events")) { calendar.push(String(init?.method)); return Response.json(init?.method === "GET" ? [] : { id: `event-${calendar.length}` }); }
    return Response.json({ id: "message-1" });
  };
  try {
    // The slot that puts the Discord calendar job first, so the rest of the pass cannot have used its budget.
    await worker.scheduled({ cron: "*/5 * * * *", scheduledTime: schedulerSlotFor("attendance.discord-calendar") } as ScheduledController, env);
    assert.deepEqual(calendar, ["GET", "POST", "POST", "POST"]);
    assert.ok(database.calls.filter((call) => call.sql.includes("FROM discord_calendar_operations o")).every((call) => call.sql.includes("LIMIT 3")));
  } finally { globalThis.fetch = originalFetch; }
});

test("Google Calendar sync-all queues every meeting in one batch, and each scheduled pass delivers one bounded batch", async () => {
  const database = new FakeDatabase();
  const encrypted = await encryptIntegration({ clientId: "calendar-client", clientSecret: "calendar-secret", refreshToken: "calendar-refresh", calendarId: "calendar@example.test" }, sessionSecret);
  database.rows.set("google_calendar_enabled AS enabled", { ...encrypted, enabled: 1, authorizedAt: "2026-09-05", verifiedAt: "2026-09-05" });
  database.rows.set("SELECT title, notes, required, attendance_weight AS attendanceWeight FROM meetings", { title: "Studio", notes: null, required: 1, attendanceWeight: 1 });
  // Seven current and upcoming meetings, each queued as one upsert; no deleted meeting is still mapped.
  database.rows.set("SELECT COUNT(*) AS selected", { selected: 7 });
  database.runChangeHandler = (sql) => sql.includes("FROM meetings pm JOIN discord_calendar_event_mappings pd") || sql.includes("action = 'delete' AND status = 'failed'") ? 0 : !sql.startsWith("INSERT INTO google_calendar_operations") ? 1 : sql.includes("g.event_id, 'upsert'") ? 7 : 0;
  const operations = Array.from({ length: 7 }, (_, index) => ({ meetingId: `meeting-${index + 1}`, eventId: `event-meeting-${index + 1}`, action: "upsert", startsAt: "2026-10-01T20:00:00Z", endsAt: "2026-10-01T21:00:00Z", status: "pending", attempts: 0, updatedAt: "2026-09-06T00:00:00.000Z", syncedAt: "2026-09-06", generation: 1 }));
  // The fake returns rows whatever the LIMIT says, so it hands back the five rows the query's LIMIT allows.
  database.lists.set("FROM google_calendar_operations o", operations.slice(0, 5));
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; const patches: string[] = []; const outbound: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input); outbound.push(url);
    if (url.includes("oauth2")) return Response.json({ access_token: "calendar-access", expires_in: 3600 });
    if (init?.method === "PATCH") patches.push(url);
    return Response.json({ id: "event" });
  };
  try {
    const before = database.batches.length;
    const result = await worker.fetch(request("/admin/integrations/google-calendar/sync-all", {}, { cookie: await sessionCookie("admin") }), env);
    assert.equal(result.status, 200, await result.clone().text());
    const { rule, ...body } = await result.json() as Record<string, unknown>;
    assert.deepEqual(body, { selected: 7, synced: 0, queued: 7, failed: 0, deletesQueued: 0, remaining: 0, waiting: 0, scheduler: "cron", perPass: 5 });
    assert.match(String(rule), /in one request with no limit/);
    assert.deepEqual(outbound, [], "the request sends nothing to Google, not even a token refresh");
    assert.equal(database.batches.length, before + 1);
    const batch = database.batches.at(-1)!;
    assert.ok(batch.some((call) => call.sql.startsWith("INSERT INTO google_calendar_operations") && call.sql.includes("'delete'") && call.sql.includes("xm.deleted_at IS NOT NULL")));
    assert.ok(batch.some((call) => call.sql.startsWith("INSERT INTO google_calendar_operations") && call.sql.includes("'upsert'") && call.sql.includes("julianday(ends_at) >= julianday(?)")));
    assert.ok(database.calls.some((call) => call.values.includes("google_calendar.sync_all_requested")));

    // A scheduled pass delivers at most five operations and leaves the rest queued for the next one.
    await calendarDeliveryPass(env, "attendance.google-calendar");
    assert.equal(patches.length, 5);
    const reads = database.calls.filter((call) => call.sql.includes("FROM google_calendar_operations o"));
    assert.ok(reads.length > 0 && reads.every((call) => call.sql.includes("LIMIT 5")));
  } finally { globalThis.fetch = originalFetch; }
});

test("Discord sync-all ignores a continuation cursor, even a malformed one, and needs a verified Discord integration", async (context) => {
  calendarClock(context);
  const database = new FakeDatabase();
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; let providerCalls = 0;
  globalThis.fetch = async () => { providerCalls += 1; return Response.json({ id: "event" }); };
  try {
    const syncAll = async (path: string) => worker.fetch(request(path, {}, { cookie: await sessionCookie("admin") }), env);
    const unconfigured = await syncAll("/admin/integrations/discord/calendar/sync-all");
    assert.equal(unconfigured.status, 409);
    assert.deepEqual(await unconfigured.json(), { error: "Discord must be enabled and verified" });
    assert.equal(database.batches.length, 0, "nothing is queued without the integration");

    await configureDiscordCalendar(database);
    const plain = await syncAll("/admin/integrations/discord/calendar/sync-all");
    const plainBatch = database.batches.at(-1)!;
    const cursor = await syncAll("/admin/integrations/discord/calendar/sync-all?after=not-a-cursor");
    const cursorBatch = database.batches.at(-1)!;
    assert.deepEqual([plain.status, cursor.status], [200, 200]);
    assert.notEqual(cursorBatch, plainBatch);
    // The cursor changes nothing: the same statements over the same meetings, and no cursor to follow.
    assert.deepEqual(cursorBatch.map((call) => [call.sql, call.values]), plainBatch.map((call) => [call.sql, call.values]));
    for (const body of [await plain.json(), await cursor.json()] as Array<{ remaining: number; nextCursor: unknown }>) assert.deepEqual({ remaining: body.remaining, nextCursor: body.nextCursor }, { remaining: 0, nextCursor: null });
    assert.equal(providerCalls, 0);
    assert.equal(database.calls.some((call) => call.sql.includes("FROM discord_calendar_operations o")), false);
  } finally { globalThis.fetch = originalFetch; }
});

test("Operators and Admins can list contest lifetime counts and raw partial, no-scan, and complete context", async () => {
  const database = new FakeDatabase();
  database.rows.set("google_enabled AS googleEnabled", { googleEnabled: 0, resendEnabled: 0, discordEnabled: 1 });
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ciphertext: "unused", iv: "unused", updatedAt: "2026-08-30T00:00:00Z", verifiedAt: "2026-08-30T00:01:00Z", enabled: 1 });
  database.lists.set("FROM discord_attendance_contests c", [
    { meetingId: "meeting-1", meetingTitle: "Studio", meetingStartsAt: "2026-08-30T20:00:00Z", memberId: "member-1", externalId: "A-1", firstName: "Avery", lastName: "Stone", status: "open", createdAt: "2026-08-30T00:00:00Z", lifetimeContestCount: 4, hasRawCheckIn: 1, hasRawCheckOut: 0 },
    { meetingId: "meeting-1", meetingTitle: "Studio", meetingStartsAt: "2026-08-30T20:00:00Z", memberId: "member-2", externalId: "A-2", firstName: "Morgan", lastName: "Diaz", status: "reviewed", createdAt: "2026-08-29T00:00:00Z", lifetimeContestCount: 2, hasRawCheckIn: 0, hasRawCheckOut: 0 },
    { meetingId: "meeting-1", meetingTitle: "Studio", meetingStartsAt: "2026-08-30T20:00:00Z", memberId: "member-3", externalId: "A-3", firstName: "Jordan", lastName: "Lee", status: "rejected", createdAt: "2026-08-28T00:00:00Z", lifetimeContestCount: 1, hasRawCheckIn: 1, hasRawCheckOut: 1 },
  ]);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const cookie = await sessionCookie("operator");
  const listed = await worker.fetch(request("/discord/contests?meetingId=meeting-1", undefined, { cookie }), env);
  assert.equal(listed.status, 200);
  const contests = (await listed.json() as { contests: { meetingTitle: string; meetingStartsAt: string; status: string; lifetimeContestCount: number; hasPartialScan: boolean; rawScanStatus: string }[] }).contests;
  assert.deepEqual(contests.map(({ status, lifetimeContestCount, hasPartialScan, rawScanStatus }) => ({ status, lifetimeContestCount, hasPartialScan, rawScanStatus })), [
    { status: "open", lifetimeContestCount: 4, hasPartialScan: true, rawScanStatus: "partial" },
    { status: "reviewed", lifetimeContestCount: 2, hasPartialScan: false, rawScanStatus: "none" },
    { status: "rejected", lifetimeContestCount: 1, hasPartialScan: false, rawScanStatus: "complete" },
  ]);
  const listQuery = database.calls.find((call) => call.sql.includes("FROM discord_attendance_contests c"));
  assert.ok(listQuery?.sql.includes("mt.starts_at AS meetingStartsAt"));
  assert.match(listQuery?.sql ?? "", /SELECT SUM\(1 \+ json_array_length\(history\.prior_reviews_json\)\) FROM discord_attendance_contests history WHERE history\.installation_id = c\.installation_id AND history\.member_id = c\.member_id/);
  assert.doesNotMatch(listQuery?.sql ?? "", /history\.status/);
  assert.match(listQuery?.sql ?? "", /FROM attendance_events check_in/);
  assert.match(listQuery?.sql ?? "", /FROM attendance_events check_out/);
  assert.doesNotMatch(listQuery?.sql ?? "", /attendance_corrections/);
  assert.equal((await worker.fetch(request("/discord/contests", undefined, { cookie: await sessionCookie("admin") }), env)).status, 200);
  const tooLong = await worker.fetch(request("/discord/contests/resolve", { meetingId: "meeting-1", memberId: "member-1", createdAt: "2026-10-15T10:00:00Z", resolution: "approved", reviewNote: "x".repeat(501) }, { cookie }), env);
  assert.equal(tooLong.status, 400);
  assert.deepEqual(await tooLong.json(), { error: "Review notes must be 500 characters or fewer" });
  assert.equal(database.batches.length, 0);
  database.lists.set("AS resolved FROM json_each", [{ meetingId: "meeting-1", memberId: "member-1", resolved: 1 }]);
  // One click: Approve and Reject need no review note.
  for (const resolution of ["approved", "rejected"]) {
    const unnoted = await worker.fetch(request("/discord/contests/resolve", { meetingId: "meeting-1", memberId: "member-1", createdAt: "2026-10-15T10:00:00Z", resolution }, { cookie }), env);
    assert.equal(unnoted.status, 200);
    assert.ok(database.batches.at(-1)?.some((call) => call.sql.includes("UPDATE discord_attendance_contests")));
  }
  const resolved = await worker.fetch(request("/discord/contests/resolve", { meetingId: "meeting-1", memberId: "member-1", createdAt: "2026-10-15T10:00:00Z", resolution: "approved", reviewNote: "Member showed the Operator a kiosk error." }, { cookie }), env);
  assert.equal(resolved.status, 200);
  assert.ok(database.batches.at(-1)?.some((call) => call.sql.includes("UPDATE discord_attendance_contests")));
  assert.ok(database.batches.at(-1)?.some((call) => call.sql.includes("INSERT INTO attendance_corrections")));
  assert.ok(database.batches.at(-1)?.some((call) => call.sql.includes("discord.contest_resolved")));
});

test("unverified Discord exposes no contest list or resolution operation", async () => {
  const database = new FakeDatabase();
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ciphertext: "unused", iv: "unused", updatedAt: "2026-08-30T00:00:00Z", verifiedAt: null, enabled: 1 });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const unsigned = await worker.fetch(request("/discord/contests"), env);
  assert.equal(unsigned.status, 401);
  const cookie = await sessionCookie("operator");
  const listed = await worker.fetch(request("/discord/contests", undefined, { cookie }), env);
  assert.equal(listed.status, 409);
  assert.deepEqual(await listed.json(), { error: "Discord must be enabled and verified" });
  const resolved = await worker.fetch(request("/discord/contests/resolve", { meetingId: "meeting-1", memberId: "member-1", createdAt: "2026-10-15T10:00:00Z", resolution: "approved", reviewNote: "Verified in person." }, { cookie }), env);
  assert.equal(resolved.status, 409);
  assert.equal(database.batches.length, 0);
});

for (const action of ["accept", "reject"]) test(`bulk contest ${action} retains authenticated staff, origin and verified Discord boundaries`, async () => {
  const database = new FakeDatabase();
  database.rows.set("google_enabled AS googleEnabled", { googleEnabled: 0, resendEnabled: 0, discordEnabled: 1 });
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ciphertext: "unused", iv: "unused", updatedAt: "2026-08-30T00:00:00Z", verifiedAt: null, enabled: 1 });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const input = { contests: [{ meetingId: "meeting-1", memberId: "member-1", createdAt: "2026-10-15T10:00:00Z" }], reviewNote: "Verified synthetic attendance" };
  assert.equal((await worker.fetch(request(`/discord/contests/${action}`, input), env)).status, 401);
  const cookie = await sessionCookie("operator");
  assert.equal((await worker.fetch(request(`/discord/contests/${action}`, input, { cookie }), env)).status, 409);
  assert.equal(database.batches.length, 0);
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ciphertext: "unused", iv: "unused", updatedAt: "2026-08-30T00:00:00Z", verifiedAt: "2026-08-30T00:01:00Z", enabled: 1 });
  assert.equal((await worker.fetch(new Request(`https://worker.example.test/discord/contests/${action}`, { method: "POST", headers: { cookie, origin: "https://untrusted.example.test", "content-type": "application/json" }, body: JSON.stringify(input) }), env)).status, 403);
  assert.equal(database.batches.length, 0);
  const accepted = await worker.fetch(request(`/discord/contests/${action}`, input, { cookie }), env);
  assert.equal(accepted.status, 200, await accepted.clone().text());
  assert.equal(database.batches.some(batch => batch.some(statement => statement.sql.includes("INSERT INTO attendance_corrections"))), action === "accept");
  assert.ok(database.batches.some(batch => batch.some(statement => statement.sql.includes("discord.contest_resolved") && statement.values.includes(action === "accept" ? "approved" : "rejected"))));
});

test("a signed Discord button creates a contest only for the delivered linked member", async () => {
  const database = new FakeDatabase();
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyHex = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678", publicKey: publicKeyHex }, sessionSecret);
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, updatedAt: "2026-08-30T00:00:00Z", verifiedAt: "2026-08-30T00:01:00Z", enabled: 1 });
  database.rows.set("FROM discord_attendance_recipients", { memberId: "member-1", deliveredAt: new Date().toISOString() });
  database.rows.set("FROM discord_attendance_contests WHERE", { status: "open" });
  database.lists.set("FROM members m WHERE", [{ id: "member-1", discordUserId: "323456789012345678" }]);
  database.lists.set("SELECT id, discord_user_id AS discordUserId FROM members", [{ id: "member-1", discordUserId: "323456789012345678" }]);
  seedPolicy(database, { members: [{ id: "member-1", memberId: "A-101", firstName: "Avery", lastName: "Stone", active: 1, attendanceRequiredFrom: "2026-01-01" }], meetings: [{ id: "meeting-1", title: "Studio", startsAt: "2026-09-01T20:00:00Z", endsAt: "2026-09-01T22:00:00Z", required: 1, attendanceWeight: 1, audienceMode: "all", isTest: 0 }] });
  const body = JSON.stringify({ type: 3, data: { custom_id: "lancerlogin-attendance:meeting-1" }, member: { user: { id: "323456789012345678" } }, message: { id: "message-1" } });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = sign(null, Buffer.from(timestamp + body), privateKey).toString("hex");
  const interaction = new Request("https://api.example.test/discord/interactions", { method: "POST", headers: { "content-type": "application/json", "x-signature-ed25519": signature, "x-signature-timestamp": timestamp }, body });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await worker.fetch(interaction, env);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { type: 4, data: { content: "Your attendance contest was recorded for review. Your attendance has not been changed.", flags: 64, allowed_mentions: { parse: [] } } });
  assert.ok(database.calls.some((call) => call.sql.includes("INSERT INTO discord_attendance_contests") && call.values.includes("323456789012345678")));
});

test("a Discord contest is refused while the member is still checked in before attendance closes", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyHex = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678", publicKey: publicKeyHex }, sessionSecret);
  async function click(meeting: { startsAt: string; endsAt: string }, events: Record<string, unknown>[]) {
    const database = new FakeDatabase();
    database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, updatedAt: "2026-08-30T00:00:00Z", verifiedAt: "2026-08-30T00:01:00Z", enabled: 1 });
    database.rows.set("FROM discord_attendance_recipients", { memberId: "member-1", deliveredAt: new Date().toISOString() });
    database.rows.set("FROM discord_attendance_contests WHERE", { status: "open" });
    database.lists.set("SELECT id, discord_user_id AS discordUserId FROM members", [{ id: "member-1", discordUserId: "323456789012345678" }]);
    seedPolicy(database, { members: [{ id: "member-1", memberId: "A-101", firstName: "Avery", lastName: "Stone", active: 1, attendanceRequiredFrom: "2026-01-01" }], meetings: [{ id: "meeting-1", title: "Studio", ...meeting, required: 1, attendanceWeight: 1, audienceMode: "all", isTest: 0 }], events });
    const body = JSON.stringify({ type: 3, data: { custom_id: "lancerlogin-attendance:meeting-1" }, member: { user: { id: "323456789012345678" } }, message: { id: "message-1" } });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = sign(null, Buffer.from(timestamp + body), privateKey).toString("hex");
    const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
    const result = await worker.fetch(new Request("https://api.example.test/discord/interactions", { method: "POST", headers: { "content-type": "application/json", "x-signature-ed25519": signature, "x-signature-timestamp": timestamp }, body }), env);
    assert.equal(result.status, 200);
    return { content: ((await result.json()) as { data: { content: string } }).data.content, contested: database.calls.some((call) => call.sql.includes("INSERT INTO discord_attendance_contests")) };
  }
  const hour = 3_600_000; const at = (offset: number) => new Date(Date.now() + offset).toISOString();
  // A stale notice clicked mid-meeting by someone who scanned in: no contest.
  const attending = await click({ startsAt: at(-2 * hour), endsAt: at(hour) }, [{ meetingId: "meeting-1", memberId: "member-1", action: "check_in", occurredAt: at(-hour) }]);
  assert.deepEqual(attending, { content: "Attendance no longer shows you as absent, so no contest was created.", contested: false });
  // After attendance closes, a check-in without a check-out is still an absence that may be contested.
  const unfinished = await click({ startsAt: at(-4 * hour), endsAt: at(-2 * hour) }, [{ meetingId: "meeting-1", memberId: "member-1", action: "check_in", occurredAt: at(-3 * hour) }]);
  assert.deepEqual(unfinished, { content: "Your attendance contest was recorded for review. Your attendance has not been changed.", contested: true });
});

async function discordNoticeEditFixture(deleteStatus: number) {
  const database = new FakeDatabase();
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678" }, sessionSecret);
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, verifiedAt: "2026-08-30T00:01:00Z", enabled: 1 });
  database.rows.set("SELECT required, audience_mode AS audienceMode", { required: 1, audienceMode: "all", startsAt: "2026-10-26T19:00:00.000Z", endsAt: "2026-10-26T21:30:00.000Z" });
  database.lists.set("FROM discord_attendance_notifications WHERE installation_id = 'primary' AND meeting_id IN", [{ meetingId: "meeting-1", messageId: "absence-1", channelId: "223456789012345678", deliveryId: "delivery-1" }]);
  database.lists.set("SELECT DISTINCT message_id AS messageId FROM discord_attendance_recipients", [{ messageId: "absence-1" }, { messageId: "absence-2" }]);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const deletes: string[] = []; const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (init?.method === "DELETE") { deletes.push(String(input)); return new Response(deleteStatus === 204 ? null : JSON.stringify({ message: "Missing Access", code: 50001 }), { status: deleteStatus, headers: deleteStatus === 204 ? undefined : { "content-type": "application/json" } }); }
    return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
  };
  const edit = async (change: Record<string, unknown>) => {
    const result = await worker.fetch(request("/meetings/meeting-1", { title: "Regular Meeting", startsAt: "2026-10-26T19:00:00.000Z", endsAt: "2026-10-26T21:30:00.000Z", required: true, ...change }, { method: "PATCH", cookie: await sessionCookie("operator") }), env);
    assert.equal(result.status, 200, await result.clone().text());
    return ((await result.json()) as { discordNotices: unknown[] }).discordNotices;
  };
  return { database, deletes, edit, restore: () => { globalThis.fetch = originalFetch; } };
}

test("rescheduling a meeting withdraws its live absence notice so the scheduler posts a fresh one", async () => {
  const fixture = await discordNoticeEditFixture(204);
  try {
    assert.deepEqual(await fixture.edit({ title: "Renamed meeting" }), []);
    assert.equal(fixture.database.calls.some((call) => call.sql.includes("FROM discord_attendance_notifications")), false);
    assert.deepEqual(await fixture.edit({ startsAt: "2026-10-26T21:00:00.000Z", endsAt: "2026-10-27T00:30:00.000Z" }), [{ meetingId: "meeting-1", outcome: "retracted" }]);
    assert.deepEqual(fixture.deletes, ["https://discord.com/api/v10/channels/223456789012345678/messages/absence-1", "https://discord.com/api/v10/channels/223456789012345678/messages/absence-2", "https://discord.com/api/v10/channels/absence-1"]);
    assert.ok(fixture.database.calls.some((call) => call.sql.startsWith("DELETE FROM discord_attendance_notifications") && call.values.includes("meeting-1") && call.values.includes("absence-1")));
    assert.ok(fixture.database.calls.some((call) => call.sql.includes("INSERT INTO audit_log") && call.values.includes("discord.missing_notice_retracted")));
  } finally { fixture.restore(); }
});

test("a refused Discord deletion expires the stale notice for scheduled cleanup instead of reposting", async () => {
  const fixture = await discordNoticeEditFixture(403);
  try {
    assert.deepEqual(await fixture.edit({ endsAt: "2026-10-26T22:30:00.000Z" }), [{ meetingId: "meeting-1", outcome: "pending_deletion" }]);
    assert.ok(fixture.database.calls.some((call) => call.sql.includes("UPDATE discord_attendance_notifications SET expires_at = ?") && call.values.includes("absence-1")));
    assert.equal(fixture.database.calls.some((call) => call.sql.startsWith("DELETE FROM discord_attendance_notifications")), false);
  } finally { fixture.restore(); }
});

test("retired privacy compatibility stays disabled with historical consent and never writes or transmits", async () => {
  const database = new FakeDatabase();
  database.rows.set("telemetry_accepted_at AS acceptedAt", { acceptedAt: "2026-08-30T00:00:00Z", installId: "legacy-reference" });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, TELEMETRY_ENDPOINT: "https://telemetry.example.test/v1", DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; let reports = 0;
  globalThis.fetch = async () => { reports += 1; throw new Error("Reporting must never run"); };
  try {
    for (const method of ["GET", "PATCH"]) {
      const result = await worker.fetch(request("/admin/privacy", method === "PATCH" ? { telemetryAccepted: true } : undefined, { method, cookie: await sessionCookie("admin") }), env);
      assert.equal(result.status, 200);
      const body = await result.json() as { telemetryAccepted: boolean; acceptedAt: unknown; installationReference?: string };
      assert.equal(body.telemetryAccepted, false);
      assert.equal(body.acceptedAt, null);
      assert.equal("installationReference" in body, false);
    }
    assert.equal((await worker.fetch(request("/admin/privacy"), env)).status, 401);
    assert.equal((await worker.fetch(request("/admin/privacy", undefined, { cookie: await sessionCookie("operator") }), env)).status, 403);
    await worker.scheduled({ cron: "0 3 * * *" }, env);
    await worker.scheduled({ cron: "*/5 * * * *" }, env);
    assert.equal(reports, 0);
    assert.equal(database.calls.some((call) => /telemetry|audit_log/.test(call.sql)), false);
  } finally { globalThis.fetch = originalFetch; }
});

test("error paths never record retired telemetry diagnostics", async () => {
  const encrypted = await encryptIntegration({ clientId: "client-id", clientSecret: "client-secret" }, sessionSecret);
  const accepted = new FakeDatabase();
  accepted.rows.set("auth_mode AS authMode", { authMode: "google" });
  accepted.rows.set("FROM encrypted_integrations", { id: "google-1", ...encrypted, updatedAt: "2026-08-30T00:00:00Z" });
  accepted.rows.set("telemetry_accepted_at AS acceptedAt", { acceptedAt: "2026-08-30T00:00:00Z" });
  const acceptedEnv = { APP_MODE: "configured", ALLOWED_ORIGIN: "not-a-valid-origin", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: accepted } as unknown as Env;
  assert.equal((await worker.fetch(request("/auth/google/start"), acceptedEnv)).status, 500);
  assert.equal(accepted.calls.some((call) => call.sql.includes("INSERT INTO telemetry_diagnostics")), false);

  const declined = new FakeDatabase();
  declined.rows.set("auth_mode AS authMode", { authMode: "google" });
  declined.rows.set("FROM encrypted_integrations", { id: "google-1", ...encrypted, updatedAt: "2026-08-30T00:00:00Z" });
  const declinedEnv = { APP_MODE: "configured", ALLOWED_ORIGIN: "not-a-valid-origin", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: declined } as unknown as Env;
  assert.equal((await worker.fetch(request("/auth/google/start"), declinedEnv)).status, 500);
  assert.equal(declined.calls.some((call) => call.sql.includes("INSERT INTO telemetry_diagnostics")), false);
});

test("destructive data operations are scoped and require exact confirmation", async () => {
  const database = new FakeDatabase();
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const admin = await sessionCookie("admin");
  assert.equal((await worker.fetch(request("/admin/data", { scope: "roster", confirmation: "delete roster" }, { method: "DELETE", cookie: admin }), env)).status, 400);
  const result = await worker.fetch(request("/admin/data", { scope: "roster", confirmation: "DELETE ROSTER" }, { method: "DELETE", cookie: admin }), env);
  assert.equal(result.status, 200);
  const statements = database.batches.at(-1) ?? [];
  assert.ok(statements.some((call) => call.sql.includes("DELETE FROM members")));
  assert.equal(statements.some((call) => call.sql.includes("DELETE FROM meetings")), false);
  assert.ok(statements.some((call) => call.sql.includes("UPDATE users SET member_id = NULL")));
  assert.ok(statements.some((call) => call.sql.includes("data.roster_deleted")));
});

test("Admin can link roster members to dashboard accounts while non-rostered accounts remain supported", async () => {
  const database = new FakeDatabase(); database.rows.set("SELECT id FROM members", { id: "member-1" });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await worker.fetch(request("/admin/users", { localUsername: "member.operator", localPasswordKey: await passwordCredential("temporary password"), memberId: "member-1", role: "operator" }, { cookie: await sessionCookie("admin") }), env);
  assert.equal(result.status, 201); const statements = database.batches.at(-1) ?? []; const insert = statements.find((call) => call.sql.includes("INSERT INTO users")); assert.ok(insert?.sql.includes("member_id")); assert.ok(insert?.values.includes("member-1"));
  const unlinked = await worker.fetch(request("/admin/users", { email: "staff@example.test", memberId: null, role: "admin" }, { cookie: await sessionCookie("admin") }), env); assert.equal(unlinked.status, 201);
});

test("category backups include reusable meeting templates and weight definitions without mixing unrelated tables", async () => {
  const database = new FakeDatabase(); database.lists.set("FROM meeting_weight_categories", [{ id: "weight-1" }]); database.lists.set("FROM meetings", [{ id: "meeting-1" }]); database.lists.set("FROM meeting_templates", [{ id: "template-1" }]); database.lists.set("FROM attendance_events", []); database.lists.set("FROM attendance_corrections", []); database.lists.set("FROM discord_attendance_notifications", []); database.lists.set("FROM discord_attendance_recipients", []); database.lists.set("FROM discord_attendance_contests", []); database.lists.set("FROM discord_anomaly_reports", []);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await worker.fetch(request("/admin/data/backup?scope=meetings", undefined, { cookie: await sessionCookie("admin") }), env); assert.equal(result.status, 200); const backup = await result.json() as { scope: string; tables: Record<string, unknown> }; assert.equal(backup.scope, "meetings"); assert.deepEqual(Object.keys(backup.tables).sort(), ["attendance_corrections", "attendance_events", "discord_anomaly_reports", "discord_attendance_contests", "discord_attendance_notifications", "discord_attendance_recipients", "meeting_audience_labels", "meeting_templates", "meeting_weight_categories", "meetings"]); assert.equal("members" in backup.tables, false); assert.match(result.headers.get("content-disposition") ?? "", /meetings-backup/);
});

test("dated label changes require Admin preview and are applied with an audited impact", async () => {
  const database = new FakeDatabase();
  seedPolicy(database, { members: [{ id: "member-1", memberId: "A-101", firstName: "Avery", lastName: "Stone", active: 1, attendanceRequiredFrom: "2026-01-01" }], labels: [{ id: "drive", name: "Drive Team", active: 1, formulaEnabled: 0 }], meetings: [{ id: "meeting-1", title: "Drive meeting", startsAt: "2026-09-01T20:00:00Z", endsAt: "2026-09-01T22:00:00Z", required: 1, attendanceWeight: 1, audienceMode: "labels", isTest: 0 }], audience: [{ meetingId: "meeting-1", labelId: "drive" }] });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const changes = [{ memberId: "A-101", label: "Drive Team", action: "add", effectiveDate: "2026-08-01" }];
  assert.equal((await worker.fetch(request("/labels/membership/preview", { changes }, { cookie: await sessionCookie("operator") }), env)).status, 403);
  const preview = await worker.fetch(request("/labels/membership/preview", { changes }, { cookie: await sessionCookie("admin") }), env);
  assert.equal(preview.status, 200); const body = await preview.json() as { previewToken: string; impact: Array<{ memberId: string; beforeRate: number | null; afterRate: number | null; affectedCompletedMeetings: number }> };
  assert.deepEqual(body.impact, [{ memberId: "A-101", beforeRate: null, afterRate: 0, beforePolicy: "standard", afterPolicy: "standard", beforePolicies: [], afterPolicies: [], affectedCompletedMeetings: 1 }]);
  assert.equal(database.batches.length, 0);
  assert.equal((await worker.fetch(request("/labels/membership/apply", { changes, previewToken: "wrong" }, { cookie: await sessionCookie("admin") }), env)).status, 409);
  const applied = await worker.fetch(request("/labels/membership/apply", { changes, previewToken: body.previewToken }, { cookie: await sessionCookie("admin") }), env);
  assert.equal(applied.status, 200);
  assert.ok(database.batches.at(-1)?.some((item) => item.sql.includes("INSERT INTO member_label_changes") && item.values.includes("2026-08-01")));
  assert.ok(database.batches.at(-1)?.some((item) => item.sql.includes("'label.membership_changed'")));
});

test("label changes default blank action and date in the organization time zone", async () => {
  const database = new FakeDatabase();
  seedPolicy(database, { members: [{ id: "member-1", memberId: "A-101", firstName: "Avery", lastName: "Stone", active: 1, attendanceRequiredFrom: "2026-01-01" }], labels: [{ id: "drive", name: "Drive Team", active: 1, formulaEnabled: 0 }] });
  database.rows.set("SELECT time_zone AS timeZone, late_scan_minutes AS lateScanMinutes, attendance_reporting_starts_on AS baseline", { timeZone: "Pacific/Honolulu", lateScanMinutes: 30, baseline: null });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const changes = [{ memberId: "A-101", label: "Drive Team", action: "", effectiveDate: "" }];
  const preview = await worker.fetch(request("/labels/membership/preview", { changes }, { cookie: await sessionCookie("admin") }), env);
  assert.equal(preview.status, 200);
  const body = await preview.json() as { changes: { action: string; effectiveDate: string }[]; previewToken: string };
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Pacific/Honolulu", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  assert.equal(body.changes[0].action, "add"); assert.equal(body.changes[0].effectiveDate, today);
  const applied = await worker.fetch(request("/labels/membership/apply", { changes: body.changes, previewToken: body.previewToken }, { cookie: await sessionCookie("admin") }), env);
  assert.equal(applied.status, 200); assert.ok(database.batches.at(-1)?.some((item) => item.sql.includes("INSERT INTO member_label_changes") && item.values.includes(today)));
});

test("bulk roster status requires Admin preview and rejects a changed roster", async () => {
  const database = new FakeDatabase(); const people = [{ id: "member-1", memberId: "A-101", firstName: "Avery", lastName: "Stone", active: 1 }, { id: "member-2", memberId: "A-102", firstName: "Jordan", lastName: "Lee", active: 0 }];
  database.lists.set("SELECT id, external_id AS memberId, first_name AS firstName, last_name AS lastName, active FROM members", people);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const input = { memberIds: ["member-1", "member-2"], active: false };
  assert.equal((await worker.fetch(request("/admin/members/bulk/preview", input, { cookie: await sessionCookie("operator") }), env)).status, 403);
  assert.equal((await worker.fetch(request("/admin/members/bulk/preview", { memberIds: ["member-1", "member-1"], active: false }, { cookie: await sessionCookie("admin") }), env)).status, 400);
  const preview = await worker.fetch(request("/admin/members/bulk/preview", input, { cookie: await sessionCookie("admin") }), env);
  assert.equal(preview.status, 200); const body = await preview.json() as { changed: number; previewToken: string };
  assert.equal(body.changed, 1);
  database.lists.set("SELECT id, external_id AS memberId, first_name AS firstName, last_name AS lastName, active FROM members", [{ ...people[0], active: 0 }, people[1]]);
  assert.equal((await worker.fetch(request("/admin/members/bulk/apply", { ...input, previewToken: body.previewToken }, { cookie: await sessionCookie("admin") }), env)).status, 409);
  database.lists.set("SELECT id, external_id AS memberId, first_name AS firstName, last_name AS lastName, active FROM members", people);
  const applied = await worker.fetch(request("/admin/members/bulk/apply", { ...input, previewToken: body.previewToken }, { cookie: await sessionCookie("admin") }), env);
  assert.equal(applied.status, 200); assert.equal((await applied.json() as { applied: number }).applied, 1);
  assert.equal(database.batches.at(-1)?.filter((item) => item.sql.startsWith("UPDATE members SET inactive_periods_json")).length, 1);
  assert.ok(database.batches.at(-1)?.some((item) => item.sql.includes("roster.bulk_status_changed")));
});

test("weekly label targets require Admin and reject overlapping periods", async () => {
  const database = new FakeDatabase();
  seedPolicy(database, { labels: [{ id: "mentor:primary", name: "Mentor", active: 1, formulaEnabled: 1 }] });
  database.rows.set("SELECT id, active, formula_enabled AS formulaEnabled FROM member_labels", { id: "mentor:primary", active: 1, formulaEnabled: 1 });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const target = { labelId: "mentor:primary", startsOn: "2026-09-01", endsOn: "2026-09-30", meetingsPerWeek: 2 };
  assert.equal((await worker.fetch(request("/labels/targets", target, { cookie: await sessionCookie("operator") }), env)).status, 403);
  assert.equal((await worker.fetch(request("/labels/targets", target, { cookie: await sessionCookie("admin") }), env)).status, 201);
  assert.ok(database.batches.at(-1)?.some((item) => item.sql.includes("INSERT INTO label_weekly_targets") && item.values.includes(2)));
  database.rows.set("SELECT id FROM label_attendance_rules", { id: "existing-target" });
  assert.equal((await worker.fetch(request("/labels/targets", { ...target, startsOn: "2026-09-15", endsOn: "2026-10-15" }, { cookie: await sessionCookie("admin") }), env)).status, 409);
});

test("policy changes require Admin preview, audit the apply, and reject stale previews", async () => {
  const database = new FakeDatabase();
  seedPolicy(database, { labels: [{ id: "student", name: "Student", active: 1, formulaEnabled: 0 }] });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const change = { rule: { labelId: "student", startsOn: null, endsOn: null, ruleType: "weighted_percentage", thresholdPercent: 80, excusedHandling: "exclude" } };
  assert.equal((await worker.fetch(request("/attendance/policy/preview", change, { cookie: await sessionCookie("operator") }), env)).status, 403);
  const preview = await worker.fetch(request("/attendance/policy/preview", change, { cookie: await sessionCookie("admin") }), env);
  assert.equal(preview.status, 200, await preview.clone().text());
  const body = await preview.json() as { previewToken: string };
  assert.equal(database.batches.length, 0);
  assert.equal((await worker.fetch(request("/attendance/policy/apply", { ...change, previewToken: "wrong" }, { cookie: await sessionCookie("admin") }), env)).status, 409);
  const applied = await worker.fetch(request("/attendance/policy/apply", { ...change, previewToken: body.previewToken }, { cookie: await sessionCookie("admin") }), env);
  assert.equal(applied.status, 200, await applied.clone().text());
  assert.ok(database.batches.at(-1)?.some((item) => item.sql.includes("INSERT INTO label_attendance_rules") && item.values.includes(80)));
  assert.ok(database.batches.at(-1)?.some((item) => item.sql.includes("INSERT INTO label_attendance_rules") && item.values.includes("exclude")));
  assert.ok(database.batches.at(-1)?.some((item) => item.sql.includes("'attendance_policy.changed'")));
  database.lists.set("rule_type AS ruleType, threshold_percent AS thresholdPercent", [{ id: "other", labelId: "student", startsOn: null, endsOn: null, ruleType: "weighted_percentage", thresholdPercent: 90 }]);
  assert.equal((await worker.fetch(request("/attendance/policy/apply", { ...change, previewToken: body.previewToken }, { cookie: await sessionCookie("admin") }), env)).status, 409);
});

test("policy previews include historical-only percentage changes", async () => {
  const database = new FakeDatabase();
  seedPolicy(database, {
    members: [{ id: "member-1", memberId: "A-101", firstName: "Avery", lastName: "Stone", active: 1, attendanceRequiredFrom: "2026-01-01" }],
    labels: [{ id: "class", name: "Class", active: 1, formulaEnabled: 0 }],
    changes: [{ memberId: "member-1", labelId: "class", action: "add", effectiveDate: "2026-01-01", createdAt: "2026-01-01T00:00:00Z" }],
    rules: [
      { id: "class-standing", labelId: "class", startsOn: null, endsOn: null, ruleType: "weighted_percentage", thresholdPercent: 75, meetingsPerWeek: null, excusedHandling: "exclude" },
      { id: "class-summer", labelId: "class", startsOn: "2026-07-01", endsOn: "2026-07-31", ruleType: "weighted_percentage", thresholdPercent: 75, meetingsPerWeek: null, excusedHandling: "exclude" },
    ],
    meetings: [
      { id: "summer-present", title: "Summer present", startsAt: "2026-07-10T20:00:00Z", endsAt: "2026-07-10T21:00:00Z", required: 1, attendanceWeight: 1, audienceMode: "all", isTest: 0 },
      { id: "summer-excused", title: "Summer excused", startsAt: "2026-07-11T20:00:00Z", endsAt: "2026-07-11T21:00:00Z", required: 1, attendanceWeight: 1, audienceMode: "all", isTest: 0 },
    ],
    corrections: [
      { meetingId: "summer-present", memberId: "member-1", disposition: "present", reason: "Verified" },
      { meetingId: "summer-excused", memberId: "member-1", disposition: "excused", reason: "School" },
    ],
  });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await worker.fetch(request("/attendance/policy/preview", { rule: { id: "class-summer", labelId: "class", startsOn: "2026-07-01", endsOn: "2026-07-31", ruleType: "weighted_percentage", thresholdPercent: 75, excusedHandling: "count_missed" } }, { cookie: await sessionCookie("admin") }), env);
  assert.equal(result.status, 200, await result.clone().text());
  const body = await result.json() as { impact: Array<{ before: { status: string; rate: number | null }; after: { status: string; rate: number | null }; beforeHistory: Array<{ ruleId: string; rate: number | null }>; afterHistory: Array<{ ruleId: string; rate: number | null }> }> };
  assert.equal(body.impact.length, 1);
  assert.deepEqual(body.impact[0].before, body.impact[0].after);
  assert.equal(body.impact[0].beforeHistory.find((item) => item.ruleId === "class-summer")?.rate, 100);
  assert.equal(body.impact[0].afterHistory.find((item) => item.ruleId === "class-summer")?.rate, 50);
});

test("new policy supports members already holding another policy label", async () => {
  const database = new FakeDatabase();
  seedPolicy(database, {
    members: [{ id: "m", memberId: "A-101", firstName: "A", lastName: "B", active: 1, attendanceRequiredFrom: "2026-09-01" }],
    labels: [{ id: "student", name: "Student", active: 1, formulaEnabled: 0 }, { id: "mentor", name: "Mentor", active: 1, formulaEnabled: 0 }],
    changes: [{ memberId: "m", labelId: "student", action: "add", effectiveDate: "2026-09-01" }, { memberId: "m", labelId: "mentor", action: "add", effectiveDate: "2026-09-01" }],
    rules: [{ id: "student-rule", labelId: "student", startsOn: null, endsOn: null, ruleType: "weighted_percentage", thresholdPercent: 80 }],
  });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const result = await worker.fetch(request("/attendance/policy/preview", { rule: { labelId: "mentor", startsOn: null, endsOn: null, ruleType: "weekly_count", meetingsPerWeek: 1 } }, { cookie: await sessionCookie("admin") }), env);
  assert.equal(result.status, 200, await result.clone().text());
  assert.equal(database.batches.length, 0);
});

test("label change previews show every resulting attendance policy", async () => {
  const database = new FakeDatabase();
  seedPolicy(database, {
    members: [{ id: "member-1", memberId: "A-101", firstName: "Avery", lastName: "Stone", active: 1, attendanceRequiredFrom: "2026-01-01" }],
    labels: [{ id: "team", name: "FRC 321", active: 1, formulaEnabled: 0 }, { id: "class", name: "Class", active: 1, formulaEnabled: 0 }],
    changes: [{ memberId: "member-1", labelId: "team", action: "add", effectiveDate: "2026-01-01", createdAt: "2026-01-01T00:00:00Z" }],
    rules: [
      { id: "team-rule", labelId: "team", startsOn: null, endsOn: null, ruleType: "weighted_percentage", thresholdPercent: 80, meetingsPerWeek: null, excusedHandling: "count_missed" },
      { id: "class-rule", labelId: "class", startsOn: null, endsOn: null, ruleType: "weighted_percentage", thresholdPercent: 75, meetingsPerWeek: null, excusedHandling: "exclude" },
    ],
  });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const changes = [{ memberId: "A-101", label: "Class", action: "add", effectiveDate: "2026-01-01" }];
  const result = await worker.fetch(request("/labels/membership/preview", { changes }, { cookie: await sessionCookie("admin") }), env);
  assert.equal(result.status, 200, await result.clone().text());
  const body = await result.json() as { impact: Array<{ beforePolicies: Array<{ labelName: string }>; afterPolicies: Array<{ labelName: string }> }> };
  assert.deepEqual(body.impact[0].beforePolicies.map((item) => item.labelName), ["FRC 321"]);
  assert.deepEqual(body.impact[0].afterPolicies.map((item) => item.labelName).sort(), ["Class", "FRC 321"]);
});

test("completed meeting audience edits require a matching impact preview", async () => {
  const database = new FakeDatabase(); database.rows.set("SELECT required, audience_mode AS audienceMode", { required: 1, audienceMode: "all", startsAt: "2026-09-02T20:00:00.000Z", endsAt: "2026-09-02T22:00:00.000Z" });
  database.lists.set("SELECT id, active FROM member_labels", [{ id: "drive", active: 1 }]);
  seedPolicy(database, { members: [{ id: "member-1", memberId: "A-101", firstName: "Avery", lastName: "Stone", active: 1, attendanceRequiredFrom: "2026-01-01" }], labels: [{ id: "drive", name: "Drive Team", active: 1, formulaEnabled: 0 }], meetings: [{ id: "meeting-1", title: "Build", startsAt: "2026-09-01T20:00:00Z", endsAt: "2026-09-01T22:00:00Z", required: 1, attendanceWeight: 1, audienceMode: "all", isTest: 0 }] });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env; const cookie = await sessionCookie("operator");
  const change = { title: "Build", startsAt: "2026-09-01T20:00:00Z", endsAt: "2026-09-01T22:00:00Z", required: true, audienceMode: "labels", audienceLabelIds: ["drive"] };
  assert.equal((await worker.fetch(request("/meetings/meeting-1", change, { method: "PATCH", cookie }), env)).status, 409);
  const preview = await worker.fetch(request("/meetings/meeting-1/impact", change, { cookie }), env); assert.equal(preview.status, 200);
  const impact = await preview.json() as { previewToken: string; impact: Array<{ beforeRate: number | null; afterRate: number | null }> };
  assert.deepEqual(impact.impact, [{ memberId: "A-101", beforeRate: 0, afterRate: null, affectedCompletedMeetings: 1 }]);
  const saved = await worker.fetch(request("/meetings/meeting-1", { ...change, impactToken: impact.previewToken }, { method: "PATCH", cookie }), env);
  assert.equal(saved.status, 200, await saved.text());
  assert.ok(database.batches.at(-1)?.some((item) => item.sql.includes("INSERT INTO meeting_audience_labels") && item.values.includes("drive")));
  assert.ok(database.batches.at(-1)?.some((item) => item.sql.includes("'meeting.updated'")));
});

test("roster backup and restore retain label definitions, dated history, and attendance rules", async () => {
  const database = new FakeDatabase();
  database.lists.set("FROM members WHERE", []);
  database.lists.set("FROM member_labels WHERE", [{ id: "mentor:primary", installation_id: "primary", name: "Mentor", active: 1, formula_enabled: 1, created_by: null, created_at: "2026-01-01T00:00:00Z" }]);
  database.lists.set("FROM member_label_changes WHERE", []);
  database.lists.set("FROM label_weekly_targets WHERE", []);
  database.lists.set("FROM label_attendance_rules WHERE", [{ id: "class-rule", installation_id: "primary", label_id: "mentor:primary", starts_on: null, ends_on: null, rule_type: "weighted_percentage", threshold_percent: 75, meetings_per_week: null, created_by: null, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", excused_handling: "count_missed" }]);
  database.rows.set("SELECT attendance_recent_days AS recentDays", { recentDays: 30, policyActivatedOn: "2026-09-22" });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env; const cookie = await sessionCookie("admin");
  const exported = await worker.fetch(request("/admin/data/backup?scope=roster", undefined, { cookie }), env); assert.equal(exported.status, 200);
  const backup = await exported.json() as { format: string; formatVersion: number; schemaVersion: number; ownership: unknown; tables: Record<string, unknown[]>; attendanceRecentDays: number; attendancePolicyActivatedOn: string }; assert.equal(backup.schemaVersion, 58); assert.equal(backup.format, "lancerlogin-community-modular"); assert.equal(backup.formatVersion, 1); assert.ok(backup.ownership); assert.equal(backup.attendanceRecentDays, 30); assert.equal(backup.attendancePolicyActivatedOn, "2026-09-22");
  assert.deepEqual(Object.keys(backup.tables).sort(), ["label_attendance_rules", "label_weekly_targets", "member_label_changes", "member_labels", "members"]);
  assert.deepEqual(backup.tables.label_attendance_rules, [{ id: "class-rule", installation_id: "primary", label_id: "mentor:primary", starts_on: null, ends_on: null, rule_type: "weighted_percentage", threshold_percent: 75, meetings_per_week: null, created_by: null, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", excused_handling: "count_missed" }]);
  assert.equal((await worker.fetch(request("/admin/data/restore", { scope: "roster", confirmation: "RESTORE ROSTER", backup }, { cookie }), env)).status, 200);
  assert.ok(database.batches.at(-1)?.some((item) => item.sql.includes("INSERT INTO member_labels") && item.values.includes("Mentor")));
  assert.ok(database.batches.at(-1)?.some((item) => item.sql.includes("INSERT INTO label_attendance_rules") && item.values.includes("count_missed")));
  assert.ok(database.batches.at(-1)?.some((item) => item.sql.includes("attendance_policy_activated_on = ?") && item.values.includes("2026-09-22")));
  assert.ok(database.batches.at(-1)?.some((item) => item.sql.includes("DELETE FROM discord_label_role_mappings") && item.sql.includes("active = 0")));
  assert.ok(database.batches.at(-1)?.some((item) => item.sql.includes("'data.backup_restored'")));
});

test("installation backup retains Discord role mappings while roster backup omits provider role IDs", async () => {
  const database = new FakeDatabase(); const cookie = await sessionCookie("admin");
  seedInstallationBackupFoundation(database);
  database.lists.set("FROM discord_label_role_mappings WHERE", [{ installation_id: "primary", label_id: "label-1", guild_id: "123456789012345678", role_id: "423456789012345678", role_name: "FRC 321", created_by: null, created_at: "2026-09-23T00:00:00Z", sync_direction: "to_discord" }]);
  database.lists.set("FROM saved_report_views WHERE", [{ id: "report-1", installation_id: "primary", owner_user_id: "admin-1", scope: "shared", name: "Class attendance", definition_json: JSON.stringify(defaultReportDefinition(false)), revision: 1, created_by: "admin-1", updated_by: "admin-1", created_at: "2026-09-25T00:00:00Z", updated_at: "2026-09-25T00:00:00Z" }]);
  database.lists.set("FROM saved_report_tabs WHERE", [{ installation_id: "primary", user_id: "admin-1", report_view_id: "report-1", position: 0, pinned_at: "2026-09-25T00:00:00Z" }]);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const installation = await (await worker.fetch(request("/admin/data/backup?scope=installation", undefined, { cookie }), env)).json() as { schemaVersion: number; tables: Record<string, unknown[]> };
  const roster = await (await worker.fetch(request("/admin/data/backup?scope=roster", undefined, { cookie }), env)).json() as { tables: Record<string, unknown[]> };
  assert.equal(installation.schemaVersion, 58); assert.equal(installation.tables.discord_label_role_mappings.length, 1);
  assert.equal(installation.tables.saved_report_views.length, 1); assert.equal(installation.tables.saved_report_tabs.length, 1);
  assert.equal(Object.hasOwn(roster.tables, "discord_label_role_mappings"), false);
  assert.equal(Object.hasOwn(roster.tables, "saved_report_views"), false);
  const schema29 = structuredClone(installation) as { schemaVersion: number; tables: Record<string, Record<string, unknown>[]> }; schema29.schemaVersion = 29; omitContestResubmissionFields(schema29);
  const restored29 = await worker.fetch(request("/admin/data/restore", { scope: "installation", confirmation: "RESTORE INSTALLATION", backup: schema29 }, { cookie }), env); assert.equal(restored29.status, 200, await restored29.clone().text());
  const restored = await worker.fetch(request("/admin/data/restore", { scope: "installation", confirmation: "RESTORE INSTALLATION", backup: installation }, { cookie }), env);
  assert.equal(restored.status, 200, await restored.clone().text());
  assert.ok(database.batches.at(-1)?.some((item) => item.sql.includes("INSERT INTO discord_label_role_mappings") && item.values.includes("423456789012345678")));
  assert.ok(database.batches.at(-1)?.some((item) => item.sql.includes("INSERT INTO saved_report_views") && item.values.includes("Class attendance")));
  assert.ok(database.batches.at(-1)?.some((item) => item.sql.includes("INSERT INTO saved_report_tabs") && item.values.includes("report-1")));
});

test("custom report queries and exports apply current membership to past periods without label writes", async () => {
  const database = new FakeDatabase();
  seedPolicy(database, {
    members: [{ id: "member-1", memberId: "A-1", firstName: "Avery", lastName: "Stone", active: 1, attendanceRequiredFrom: "2020-09-01" }],
    labels: [{ id: "class", name: "Class", active: 1, formulaEnabled: 0 }],
    changes: [{ memberId: "member-1", labelId: "class", action: "add", effectiveDate: new Date().toISOString().slice(0, 10) }],
    rules: [{ id: "class-rule", labelId: "class", ruleType: "weighted_percentage", thresholdPercent: 75, excusedHandling: "exclude" }],
    meetings: [1, 2, 3].map((day) => ({ id: `meeting-${day}`, title: `Class ${day}`, startsAt: `2020-09-0${day}T18:00:00Z`, endsAt: `2020-09-0${day}T20:00:00Z`, required: 1, attendanceWeight: day === 1 ? 3 : day === 3 ? 2 : 1, audienceMode: "labels", isTest: 0 })),
    audience: [1, 2, 3].map((day) => ({ meetingId: `meeting-${day}`, labelId: "class" })),
    corrections: [{ meetingId: "meeting-1", memberId: "member-1", disposition: "present" }, { meetingId: "meeting-3", memberId: "member-1", disposition: "excused" }],
  });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const cookie = await sessionCookie("operator");
  const definition = { ...defaultReportDefinition(false), period: { type: "fixed", from: "2020-09-01", to: "2020-09-30" }, labelIds: ["class"], columns: [{ key: "core.member.name" }, { key: "attendance.member.regular-rate" }, { key: "attendance.policy.report-result", labelId: "class" }, { key: "attendance.policy.official-result", labelId: "class" }] };
  const query = async (overrides = {}) => {
    const result = await worker.fetch(request("/reports/query", { definition: { ...definition, ...overrides } }, { cookie }), env);
    assert.equal(result.status, 200, await result.clone().text());
    return await result.json() as { rows: { cells: Record<string, { text: string }> }[] };
  };
  const current = await query();
  assert.equal(current.rows[0].cells["attendance.member.regular-rate"].text, "50%");
  assert.equal(current.rows[0].cells["attendance.policy.report-result:class"].text, "Class: 75% · Met");
  assert.equal(current.rows[0].cells["attendance.policy.official-result:class"].text, "Class: Not enough meetings yet");
  assert.deepEqual((await query({ membership: "historical" })).rows, []);
  assert.equal((await query({ membership: "historical", labelIds: [] })).rows[0].cells["attendance.policy.report-result:class"].text, "Class: Not enough meetings yet");
  const summary = await worker.fetch(request("/exports/report.csv", { definition }, { cookie }), env);
  assert.equal(summary.status, 200);
  // Rates export as plain numbers with one decimal; the unit is in the header.
  assert.match(await summary.text(), /^Member,Overall rate \(%\),Class - Policy result,Class - Last 30 days: policy result\r\nAvery Stone,50\.0,Class: 75% · Met,Class: Not enough meetings yet/);
  const detail = await worker.fetch(request("/exports/report-detail.csv", { definition }, { cookie }), env);
  assert.equal(detail.status, 200);
  const lines = (await detail.text()).trim().split("\r\n");
  const headers = lines[0].split(","), first = lines[1].split(",");
  assert.equal(lines.length, 4);
  assert.equal(first[headers.indexOf("memberLabels")], "Class");
  assert.equal(first[headers.indexOf("regularEligible")], "true");
  assert.equal(first[headers.indexOf("regularRate")], "50");
  assert.equal(database.batches.length, 0);
  assert.ok(database.calls.every((call) => !/INSERT INTO member_label_changes|UPDATE member_label_changes|DELETE FROM member_label_changes/.test(call.sql)));
});

test("custom report exports include every filtered row and neutralize selected values", async () => {
  const database = new FakeDatabase(); seedPolicy(database, { members: [{ id: "member-1", memberId: "=MEMBER()", firstName: "+Avery", lastName: "Stone", email: "=EMAIL()", active: 1, attendanceRequiredFrom: "2026-01-01" }, { id: "member-2", memberId: "B-2", firstName: "Blair", lastName: "Baker", email: "blair@example.test", active: 1, attendanceRequiredFrom: "2026-01-01" }], meetings: [{ id: "meeting-1", title: "Studio, weekly", startsAt: "2026-09-01T20:00:00Z", endsAt: "2026-09-01T22:00:00Z", required: 1, attendanceWeight: 1, audienceMode: "all", isTest: 0 }] });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env; const definition = { ...defaultReportDefinition(false), columns: [{ key: "core.member.name" }, { key: "core.member.id" }, { key: "core.member.email" }], columnFilters: [{ column: { key: "core.member.name" as const }, operator: "contains" as const, value: "Avery" }], sort: { column: { key: "core.member.name" }, direction: "asc" as const } };
  assert.equal((await worker.fetch(request("/exports/report.csv", { definition }), env)).status, 401);
  const summary = await worker.fetch(request("/exports/report.csv", { definition }, { cookie: await sessionCookie("operator") }), env); assert.equal(summary.status, 200); const summaryCsv = await summary.text(); assert.match(summaryCsv, /Member,Member ID,Email/); assert.match(summaryCsv, /'\+Avery Stone,'=MEMBER\(\),'=EMAIL\(\)/); assert.doesNotMatch(summaryCsv, /Blair/);
  const detail = await worker.fetch(request("/exports/report-detail.csv", { definition }, { cookie: await sessionCookie("operator") }), env); assert.equal(detail.status, 200); const detailCsv = await detail.text(); assert.match(detailCsv, /"Studio, weekly"/); assert.doesNotMatch(detailCsv, /Blair/);
  assert.equal(database.calls.filter((call) => call.values.includes("report.exported")).length, 2);
});

test("custom reports filter on fields that aren't columns without extra queries, and return only displayed cells", async () => {
  const database = new FakeDatabase(); seedPolicy(database, { members: [{ id: "member-1", memberId: "T-001", firstName: "Test", lastName: "Student A", email: "student.a@example.test", active: 1, attendanceRequiredFrom: "2026-01-01" }, { id: "member-2", memberId: "T-002", firstName: "Test", lastName: "Student B", email: "student.b@example.test", active: 1, attendanceRequiredFrom: "2026-01-01" }], meetings: [{ id: "meeting-1", title: "Test meeting", startsAt: "2026-09-01T20:00:00Z", endsAt: "2026-09-01T22:00:00Z", required: 1, attendanceWeight: 1, audienceMode: "all", isTest: 0 }] });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env; const cookie = await sessionCookie("operator");
  const filter = { column: { key: "core.member.email" }, operator: "contains" as const, value: "student.b" };
  const hidden = { ...defaultReportDefinition(false), columns: [{ key: "core.member.name" }, { key: "core.member.id" }], columnFilters: [filter] };
  const shown = { ...hidden, columns: [...hidden.columns, { key: "core.member.email" }] };
  const run = async (definition: typeof hidden) => {
    const before = database.calls.length;
    const result = await worker.fetch(request("/reports/query", { definition }, { cookie }), env); assert.equal(result.status, 200, await result.clone().text());
    return { body: await result.json() as { definition: typeof hidden; columns: { id: string }[]; rows: { label: string; cells: Record<string, unknown> }[] }, queries: database.calls.length - before };
  };
  const filtered = await run(hidden); const visible = await run(shown);
  assert.deepEqual(filtered.body.rows.map((row) => row.label), ["Test Student B"]);
  assert.deepEqual(filtered.body.columns.map((column) => column.id), ["core.member.name", "core.member.id"]);
  assert.deepEqual(Object.keys(filtered.body.rows[0].cells).sort(), ["core.member.id", "core.member.name"]);
  assert.deepEqual(filtered.body.definition.columnFilters, [filter]);
  assert.deepEqual(visible.body.rows.map((row) => row.label), ["Test Student B"]);
  // The hidden field comes from the same source the displayed column would, so the query count is the same.
  assert.equal(filtered.queries, visible.queries);
  const csv = await (await worker.fetch(request("/exports/report.csv", { definition: hidden }, { cookie }), env)).text();
  assert.equal(csv, "Member,Member ID\r\nTest Student B,T-002\r\n");
});

test("schema 17 installation backups default fields added by parallel attendance and Discord upgrades", async () => {
  const database = new FakeDatabase(); const cookie = await sessionCookie("admin");
  seedInstallationBackupFoundation(database, [{ id: "admin-1", installation_id: "primary", email: null, local_username: "admin", password_hash: "hash", failed_login_count: 0, locked_until: null, role: "admin", active: 1, created_at: "2026-09-01T00:00:00Z", member_id: null, debug_mode: 1 }]);
  database.lists.set("FROM label_attendance_rules WHERE", [{ id: "class-rule", installation_id: "primary", label_id: "class", starts_on: null, ends_on: null, rule_type: "weighted_percentage", threshold_percent: 80, meetings_per_week: null, created_by: "admin-1", created_at: "2026-09-01T00:00:00Z", updated_at: "2026-09-01T00:00:00Z", excused_handling: "count_missed" }]);
  database.lists.set("FROM discord_attendance_notifications WHERE", [{ installation_id: "primary", meeting_id: "meeting-1", status: "delivered", message_id: "notice-1", attempts: 1, last_error: null, processed_at: "2026-09-01T22:00:00Z", updated_at: "2026-09-01T22:00:00Z", channel_id: "223456789012345678", expires_at: "2026-09-02T22:00:00Z", deleted_at: null, thread_created_at: "2026-09-01T22:01:00Z" }]);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const backup = await (await worker.fetch(request("/admin/data/backup?scope=installation", undefined, { cookie }), env)).json() as { schemaVersion: number; tables: Record<string, Record<string, unknown>[]> };
  backup.schemaVersion = 17; omitContestResubmissionFields(backup);
  delete backup.tables.users[0].debug_mode;
  delete backup.tables.label_attendance_rules[0].excused_handling;
  delete backup.tables.discord_attendance_notifications[0].thread_created_at;
  const restored = await worker.fetch(request("/admin/data/restore", { scope: "installation", confirmation: "RESTORE INSTALLATION", backup }, { cookie }), env);
  assert.equal(restored.status, 200, await restored.clone().text());
  const batch = database.batches.at(-1) ?? [];
  // The restored account's last backup column (debug_mode) defaults to 0; the session epoch the restore assigns follows it.
  const user = batch.find((item) => item.sql.startsWith("INSERT INTO users"))?.values ?? [];
  assert.equal(user.at(-2), 0); assert.ok(Number(user.at(-1)) > 0);
  assert.equal(batch.find((item) => item.sql.startsWith("INSERT INTO label_attendance_rules"))?.values.at(-1), "exclude");
  assert.equal(batch.find((item) => item.sql.startsWith("INSERT INTO discord_attendance_notifications"))?.values.at(-1), null);
});

test("schema 16 meeting restore defaults Discord thread tracking", async () => {
  const database = new FakeDatabase(); const cookie = await sessionCookie("admin");
  database.lists.set("FROM discord_attendance_notifications WHERE", [{ installation_id: "primary", meeting_id: "meeting-1", status: "delivered", message_id: "notice-1", attempts: 1, last_error: null, processed_at: "2026-09-01T22:00:00Z", updated_at: "2026-09-01T22:00:00Z", channel_id: "223456789012345678", expires_at: "2026-09-02T22:00:00Z", deleted_at: null }]);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const backup = await (await worker.fetch(request("/admin/data/backup?scope=meetings", undefined, { cookie }), env)).json() as { schemaVersion: number; tables: Record<string, unknown[]> };
  backup.schemaVersion = 16; omitContestResubmissionFields(backup);
  const restored = await worker.fetch(request("/admin/data/restore", { scope: "meetings", confirmation: "RESTORE MEETINGS", backup }, { cookie }), env);
  assert.equal(restored.status, 200, await restored.clone().text());
  assert.ok(database.batches.at(-1)?.some((item) => item.sql.includes("INSERT INTO discord_attendance_notifications") && item.values.at(-1) === null));
});

test("schema 14 roster restore converts prior weekly targets into current rules", async () => {
  const database = new FakeDatabase();
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const backup = { product: "LancerLogin", schemaVersion: 14, scope: "roster", exportedAt: "2026-09-01T00:00:00Z", tables: {
    members: [],
    member_labels: [{ id: "mentor", installation_id: "primary", name: "Mentor", active: 1, formula_enabled: 1, created_by: null, created_at: "2026-09-01T00:00:00Z" }],
    member_label_changes: [],
    label_weekly_targets: [{ id: "old-target", installation_id: "primary", label_id: "mentor", starts_on: "2026-09-01", ends_on: "2026-09-30", meetings_per_week: 1, created_by: null, created_at: "2026-09-01T00:00:00Z" }],
  } };
  const result = await worker.fetch(request("/admin/data/restore", { scope: "roster", confirmation: "RESTORE ROSTER", backup }, { cookie: await sessionCookie("admin") }), env);
  assert.equal(result.status, 200, await result.clone().text());
  assert.ok(database.batches.at(-1)?.some((item) => item.sql.includes("INSERT INTO label_attendance_rules") && item.values.includes("legacy:old-target") && item.values.includes("exclude")));
  assert.ok(database.batches.at(-1)?.some((item) => item.sql.includes("attendance_policy_activated_on = ?") && item.values.includes(new Date().toISOString().slice(0, 10))));
});

test("restore rejects a backup from another category before executing a batch", async () => {
  const database = new FakeDatabase(); const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const backup = { product: "LancerLogin", schemaVersion: 2, scope: "roster", exportedAt: "2026-09-01T00:00:00.000Z", tables: { members: [] } };
  const result = await worker.fetch(request("/admin/data/restore", { scope: "meetings", confirmation: "RESTORE MEETINGS", backup }, { cookie: await sessionCookie("admin") }), env); assert.equal(result.status, 400); assert.equal(database.batches.length, 0);
});

for (const scenario of ["update", "conflict", "retry"] as const) {
  test(`Google Calendar ${scenario} sends current title and clears removed notes`, async () => {
    const database = new FakeDatabase();
    const encrypted = await encryptIntegration({ clientId: "calendar-client", clientSecret: "calendar-secret", refreshToken: "calendar-refresh", calendarId: "calendar@example.test" }, sessionSecret);
    database.rows.set("google_calendar_enabled AS enabled", { ...encrypted, enabled: 1, authorizedAt: "2026-09-05", verifiedAt: "2026-09-05" });
    database.rows.set("SELECT title, notes, required, attendance_weight AS attendanceWeight FROM meetings", { title: "Renamed build meeting", notes: null, required: 1, attendanceWeight: 1 });
    database.lists.set("FROM google_calendar_operations o", [{ meetingId: "meeting-1", eventId: "ll1234", action: "upsert", startsAt: "2026-10-01T20:00:00Z", endsAt: "2026-10-01T21:00:00Z", status: "failed", attempts: 1, generation: 1, syncedAt: scenario === "update" ? "2026-09-05" : null }]);
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      if (String(input) === "https://oauth2.googleapis.com/token") return new Response(JSON.stringify({ access_token: "short-access-token" }));
      calls.push({ method: init?.method ?? "GET", body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ id: "ll1234" }), { status: scenario === "conflict" && init?.method === "POST" ? 409 : 200 });
    }) as typeof fetch;
    try {
      const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
      // Retry makes the failed operation due again without sending anything; the scheduled job then sends it.
      const result = await worker.fetch(request("/admin/integrations/google-calendar/retry", {}, { cookie: await sessionCookie("admin") }), env);
      assert.equal(result.status, 200);
      assert.equal((await result.json() as { synced: number }).synced, 0); assert.deepEqual(calls, []);
      await calendarDeliveryPass(env, "attendance.google-calendar");
      assert.deepEqual(calls.map(call => call.method), scenario === "conflict" ? ["POST", "PATCH"] : [scenario === "update" ? "PATCH" : "POST"]);
      for (const call of calls) {
        assert.equal(call.body.summary, "Renamed build meeting");
        assert.equal(call.body.description, "Audience: All\nAttendance: Required (weight 1)");
        assert.deepEqual(call.body.start, { dateTime: "2026-10-01T20:00:00Z" });
        assert.equal("attendees" in call.body, false);
      }
    } finally { globalThis.fetch = original; }
  });
}

test("unchanged but deleted Discord status is recreated only after verifying its tracked ID", async () => {
  const database = new FakeDatabase();
  const encrypted = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678" }, sessionSecret);
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...encrypted, verifiedAt: "2026-08-30T00:01:00Z", enabled: 1 });
  database.rows.set("FROM integration_state", { externalId: "deleted-status", contentHash: createHash("sha256").update("No kiosk is paired.").digest("base64url") });
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
  const originalFetch = globalThis.fetch; const methods: string[] = [];
  globalThis.fetch = async (input, init) => {
    methods.push(String(init?.method));
    if (init?.method === "GET") {
      assert.match(String(input), /\/messages\/deleted-status$/);
      return new Response(JSON.stringify({ code: 10_008, message: "Unknown Message" }), { status: 404 });
    }
    assert.equal(init?.method, "POST"); assert.match(String(input), /\/channels\/223456789012345678\/messages$/);
    return new Response(JSON.stringify({ id: "replacement-status" }));
  };
  try {
    const result = await worker.fetch(request("/discord/kiosk-status", {}, { cookie: await sessionCookie("operator") }), env);
    assert.equal(result.status, 200); const body = await result.json() as { changed: boolean; messageUrl: string };
    assert.equal(body.changed, true); assert.match(body.messageUrl, /\/replacement-status$/); assert.deepEqual(methods, ["GET", "POST"]);
  } finally { globalThis.fetch = originalFetch; }
});

test("Discord calendar delivery skips an unsynced started meeting without creating an event and updates a tracked active event without changing its start", async () => {
  for (const eventId of [null, "event-1"]) {
    const database = new FakeDatabase(); await configureDiscordCalendar(database);
    database.rows.set("FROM meetings WHERE", { id: "meeting-1", title: "Current studio", startsAt: new Date(Date.now() - 600_000).toISOString(), endsAt: new Date(Date.now() + 600_000).toISOString(), notes: "Bring tools" });
    database.rows.set("SELECT event_id AS eventId, active FROM discord_calendar_event_mappings", { eventId, active: 1 });
    database.lists.set("FROM discord_calendar_operations o", [{ meetingId: "meeting-1", generation: 1, action: "upsert", status: "failed", attempts: 1, revision: 1, actorUserId: "operator-1" }]);
    const originalFetch = globalThis.fetch; const methods: string[] = [];
    globalThis.fetch = async (input, init) => {
      if (!isDiscordCalendarRequest(String(input))) return Response.json({ id: "message-1" });
      methods.push(String(init?.method));
      if (init?.method === "GET") return new Response(JSON.stringify([]));
      assert.equal(init?.method, "PATCH"); const payload = JSON.parse(String(init?.body));
      assert.equal(payload.scheduled_start_time, undefined); assert.equal(payload.name, "Current studio"); assert.equal(payload.description, "Audience: All\nAttendance: Optional\n\nBring tools");
      return new Response(JSON.stringify({ id: eventId }));
    };
    try {
      const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database } as unknown as Env;
      // A meeting under way can still be queued: only an ended meeting is refused.
      await queueDiscordCalendarSync(env, database, () => methods.length);
      await calendarDeliveryPass(env, "attendance.discord-calendar");
      assert.deepEqual(discordCalendarFailures(database), []);
      const writes = [...database.calls, ...database.batches.flat()];
      if (eventId) {
        assert.deepEqual(methods, ["PATCH"]);
        assert.ok(writes.some((call) => call.sql.startsWith("UPDATE discord_calendar_event_mappings SET event_id = ?") && call.values[0] === "event-1" && call.sql.includes("last_error = NULL")));
      } else {
        // No event is created for a meeting that has started: after looking for one created earlier, the operation is
        // settled with no error and the mapping gets no event.
        assert.deepEqual(methods, ["GET"]);
        assert.ok(writes.some((call) => call.sql.startsWith("UPDATE discord_calendar_operations SET status = CASE WHEN revision = ? THEN 'delivered'") && call.sql.includes("last_error = NULL") && call.values.includes("meeting-1")));
        assert.equal(writes.some((call) => call.sql.startsWith("UPDATE discord_calendar_event_mappings SET event_id = ?")), false);
      }
    } finally { globalThis.fetch = originalFetch; }
  }
});

test("contest backups retain rejected submission history, default schema40 and reject malformed history before writes", async () => {
  const database = new FakeDatabase(); seedInstallationBackupFoundation(database);
  const cookie = await sessionCookie("admin");
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const history = JSON.stringify([{ messageId: "original-message", createdAt: "2026-10-15T10:00:00Z", status: "rejected", resolvedBy: "admin-1", resolvedAt: "2026-10-15T11:00:00Z", reviewNote: "Original review", submittedByDiscordUserId: "synthetic-discord" }]);
  database.lists.set("FROM discord_attendance_contests WHERE", [{ installation_id: "primary", meeting_id: "meeting", member_id: "member", message_id: "new-message", status: "open", resolved_by: null, resolved_at: null, created_at: "2026-10-15T12:00:00Z", submitted_by_discord_user_id: "synthetic-discord", review_note: null, prior_reviews_json: history }]);
  const backup = await (await worker.fetch(request("/admin/data/backup?scope=meetings", undefined, { cookie }), env)).json() as any;
  assert.equal(backup.schemaVersion, 58); assert.equal(backup.tables.discord_attendance_contests[0].prior_reviews_json, history);
  const restore = (value: unknown) => worker.fetch(request("/admin/data/restore", { scope: "meetings", confirmation: "RESTORE MEETINGS", backup: value }, { cookie }), env);
  const restored = await restore(backup); assert.equal(restored.status, 200, await restored.clone().text());
  assert.ok(database.batches.at(-1)?.some(call => call.sql.includes("INSERT INTO discord_attendance_contests") && call.values.includes(history)));
  const legacy = structuredClone(backup); legacy.schemaVersion = 40; omitContestResubmissionFields(legacy);
  const old = await restore(legacy); assert.equal(old.status, 200, await old.clone().text());
  assert.ok(database.batches.at(-1)?.some(call => call.sql.includes("INSERT INTO discord_attendance_contests") && call.values.at(-1) === "[]"));
  for (const invalid of ["{}", "[null]", '[{"status":"rejected","reviewNote":{}}]']) {
    const bad = structuredClone(backup); bad.tables.discord_attendance_contests[0].prior_reviews_json = invalid;
    const before = database.batches.length; assert.equal((await restore(bad)).status, 400); assert.equal(database.batches.length, before);
  }
});

test("retained scan review routes require an active Admin, dashboard origin and enabled Attendance", async () => {
  const database = new FakeDatabase(), admin = await sessionCookie("admin"), operator = await sessionCookie("operator");
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const listing = "/admin/kiosks/scan-reviews", review = "/admin/kiosks/kiosk-a/scan-reviews/synthetic-scan/review";
  database.lists.set("FROM kiosk_scan_reviews r JOIN kiosks", [{ kioskId: "kiosk-a", kioskName: "Synthetic kiosk", evidence: JSON.stringify({ eventId: "synthetic-scan", memberId: "synthetic-member", occurredAt: "2020-01-01T07:00:00Z", reasonCode: "clock_unverified", httpStatus: null }), reviewStatus: "open", reviewedAt: null, reviewNote: null, receivedAt: "2026-10-25T10:00:00Z" }]);
  database.lists.set("AS recorded FROM kiosk_scan_reviews", [{ status: "reviewed", recorded: 1 }]);
  assert.equal((await worker.fetch(request(listing), env)).status, 401);
  assert.equal((await worker.fetch(request(listing, undefined, { cookie: operator }), env)).status, 403);
  const listed = await worker.fetch(request(listing, undefined, { cookie: admin }), env);
  assert.equal(listed.status, 200); assert.equal(listed.headers.get("cache-control"), "no-store");
  assert.equal((await listed.json() as any).records[0].reasonCode, "clock_unverified");
  assert.equal((await worker.fetch(request(listing + "?offset=-1", undefined, { cookie: admin }), env)).status, 400);
  assert.equal((await worker.fetch(request(listing + "?status=invalid", undefined, { cookie: admin }), env)).status, 400);
  const mutation = (cookie: string, origin?: string, note = "Corrected attendance separately") => new Request("https://api.example.test" + review, { method: "POST", headers: { cookie, "content-type": "application/json", ...(origin ? { origin } : {}) }, body: JSON.stringify({ note }) });
  const readBatches = database.batches.length;
  assert.equal((await worker.fetch(mutation(operator, env.ALLOWED_ORIGIN), env)).status, 403);
  assert.equal((await worker.fetch(mutation(admin), env)).status, 403);
  assert.equal((await worker.fetch(mutation(admin, "https://untrusted.example.test"), env)).status, 403);
  assert.equal((await worker.fetch(mutation(admin, env.ALLOWED_ORIGIN, " "), env)).status, 400);
  assert.equal(database.batches.length, readBatches);
  const note = "Checked the retained scan.\nAttendance corrected separately.";
  const saved = await worker.fetch(mutation(admin, env.ALLOWED_ORIGIN, note), env); assert.equal(saved.status, 200, await saved.clone().text());
  assert.ok(database.batches.at(-1)?.some(call => call.sql.includes("UPDATE kiosk_scan_reviews") && call.values.includes(note)));
  assert.ok(database.batches.at(-1)?.some(call => call.sql.includes("kiosk.scan_reviewed")));
  assert.equal(database.batches.at(-1)?.some(call => /attendance_events|attendance_corrections/.test(call.sql)), false);
  const before = database.batches.length;
  database.rows.set("SELECT m.generation FROM users u", null);
  assert.equal((await worker.fetch(request(listing, undefined, { cookie: admin }), env)).status, 403);
  assert.equal((await worker.fetch(mutation(admin, env.ALLOWED_ORIGIN), env)).status, 403);
  assert.equal(database.batches.length, before);
});

test("bulk scan dismissal requires Admin authority, exact origin and enabled Attendance", async () => {
  const database = new FakeDatabase(), admin = await sessionCookie("admin"), operator = await sessionCookie("operator");
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const post = (cookie: string, origin?: string, records: unknown = [{ kioskId: "kiosk-a", eventId: "scan-a" }]) => new Request("https://api.example.test/admin/kiosks/scan-reviews/review", { method: "POST", headers: { cookie, "content-type": "application/json", ...(origin ? { origin } : {}) }, body: JSON.stringify({ records, note: "Checked retained evidence.\nAttendance unchanged." }) });
  assert.equal((await worker.fetch(post("", env.ALLOWED_ORIGIN), env)).status, 401);
  assert.equal((await worker.fetch(post(operator, env.ALLOWED_ORIGIN), env)).status, 403);
  assert.equal((await worker.fetch(post(admin), env)).status, 403);
  assert.equal((await worker.fetch(post(admin, "https://untrusted.example.test"), env)).status, 403);
  assert.equal((await worker.fetch(post(admin, env.ALLOWED_ORIGIN, []), env)).status, 400);
  assert.equal(database.batches.length, 0);
  const response = await worker.fetch(post(admin, env.ALLOWED_ORIGIN), env);
  assert.equal(response.status, 200, await response.clone().text());
  assert.ok(database.batches.at(-1)?.some(call => call.sql.includes("scan-review-admin")));
  assert.equal(database.batches.at(-1)?.some(call => /attendance_events|attendance_corrections/.test(call.sql)), false);
  const before = database.batches.length;
  database.rows.set("SELECT m.generation FROM users u", null);
  assert.equal((await worker.fetch(post(admin, env.ALLOWED_ORIGIN), env)).status, 403);
  assert.equal(database.batches.length, before);
});

test("retained scan upload binds authority to the authenticated kiosk and rejects disabled or malformed requests", async () => {
  const database = new FakeDatabase();
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, DB: database } as unknown as Env;
  const record = { eventId: "synthetic-scan", memberId: "synthetic-member", occurredAt: "2020-01-01T07:00:00Z", reasonCode: "clock_unverified", httpStatus: null, reviewStatus: "open" };
  const upload = (body: unknown = { records: [record] }, token?: string) => new Request("https://api.example.test/kiosk/scan-reviews", { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) }, body: JSON.stringify(body) });
  assert.equal((await worker.fetch(upload(), env)).status, 401);
  assert.equal((await worker.fetch(upload(undefined, "invalid"), env)).status, 401);
  database.rows.set("FROM kiosks WHERE", { id: "kiosk-a", name: "Synthetic kiosk", pairingId: "pair-a", pairingBound: 1 });
  assert.equal((await worker.fetch(upload({ records: [{ ...record, fingerprint: "forbidden" }] }, "paired-token"), env)).status, 400);
  assert.equal((await worker.fetch(upload({ records: [record], kioskId: "other-kiosk" }, "paired-token"), env)).status, 400);
  assert.equal(database.batches.length, 0);
  database.lists.set("SELECT r.event_id AS eventId,r.review_status AS reviewStatus", [{ eventId: "synthetic-scan", reviewStatus: "reviewed" }]);
  const result = await worker.fetch(upload(undefined, "paired-token"), env); assert.equal(result.status, 200, await result.clone().text());
  assert.deepEqual(await result.json(), { reviews: [{ eventId: "synthetic-scan", reviewStatus: "reviewed" }] });
  const transaction = database.batches.at(-1)!;
  assert.ok(transaction.some(call => call.sql.includes("token_hash=?") && call.values.includes(createHash("sha256").update("paired-token").digest("base64url"))));
  assert.ok(transaction.some(call => call.sql.includes("INSERT INTO kiosk_scan_reviews") && call.values[0] === "kiosk-a"));
  assert.equal(transaction.some(call => /attendance_events|attendance_corrections/.test(call.sql)), false);
  database.rows.set("SELECT m.generation FROM platform_modules m", null);
  const before = database.batches.length;
  assert.equal((await worker.fetch(upload(undefined, "paired-token"), env)).status, 409);
  assert.equal(database.batches.length, before);
});
