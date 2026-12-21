// Dependency mocks belong to the isolated test process. Production has no
// sensor bypass or synthetic-reader mode.
import { mock } from "node:test";
import { once } from "node:events";
const original = await import("../../apps/kiosk/src/r503.mjs");
const identityResolver = await import("../../apps/kiosk/src/identity-resolver.mjs");
const attendanceClock = await import("../../apps/kiosk/src/attendance-clock.mjs");
const presenceRestart = await import("../../apps/kiosk/src/presence-restart.mjs");
// Shared synthetic boot and comparable elapsed time let Windows exercise the
// actual checkpoint implementation. OS boot validation has separate store tests.
mock.module(new URL("../../apps/kiosk/src/presence-restart.mjs", import.meta.url).href, { namedExports: {
  createPresenceRestartStore: path => presenceRestart.createPresenceRestartStore(path, {
    sample: async () => ({ bootId: "synthetic-runtime-boot", elapsedMs: Math.floor(performance.timeOrigin + performance.now()) }),
  }),
} });
mock.module(new URL("../../apps/kiosk/src/attendance-clock.mjs", import.meta.url).href, { namedExports: {
  createAttendanceClock: path => attendanceClock.createAttendanceClock(path, {
    synchronized: async () => false,
    sample: async () => ({ bootId: "synthetic-runtime-boot", elapsedMs: Math.floor(performance.timeOrigin + performance.now()), wallMs: Date.now() }),
  }),
} });
let present = true, slot = 0, enrollCalls = 0, holdEnrollment = false, releaseEnrollment;
// Observation counters let the tests wait for what the service has seen instead of sleeping:
// reads that found no finger, and runs of its 250 ms capture-permission and finger-removal timer.
let noFingerReads = 0, captureTicks = 0;
const read = () => { if (!present) noFingerReads++; return present; };
const nativeSetInterval = globalThis.setInterval;
globalThis.setInterval = (callback, delay, ...rest) => nativeSetInterval(delay === 250 ? (...args) => { captureTicks++; return callback(...args); } : callback, delay, ...rest);
let holdIdentity = false, identityCalls = 0, releaseIdentity;
const occupied = new Set([0]);
const sensor = {
  status: async () => ({ connected: true, templateCount: occupied.size }),
  occupiedSlots: async () => [...occupied],
  fingerPresent: async () => read(),
  scan: async () => read() ? { status: "match", slot, score: 100 } : { status: "no_finger" },
  led: async () => {},
  deleteTemplate: async slot => { occupied.delete(slot); },
  enroll: async (nextSlot, { onProgress, checkActive = () => {}, beforeStore = async () => {} }) => {
    enrollCalls++;
    await onProgress("enroll_wait_first");
    if (holdEnrollment) await new Promise(resolve => { releaseEnrollment = resolve; });
    await onProgress("enroll_scan_accepted"); await onProgress("enroll_wait_second");
    await beforeStore(); checkActive();
    occupied.add(nextSlot); slot = nextSlot; present = true;
    await onProgress("enroll_success"); return { slot };
  },
};
mock.module(new URL("../../apps/kiosk/src/r503.mjs", import.meta.url).href, { namedExports: { ...original, createR503: () => sensor } });
// The service constructs this adapter even with a mocked sensor.
mock.module(new URL("../../apps/kiosk/src/serial-transport.mjs", import.meta.url).href, { namedExports: { createSerialExchange: () => async () => { throw new Error("Synthetic test must not use serial transport"); } } });
mock.module(new URL("../../apps/kiosk/src/network-manager.mjs", import.meta.url).href, { namedExports: { createNetworkManager: () => ({ diagnostics: async () => ({ type: "wifi", signal: 100 }) }) } });
mock.module(new URL("../../apps/kiosk/src/identity-resolver.mjs", import.meta.url).href, { namedExports: { resolveIdentityObservation: async input => {
  identityCalls++;
  if (holdIdentity) await new Promise(resolve => { releaseIdentity = resolve; });
  return identityResolver.resolveIdentityObservation(input);
} } });
process.on("message", message => {
  if (message.orderlyStop) { process.emit("SIGTERM"); return; }
  if (message.crashStop) { process.exit(99); return; }
  if (message.present !== undefined) present = message.present;
  if (message.slot !== undefined) slot = message.slot;
  for (const extra of message.occupy ?? []) occupied.add(extra);
  if (message.holdEnrollment !== undefined) holdEnrollment = message.holdEnrollment;
  if (message.releaseEnrollment) { releaseEnrollment?.(); releaseEnrollment = undefined; }
  if (message.holdIdentity !== undefined) holdIdentity = message.holdIdentity;
  if (message.releaseIdentity) { releaseIdentity?.(); releaseIdentity = undefined; }
  process.send({ id: message.id, enrollCalls, present, slot, identityCalls, noFingerReads, captureTicks, occupied: [...occupied].sort((a, b) => a - b) });
});
// A test can shorten the command and configuration polls, so it need not wait out a production minute for the next one.
if (process.env.LANCERLOGIN_TEST_POLL_MS) {
  const { configureKioskPlatform, kioskPlatform } = await import("../../apps/kiosk/src/kiosk-platform.mjs");
  const ms = Number(process.env.LANCERLOGIN_TEST_POLL_MS);
  configureKioskPlatform({ timing: { ...kioskPlatform.timing, pollIntervals: { ...kioskPlatform.timing.pollIntervals, commandsMs: ms, configurationMs: ms } } });
}
const { server } = await import("../../apps/kiosk/src/service.mjs");
if (!server.listening) await once(server, "listening");
process.send({ ready: true, port: server.address().port });
