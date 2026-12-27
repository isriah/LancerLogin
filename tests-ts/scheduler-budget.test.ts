// The scheduled pass's shared budget: counting, deferral of jobs it cannot cover, and the rotating job order.
import test from "node:test";
import assert from "node:assert/strict";
import worker, { registeredCoreSchedulerJobs, registeredModuleSchedulerJobs, type Env } from "../apps/api/src/index.ts";
import { FREE_PLAN_SUBREQUESTS, SchedulerBudget, SchedulerBudgetError, passSlot, rotateJobs, scheduledPassLimits, scheduledSliceLimits } from "../apps/api/src/scheduler-budget.ts";
import { encryptIntegration } from "../apps/api/src/integration-crypto.ts";
import { FakeDatabase, sessionSecret } from "./fixtures/worker-fake-database.ts";

const jobIds = [...registeredCoreSchedulerJobs, ...registeredModuleSchedulerJobs].map((job) => job.id);
type Controller = { cron: string; scheduledTime?: number };

test("the pass budget counts every query and batch once and stops below the Free plan's limits", async () => {
  const budget = new SchedulerBudget({ total: 7, reserve: 0, d1: 5, external: 2 });
  const database = new FakeDatabase(); const db = budget.database(database as never);
  await db.prepare("SELECT 1").first(); await db.prepare("SELECT 2").bind(1).all(); await db.prepare("UPDATE x SET y = 1").run();
  // The fake records a batch that writes in `batches` (an all-read batch is recorded as separate reads).
  await db.batch([db.prepare("SELECT 3"), db.prepare("UPDATE z SET a = 4")]);
  assert.equal(budget.d1, 4, "a batch is one query");
  assert.equal(database.batches.at(-1)?.length, 2, "the batch reaches D1 with the original statements");
  assert.equal(budget.allows({ d1: 1 }), true); assert.equal(budget.allows({ d1: 2 }), false);
  budget.chargeExternal(2);
  assert.equal(budget.allows({ external: 1 }), false); assert.equal(budget.allows({}), true);
  budget.defer("example.job");
  assert.deepEqual(budget.snapshot(), { d1Queries: 4, externalRequests: 2, deferred: ["example.job"] });
});

test("D1 queries and provider requests share one limit of 50, with headroom, in a cron pass and in a slice", () => {
  // Cloudflare documents 50 subrequests per invocation on Workers Free, D1 queries included; the budget takes the
  // strict reading that queries and outbound requests draw on the same 50.
  assert.equal(FREE_PLAN_SUBREQUESTS, 50);
  // The cron invocation makes one request outside its pass (it tells a bound Durable Object to stand down).
  assert.ok(scheduledPassLimits.total + 1 < FREE_PLAN_SUBREQUESTS, "a cron pass leaves headroom under the limit");
  assert.ok(scheduledSliceLimits.total < scheduledPassLimits.total, "a slice is smaller than a pass");
  for (const limits of [scheduledPassLimits, scheduledSliceLimits]) {
    assert.ok(limits.reserve >= 1, "room is kept for the closing write");
    assert.ok(limits.d1 <= limits.total && limits.external <= limits.total);
    const budget = new SchedulerBudget(limits);
    // A mix of the two kinds is refused at the shared total, well before either would reach its own cap.
    const half = Math.floor((limits.total - limits.reserve) / 2);
    assert.equal(budget.allows({ d1: Math.min(half, limits.d1), external: Math.min(half, limits.external) }), true);
    assert.equal(budget.allows({ d1: limits.total - limits.reserve, external: 1 }), false, "one over the shared total");
  }
});

test("the budget refuses a query or request past its limit before it is sent, and keeps its reserve for the closing write", async () => {
  const budget = new SchedulerBudget({ total: 6, reserve: 2, d1: 6, external: 6 });
  const database = new FakeDatabase(); const db = budget.database(database as never);
  await db.prepare("SELECT 1").first(); await db.prepare("SELECT 2").first(); budget.chargeExternal(); budget.chargeExternal();
  assert.equal(budget.allows({ d1: 1 }), false, "the jobs' share is used up");
  // A job whose estimate was too low is stopped here, not by the platform failing the whole invocation.
  await assert.rejects(db.prepare("SELECT 3").first(), SchedulerBudgetError);
  await assert.rejects(db.prepare("UPDATE x SET y = 1").run(), SchedulerBudgetError);
  await assert.rejects(db.batch([db.prepare("UPDATE x SET y = 2")]), SchedulerBudgetError);
  assert.throws(() => budget.chargeExternal(), SchedulerBudgetError);
  assert.equal(database.calls.length, 2, "a refused query never reaches D1");
  assert.equal(budget.refused, 4); assert.equal(budget.used, 4);
  // The closing state write uses the reserve, so a busy pass still records what it did.
  budget.close();
  await db.prepare("UPDATE platform_scheduler_state SET jobs_json = '{}'").run(); await db.prepare("SELECT 4").first();
  assert.equal(budget.used, 6);
  await assert.rejects(db.prepare("SELECT 5").first(), SchedulerBudgetError, "and never more than the total");
});

test("each slot starts the job order one job later and every job leads one slot in turn", () => {
  const jobs = ["a", "b", "c", "d"];
  assert.deepEqual(rotateJobs(jobs, 0), ["a", "b", "c", "d"]);
  assert.deepEqual(rotateJobs(jobs, 1), ["b", "c", "d", "a"]);
  assert.deepEqual(rotateJobs(jobs, 6), ["c", "d", "a", "b"]);
  assert.deepEqual(rotateJobs(jobs, -1), ["d", "a", "b", "c"]);
  assert.deepEqual(rotateJobs([], 3), []);
  assert.deepEqual(new Set(Array.from({ length: jobs.length }, (_, slot) => rotateJobs(jobs, slot)[0])), new Set(jobs));
  assert.equal(passSlot(Date.parse("2026-11-03T12:04:59Z")), passSlot(Date.parse("2026-11-03T12:00:00Z")));
  assert.equal(passSlot(Date.parse("2026-11-03T12:05:00Z")), passSlot(Date.parse("2026-11-03T12:00:00Z")) + 1);
});

async function configuredDatabase() {
  const database = new FakeDatabase();
  const discord = await encryptIntegration({ botToken: "discord-secret", guildId: "123456789012345678", channelId: "223456789012345678", publicKey: "a".repeat(64) }, sessionSecret);
  database.rows.set("FROM encrypted_integrations", { id: "discord-1", ...discord, updatedAt: "2026-08-30T00:00:00Z", verifiedAt: "2026-08-30T00:01:00Z", enabled: 1 });
  database.rows.set("discord_channel_manager_enabled AS enabled", { enabled: 0 });
  return database;
}
const environment = (database: FakeDatabase) => ({ APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: database }) as unknown as Env;
async function scheduled(env: Env, controller: Controller) {
  const originalFetch = globalThis.fetch; const originalLog = console.log; const logs: string[] = []; const outbound: string[] = [];
  globalThis.fetch = async (input) => { outbound.push(String(input)); return Response.json({ id: "message-1", access_token: "synthetic-access-token", expires_in: 3600 }); };
  console.log = (line: unknown) => { logs.push(String(line)); };
  try { await worker.scheduled(controller as never, env); } finally { globalThis.fetch = originalFetch; console.log = originalLog; }
  return { logs, outbound };
}

test("an idle pass reads maintenance, module state and each integration record once for all its jobs", async () => {
  const database = await configuredDatabase();
  const { logs } = await scheduled(environment(database), { cron: "*/5 * * * *", scheduledTime: 0 });
  const queries = [...database.calls, ...database.batches.map((batch) => batch[0]!)];
  const count = (fragment: string) => [...database.calls, ...database.batches.flat()].filter((call) => call.sql.includes(fragment)).length;
  assert.equal(count("FROM web_update_requests WHERE installation_id = 'primary' AND maintenance = 1"), 1, "once, batched with module and scheduler state, before any job");
  assert.equal(count("FROM platform_scheduler_state"), 1, "scheduler state is read once");
  assert.equal(count("FROM platform_modules m"), 1, "one read of every runnable module");
  assert.equal(count("FROM encrypted_integrations i"), 1, "Discord's record is read once and shared");
  // Housekeeping removes old PIN requests, label previews and report ids in the batch that removes used kiosk codes.
  const pruning = database.batches.filter((batch) => batch.some((call) => call.sql.includes("DELETE FROM pin_setup_requests")));
  assert.equal(pruning.length, 1, "one clean-up batch per pass");
  for (const table of ["pin_setup_requests", "discord_label_two_way_previews", "kiosk_pin_failure_reports", "discord_kiosk_codes"]) assert.equal(pruning[0]!.filter((call) => call.sql.includes(`DELETE FROM ${table}`)).length, 1, table);
  assert.equal(database.calls.some((call) => call.sql.includes("DELETE FROM discord_kiosk_codes")), false, "and no query of its own for the codes");
  // People matching's job (core.notion-people) is switched off here and ends after its one opening batch of two reads,
  // which this fake records as two: a single D1 query on a real database.
  assert.equal(count("FROM notion_people_settings"), 1); assert.equal(count("FROM notion_people_sync"), 1);
  // The check-in message job opens the same way, with one batch of three reads recorded as three.
  assert.ok(queries.length < 35, `an idle pass costs ${queries.length} D1 queries`);
  assert.deepEqual(logs, [], "nothing is deferred while the pass is idle");
});

test("jobs the pass budget cannot cover are deferred and logged, and a later slot runs them first", async () => {
  const database = await configuredDatabase(); const now = Date.now();
  const google = await encryptIntegration({ clientId: "calendar-client", clientSecret: "calendar-secret", refreshToken: "calendar-refresh", calendarId: "calendar@example.test" }, sessionSecret);
  database.rows.set("google_calendar_enabled AS enabled", { ...google, enabled: 1, authorizedAt: "2026-09-05", verifiedAt: "2026-09-05" });
  database.rows.set("late_scan_minutes AS lateScanMinutes, discord_contest_window_hours", { lateScanMinutes: 30, contestWindowHours: 24 });
  database.rows.set("anomaly_late_threshold_minutes AS anomalyLateThresholdMinutes", { lateScanMinutes: 30, anomalyLateThresholdMinutes: 10, anomalyEarlyThresholdMinutes: 10, enabled: 1, channelId: "323456789012345678", enabledAt: new Date(now - 24 * 3_600_000).toISOString() });
  const past = Array.from({ length: 4 }, (_, index) => ({ id: `meeting-${index + 1}`, title: `Test Meeting ${index + 1}`, startsAt: new Date(now - (4 + index) * 3_600_000).toISOString(), endsAt: new Date(now - (3 + index) * 3_600_000).toISOString() }));
  database.rows.set("SELECT title, notes, required, attendance_weight AS attendanceWeight FROM meetings", { title: "Test Meeting", notes: null, required: 1, attendanceWeight: 1 });
  // A Google Calendar backlog large enough to use most of a pass, and anomaly reports waiting behind it.
  database.lists.set("FROM google_calendar_operations o", past.map((meeting) => ({ meetingId: meeting.id, eventId: `event-${meeting.id}`, action: "upsert", startsAt: meeting.startsAt, endsAt: meeting.endsAt, status: "pending", attempts: 0, syncedAt: "2026-09-06", generation: 1 })));
  database.lists.set("LEFT JOIN discord_anomaly_reports", past);
  database.lists.set("SELECT m.external_id AS memberId", (_sql: string, values: unknown[]) => { const meeting = past.find((item) => values.includes(item.id)) ?? past[0]!; return [{ memberId: "TEST-A", firstName: "Test Student", lastName: "A", checkedInAt: new Date(Date.parse(meeting.startsAt) + 20 * 60_000).toISOString(), checkedOutAt: meeting.endsAt }]; });
  database.lists.set("LEFT JOIN discord_attendance_notifications", []);
  const env = environment(database);
  const googleFirst = jobIds.indexOf("attendance.google-calendar");
  const passes: { deferred: string[]; d1: number; external: number; reports: number; closed: boolean }[] = [];
  for (const slot of [googleFirst, googleFirst + 1, googleFirst + 2, googleFirst + 3, googleFirst + 4]) {
    const before = database.calls.length + database.batches.length;
    const { logs, outbound } = await scheduled(env, { cron: "*/5 * * * *", scheduledTime: slot * 300_000 });
    const deferredLog = logs.map((line) => JSON.parse(line) as { event: string; deferred: string[] }).find((entry) => entry.event === "scheduler_jobs_deferred");
    // The pass's last query is its closing state write: a busy pass still records what its jobs did.
    passes.push({ deferred: deferredLog?.deferred ?? [], d1: database.calls.length + database.batches.length - before, external: outbound.length, reports: outbound.filter((url) => url.endsWith("/channels/323456789012345678/messages")).length, closed: Boolean(database.calls.at(-1)?.sql.startsWith("INSERT INTO platform_scheduler_state")) });
  }
  assert.ok(passes.some((pass) => pass.external > 0 && pass.d1 > 20), `the backlog makes a busy pass: ${JSON.stringify(passes)}`);
  // D1 queries and provider requests together, the worst case of a cron pass with a backlog in every job.
  assert.ok(passes.every((pass) => pass.d1 + pass.external <= scheduledPassLimits.total), `every pass stays within ${scheduledPassLimits.total} subrequests in all: ${JSON.stringify(passes)}`);
  assert.ok(passes.every((pass) => pass.closed), `every pass writes its closing state: ${JSON.stringify(passes)}`);
  assert.ok(passes[0]!.deferred.length > 0, "the first pass defers the jobs it cannot cover, and says so");
  assert.ok(passes.some((pass) => pass.reports > 0), "a later slot reaches the anomaly reports the first pass deferred");
});
