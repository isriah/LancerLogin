import { readStorage, writeStorage } from "./browser-storage.ts";
import type { WebUpdateRequest, WebUpdateResponse } from "./web-update.ts";

/**
 * A module added in Settings > Modules is turned on once the update that installs it is verified and the dashboard has
 * reloaded with its code. Nothing in the database records that wish, so this browser remembers it in localStorage: the
 * module ID and the commit its addition pinned, and the module-changes request that installs it once this tab has
 * started one with that addition in it. The wish is forgotten when the addition is no longer pending without having been
 * installed by that request (removed, replaced, or installed some other way), after it is acted on, and after two days.
 */
export const pendingEnableKey = "lancerlogin-pending-module-enable";
export type PendingEnable = { moduleId: string; commit: string; requestId: string | null; savedAt: number };
/** A committed change as Settings > Modules lists it: only additions matter here. */
export type PendingAddition = { kind: string; id: string; commit?: string };
export type EnableMemory = { read: () => string | null; write: (value: string) => void };
const maxAgeMs = 2 * 86_400_000;
const browserMemory: EnableMemory = { read: () => readStorage("local", pendingEnableKey), write: (value) => writeStorage("local", pendingEnableKey, value) };
/** When this dashboard page loaded: a request that finished before it means the page already runs the new code. */
export const pageLoadedAt = Date.now();

export function readPendingEnables(memory = browserMemory, now = Date.now()): PendingEnable[] {
  let value: unknown;
  try { value = JSON.parse(memory.read() ?? "[]"); } catch { return []; }
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is PendingEnable => Boolean(entry) && typeof entry === "object"
    && typeof entry.moduleId === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(entry.moduleId) && typeof entry.commit === "string" && /^[0-9a-f]{40}$/.test(entry.commit)
    && (entry.requestId === null || typeof entry.requestId === "string") && typeof entry.savedAt === "number" && now - entry.savedAt < maxAgeMs);
}
function save(entries: PendingEnable[], memory: EnableMemory) { memory.write(JSON.stringify(entries)); }
const pendingAddition = (pending: readonly PendingAddition[], entry: PendingEnable) => pending.some((change) => change.kind === "add" && change.id === entry.moduleId && change.commit === entry.commit);

/** Remember to turn a module on after the update that installs this addition; replaces an earlier wish for the same module. */
export function rememberPendingEnable(moduleId: string, commit: string, memory = browserMemory, now = Date.now()) {
  save([...readPendingEnables(memory, now).filter((entry) => entry.moduleId !== moduleId), { moduleId, commit, requestId: null, savedAt: now }], memory);
}
export function forgetPendingEnable(moduleId: string, memory = browserMemory, now = Date.now()) {
  save(readPendingEnables(memory, now).filter((entry) => entry.moduleId !== moduleId), memory);
}
/** After a failed update, the wish waits again for the next update this tab starts with the same addition (Apply changes). */
export function releasePendingEnable(moduleId: string, memory = browserMemory, now = Date.now()) {
  save(readPendingEnables(memory, now).map((entry) => entry.moduleId === moduleId ? { ...entry, requestId: null } : entry), memory);
}

/**
 * The committed selection was read: a wish not yet tied to a request is forgotten when its addition is no longer pending,
 * because it was removed, replaced by another commit, or installed by an update this tab did not start.
 */
export function prunePendingEnables(pending: readonly PendingAddition[], memory = browserMemory, now = Date.now()) {
  const entries = readPendingEnables(memory, now);
  const kept = entries.filter((entry) => entry.requestId !== null || pendingAddition(pending, entry));
  if (kept.length !== entries.length) save(kept, memory);
}

/**
 * Ties waiting wishes to a module-changes request once it has started, only when this tab began that request
 * (`startedHere`) and the addition the wish was made for is still pending, so the request installs it. Committing a module
 * change expires every prepared request and is refused while an update runs, so the pending changes read before the start
 * are the ones the request pinned.
 */
export function attachPendingEnableRequest(status: Pick<WebUpdateResponse, "activeRequest">, pending: readonly PendingAddition[], startedHere: (requestId: string) => boolean, memory = browserMemory, now = Date.now()) {
  const active = status.activeRequest;
  if (!active || active.mode !== "modules" || active.state === "prepared" || !startedHere(active.requestId)) return;
  const entries = readPendingEnables(memory, now);
  if (!entries.some((entry) => entry.requestId === null && pendingAddition(pending, entry))) return;
  save(entries.map((entry) => entry.requestId === null && pendingAddition(pending, entry) ? { ...entry, requestId: active.requestId } : entry), memory);
}

/**
 * What to do with each wish tied to the last completed module-changes request: `enable` once it succeeded and this page
 * loaded after it (or reloaded for it), `retry` when it ended any other way, so the next update this tab starts with the
 * same addition can still turn it on; otherwise wait.
 */
export function duePendingEnables(entries: PendingEnable[], completed: WebUpdateRequest | null | undefined, loadedAt: number, reloadedFor: string | null): Array<{ entry: PendingEnable; action: "enable" | "retry" }> {
  if (!completed || completed.mode !== "modules") return [];
  return entries.filter((entry) => entry.requestId === completed.requestId).flatMap((entry): Array<{ entry: PendingEnable; action: "enable" | "retry" }> => {
    if (completed.state !== "succeeded") return [{ entry, action: "retry" }];
    const reloaded = Date.parse(completed.updatedAt) <= loadedAt || reloadedFor === completed.requestId;
    return reloaded && !completed.maintenance ? [{ entry, action: "enable" }] : [];
  });
}
