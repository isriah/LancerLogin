// What the web kiosk shows when the Worker refuses a scan that has nothing wrong with it: the same headline, second
// line, notice colour and five seconds as the Pi kiosk, for a scan sent by member ID (through the queue), with a PIN
// (settled straight away) or with a Discord code. A Worker that sends no reason keeps today's screens.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { deliverScan, type AttendanceScan, type DiscordCodeScan, type SendOutcome } from "../apps/dashboard/src/web-kiosk/kiosk-api.ts";
import { displayForAttendance, displayForAttendanceError, displayForCodeScan, displayForScanFate, flowReducer, moduleNoticeBox, type Flow } from "../apps/dashboard/src/web-kiosk/kiosk-flow.ts";
import { closesOnTap, kioskState } from "../apps/kiosk/src/kiosk-presentation.mjs";
import { createMemoryQueue } from "../apps/dashboard/src/web-kiosk/kiosk-store.ts";
import { createMemoryRefusedStore, createScanSync, scanIsLive } from "../apps/dashboard/src/web-kiosk/kiosk-sync.ts";

const noMeeting = { error: "No meeting is accepting attendance scans at this time", code: "no_eligible_meeting" };
// Each refusal body as the Worker sends it, and the screen it leads to.
const refusals: [Record<string, unknown>, string, string][] = [
  [{ ...noMeeting, reason: "too_early", meetingTitle: "Test meeting A", at: "2026-11-18T22:45:00.000Z", time: "5:45 PM" }, "Too early", "Test meeting A opens for scans at 5:45 PM"],
  [{ ...noMeeting, reason: "meeting_ended", meetingTitle: "Test meeting A", at: "2026-11-19T01:30:00.000Z", time: "8:30 PM" }, "Meeting ended", "Scans for Test meeting A closed at 8:30 PM"],
  [{ ...noMeeting, reason: "no_meeting_today" }, "No meeting today", "Nothing to scan in for right now"],
  [{ error: "Attendance is already complete for this member and meeting", code: "attendance_complete", reason: "already_done" }, "Already done", "You've already checked in and out of this meeting"],
  [{ error: "Attendance for Test Student begins on 2026-12-01", code: "participation_not_started", reason: "not_started_yet", startsOn: "2026-12-01", date: "Dec 1, 2026" }, "Not started yet", "Your attendance begins on Dec 1, 2026"],
];
const scan: AttendanceScan = { eventId: "event-1", memberId: "1001", occurredAt: "2026-11-18T20:00:00.000Z", pairingId: "pairing-1", rescanSupported: true };
const codeScan: DiscordCodeScan = { eventId: "event-1", discordCode: "804615", occurredAt: "2026-11-18T20:00:00.000Z", pairingId: "pairing-1", rescanSupported: true };
const answer = (body: unknown, status = 409, sent: AttendanceScan | DiscordCodeScan = scan) => deliverScan({ baseUrl: "/api", token: "test-token", fetchImpl: (async () => Response.json(body, { status })) as unknown as typeof fetch }, sent);
const member = { memberId: "1001", firstName: "Test Student", lastName: "A" };
const shown = (display: { id: string; message: string; detail: string; tone: string; durationMs?: number }) => [display.id, display.message, display.detail, display.tone, display.durationMs];

test("each refusal reason shows its headline and second line as a notice for five seconds", async () => {
  for (const [body, message, detail] of refusals) {
    const outcome = await answer(body);
    assert.equal(outcome.kind, "rejected");
    if (outcome.kind !== "rejected") continue;
    assert.deepEqual([outcome.status, outcome.code, outcome.message], [409, body.code, body.error], "the status, code and text stay as they were");
    // A PIN scan and a scan the queue settled while the member waited both end at displayForScanFate.
    assert.deepEqual(shown(displayForScanFate(outcome, member)), ["scan_notice", message, detail, "notice", 5000], String(body.reason));
    // A Discord code scan.
    assert.deepEqual(shown(displayForCodeScan(await answer(body, 409, codeScan))), ["scan_notice", message, detail, "notice", 5000], String(body.reason));
    // The result step keeps the display, so the page's timer uses its five seconds.
    const result = flowReducer({ step: "sending", member }, { type: "sent", display: displayForScanFate(outcome, member) });
    assert.equal(result.step === "result" && result.display.durationMs, 5000);
    assert.deepEqual(flowReducer(result, { type: "done" }), { step: "entry", text: "" } satisfies Flow);
  }
});

test("a scan refused through the offline queue shows the reason too, and its review record is unchanged", async () => {
  const queue = createMemoryQueue(); const refused = createMemoryRefusedStore();
  const sync = createScanSync({ queue, refused, send: async () => answer(refusals[1]![0]), now: () => Date.parse("2026-11-19T02:00:00.000Z") });
  await sync.enqueue({ eventId: "event-1", memberId: "1001", occurredAt: "2026-11-19T02:00:00.000Z", pairingId: "pairing-1", queuedAt: "2026-11-19T02:00:00.000Z" });
  assert.deepEqual(await sync.sync(), { delivered: 0, pending: 0 });
  assert.deepEqual(shown(displayForScanFate(sync.fate("event-1")!, member)), ["scan_notice", "Meeting ended", "Scans for Test meeting A closed at 8:30 PM", "notice", 5000]);
  assert.deepEqual((await refused.list()).map((item) => [item.eventId, item.reasonCode, item.httpStatus, item.message]), [["event-1", "no_eligible_meeting", 409, noMeeting.error]]);
});

test("a Worker that sends no reason, or one this kiosk does not know, keeps the screens it has today", async () => {
  const older = await answer(noMeeting);
  assert.deepEqual(older, { kind: "rejected", status: 409, code: "no_eligible_meeting", message: noMeeting.error } satisfies SendOutcome);
  assert.deepEqual(shown(displayForScanFate(older)), ["rejected", "No meeting right now", noMeeting.error, "error", 3500]);
  const complete = await answer({ error: "Attendance is already complete for this member and meeting", code: "attendance_complete" });
  assert.deepEqual(shown(displayForScanFate(complete)), ["duplicate", "Already recorded", "Your attendance for this meeting is already complete.", "notice", 2200]);
  const notStarted = await answer({ error: "Attendance for Test Student begins on 2026-12-01", code: "participation_not_started" });
  assert.deepEqual(shown(displayForScanFate(notStarted)), ["rejected", "Scan needs help", "Attendance for Test Student begins on 2026-12-01", "error", 3500]);
  // A reason from a newer Worker, or one missing the details its wording needs.
  for (const body of [{ ...noMeeting, reason: "something_new" }, { ...noMeeting, reason: "too_early", meetingTitle: "Test meeting A" }]) {
    const outcome = await answer(body);
    assert.equal(outcome.kind === "rejected" && outcome.refusal, undefined);
    assert.equal(displayForScanFate(outcome).message, "No meeting right now");
  }
  // Genuine problems are not notices, whatever else the body says.
  assert.equal(displayForAttendanceError(undefined).message, "Couldn't reach the server");
  const unknown = await answer({ error: "This identity is not linked to an active roster member", code: "roster_inactive" }, 404);
  assert.deepEqual(shown(displayForScanFate(unknown)).slice(0, 2), ["unknown", "Member ID not recognized"]);
});

test("the result screen draws a notice with the warning ring, not the error one", async () => {
  const css = await readFile(new URL("../apps/dashboard/src/web-kiosk/web-kiosk.css", import.meta.url), "utf8");
  assert.match(css, /\.wk-ring-notice, \.wk-ring-offline \{ border-color: var\(--ui-warning\);/);
  assert.match(css, /\.wk-ring-error \{ border-color: var\(--ui-error\);/);
  const parts = await readFile(new URL("../apps/dashboard/src/web-kiosk/kiosk-parts.tsx", import.meta.url), "utf8");
  assert.match(parts, /data-tone=\{display\.tone\} data-state=\{display\.id\}/);
  assert.match(parts, /wk-ring-\$\{display\.tone\}/);
});

// A module's notice (module SDK 1.13.0) on the web kiosk, as on the Pi: Welcome or Goodbye with the notice box for ten
// seconds, a module's refusal with its first line as the box's heading for twenty, and a tap anywhere closes either.
test("the web kiosk shows a module's notice for ten seconds and a module's refusal in the notice box for twenty", async () => {
  const welcome = displayForAttendance({ action: "check_in", member: { id: "r1", displayName: "Test Student A" }, notices: [{ moduleId: "chores", title: "Your chore today: Sweep the shop floor", lines: ["Area: Machine shop"] }] });
  assert.deepEqual([welcome.id, welcome.name, welcome.noticeTitle, welcome.noticeLines, welcome.noticeTone, welcome.durationMs], ["welcome", "Test Student A", "Your chore today: Sweep the shop floor", ["Area: Machine shop"], undefined, 10000]);
  assert.deepEqual(moduleNoticeBox(welcome), { heading: "Your chore today: Sweep the shop floor", lines: ["Area: Machine shop"], warn: false, refusal: false });
  const goodbye = displayForAttendance({ action: "check_out", notices: [{ title: "Your chore isn't marked Done", lines: [] }] });
  assert.deepEqual([goodbye.id, goodbye.noticeTone, goodbye.durationMs, moduleNoticeBox(goodbye)?.warn], ["goodbye", "warn", 10000, true]);
  // Without notices, as older Workers answer, the screens stay as they were.
  const plain = displayForAttendance({ action: "check_in" });
  assert.deepEqual([plain.durationMs, plain.noticeTitle, moduleNoticeBox(plain)], [2400, undefined, undefined]);
  assert.equal(closesOnTap(plain), false);

  const refused = await answer({ error: "Finish your chore first", code: "module_check_out_refused", reason: "module_refused", moduleId: "chores", title: "Finish your chore first", lines: ["Sweep the shop floor", "Tick it Done in Notion, or ask a coach to release you."], member: { displayName: "Test Student A" } });
  const display = displayForScanFate(refused, member);
  assert.deepEqual([display.id, display.message, display.name, display.durationMs, closesOnTap(display)], ["scan_notice", "Finish your chore first", "Test Student A", 20000, true]);
  assert.deepEqual(moduleNoticeBox(display), { heading: "Sweep the shop floor", lines: ["Tick it Done in Notion, or ask a coach to release you."], warn: true, refusal: true });
  // Any other refusal is not a module's, and keeps its plain screen.
  assert.equal(moduleNoticeBox(displayForScanFate(await answer(refusals[2]![0]), member)), undefined);
  // A tap closes the result: the page sends "done", which returns to the start.
  const result = flowReducer({ step: "sending", member }, { type: "sent", display });
  assert.deepEqual(flowReducer(result, { type: "done" }), { step: "entry", text: "" } satisfies Flow);
});

test("the web kiosk's notice box is text only, even for hostile module text, and the tap spares the brand row", async () => {
  const hostile = displayForAttendance({ action: "check_in", notices: [{ title: `<img src=x onerror="alert(1)">`, lines: ["<b>bold</b>", "<script>x</script>"] }] });
  assert.deepEqual(moduleNoticeBox(hostile), { heading: `<img src=x onerror="alert(1)">`, lines: ["<b>bold</b>", "<script>x</script>"], warn: false, refusal: false });
  const parts = await readFile(new URL("../apps/dashboard/src/web-kiosk/kiosk-parts.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(parts, /dangerouslySetInnerHTML|innerHTML/);
  assert.match(parts, /<strong className="wk-notice-title">\{box\.heading\}<\/strong>/);
  assert.match(parts, /<span>Tap to close<\/span>/);
  const screen = await readFile(new URL("../apps/dashboard/src/web-kiosk/attendance-screen.tsx", import.meta.url), "utf8");
  assert.match(screen, /flow\.step === "result" && closesOnTap\(flow\.display\)/);
  assert.match(screen, /closest\("\.wk-brand-hold, button, input"\)\)\) dispatch\(\{ type: "done" \}\)/);
  const css = await readFile(new URL("../apps/dashboard/src/web-kiosk/web-kiosk.css", import.meta.url), "utf8");
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{ \.wk-timer b \{ animation: none; \} \}/);
  assert.match(css, /\.wk-notice \{[^}]*width: min\(42\.5rem, 100%\);[^}]*border: 3px solid/);
});

test("typing during a module's notice starts the next member's entry; other result screens still ignore it", () => {
  const notice = { step: "result", display: kioskState("goodbye", { noticeTitle: "Your chore isn't marked Done", noticeLines: ["Test chore"], durationMs: 10_000 }) } as Flow;
  assert.deepEqual(flowReducer(notice, { type: "key", key: "4" }), { step: "entry", text: "4" } satisfies Flow);
  const plain = { step: "result", display: kioskState("goodbye") } as Flow;
  assert.equal(flowReducer(plain, { type: "key", key: "4" }), plain);
});

// N32: the web kiosk asks for module checks only on a scan whose answer the member will see, and a module's refusal is
// the answer shown, never a scan kept for review.
test("a module's refusal is not kept for review, through the queue or settled straight away", async () => {
  const body = { error: "Finish your chore first", code: "module_check_out_refused", reason: "module_refused", moduleId: "chores", title: "Finish your chore first", lines: ["Sweep the shop floor"], member: { displayName: "Test Student A" } };
  const queue = createMemoryQueue(); const refused = createMemoryRefusedStore();
  const sync = createScanSync({ queue, refused, send: async () => answer(body), now: () => Date.parse("2026-11-19T02:00:00.000Z") });
  const scan = { eventId: "event-m1", memberId: "1001", occurredAt: "2026-11-19T02:00:00.000Z", pairingId: "pairing-1", queuedAt: "2026-11-19T02:00:00.000Z" };
  await sync.enqueue(scan);
  assert.deepEqual(await sync.sync(), { delivered: 0, pending: 0 });
  assert.equal(displayForScanFate(sync.fate("event-m1")!, member).id, "scan_notice");
  assert.deepEqual(await sync.refusedScans(), []);
  await sync.settle({ ...scan, eventId: "event-m2" }, await answer(body));
  assert.deepEqual(await sync.refusedScans(), []);
  // Any other refusal is still kept.
  await sync.settle({ ...scan, eventId: "event-m3" }, await answer(noMeeting));
  assert.deepEqual((await sync.refusedScans()).map((item) => item.eventId), ["event-m3"]);
});

test("only a scan sent within two seconds of being taken asks for module checks", async () => {
  const taken = Date.parse("2026-11-19T02:00:00.000Z");
  assert.deepEqual([0, 2_000, 2_001, 60_000, -1].map((later) => scanIsLive("2026-11-19T02:00:00.000Z", taken + later)), [true, true, false, false, false]);
  assert.equal(scanIsLive("not a date", taken), false);
  const screen = await readFile("apps/dashboard/src/web-kiosk/attendance-screen.tsx", "utf8");
  // The queue sender decides per scan; a PIN scan and a Discord code scan are always sent while the member waits.
  assert.match(screen, /scanIsLive\(queuedAt, Date\.now\(\)\) \? \{ moduleChecks: true as const \} : \{\}/);
  assert.match(screen, /rescanSupported: true, pin, moduleChecks: true \}/);
  assert.match(screen, /discordCode: code,[^\n]*rescanSupported: true, moduleChecks: true \}/);
});
