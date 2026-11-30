import assert from "node:assert/strict";
import test from "node:test";
import { attendanceNoticeFrom, kioskDisplayForRefusal, refusalOverrides, scanRefusalFrom } from "../apps/kiosk/src/kiosk-presentation.mjs";
import { sendAttendance } from "../apps/kiosk/src/cloud-client.mjs";
import { createScanner } from "../apps/kiosk/src/scanner.mjs";
import { createFileQueue } from "../apps/kiosk/src/file-queue.mjs";
import { kioskApp, kioskStatusStyles } from "../apps/kiosk/src/ui.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Module kiosk hooks (module SDK 1.13.0) on the Pi kiosk: live scans ask for module checks and queued ones never do, a
// module's notice shows on Welcome and Goodbye for about five seconds, and a check-out a module refuses shows its reason
// in the notice amber. Synthetic data only.
const config = { apiUrl: "https://api.example.test", kioskToken: "synthetic-token" };
const event = { eventId: "event-1", memberId: "1001", occurredAt: "2026-11-18T23:30:00.000Z" };
const reply = (body, status) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const accepted = (action, extra = {}) => ({ accepted: true, duplicate: false, eventId: "event-1", action, meeting: { id: "meeting", title: "Test meeting A" }, member: { id: "member", externalId: "1001", displayName: "Test Student A" }, ...extra });
const refusedBody = { error: "Finish your chore first", code: "module_check_out_refused", reason: "module_refused", moduleId: "chores", title: "Finish your chore first", lines: ["Classroom: tick it Done in Notion, or ask a coach to release you."], member: { id: "member", externalId: "1001", displayName: "Test Student A" } };

test("only a scan marked live is sent with moduleChecks, and a refused check-out is settled with its reason", async () => {
  const sent = [];
  const fetchImpl = async (url, init) => { sent.push(JSON.parse(init.body)); return reply(accepted("check_in"), 202); };
  await sendAttendance(config, event, { fetchImpl });
  await sendAttendance(config, { ...event, moduleChecks: true }, { fetchImpl });
  await sendAttendance(config, { ...event, moduleChecks: "yes" }, { fetchImpl });
  assert.deepEqual(sent.map((body) => body.moduleChecks), [undefined, true, undefined]);

  const refused = await sendAttendance(config, { ...event, moduleChecks: true }, { fetchImpl: async () => reply(refusedBody, 409) });
  assert.deepEqual(refused, { accepted: false, duplicate: false, moduleRefused: true, status: 409, code: "module_check_out_refused", error: "Finish your chore first", eventId: "event-1",
    refusal: { reason: "module_refused", title: "Finish your chore first", lines: ["Classroom: tick it Done in Notion, or ask a coach to release you."], moduleId: "chores", name: "Test Student A" } });
  // A refusal without its text still settles the scan, with the Worker's message as the headline.
  assert.deepEqual((await sendAttendance(config, { ...event, moduleChecks: true }, { fetchImpl: async () => reply({ error: "Not now", code: "module_check_out_refused" }, 409) })).refusal, { reason: "module_refused", title: "Not now", lines: [] });
  // A scan sent without moduleChecks never takes this answer as settled: it stays queued, as for any answer the kiosk does not know.
  await assert.rejects(sendAttendance(config, event, { fetchImpl: async () => reply(refusedBody, 409) }), (error) => error.transient === true);
});

test("a module's notice is shown as plain text, cut to its limits, for five seconds, and a check-out reminder is amber", () => {
  assert.deepEqual(attendanceNoticeFrom(accepted("check_in", { notices: [{ moduleId: "chores", title: "Your chore today: Classroom", lines: ["Area: Classroom"] }] })),
    { noticeTitle: "Your chore today: Classroom", noticeLines: ["Area: Classroom"], durationMs: 5000 });
  assert.deepEqual(attendanceNoticeFrom(accepted("check_out", { notices: [{ title: "Your chore isn't marked Done", lines: ["Classroom: tick it Done in Notion before you leave."] }] })),
    { noticeTitle: "Your chore isn't marked Done", noticeLines: ["Classroom: tick it Done in Notion before you leave."], noticeTone: "warn", durationMs: 5000 });
  // Only the first usable notice shows; text is cut to a 60-character title and two lines of 80; markup stays text.
  const long = attendanceNoticeFrom(accepted("check_in", { notices: [{ title: "  " }, { title: `<b>${"T".repeat(80)}</b>`, lines: ["L".repeat(120), 5, "second", "third"] }, { title: "Later" }] }));
  assert.equal(long.noticeTitle, `<b>${"T".repeat(57)}`);
  assert.deepEqual(long.noticeLines, ["L".repeat(80), "second"]);
  // The limits count characters, as the Worker's do: 60 emoji are 120 UTF-16 units and stay whole, and a longer text is
  // cut between characters, never through one (which would show "\uFFFD").
  const emoji = "\u{1F9F9}".repeat(60);
  assert.equal(attendanceNoticeFrom(accepted("check_in", { notices: [{ title: emoji, lines: [] }] })).noticeTitle, emoji);
  assert.deepEqual(attendanceNoticeFrom(accepted("check_in", { notices: [{ title: `A${emoji}`, lines: [`${"L".repeat(79)}\u{1F9F9}\u{1F9F9}`] }] })), { noticeTitle: `A${"\u{1F9F9}".repeat(59)}`, noticeLines: [`${"L".repeat(79)}\u{1F9F9}`], durationMs: 5000 });
  assert.equal(scanRefusalFrom({ reason: "module_refused", title: emoji, lines: [] }).title, emoji);
  // Nothing for an older Worker, a repeat, or notices that are not a list.
  for (const result of [accepted("check_in"), accepted("check_in", { duplicate: true, notices: [{ title: "X", lines: [] }] }), accepted("check_in", { notices: "X" }), undefined]) assert.deepEqual(attendanceNoticeFrom(result), {});

  const refusal = kioskDisplayForRefusal(scanRefusalFrom(refusedBody));
  assert.deepEqual([refusal.id, refusal.message, refusal.detail, refusal.name, refusal.tone, refusal.durationMs], ["scan_notice", "Finish your chore first", "Classroom: tick it Done in Notion, or ask a coach to release you.", "Test Student A", "notice", 5000]);
  assert.deepEqual(refusalOverrides(refusal), { message: "Finish your chore first", detail: "Classroom: tick it Done in Notion, or ask a coach to release you.", name: "Test Student A", moduleNotice: true, durationMs: 5000 });
  // Two lines show on two rows; with none, the screen still says the check-out was not recorded.
  assert.equal(kioskDisplayForRefusal({ reason: "module_refused", title: "Stop", lines: ["One", "Two"] }).detail, "One\nTwo");
  assert.equal(kioskDisplayForRefusal(scanRefusalFrom({ reason: "module_refused", title: "Stop" })).detail, "Your check-out was not recorded");
  assert.equal(scanRefusalFrom({ reason: "module_refused", title: " " }), undefined);

  // The screen builds the notice from text nodes, never from markup, and shrinks the reader mark while it shows.
  assert.match(kioskApp, /title\.textContent = String\(display\.noticeTitle\)/);
  assert.match(kioskApp, /row\.textContent = line/);
  assert.doesNotMatch(kioskApp, /innerHTML/);
  assert.match(kioskStatusStyles, /\.scan-panel\.with-module-notice \.reader-mark\{width:72px;height:72px/);
  assert.match(kioskStatusStyles, /#display-notice\.notice-warn\{border-color:var\(--scan-notice-color\)\}/);
  assert.match(kioskStatusStyles, /#display-detail\{white-space:pre-line\}/);
});

function scannerWith(acknowledgement, { weak = false } = {}) {
  const displays = [], flushes = [];
  const scanner = createScanner({
    scanSensor: async () => ({ status: "match", slot: 12 }), setLed: async () => undefined, mappings: { memberForSlot: async () => "1001" },
    queue: { pending: async () => [], enqueue: async () => true }, loadPairing: async () => ({ kioskToken: "synthetic-token" }),
    flushAttendance: async (_config, options) => { flushes.push(options); return { acknowledgements: [{ ...acknowledgement, eventId: "scan-1" }] }; },
    onDisplay: async (state, values) => displays.push({ state, ...values }), onReader: () => undefined, onCloud: () => undefined,
    now: () => Date.parse("2026-11-18T23:30:00.000Z"), delay: async () => undefined, eventId: () => "scan-1", weakReading: () => weak,
  });
  return { run: () => scanner.tick(), displays, flushes };
}

test("the scanner marks its scan live, shows a module's notice on Welcome and Goodbye, and a module's refusal in amber", async () => {
  const welcome = scannerWith(accepted("check_in", { notices: [{ moduleId: "chores", title: "Your chore today: Classroom", lines: ["Area: Classroom"] }] }), { weak: true });
  await welcome.run();
  // The scan's live handle goes with the flush, and stops waiting once the screen has its answer.
  assert.deepEqual(welcome.flushes.map((options) => [Object.keys(options), options.live.eventId, options.live.waiting()]), [[["live"], "scan-1", false]]);
  // The module's notice takes the notice box; the weak reading note waits for the member's next scan.
  assert.deepEqual(welcome.displays.at(-1), { state: "welcome", name: "Test Student A", meetingTitle: "Test meeting A", noticeTitle: "Your chore today: Classroom", noticeLines: ["Area: Classroom"], durationMs: 5000 });

  const goodbye = scannerWith(accepted("check_out", { notices: [{ title: "Your chore isn't marked Done", lines: [] }] }));
  await goodbye.run();
  assert.deepEqual(goodbye.displays.at(-1), { state: "goodbye", name: "Test Student A", meetingTitle: "Test meeting A", noticeTitle: "Your chore isn't marked Done", noticeLines: [], noticeTone: "warn", durationMs: 5000 });

  // Without notices the screens are as before.
  const plain = scannerWith(accepted("check_out"));
  await plain.run();
  assert.deepEqual(plain.displays.at(-1), { state: "goodbye", name: "Test Student A", meetingTitle: "Test meeting A" });

  const refused = scannerWith({ accepted: false, duplicate: false, moduleRefused: true, status: 409, code: "module_check_out_refused", refusal: scanRefusalFrom(refusedBody) });
  await refused.run();
  assert.deepEqual(refused.displays.at(-1), { state: "scan_notice", message: "Finish your chore first", detail: "Classroom: tick it Done in Notion, or ask a coach to release you.", name: "Test Student A", moduleNotice: true, durationMs: 5000 });
});

test("a refused check-out leaves the queue settled, with nothing to review", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "kiosk-module-queue-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const queue = createFileQueue(join(directory, "queue.json"));
  assert.equal(await queue.enqueue(event), true);
  const delivered = await queue.flush(async () => ({ accepted: false, duplicate: false, moduleRefused: true, status: 409, code: "module_check_out_refused" }));
  assert.deepEqual(delivered, ["event-1"]);
  assert.deepEqual(await queue.pending(), []);
  assert.deepEqual(await queue.rejections(), []);
  assert.deepEqual([(await queue.diagnostics()).needsReview, (await queue.diagnostics()).rejected], [0, 0]);
});
