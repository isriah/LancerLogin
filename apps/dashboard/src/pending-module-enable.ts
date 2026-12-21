import { readStorage, writeStorage } from "./browser-storage.ts";
import type { WebUpdateRequest, WebUpdateResponse } from "./web-update.ts";

/**
 * A module added in Settings > Modules is turned on once the update that installs it is verified and the dashboard has
 * reloaded with its code. Nothing in the database records that wish, so this browser remembers it in localStorage: the
 * module ID and the commit its addition pinned, the module-changes request that installs it once this tab has started one
 * with that addition in it, and the user ID of the Admin who made it. The wish is forgotten when the addition is no longer
 * pending without having been installed by that request (removed, replaced, or installed some other way), after it is
 * acted on, and after two days.
 *
 * Browser profiles can be shared, so every function takes the signed-in user's ID (`owner`) and reads and changes only that
 * user's wishes: another Admin's session neither acts on a wish nor deletes it, so the audit of the enable names the Admin
 * who asked for it. A wish saved before wishes named their Admin belongs to nobody: it is never read, and the next save
 * leaves it out.
 */
export const pendingEnableKey = "lancerlogin-pending-module-enable";
export type PendingEnable = { moduleId: string; commit: string; requestId: string | null; savedAt: number; userId: string };
/** A committed change as Settings > Modules lists it: only additions matter here. */
export type PendingAddition = { kind: string; id: string; commit?: string };
export type EnableMemory = { read: () => string | null; write: (value: string) => void };
const maxAgeMs = 2 * 86_400_000;
const browserMemory: EnableMemory = { read: () => readStorage("local", pendingEnableKey), write: (value) => writeStorage("local", pendingEnableKey, value) };
/** When this dashboard page loaded: a request that finished before it means the page already runs the new code. */
export const pageLoadedAt = Date.now();

/** Every Admin's wishes that are well formed, name their Admin and have not expired. */
function readAll(memory: EnableMemory, now: number): PendingEnable[] {
  let value: unknown;
  try { value = JSON.parse(memory.read() ?? "[]"); } catch { return []; }
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is PendingEnable => Boolean(entry) && typeof entry === "object"
    && typeof entry.moduleId === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(entry.moduleId) && typeof entry.commit === "string" && /^[0-9a-f]{40}$/.test(entry.commit)
    && (entry.requestId === null || typeof entry.requestId === "string") && typeof entry.savedAt === "number" && now - entry.savedAt < maxAgeMs
    && typeof entry.userId === "string" && entry.userId.length > 0 && entry.userId.length <= 200);
}
/** The signed-in Admin's wishes. */
export function readPendingEnables(owner: string, memory = browserMemory, now = Date.now()): PendingEnable[] {
  return owner ? readAll(memory, now).filter((entry) => entry.userId === owner) : [];
}
/** Replaces the signed-in Admin's wishes, keeping every other Admin's as they are. */
function save(owner: string, entries: PendingEnable[], memory: EnableMemory, now: number) {
  if (!owner) return;
  memory.write(JSON.stringify([...readAll(memory, now).filter((entry) => entry.userId !== owner), ...entries]));
}
const pendingAddition = (pending: readonly PendingAddition[], entry: PendingEnable) => pending.some((change) => change.kind === "add" && change.id === entry.moduleId && change.commit === entry.commit);

/** Remember to turn a module on after the update that installs this addition; replaces this Admin's earlier wish for the same module. */
export function rememberPendingEnable(owner: string, moduleId: string, commit: string, memory = browserMemory, now = Date.now()) {
  save(owner, [...readPendingEnables(owner, memory, now).filter((entry) => entry.moduleId !== moduleId), { moduleId, commit, requestId: null, savedAt: now, userId: owner }], memory, now);
}
export function forgetPendingEnable(owner: string, moduleId: string, memory = browserMemory, now = Date.now()) {
  save(owner, readPendingEnables(owner, memory, now).filter((entry) => entry.moduleId !== moduleId), memory, now);
}
/** After a failed update, the wish waits again for the next update this tab starts with the same addition (Apply changes). */
export function releasePendingEnable(owner: string, moduleId: string, memory = browserMemory, now = Date.now()) {
  save(owner, readPendingEnables(owner, memory, now).map((entry) => entry.moduleId === moduleId ? { ...entry, requestId: null } : entry), memory, now);
}

/**
 * The committed selection was read: a wish not yet tied to a request is forgotten when its addition is no longer pending,
 * because it was removed, replaced by another commit, or installed by an update this tab did not start. Expired, damaged
 * and unowned entries are cleared at the same time; other Admins' wishes are kept as they are.
 */
export function prunePendingEnables(owner: string, pending: readonly PendingAddition[], memory = browserMemory, now = Date.now()) {
  const stored = memory.read();
  if (!owner || stored === null) return;
  const kept = readPendingEnables(owner, memory, now).filter((entry) => entry.requestId !== null || pendingAddition(pending, entry));
  if (JSON.stringify([...readAll(memory, now).filter((entry) => entry.userId !== owner), ...kept]) !== stored) save(owner, kept, memory, now);
}

/**
 * Ties waiting wishes to a module-changes request once it has started, only when this tab began that request
 * (`startedHere`) and the addition the wish was made for is still pending, so the request installs it. Committing a module
 * change expires every prepared request and is refused while an update runs, so the pending changes read before the start
 * are the ones the request pinned.
 */
export function attachPendingEnableRequest(owner: string, status: Pick<WebUpdateResponse, "activeRequest">, pending: readonly PendingAddition[], startedHere: (requestId: string) => boolean, memory = browserMemory, now = Date.now()) {
  const active = status.activeRequest;
  if (!active || active.mode !== "modules" || active.state === "prepared" || !startedHere(active.requestId)) return;
  const entries = readPendingEnables(owner, memory, now);
  if (!entries.some((entry) => entry.requestId === null && pendingAddition(pending, entry))) return;
  save(owner, entries.map((entry) => entry.requestId === null && pendingAddition(pending, entry) ? { ...entry, requestId: active.requestId } : entry), memory, now);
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
