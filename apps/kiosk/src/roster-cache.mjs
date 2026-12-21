import { chmod, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { cleanPinHash } from "./member-pins.mjs";

// Emails come only to kiosks in Member search mode, for matching; PIN hashes and locks only to kiosks with Require PIN.
// Neither is ever shown: visibleMember() is all a screen or maintenance page receives.
function cleanMembers(value, { email = true, pins = true } = {}) {
  if (!Array.isArray(value) || value.length > 10_000) throw new Error("Roster cache is invalid");
  return value.map((member) => {
    const memberId = typeof member?.memberId === "string" ? member.memberId.trim() : "";
    if (!memberId || memberId.length > 100 || /[\u0000-\u001f\u007f]/.test(memberId)) throw new Error("Roster cache is invalid");
    const clean = { memberId, firstName: String(member.firstName ?? "").slice(0, 100), lastName: String(member.lastName ?? "").slice(0, 100) };
    // The member's lasting identity. Their typed member ID can change; this does not. Never shown.
    if (typeof member.rosterId === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(member.rosterId)) clean.rosterId = member.rosterId;
    if (email && typeof member.email === "string" && member.email.trim() && member.email.length <= 320) clean.email = member.email.trim();
    const pin = pins ? cleanPinHash(member.pin) : null;
    if (pin) clean.pin = pin;
    if (pins && typeof member.pinLockedUntil === "string" && Number.isFinite(Date.parse(member.pinLockedUntil))) clean.pinLockedUntil = member.pinLockedUntil;
    return clean;
  });
}

/** What a screen may show of a member: name and member ID, never email or PIN data. */
export const visibleMember = ({ memberId, firstName, lastName }) => ({ memberId, firstName, lastName });

/**
 * Members whose typed member ID differs between two roster snapshots, matched by rosterId only: [{ rosterId, from, to }].
 * Every change is read from the earlier snapshot, so two members who swapped IDs give two moves. A snapshot that is
 * not a list, or that repeats a rosterId or a member ID, gives no moves at all.
 */
export function memberIdChanges(before, after) {
  const index = (members) => {
    if (!Array.isArray(members)) return undefined;
    const byRosterId = new Map(), memberIds = new Set();
    for (const member of members) {
      const memberId = member?.memberId;
      if (typeof memberId !== "string" || !memberId || memberIds.has(memberId)) return undefined;
      memberIds.add(memberId);
      if (typeof member.rosterId !== "string" || !member.rosterId) continue;
      if (byRosterId.has(member.rosterId)) return undefined;
      byRosterId.set(member.rosterId, memberId);
    }
    return byRosterId;
  };
  const earlier = index(before), later = index(after);
  if (!earlier || !later) return [];
  return [...earlier].filter(([rosterId, from]) => later.has(rosterId) && later.get(rosterId) !== from).map(([rosterId, from]) => ({ rosterId, from, to: later.get(rosterId) }));
}

export function createRosterCache(path) {
  let members; let numericIds = false;
  const remember = (next) => { members = next; numericIds = next.length > 0 && next.every((member) => /^\d+$/.test(member.memberId)); };
  async function load() {
    if (members) return members;
    try { remember(cleanMembers(JSON.parse(await readFile(path, "utf8"))?.members)); }
    catch (error) { if (error?.code !== "ENOENT") throw error; remember([]); }
    return members;
  }
  async function read() { return (await load()).map((member) => structuredClone(member)); }
  async function write(next) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 }); const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try { const file = await open(temporary, "wx", 0o600); try { await file.writeFile(`${JSON.stringify({ version: 1, members: next })}\n`); await file.sync(); } finally { await file.close(); } await chmod(temporary, 0o600); await rename(temporary, path); remember(next); }
    catch (error) { await unlink(temporary).catch(() => undefined); throw error; }
  }
  return {
    read,
    async has(memberId) { const normalized = typeof memberId === "string" ? memberId.trim() : ""; return (await load()).some((member) => member.memberId === normalized); },
    /** The member with exactly this member ID, including cached PIN data, or undefined. */
    async find(memberId) { const normalized = typeof memberId === "string" ? memberId.trim() : ""; const member = (await load()).find((item) => item.memberId === normalized); return member && structuredClone(member); },
    /**
     * The member with this roster identity, or undefined. `rosterIds` says whether the cached roster carries roster
     * identities at all: a Worker before them sends none, and then a missing member says nothing.
     */
    async findByRosterId(rosterId) {
      const current = await load(), member = typeof rosterId === "string" ? current.find((item) => item.rosterId === rosterId) : undefined;
      return { member: member && structuredClone(member), rosterIds: current.length > 0 && current.every((item) => typeof item.rosterId === "string") };
    },
    /** True when every cached member ID is digits only, so member ID entry can use a keypad. */
    async numericIds() { await load(); return numericIds; },
    /**
     * Replaces the cached roster. beforeWrite(previous, next) runs first, with the roster as cached and as it is about
     * to be; if it throws, the cache keeps the earlier roster, so whatever compares the two sees the same change again.
     */
    async replace(value, options, { beforeWrite } = {}) {
      const next = cleanMembers(value, options);
      if (beforeWrite) await beforeWrite(await read().catch(() => []), next.map((member) => structuredClone(member)));
      await write(next); return read();
    },
    /** Drops emails or PIN data already cached when the kiosk stops searching or stops requiring a PIN. */
    async retain({ email = true, pins = true } = {}) {
      const current = await load();
      if (current.some((member) => (!email && "email" in member) || (!pins && ("pin" in member || "pinLockedUntil" in member)))) await write(cleanMembers(current, { email, pins }));
    },
  };
}

/**
 * Fetches the roster and caches it: refresh(config) returns the roster as fetched. One refresh runs at a time, each
 * fetching only after the one before it finished, so two callers never both compare against the same earlier cache.
 *
 * A member whose ID changed keeps their offline wrong PIN tries and any lock: the ledger moves them first, and the
 * cache is replaced only after that succeeded. If the move fails, or the kiosk stops in between, the cache still holds
 * the earlier roster and the next refresh finds the same change again (moveMembers skips what it already did).
 */
export function createRosterRefresh({ fetchRoster, rosterCache, pinFailures, keeps = () => undefined }) {
  let tail = Promise.resolve();
  return (config) => {
    const run = tail.then(async () => {
      const roster = await fetchRoster(config);
      await rosterCache.replace(roster?.members ?? [], keeps(), { beforeWrite: async (before, after) => {
        const moves = memberIdChanges(before, after);
        if (moves.length) await pinFailures.moveMembers(moves);
      } });
      return roster;
    });
    tail = run.catch(() => undefined);
    return run;
  };
}

/**
 * When a kiosk that is not reading fingerprints loads its roster, asked once per configuration poll (due()).
 *
 * A load is owed from the start (this process has loaded nothing yet) and after every mode change (owe()), until one
 * succeeds: it is made with each poll, and after quickTries failures in a row with every slowEvery-th poll, so a roster
 * that cannot be loaded does not cost a request every poll. Otherwise the roster is loaded again refreshMs after the
 * last load or attempt, and a failed refresh waits for the next.
 */
export function createRosterLoadSchedule({ now = Date.now, refreshMs = 5 * 60_000, quickTries = 3, slowEvery = 5 } = {}) {
  let owed = true, failures = 0, waited = 0, loadedAt = 0;
  return {
    owe() { owed = true; failures = 0; waited = 0; },
    due() {
      if (owed) { if (failures < quickTries) return true; waited += 1; if (waited >= slowEvery) return true; }
      return now() - loadedAt >= refreshMs;
    },
    started() { loadedAt = now(); waited = 0; },
    /** Any load that succeeded, also one maintenance asked for: the routine refresh counts from it. */
    loaded() { loadedAt = now(); },
    succeeded() { owed = false; failures = 0; loadedAt = now(); },
    failed() { failures += 1; },
  };
}

/**
 * What the kiosk's log says about a roster load that failed: a short code such as ECONNRESET or TimeoutError, never the
 * error's message, which can carry text from the server's answer.
 */
export function rosterFailureReason(error) {
  for (const value of [error?.cause?.code, error?.code, error?.name]) if (typeof value === "string" && /^[A-Za-z0-9_]{1,40}$/.test(value)) return value;
  return "Error";
}
