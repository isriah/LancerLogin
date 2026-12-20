import test from "node:test";
import assert from "node:assert/strict";
import { kiosksToUpdate, runKioskUpdates, type BulkKiosk } from "../apps/dashboard/src/kiosk-bulk-update.ts";

const now = Date.parse("2026-12-19T12:00:00Z");
const seen = new Date(now - 10_000).toISOString();
const kiosk = (id: string, extra: Partial<BulkKiosk> = {}): BulkKiosk => ({ id, name: `Test Kiosk ${id}`, active: 1, kind: "pi", lastSeenAt: seen, releaseVersion: "2.1.0", ...extra });
const transition = (installed: string) => installed === "2.2.0" ? "current" : installed.includes("dev") ? "replace-development" : "upgrade";

test("Update all picks online Pi kiosks that the latest release is an upgrade for", () => {
  const kiosks = [kiosk("a"), kiosk("b", { releaseVersion: "2.2.0" }), kiosk("c", { kind: "web" }), kiosk("d", { lastSeenAt: new Date(now - 5 * 60_000).toISOString() }), kiosk("e", { active: 0 }), kiosk("f", { releaseVersion: "2.1.0-dev" }), kiosk("g", { lastSeenAt: undefined }), kiosk("h")];
  assert.deepEqual(kiosksToUpdate(kiosks, transition, now).map((item) => item.id), ["a", "h"], "never a current, web, offline, retired or development-build kiosk");
});

test("kiosks are updated one at a time, each only after the one before reports the new release", async () => {
  const state = new Map([["a", "2.1.0"], ["b", "2.1.0"]]); const events: string[] = []; let clock = 0;
  const result = await runKioskUpdates({
    targets: [kiosk("a"), kiosk("b")],
    send: async (item) => { events.push(`send ${item.id}`); },
    read: async () => { for (const [id] of state) if (events.includes(`send ${id}`) && events.filter((event) => event === `poll after ${id}`).length >= 1) state.set(id, "2.2.0"); const last = events.filter((event) => event.startsWith("send ")).at(-1)!.slice(5); events.push(`poll after ${last}`); return [...state].map(([id, releaseVersion]) => kiosk(id, { releaseVersion })); },
    done: (item) => item.releaseVersion === "2.2.0", wait: async (ms) => { clock += ms; }, now: () => clock,
  });
  assert.deepEqual(result, { updated: ["Test Kiosk a", "Test Kiosk b"], remaining: [] });
  assert.ok(events.indexOf("send b") > events.indexOf("poll after a"), "the second kiosk is not started while the first is still updating");
});

test("the run stops at a kiosk the server refuses or that does not come back, and says which are left", async () => {
  let clock = 0; const sent: string[] = [];
  const stuck = await runKioskUpdates({ targets: [kiosk("a"), kiosk("b"), kiosk("c")], send: async (item) => { sent.push(item.id); }, read: async () => [kiosk("a"), kiosk("b"), kiosk("c")], done: (item) => item.releaseVersion === "2.2.0", wait: async (ms) => { clock += ms; }, now: () => clock });
  assert.deepEqual(sent, ["a"], "nothing is sent to the next kiosk");
  assert.deepEqual(stuck, { updated: [], stopped: { name: "Test Kiosk a", reason: "It did not report the new release within 10 minutes." }, remaining: ["Test Kiosk b", "Test Kiosk c"] });
  const refused = await runKioskUpdates({ targets: [kiosk("a"), kiosk("b")], send: async () => { throw new Error("The release could not be confirmed."); }, read: async () => [], done: () => true, wait: async () => {}, now: () => 0 });
  assert.deepEqual(refused, { updated: [], stopped: { name: "Test Kiosk a", reason: "The release could not be confirmed." }, remaining: ["Test Kiosk b"] });
  // A dashboard read that fails is tried again rather than counted against the kiosk.
  let reads = 0; clock = 0;
  const flaky = await runKioskUpdates({ targets: [kiosk("a")], send: async () => {}, read: async () => { if (++reads < 3) throw new Error("network"); return [kiosk("a", { releaseVersion: "2.2.0" })]; }, done: (item) => item.releaseVersion === "2.2.0", wait: async (ms) => { clock += ms; }, now: () => clock });
  assert.deepEqual(flaky.updated, ["Test Kiosk a"]);
});
