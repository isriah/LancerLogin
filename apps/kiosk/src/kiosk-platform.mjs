import { spawn } from "node:child_process";
import { deliveryBackoffMs } from "./cloud-client.mjs";
import { cloudRecheckMs } from "./cloud-recheck.mjs";
import { pollIntervals } from "./kiosk-poll.mjs";
import { createNetworkManager } from "./network-manager.mjs";
import { createR503 } from "./r503.mjs";
import { createR503Transaction } from "./r503-transaction.mjs";
import { createSerialExchange } from "./serial-transport.mjs";
import { scanDebounceMs } from "./scanner.mjs";
import { prepareVerifiedKioskUpdate, startVerifiedKioskUpdate } from "./update-command.mjs";

// Hardware and operating-system access for the kiosk service. A Pi uses these defaults. The virtual Pi
// (scripts/virtual-kiosk.mjs) replaces them with fakes before it imports service.mjs, which reads them once
// at load. Nothing in a kiosk release calls configureKioskPlatform.
export const kioskPlatform = {
  // The R503 reader on the serial path, or undefined when LANCERLOGIN_SENSOR_PATH is "disabled".
  sensor: path => path === "disabled" ? undefined : createR503(createSerialExchange(path)),
  templateTransaction: path => createR503Transaction(path),
  networkManager: () => createNetworkManager(),
  // Options for createAttendanceClock; the defaults read /proc and timedatectl.
  clock: {},
  reboot: () => { const child = spawn("/usr/bin/systemctl", ["reboot"], { detached: true, stdio: "ignore" }); child.unref(); },
  prepareUpdate: command => prepareVerifiedKioskUpdate(command),
  startUpdate: options => startVerifiedKioskUpdate(options),
  // How often the service polls the Worker and checks in, how long it ignores a repeated scan, and how it backs off
  // after a refused delivery. A Pi keeps the production values; the virtual Pi shortens them so its scenarios don't wait
  // out minute-long timers.
  timing: { pollIntervals, cloudRecheckMs, scanDebounceMs, deliveryBackoff: deliveryBackoffMs },
};

const timingLimits = { minMs: 250, maxMs: 3_600_000 };
const sameKeys = (value, keys) => Boolean(value) && typeof value === "object" && Object.keys(value).sort().join() === [...keys].sort().join();
const validMs = (ms) => Number.isInteger(ms) && ms >= timingLimits.minMs && ms <= timingLimits.maxMs;
function validTiming(timing) {
  const { pollIntervals: intervals, deliveryBackoff: backoff } = timing ?? {};
  return sameKeys(timing, ["pollIntervals", "cloudRecheckMs", "scanDebounceMs", "deliveryBackoff"])
    && sameKeys(intervals, Object.keys(pollIntervals)) && Object.values(intervals).every(validMs)
    && validMs(timing.cloudRecheckMs) && validMs(timing.scanDebounceMs)
    && sameKeys(backoff, ["baseMs", "maxMs"]) && validMs(backoff.baseMs) && validMs(backoff.maxMs) && backoff.baseMs <= backoff.maxMs;
}

export function configureKioskPlatform(overrides) {
  for (const key of Object.keys(overrides)) if (!Object.hasOwn(kioskPlatform, key)) throw new Error(`Unknown kiosk platform hook ${key}`);
  if (Object.hasOwn(overrides, "timing") && !validTiming(overrides.timing)) throw new Error("Kiosk timing needs every poll interval, the cloud recheck, the scan debounce and the delivery backoff, each 250 ms to 1 hour");
  Object.assign(kioskPlatform, overrides);
}
