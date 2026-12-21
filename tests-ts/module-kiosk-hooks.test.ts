// quick-check: covers apps/api/src/module-kiosk-hooks.ts
// Module hooks on kiosk scans (module SDK 1.13.0): which modules Core calls, the time limits, failing open, the text
// Core lets through, and the Worker's check-in notices, check-out warnings and refusals on a real migrated database.
// All data is synthetic.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import worker, { type Env } from "../apps/api/src/index.ts";
import { createSessionCodec } from "../apps/api/src/runtime-security.ts";
import { apiModules } from "../apps/api/src/worker/module-runtime.ts";
import { kioskBlockApplies, kioskCheckInNotices, kioskCheckOutDecision, kioskNoticeFrom, type KioskHookModule, type KioskScanInput } from "../apps/api/src/module-kiosk-hooks.ts";
import type { KioskScanContext, ModuleKioskHooks } from "../apps/api/src/module-contributions.ts";
import type { D1Database } from "../apps/api/src/d1-usage.ts";
import { InstallationSeed, TestD1Database } from "./fixtures/d1-database.ts";
import { bundledModuleRegistry } from "../packages/shared/src/module-platform.ts";

const input: KioskScanInput = { installationId: "primary", memberId: "member-a", meeting: { id: "meeting", title: "Test Evening Build", startsAt: "2026-11-18T23:00:00.000Z", endsAt: "2026-11-19T01:00:00.000Z", required: true }, occurredAt: "2026-11-18T23:30:00.000Z", localDate: "2026-11-18", timeZone: "America/New_York" };
const unusedDatabase = { prepare() { throw new Error("No query expected"); }, batch() { throw new Error("No query expected"); } } as unknown as D1Database;
const scoped = (_db: D1Database, moduleId: string, generation: number) => ({ moduleId, generation }) as unknown as D1Database;
function options(generations: Record<string, number>, logs: unknown[] = []) {
  return { generations: new Map(Object.entries(generations)), scopedDatabase: scoped, log: (entry: unknown) => { logs.push(entry); }, limits: { hookMs: 40, totalMs: 70 } };
}
const hooks = (moduleId: string, kiosk: ModuleKioskHooks): KioskHookModule => ({ moduleId, kiosk });
const never = () => new Promise<never>(() => undefined);

test("a module's text is plain, cut to a 60-character title and two lines of 80, and markup stays as written", () => {
  assert.deepEqual(kioskNoticeFrom({ title: "  Your chore today:\n Classroom ", lines: ["Area:\tClassroom", "", "  "] }), { title: "Your chore today: Classroom", lines: ["Area: Classroom"] });
  const long = kioskNoticeFrom({ title: "T".repeat(90), lines: ["L".repeat(100), "second", "third"] })!;
  assert.equal(Array.from(long.title).length, 60);
  assert.ok(long.title.endsWith("…"));
  assert.deepEqual(long.lines.map((line) => Array.from(line).length), [80, 6]);
  // Text is shown as text on the kiosk, so Core neither strips nor escapes markup: it arrives exactly as written.
  assert.deepEqual(kioskNoticeFrom({ title: "<img src=x onerror=alert(1)>", lines: ["<b>bold</b>"] }), { title: "<img src=x onerror=alert(1)>", lines: ["<b>bold</b>"] });
  // A cut never splits a character made of two UTF-16 units.
  assert.equal(Array.from(kioskNoticeFrom({ title: "\u{1F9F9}".repeat(70), lines: [] })!.title).length, 60);
  for (const malformed of [undefined, null, "text", { title: 5, lines: [] }, { title: "Title" }, { title: "Title", lines: "line" }, { title: "Title", lines: [5] }, { title: " \n ", lines: [] }]) assert.equal(kioskNoticeFrom(malformed), undefined, JSON.stringify(malformed));
});

test("check-in hooks run for enabled, set-up modules in module order, with their scoped database, at most two notices", async () => {
  const seen: { moduleId: string; context: KioskScanContext }[] = [];
  const notice = (moduleId: string, title: string) => hooks(moduleId, { checkIn: async (context) => { seen.push({ moduleId, context }); return { title, lines: [] }; } });
  const modules = [notice("alpha", "First"), hooks("plain", {}), notice("disabled", "Never"), notice("beta", "Second"), notice("gamma", "Third")];
  const notices = await kioskCheckInNotices(unusedDatabase, modules, input, options({ alpha: 3, beta: 1, gamma: 1, plain: 1 }));
  assert.deepEqual(notices, [{ moduleId: "alpha", title: "First", lines: [] }, { moduleId: "beta", title: "Second", lines: [] }]);
  // The disabled module is not called, and once two notices are in, neither is the next module.
  assert.deepEqual(seen.map((item) => item.moduleId), ["alpha", "beta"]);
  assert.deepEqual(seen[0]!.context.db, { moduleId: "alpha", generation: 3 });
  const { db: _db, ...context } = seen[0]!.context;
  assert.deepEqual(context, input);
  assert.ok(Object.isFrozen(seen[0]!.context) && Object.isFrozen(seen[0]!.context.meeting));
  // No module with the hook: not even the read of which modules are enabled.
  assert.deepEqual(await kioskCheckInNotices(unusedDatabase, [hooks("plain", {}), { moduleId: "none" }], input), []);
  assert.deepEqual(await kioskCheckOutDecision(unusedDatabase, [hooks("plain", { checkIn: async () => undefined })], input), { notices: [], woken: [] });
});

test("a hook that throws, hangs or answers badly counts as no notice or allow, and is logged without member data", async (t: TestContext) => {
  // A fake clock for the time limits: time moves only when the test moves it, so a loaded machine cannot run a hook
  // past its limit or the total early (this once failed under load with real timers).
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const settle = async <T>(work: Promise<T>): Promise<T> => {
    let done = false;
    work.then(() => { done = true; }, () => { done = true; });
    // Let every pending step run, then move the clock 10 ms; bounded, so a hang fails the test instead of stalling it.
    for (let step = 0; !done && step < 100; step++) {
      await new Promise((resolve) => setImmediate(resolve));
      if (!done) t.mock.timers.tick(10);
    }
    return work;
  };
  const logs: unknown[] = [];
  const started: string[] = [];
  const modules = [
    hooks("throws", { checkIn: async () => { started.push("throws"); throw new Error("Test Student A has no chore"); }, checkOut: async () => { throw new Error("Test Student A"); } }),
    hooks("malformed", { checkIn: async () => { started.push("malformed"); return { title: 42 } as never; }, checkOut: async () => ({ outcome: "block" }) as never }),
    hooks("hangs", { checkIn: async () => { started.push("hangs"); return never(); }, checkOut: never }),
    hooks("late", { checkIn: async () => { started.push("late"); return never(); }, checkOut: never }),
    hooks("skipped", { checkIn: async () => { started.push("skipped"); return { title: "Too late", lines: [] }; }, checkOut: async () => ({ outcome: "block", notice: { title: "Too late", lines: [] } }) }),
  ];
  const generations = { throws: 1, malformed: 1, hangs: 1, late: 1, skipped: 1 };
  assert.deepEqual(await settle(kioskCheckInNotices(unusedDatabase, modules, input, options(generations, logs))), []);
  // Each call has its own limit (40 ms here) and all of them the total (70 ms): the module after the time is used up is not called.
  assert.deepEqual(started, ["throws", "malformed", "hangs", "late"]);
  assert.deepEqual(logs, [
    { event: "module_kiosk_hook_failed", moduleId: "throws", hook: "checkIn", code: "error" },
    { event: "module_kiosk_hook_failed", moduleId: "malformed", hook: "checkIn", code: "malformed" },
    { event: "module_kiosk_hook_failed", moduleId: "hangs", hook: "checkIn", code: "timeout" },
    { event: "module_kiosk_hook_failed", moduleId: "late", hook: "checkIn", code: "timeout" },
    { event: "module_kiosk_hook_failed", moduleId: "skipped", hook: "checkIn", code: "time_budget" },
  ]);
  assert.doesNotMatch(JSON.stringify(logs), /Test Student|member-a/);
  logs.length = 0;
  assert.deepEqual(await settle(kioskCheckOutDecision(unusedDatabase, modules, input, options(generations, logs))), { notices: [], woken: [] });
  assert.deepEqual(logs.map((entry) => (entry as { code: string }).code), ["error", "malformed", "timeout", "timeout", "time_budget"]);
  // Even a logger that fails never reaches attendance.
  assert.deepEqual(await settle(kioskCheckInNotices(unusedDatabase, modules.slice(0, 1), input, { ...options(generations), log: () => { throw new Error("log down"); } })), []);
  // A failed read of which modules are enabled calls no module.
  const broken = { prepare: () => ({ bind: () => ({ all: async () => { throw new Error("D1 down"); } }) }) } as unknown as D1Database;
  assert.deepEqual(await kioskCheckInNotices(broken, [hooks("alpha", { checkIn: async () => assert.fail("not called") })], input, { log: () => undefined }), []);
});

test("on a check-out the first block wins, otherwise every warning is a notice, and a block refuses only a live scan taken just now", async () => {
  const calls: string[] = [];
  const decide = (moduleId: string, decision: unknown) => hooks(moduleId, { checkOut: async () => { calls.push(moduleId); return decision as never; } });
  const warn = (title: string) => ({ outcome: "warn", notice: { title, lines: ["line"] } });
  const modules = [decide("allow", { outcome: "allow" }), decide("warn-a", warn("A")), decide("block", { outcome: "block", notice: { title: "Finish your chore first", lines: ["Classroom"] } }), decide("after", warn("Never"))];
  assert.deepEqual(await kioskCheckOutDecision(unusedDatabase, modules, input, options({ allow: 1, "warn-a": 1, block: 1, after: 1 })),
    { block: { moduleId: "block", title: "Finish your chore first", lines: ["Classroom"] }, notices: [{ moduleId: "warn-a", title: "A", lines: ["line"] }], woken: ["warn-a", "block"] });
  assert.deepEqual(calls, ["allow", "warn-a", "block"]);
  assert.deepEqual(await kioskCheckOutDecision(unusedDatabase, [decide("a", warn("A")), decide("b", warn("B")), decide("c", warn("C"))], input, options({ a: 1, b: 1, c: 1 })),
    { notices: [{ moduleId: "a", title: "A", lines: ["line"] }, { moduleId: "b", title: "B", lines: ["line"] }], woken: ["a", "b", "c"] });
  // A warning or block without a usable notice is malformed: allow.
  assert.deepEqual(await kioskCheckOutDecision(unusedDatabase, [decide("bad", { outcome: "block", notice: { title: "", lines: [] } })], input, options({ bad: 1 })), { notices: [], woken: [] });

  const now = Date.parse("2026-11-18T23:30:00.000Z");
  assert.equal(kioskBlockApplies(true, "2026-11-18T23:28:00.000Z", now), true, "two minutes ago");
  assert.equal(kioskBlockApplies(true, "2026-11-18T23:27:59.000Z", now), false, "a late replay");
  assert.equal(kioskBlockApplies(true, "2026-11-18T23:32:00.000Z", now), true, "a kiosk clock two minutes fast");
  assert.equal(kioskBlockApplies(false, "2026-11-18T23:30:00.000Z", now), false, "a kiosk that did not ask for module checks");
});

// ---- The Worker, on a real migrated database ----

async function fixture(context: TestContext, kiosk: ModuleKioskHooks) {
  context.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-18T23:30:00.000Z") });
  context.mock.method(globalThis, "fetch", () => { throw new Error("No live provider access is permitted in this fixture"); });
  // Attendance is the only module in this build; it stands in for a plugin with kiosk hooks for the length of the test.
  const attendance = apiModules.get("attendance") as { kiosk?: ModuleKioskHooks };
  attendance.kiosk = kiosk; context.after(() => { delete attendance.kiosk; });
  const logs: string[] = [];
  context.mock.method(console, "error", (line: unknown) => { logs.push(String(line)); });
  const seed = new InstallationSeed("2026-01-01T00:00:00.000Z").users("admin").organization("America/New_York")
    .modules({ id: "attendance", phase: "enabled", setupVersion: 2, setupComplete: true })
    .members({ id: "member-a", externalId: "SYN-001", firstName: "Test Student", lastName: "A" }, { id: "member-b", externalId: "SYN-002", firstName: "Test Student", lastName: "B" })
    .add("INSERT INTO meetings(id,installation_id,title,starts_at,ends_at,required,created_by,created_at) VALUES ('evening','primary','Test Evening Build','2026-11-18T23:00:00.000Z','2026-11-19T01:00:00.000Z',1,'admin','2026-01-01');");
  const database = new TestD1Database({ seed }); context.after(() => database.close());
  const secret = "A".repeat(43);
  // A Durable Object scheduler that records what it is asked to run.
  const pokes: string[][] = []; const pending: Promise<unknown>[] = [];
  const scheduler = { idFromName: () => "primary", get: () => ({ fetch: async (request: Request) => { if (new URL(request.url).pathname === "/poke") pokes.push((await request.json() as { jobs: string[] }).jobs); return Response.json({}); } }) };
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: secret, DB: database, PLATFORM_SCHEDULER: scheduler } as unknown as Env;
  const workerContext = { waitUntil: (promise: Promise<unknown>) => { pending.push(promise); } };
  /** The pokes made since the last call, once every waitUntil has settled. */
  const takePokes = async () => { await Promise.all(pending.splice(0)); return pokes.splice(0); };
  const cookie = `lancerlogin_session=${await createSessionCodec(secret).issue({ userId: "admin", role: "admin" })}`;
  const call = (path: string, body?: unknown, token?: string) => worker.fetch(new Request(`https://api.example.test${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(body === undefined ? {} : { "content-type": "application/json", origin: env.ALLOWED_ORIGIN }), ...(token ? { authorization: `Bearer ${token}` } : { cookie }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env, workerContext);
  const created = await call("/admin/pairing-codes", { kioskName: "Test Front Kiosk" }); assert.equal(created.status, 201);
  const paired = await call("/kiosk/pair", { code: (await created.json() as { code: string }).code, kioskName: "Test Front Kiosk" }); assert.equal(paired.status, 201);
  const pairing = await paired.json() as { kioskToken: string; pairingId: string };
  const scan = (memberId: string, eventId: string, occurredAt: string, extra: Record<string, unknown> = {}) => call("/kiosk/attendance", { memberId, eventId, occurredAt, pairingId: pairing.pairingId, ...extra }, pairing.kioskToken);
  const events = (memberId: string) => database.sqlite.prepare("SELECT action FROM attendance_events WHERE member_id = ? ORDER BY occurred_at").all(memberId).map((row) => (row as { action: string }).action);
  await takePokes();
  return { call, scan, events, logs, takePokes };
}

test("the Worker adds check-in notices to an accepted kiosk scan only, with the scan's context", async (context) => {
  const contexts: Omit<KioskScanContext, "db">[] = [];
  const { call, scan } = await fixture(context, { checkIn: async ({ db, ...scanContext }) => { contexts.push(scanContext); assert.ok(db); return { title: "Your chore today: <b>Classroom</b>", lines: ["Area: Classroom"] }; } });
  const response = await scan("SYN-001", "arrive", "2026-11-18T23:29:00.000Z");
  assert.equal(response.status, 202, await response.clone().text());
  const body = await response.json() as Record<string, unknown>;
  assert.deepEqual(body.notices, [{ moduleId: "attendance", title: "Your chore today: <b>Classroom</b>", lines: ["Area: Classroom"] }]);
  assert.deepEqual(contexts, [{ installationId: "primary", memberId: "member-a", meeting: { id: "evening", title: "Test Evening Build", startsAt: "2026-11-18T23:00:00.000Z", endsAt: "2026-11-19T01:00:00.000Z", required: true }, occurredAt: "2026-11-18T23:29:00.000Z", localDate: "2026-11-18", timeZone: "America/New_York" }]);
  // A repeat of the same scan is not accepted again, so no hook and no notice.
  const repeat = await (await scan("SYN-001", "arrive", "2026-11-18T23:29:00.000Z")).json() as Record<string, unknown>;
  assert.equal(repeat.duplicate, true); assert.equal(repeat.notices, undefined);
  // A check-in entered on the dashboard never calls the hooks.
  const manual = await call("/attendance", { memberId: "member-b", meetingId: "evening", eventId: "manual-b", occurredAt: "2026-11-18T23:20:00.000Z" });
  assert.equal(manual.status, 202, await manual.clone().text());
  assert.equal((await manual.json() as Record<string, unknown>).notices, undefined);
  assert.equal(contexts.length, 1);
});

test("a module's block refuses a live check-out taken just now, and is recorded as a warning otherwise", async (context) => {
  let checkOuts = 0;
  const { scan, events, takePokes } = await fixture(context, { checkOut: async () => { checkOuts += 1; return { outcome: "block", notice: { title: "Finish your chore first", lines: ["Classroom: tick it Done in Notion, or ask a coach to release you."] } }; } });
  assert.equal((await scan("SYN-001", "arrive", "2026-11-18T23:00:00.000Z")).status, 202);
  assert.equal(checkOuts, 0, "a check-in does not ask about check-outs");

  // Live, from a kiosk that asked for module checks: refused, with the module's text and the member, and nothing recorded.
  const refused = await scan("SYN-001", "leave-live", "2026-11-18T23:29:30.000Z", { moduleChecks: true });
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { error: "Finish your chore first", code: "module_check_out_refused", reason: "module_refused", moduleId: "attendance", title: "Finish your chore first", lines: ["Classroom: tick it Done in Notion, or ask a coach to release you."], member: { id: "member-a", externalId: "SYN-001", displayName: "Test Student A" } });
  assert.deepEqual(events("member-a"), ["check_in"]);
  // The refusal still wakes the module's jobs, so it can refresh what it decided from; the check-in woke nothing.
  const attendanceJobs = bundledModuleRegistry.modules.find((module) => module.id === "attendance")!.jobs.map((job) => job.id);
  assert.ok(attendanceJobs.length > 0);
  assert.deepEqual(await takePokes(), [attendanceJobs]);

  // A replay more than two minutes late, though it asks for module checks: recorded, with the block as a notice.
  const late = await scan("SYN-001", "leave-late", "2026-11-18T23:27:00.000Z", { moduleChecks: true });
  assert.equal(late.status, 202, await late.clone().text());
  assert.deepEqual((await late.json() as Record<string, unknown>).notices, [{ moduleId: "attendance", title: "Finish your chore first", lines: ["Classroom: tick it Done in Notion, or ask a coach to release you."] }]);
  assert.deepEqual(events("member-a"), ["check_in", "check_out"]);

  // An older kiosk never sends moduleChecks: recorded, and the notice is in the answer for kiosks that can show it.
  assert.equal((await scan("SYN-002", "arrive-b", "2026-11-18T23:00:00.000Z")).status, 202);
  const older = await scan("SYN-002", "leave-b", "2026-11-18T23:29:50.000Z");
  assert.equal(older.status, 202);
  assert.equal(((await older.json() as { notices: unknown[] }).notices).length, 1);
  assert.deepEqual(events("member-b"), ["check_in", "check_out"]);
});

test("a check-out hook that fails or warns never stops the check-out, and the log names no member", async (context) => {
  let answer: () => Promise<unknown> = async () => { throw new Error("Test Student A SYN-001 broke the hook"); };
  const { scan, events, logs, takePokes } = await fixture(context, { checkOut: () => answer() as never });
  assert.equal((await scan("SYN-001", "arrive", "2026-11-18T23:00:00.000Z")).status, 202);
  const failed = await scan("SYN-001", "leave", "2026-11-18T23:29:30.000Z", { moduleChecks: true });
  assert.equal(failed.status, 202, await failed.clone().text());
  assert.equal((await failed.json() as Record<string, unknown>).notices, undefined);
  assert.deepEqual(events("member-a"), ["check_in", "check_out"]);
  assert.deepEqual(logs.map((line) => JSON.parse(line)), [{ event: "module_kiosk_hook_failed", moduleId: "attendance", hook: "checkOut", code: "error" }]);
  assert.doesNotMatch(logs.join("\n"), /Test Student|SYN-001|member-a/);
  assert.deepEqual(await takePokes(), [], "a failed hook wakes nothing");

  answer = async () => ({ outcome: "warn", notice: { title: "Your chore isn't marked Done", lines: ["Classroom: tick it Done in Notion before you leave."] } });
  assert.equal((await scan("SYN-002", "arrive-b", "2026-11-18T23:00:00.000Z")).status, 202);
  const warned = await scan("SYN-002", "leave-b", "2026-11-18T23:29:30.000Z", { moduleChecks: true });
  assert.equal(warned.status, 202);
  assert.deepEqual((await warned.json() as Record<string, unknown>).notices, [{ moduleId: "attendance", title: "Your chore isn't marked Done", lines: ["Classroom: tick it Done in Notion before you leave."] }]);
  // A warning wakes the module's jobs too.
  assert.deepEqual(await takePokes(), [bundledModuleRegistry.modules.find((module) => module.id === "attendance")!.jobs.map((job) => job.id)]);
});

test("a check-out hook gets its module's Notion reader (SDK 1.14.0); a check-in hook and a call without one get none", async () => {
  const asked: { moduleId: string; db: unknown; bindingId?: string; pageId?: string }[] = [];
  const notion = (moduleId: string, db: D1Database) => ({ page: async (bindingId: string, pageId: string) => { asked.push({ moduleId, db, bindingId, pageId }); return { id: pageId }; } });
  const contexts: KioskScanContext[] = [];
  const module = hooks("alpha", {
    checkIn: async (context) => { contexts.push(context); return undefined; },
    checkOut: async (context) => { contexts.push(context); await context.notion!.page("log", "page-a"); return { outcome: "allow" }; },
  });
  assert.deepEqual(await kioskCheckOutDecision(unusedDatabase, [module], input, { ...options({ alpha: 2 }), notion }), { notices: [], woken: [] });
  assert.deepEqual(asked, [{ moduleId: "alpha", db: { moduleId: "alpha", generation: 2 }, bindingId: "log", pageId: "page-a" }]);
  // Only `page`, frozen: nothing else of the module's Notion service reaches the hook.
  assert.deepEqual(Object.keys(contexts[0]!.notion!), ["page"]);
  assert.ok(Object.isFrozen(contexts[0]!.notion));
  await kioskCheckInNotices(unusedDatabase, [module], input, { ...options({ alpha: 2 }), notion });
  assert.equal(contexts[1]!.notion, undefined);
  await kioskCheckOutDecision(unusedDatabase, [hooks("alpha", { checkOut: async (context) => { contexts.push(context); return { outcome: "allow" }; } })], input, options({ alpha: 2 }));
  assert.equal(contexts[2]!.notion, undefined);
});
