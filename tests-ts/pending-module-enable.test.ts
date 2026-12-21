// An added module is turned on once, after the update this tab started to install it is verified and the page has reloaded.
import test from "node:test";
import assert from "node:assert/strict";
import { attachPendingEnableRequest, duePendingEnables, forgetPendingEnable, prunePendingEnables, readPendingEnables, releasePendingEnable, rememberPendingEnable, type EnableMemory, type PendingEnable } from "../apps/dashboard/src/pending-module-enable.ts";
import type { WebUpdateRequest } from "../apps/dashboard/src/web-update.ts";

const memory = (): EnableMemory & { value: string | null } => { const store = { value: null as string | null, read: () => store.value, write: (value: string) => { store.value = value; } }; return store; };
const request = (overrides: Partial<WebUpdateRequest> = {}): WebUpdateRequest => ({ requestId: "request-1", mode: "modules", targetTag: "v2.1.0", targetCommit: "b".repeat(40), releaseNotes: "", releaseUrl: "", previousVersion: "2.1.0", state: "prepared", stage: "prepared", createdAt: "2026-11-28T10:00:00.000Z", expiresAt: "2026-11-28T10:30:00.000Z", updatedAt: "2026-11-28T10:00:00.000Z", backupExported: false, maintenance: false, errorCode: null, runUrl: null, reloadReady: false, ...overrides });
const now = Date.parse("2026-11-28T10:00:00.000Z");
const carpoolCommit = "c".repeat(40); const choresCommit = "d".repeat(40);
const addCarpool = { kind: "add", id: "carpool", commit: carpoolCommit };
const upgradeChores = { kind: "upgrade", id: "chores", commit: choresCommit };
const here = (...ids: string[]) => (id: string) => ids.includes(id);
// Two Admins sharing one browser profile.
const admin = "user-admin-a"; const otherAdmin = "user-admin-b";
const started = (requestId: string) => ({ activeRequest: request({ requestId, state: "awaiting_approval" }) });
const tied = (store: EnableMemory, owner = admin) => readPendingEnables(owner, store, now).map((entry) => [entry.moduleId, entry.requestId]);

test("an added module waits only for the update this tab starts with that addition in it", () => {
  const store = memory();
  rememberPendingEnable(admin, "carpool", carpoolCommit, store, now);
  assert.deepEqual(readPendingEnables(admin, store, now), [{ moduleId: "carpool", commit: carpoolCommit, requestId: null, savedAt: now, userId: admin }]);
  // A prepared request may still be cancelled or expire; a release update, a request another tab began, or one whose
  // pending changes no longer hold this addition is not the one that installs it.
  attachPendingEnableRequest(admin, { activeRequest: request() }, [addCarpool], here("request-1"), store, now);
  attachPendingEnableRequest(admin, { activeRequest: request({ mode: "release", state: "queued" }) }, [addCarpool], here("request-1"), store, now);
  attachPendingEnableRequest(admin, started("request-1"), [addCarpool], here(), store, now);
  attachPendingEnableRequest(admin, started("request-1"), [{ ...addCarpool, commit: choresCommit }, upgradeChores], here("request-1"), store, now);
  assert.deepEqual(tied(store), [["carpool", null]]);
  attachPendingEnableRequest(admin, started("request-1"), [addCarpool, upgradeChores], here("request-1"), store, now);
  assert.deepEqual(tied(store), [["carpool", "request-1"]]);
  // Once tied, a later request never takes it over.
  attachPendingEnableRequest(admin, started("request-2"), [addCarpool], here("request-1", "request-2"), store, now);
  assert.deepEqual(tied(store), [["carpool", "request-1"]]);
  forgetPendingEnable(admin, "carpool", store, now);
  assert.deepEqual(readPendingEnables(admin, store, now), []);
});

test("an addition that is cancelled and removed, or installed some other way, is forgotten and never turned on by another update", () => {
  // Add carpool, cancel the backup, then Remove pending carpool: the next selection read forgets the wish, so updating
  // Chores later neither ties it to that update nor reports carpool as still off.
  const store = memory();
  rememberPendingEnable(admin, "carpool", carpoolCommit, store, now);
  prunePendingEnables(admin, [addCarpool], store, now);
  assert.deepEqual(tied(store), [["carpool", null]], "still pending: kept");
  prunePendingEnables(admin, [], store, now);
  assert.deepEqual(readPendingEnables(admin, store, now), []);
  attachPendingEnableRequest(admin, started("request-2"), [upgradeChores], here("request-2"), store, now);
  assert.deepEqual(duePendingEnables(readPendingEnables(admin, store, now), request({ requestId: "request-2", state: "succeeded", reloadReady: true }), now + 1, null), []);
  // Add carpool whose start was dropped; carpool is then installed by an update another tab started and left off. The
  // addition is no longer pending, so the wish is forgotten before any update in this browser could turn carpool on.
  rememberPendingEnable(admin, "carpool", carpoolCommit, store, now);
  attachPendingEnableRequest(admin, started("request-3"), [addCarpool], here(), store, now);
  prunePendingEnables(admin, [upgradeChores], store, now);
  assert.deepEqual(readPendingEnables(admin, store, now), []);
  // Adding carpool again at another commit replaces the wish, which the old commit's pending entry does not keep.
  rememberPendingEnable(admin, "carpool", choresCommit, store, now);
  prunePendingEnables(admin, [addCarpool], store, now);
  assert.deepEqual(readPendingEnables(admin, store, now), []);
  // A wish already tied to its request is kept when the addition stops being pending: that request installed it.
  rememberPendingEnable(admin, "carpool", carpoolCommit, store, now);
  attachPendingEnableRequest(admin, started("request-4"), [addCarpool], here("request-4"), store, now);
  prunePendingEnables(admin, [], store, now);
  assert.deepEqual(tied(store), [["carpool", "request-4"]]);
});

test("after a failed update the wish waits for the retry this tab starts, and a successful retry turns the module on", () => {
  const store = memory();
  rememberPendingEnable(admin, "carpool", carpoolCommit, store, now);
  attachPendingEnableRequest(admin, started("request-1"), [addCarpool], here("request-1"), store, now);
  const entry = readPendingEnables(admin, store, now)[0] as PendingEnable;
  const failed = request({ state: "failed", stage: "failed", updatedAt: "2026-11-28T10:20:00.000Z" });
  assert.deepEqual(duePendingEnables([entry], failed, now + 60 * 60_000, null), [{ entry, action: "retry" }]);
  releasePendingEnable(admin, "carpool", store, now);
  // The failed update left the addition pending, so the wish is kept; Apply changes in this tab starts the retry.
  prunePendingEnables(admin, [addCarpool], store, now);
  attachPendingEnableRequest(admin, started("request-2"), [addCarpool], here("request-1", "request-2"), store, now);
  assert.deepEqual(tied(store), [["carpool", "request-2"]]);
  const retried = readPendingEnables(admin, store, now)[0] as PendingEnable;
  const verified = request({ requestId: "request-2", state: "succeeded", stage: "succeeded", reloadReady: true, updatedAt: "2026-11-28T11:20:00.000Z" });
  const finished = Date.parse(verified.updatedAt);
  // Succeeded, but this page loaded before it finished: wait for the reload; then it is due, or when this tab reloaded for it.
  assert.deepEqual(duePendingEnables([retried], verified, finished - 1, null), []);
  assert.deepEqual(duePendingEnables([retried], verified, finished + 1, null), [{ entry: retried, action: "enable" }]);
  assert.deepEqual(duePendingEnables([retried], verified, finished - 1, "request-2"), [{ entry: retried, action: "enable" }]);
  // The failed request's result says nothing about the retry, and another request's result nothing about either.
  assert.deepEqual(duePendingEnables([retried], failed, finished + 1, null), []);
  assert.deepEqual(duePendingEnables([retried], null, finished + 1, null), []);
});

test("damaged or old storage is never read", () => {
  const store = memory();
  for (const value of ["not json", "{}", JSON.stringify([{ moduleId: "Car Pool", commit: carpoolCommit, requestId: null, savedAt: now }]), JSON.stringify([{ moduleId: "carpool", commit: carpoolCommit, requestId: 7, savedAt: now }]), JSON.stringify([{ moduleId: "carpool", requestId: null, savedAt: now }])]) { store.value = value; assert.deepEqual(readPendingEnables(admin, store, now), []); }
  store.value = JSON.stringify([{ moduleId: "carpool", commit: carpoolCommit, requestId: "request-1", savedAt: now, userId: admin }]);
  assert.equal(readPendingEnables(admin, store, now).length, 1);
  assert.deepEqual(readPendingEnables(admin, store, now + 2 * 86_400_000 + 1), []);
});

test("a wish belongs to the Admin who made it: another Admin on the same browser profile neither acts on it nor deletes it", () => {
  const store = memory();
  rememberPendingEnable(admin, "carpool", carpoolCommit, store, now);
  // The other Admin's session sees no wish, so nothing is tied to their update or turned on under their name.
  assert.deepEqual(readPendingEnables(otherAdmin, store, now), []);
  attachPendingEnableRequest(otherAdmin, started("request-1"), [addCarpool], here("request-1"), store, now);
  prunePendingEnables(otherAdmin, [], store, now);
  forgetPendingEnable(otherAdmin, "carpool", store, now);
  releasePendingEnable(otherAdmin, "carpool", store, now);
  assert.deepEqual(tied(store), [["carpool", null]], "the first Admin's wish is untouched");
  // The other Admin's own wish for another module is kept beside it, and each sees only their own.
  rememberPendingEnable(otherAdmin, "chores", choresCommit, store, now);
  assert.deepEqual(tied(store), [["carpool", null]]);
  assert.deepEqual(tied(store, otherAdmin), [["chores", null]]);
  // The first Admin's own session still acts on it as before.
  attachPendingEnableRequest(admin, started("request-2"), [addCarpool], here("request-2"), store, now);
  assert.deepEqual(tied(store), [["carpool", "request-2"]]);
  const entry = readPendingEnables(admin, store, now)[0] as PendingEnable;
  assert.deepEqual(duePendingEnables([entry], request({ requestId: "request-2", state: "succeeded", stage: "succeeded", reloadReady: true }), now + 60 * 60_000, null), [{ entry, action: "enable" }]);
  // Every wish still expires after two days, whoever's session reads it.
  assert.deepEqual(readPendingEnables(otherAdmin, store, now + 2 * 86_400_000 + 1), []);
  // An empty user ID never owns a wish.
  rememberPendingEnable("", "carpool", carpoolCommit, store, now);
  assert.deepEqual(readPendingEnables("", store, now), []);
});

test("a wish saved by the previous version names no Admin, so it is dropped and never acted on", () => {
  const store = memory();
  store.value = JSON.stringify([{ moduleId: "carpool", commit: carpoolCommit, requestId: "request-1", savedAt: now }]);
  assert.deepEqual(readPendingEnables(admin, store, now), []);
  // The next selection read clears it, and keeps another Admin's wish as it is.
  const other = { moduleId: "chores", commit: choresCommit, requestId: null, savedAt: now, userId: otherAdmin };
  store.value = JSON.stringify([{ moduleId: "carpool", commit: carpoolCommit, requestId: "request-1", savedAt: now }, other]);
  prunePendingEnables(admin, [], store, now);
  assert.deepEqual(JSON.parse(store.value ?? "[]"), [other]);
  // Nothing stored: nothing is written.
  const empty = memory();
  prunePendingEnables(admin, [], empty, now);
  assert.equal(empty.value, null);
  // The next save by any Admin's session leaves it out.
  store.value = JSON.stringify([{ moduleId: "carpool", commit: carpoolCommit, requestId: "request-1", savedAt: now }]);
  rememberPendingEnable(otherAdmin, "chores", choresCommit, store, now);
  assert.deepEqual(JSON.parse(store.value ?? "[]").map((entry: PendingEnable) => entry.moduleId), ["chores"]);
});
