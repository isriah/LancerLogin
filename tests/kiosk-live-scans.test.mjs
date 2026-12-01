import assert from "node:assert/strict";
import test from "node:test";
import { createIdentityScanner } from "../apps/kiosk/src/scanner.mjs";
import { createFileQueue } from "../apps/kiosk/src/file-queue.mjs";
import { createLiveScans } from "../apps/kiosk/src/live-scans.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A module's refusal of a live check-out (module SDK 1.13.0) against the screen's wait for the answer. The member must
// never be told "Saved for sync" about a scan that was refused and dropped: a refusal is settled only when its screen is
// shown, and any other outcome re-sends the scan without moduleChecks. The real scanner, queue and live-scan registry
// run here; the Worker is a stand-in that refuses whenever moduleChecks is sent. Synthetic data only.
const waitMs = 150;
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const refusal = { accepted: false, duplicate: false, moduleRefused: true, status: 409, code: "module_check_out_refused", refusal: { reason: "module_refused", title: "Finish your chore first", lines: [], name: "Test Student A" } };

/**
 * One member scans out while a module refuses check-outs. `answerAfterMs` is how long the Worker takes to refuse;
 * `settleAfterMs` holds the queue's flush open after the answer was applied, as a slow journal fsync does on an SD card.
 */
async function scanOut(t, { answerAfterMs = 0, settleAfterMs = 0 } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "kiosk-live-scans-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fileQueue = createFileQueue(join(directory, "queue.json"));
  const queue = { ...fileQueue, flush: async (...values) => { const delivered = await fileQueue.flush(...values); await sleep(settleAfterMs); return delivered; } };
  const sends = [], recorded = [], displays = [];
  const sendAttendance = async (event) => {
    sends.push(event.moduleChecks === true ? "moduleChecks" : "plain");
    if (event.moduleChecks === true) { await sleep(answerAfterMs); return { ...refusal, eventId: event.eventId }; }
    recorded.push(event.eventId);
    return { accepted: true, duplicate: false, eventId: event.eventId, action: "check_out", member: { displayName: "Test Student A" }, meeting: { title: "Test meeting A" } };
  };
  // The same wiring as flushAttendance in service.mjs, without the backoff and the clock.
  const liveScans = createLiveScans();
  let attendanceFlush;
  const flushAttendance = (_config, options) => {
    liveScans.watch(options);
    if (!attendanceFlush) attendanceFlush = (async () => {
      const acknowledgements = [];
      const delivered = await queue.flush(async (event) => { const result = await liveScans.send(event, sendAttendance); acknowledgements.push({ eventId: event.eventId, ...result }); return result; });
      return { delivered, acknowledgements };
    })().finally(() => { attendanceFlush = undefined; });
    return attendanceFlush;
  };
  let scanned = false;
  const scanner = createIdentityScanner({
    captureIdentity: async () => scanned ? { status: "idle" } : (scanned = true, { status: "identified", memberId: "1001" }),
    queue, loadPairing: async () => ({ kioskToken: "synthetic-token" }), flushAttendance, flushWaitMs: waitMs, eventId: () => "scan-1",
    onDisplay: async (state, values) => displays.push({ state, ...values }), onCloud: () => undefined, delay: async () => undefined,
  });
  await scanner.tick();
  const screen = displays.at(-1);
  // Let the answer and the queue finish, as the service's background flush does after the screen has moved on.
  while (attendanceFlush) await attendanceFlush;
  return { screen, screens: displays.map((display) => display.state), sends, recorded, pending: (await fileQueue.pending()).length };
}
const refusalScreen = { state: "scan_notice", message: "Finish your chore first", detail: "Your check-out was not recorded", name: "Test Student A", moduleNotice: true, durationMs: 20000 };
// The kiosk guesses the direction of a scan it could not confirm from its own queue, so only "Saved for sync" is fixed.
const savedForSync = /^Saved for sync \| /;

test("a refusal clearly in time shows the refusal and records nothing", async (t) => {
  const result = await scanOut(t);
  assert.deepEqual(result.screen, refusalScreen);
  assert.deepEqual([result.sends, result.recorded, result.pending], [["moduleChecks"], [], 0]);
});

test("a refusal clearly late shows Saved for sync, and the scan is sent again and recorded", async (t) => {
  const result = await scanOut(t, { answerAfterMs: waitMs * 4 });
  assert.match(result.screen.detail, savedForSync);
  assert.deepEqual([result.sends, result.recorded, result.pending], [["moduleChecks", "plain"], ["scan-1"], 0]);
});

test("a refusal answered in time is shown even when the queue settles it after the screen's wait has ended", async (t) => {
  // The lost scan: the answer came just inside the wait, the journal write ran past it, and the screen said
  // "Saved for sync" about a check-out that was refused and removed from the queue.
  const result = await scanOut(t, { settleAfterMs: waitMs * 4 });
  assert.deepEqual(result.screen, refusalScreen);
  assert.deepEqual([result.sends, result.recorded, result.pending], [["moduleChecks"], [], 0]);
  assert.equal(result.screens.some((state) => state === "goodbye" || state === "welcome"), false);
});

test("the scanner's live handle takes a refusal only while its screen waits", async () => {
  const scan = async (flushAttendance) => {
    const displays = []; let scanned = false;
    const scanner = createIdentityScanner({
      captureIdentity: async () => scanned ? { status: "idle" } : (scanned = true, { status: "identified", memberId: "1001" }),
      queue: { pending: async () => [], enqueue: async () => true }, loadPairing: async () => ({ kioskToken: "synthetic-token" }), flushAttendance, flushWaitMs: waitMs, eventId: () => "scan-1",
      onDisplay: async (state, values) => displays.push({ state, ...values }), onCloud: () => undefined, delay: async () => undefined,
    });
    await scanner.tick();
    return displays.at(-1);
  };
  const never = new Promise(() => undefined);
  let live;
  // Taken while the screen waits: the refusal shows at once, without waiting for the flush, and only once.
  assert.deepEqual(await scan((_config, options) => { live = options.live; assert.equal(live.waiting(), true); assert.equal(live.showRefusal(refusal), true); return never; }), refusalScreen);
  assert.deepEqual([live.waiting(), live.showRefusal(refusal)], [false, false]);
  // The wait ran out, the flush ended without an answer for this scan, or the flush failed: the screen says Saved for
  // sync, and from then on the handle turns a refusal down, so the sender records the check-out.
  for (const flush of [() => never, async () => ({ delivered: [], acknowledgements: [], deferred: true }), async () => { throw new Error("synthetic failure"); }]) {
    assert.match((await scan((_config, options) => { live = options.live; return flush(); })).detail, savedForSync);
    assert.deepEqual([live.waiting(), live.showRefusal(refusal)], [false, false]);
  }

  // The sender: module checks only for a waiting screen, and a refusal nobody was shown is sent again without them.
  const registry = createLiveScans();
  const sent = [];
  const send = async (event) => { sent.push(event.moduleChecks === true); return event.moduleChecks ? { ...refusal } : { accepted: true }; };
  let waiting = true;
  registry.watch({ live: { eventId: "a", waiting: () => waiting, showRefusal: () => false } });
  assert.deepEqual([await registry.send({ eventId: "a" }, send), sent.splice(0)], [{ accepted: true }, [true, false]]);
  registry.watch({ live: { eventId: "b", waiting: () => waiting, showRefusal: () => true } });
  assert.deepEqual([(await registry.send({ eventId: "b" }, send)).moduleRefused, sent.splice(0)], [true, [true]]);
  // A handle is used once, a screen that moved on before the send gets no module checks, and so does a queued replay.
  registry.watch({ live: { eventId: "c", waiting: () => waiting, showRefusal: () => true } });
  waiting = false;
  for (const eventId of ["b", "c", "queued"]) await registry.send({ eventId }, send);
  registry.watch();
  assert.deepEqual(sent, [false, false, false]);
});
