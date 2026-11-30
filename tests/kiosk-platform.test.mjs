import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { configureKioskPlatform, kioskPlatform } from "../apps/kiosk/src/kiosk-platform.mjs";
import { deliveryBackoffMs } from "../apps/kiosk/src/cloud-client.mjs";
import { cloudRecheckMs } from "../apps/kiosk/src/cloud-recheck.mjs";
import { pollIntervals } from "../apps/kiosk/src/kiosk-poll.mjs";
import { scanDebounceMs } from "../apps/kiosk/src/scanner.mjs";
import { virtualTiming } from "../scripts/virtual-kiosk/fakes.mjs";
import { meetingStates, meetingStatus, meetingTimes, parseArguments, pairingKey, virtualPorts } from "../scripts/virtual-kiosk.mjs";
import { decodePairingKey } from "../apps/kiosk/src/pairing-key.mjs";

test("the kiosk service reaches hardware and the operating system only through the kiosk platform", async () => {
  const service = await readFile(new URL("../apps/kiosk/src/service.mjs", import.meta.url), "utf8");
  for (const direct of ["node:child_process", "createSerialExchange(", "createR503(", "createR503Transaction(", "createNetworkManager(", "startVerifiedKioskUpdate(", "prepareVerifiedKioskUpdate(", "/usr/bin/systemctl"]) {
    assert.equal(service.includes(direct), false, `service.mjs uses ${direct} directly`);
  }
  for (const hook of ["kioskPlatform.sensor(", "kioskPlatform.templateTransaction(", "kioskPlatform.networkManager()", "kioskPlatform.clock", "kioskPlatform.reboot()", "kioskPlatform.prepareUpdate(", "kioskPlatform.startUpdate(", "kioskPlatform.timing"]) {
    assert.ok(service.includes(hook), `service.mjs no longer uses ${hook}`);
  }
});

test("the default platform keeps the Pi's sensor rule and refuses unknown hooks", () => {
  assert.equal(kioskPlatform.sensor("disabled"), undefined);
  assert.equal(typeof kioskPlatform.sensor("/dev/serial0").status, "function");
  assert.deepEqual(kioskPlatform.clock, {});
  assert.throws(() => configureKioskPlatform({ shell: () => undefined }), /Unknown kiosk platform hook shell/);
});

test("a Pi keeps the production timing; only a complete, bounded timing table replaces it", () => {
  const production = kioskPlatform.timing;
  assert.deepEqual(production, { pollIntervals, cloudRecheckMs, scanDebounceMs, deliveryBackoff: deliveryBackoffMs });
  assert.deepEqual(production, {
    pollIntervals: { commandsMs: 5_000, fingerprintsMs: 15_000, configurationMs: 60_000, heartbeatMs: 60_000 },
    cloudRecheckMs: 15_000, scanDebounceMs: 8_000, deliveryBackoff: { baseMs: 30_000, maxMs: 900_000 },
  });
  const valid = { pollIntervals, cloudRecheckMs, scanDebounceMs, deliveryBackoff: deliveryBackoffMs };
  for (const timing of [
    undefined, {}, { pollIntervals }, { ...valid, extra: 1 },
    { ...valid, pollIntervals: { ...pollIntervals, heartbeatMs: undefined } },
    { ...valid, pollIntervals: { ...pollIntervals, extraMs: 1_000 } },
    { ...valid, pollIntervals: { ...pollIntervals, commandsMs: 100 } },
    { ...valid, pollIntervals: { ...pollIntervals, configurationMs: 1.5 } },
    { ...valid, cloudRecheckMs: 7_200_000 },
    { ...valid, scanDebounceMs: 0 },
    { ...valid, deliveryBackoff: { baseMs: 1_000 } },
    { ...valid, deliveryBackoff: { baseMs: 20_000, maxMs: 10_000 } },
  ]) {
    assert.throws(() => configureKioskPlatform({ timing }), /Kiosk timing needs every poll interval/, JSON.stringify(timing));
    assert.equal(kioskPlatform.timing, production);
  }
  try {
    configureKioskPlatform({ timing: virtualTiming });
    assert.equal(kioskPlatform.timing, virtualTiming);
  } finally { configureKioskPlatform({ timing: production }); }
  // The virtual kiosk keeps the Pi's order of intervals, only faster.
  for (const key of Object.keys(pollIntervals)) assert.ok(virtualTiming.pollIntervals[key] < pollIntervals[key], key);
  assert.ok(virtualTiming.pollIntervals.commandsMs < virtualTiming.pollIntervals.fingerprintsMs && virtualTiming.pollIntervals.fingerprintsMs < virtualTiming.pollIntervals.heartbeatMs);
  assert.ok(virtualTiming.scanDebounceMs < scanDebounceMs && virtualTiming.deliveryBackoff.baseMs < deliveryBackoffMs.baseMs);
});

test("virtual kiosk arguments, ports and pairing keys", () => {
  assert.deepEqual(parseArguments([]), { kiosks: 1, reset: false, dashboard: true, portBase: 8790, state: parseArguments([]).state });
  assert.equal(parseArguments(["--kiosks", "2", "--reset", "--no-dashboard"]).kiosks, 2);
  assert.throws(() => parseArguments(["--kiosks", "5"]), /1 to 4/);
  assert.throws(() => parseArguments(["--state", "../elsewhere"]), /under .provision/);
  assert.deepEqual(virtualPorts(9000, 2), { panel: 9000, api: 9002, dashboard: 9003, kiosks: [9010, 9011], screens: [9020, 9021], links: [9030, 9031] });
  assert.deepEqual(decodePairingKey(pairingKey("http://127.0.0.1:9001", "ABC123DEF456", "Virtual kiosk 1")), { apiUrl: "http://127.0.0.1:9001", code: "ABC123DEF456", kioskName: "Virtual kiosk 1" });
});

test("each Meeting card state gives Test meeting A times the Worker's scan rules read as that state", () => {
  const accepted = { in_progress: true, early: true, later: false, none_today: false, late: true, ended: false };
  assert.deepEqual(Object.keys(meetingStates), Object.keys(accepted));
  // Mid-day, just after midnight and just before it (UTC), with the default and with other allowances.
  for (const now of [Date.parse("2026-11-18T15:00:00.000Z"), Date.parse("2026-11-18T00:01:00.000Z"), Date.parse("2026-11-18T23:58:00.000Z")]) {
    for (const allowances of [{ earlyScanMinutes: 15, lateScanMinutes: 30 }, { earlyScanMinutes: 180, lateScanMinutes: 2 }]) {
      const other = { title: "Test meeting B", startsAt: new Date(now + 7 * 86_400_000).toISOString(), endsAt: new Date(now + 7 * 86_400_000 + 7_200_000).toISOString() };
      for (const [state, scanAccepted] of Object.entries(accepted)) {
        const status = meetingStatus([other, { title: "Test meeting A", ...meetingTimes(state, now, allowances) }], now, allowances);
        assert.deepEqual({ state: status.state, scanAccepted: status.scanAccepted, scanMeetingTitle: status.scanMeetingTitle, meetingCount: status.meetingCount }, { state, scanAccepted, scanMeetingTitle: scanAccepted ? "Test meeting A" : null, meetingCount: 2 }, `${state} at ${new Date(now).toISOString()}`);
      }
    }
  }
  assert.equal(meetingStatus([], Date.now()).state, "missing");
  assert.throws(() => meetingTimes("early", Date.now(), { earlyScanMinutes: 0, lateScanMinutes: 30 }), /early arrival allowance/);
  assert.throws(() => meetingTimes("cancelled"), /Meeting state must be one of/);
});
