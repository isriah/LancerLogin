import { fingerprintDiagnosticError, fingerprintDiagnosticOperation } from "./fingerprint-diagnostics.mjs";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { acquireFingerprintStateLock } from "./fingerprint-state-lock.mjs";
import { replaceFile } from "./replace-file.mjs";

const id = (value) => typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
const memberId = value => typeof value === "string" && value.length > 0 && value.length <= 100 && value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value);
const digest = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const phases = ["reserved", "stored", "mapped", "complete"];
const safeMode = (stat) => process.platform === "win32" || ((stat.mode & 0o077) === 0 && stat.uid === process.getuid());
const fail = () => { throw fingerprintDiagnosticError("local_state_review"); };
const fields = ["transferId", "senderId", "senderPairingId", "senderKeyId", "memberId", "enrollmentId", "revision", "envelopeDigest"];

// Contains delivery metadata only, never a template or private key. Call reserve
// only after authenticating the envelope, checking current roster membership and
// reading actual sensor occupancy under the shared sensor operation lock.
export function createFingerprintJournal(path, binding, { allowSuperseded = false } = {}) {
  if (![binding?.installationId, binding?.kioskId, binding?.pairingId].every(id)) return fail();
  const bound = { installationId: binding.installationId, kioskId: binding.kioskId, pairingId: binding.pairingId };
  let tail = Promise.resolve();
  const exclusive = (operation) => {
    const result = tail.then(operation, operation); tail = result.then(() => undefined, () => undefined); return result;
  };
  const validRecord = (record) => record && fields.slice(0, 6).every((field) => field === "memberId" ? memberId(record[field]) : id(record[field])) && digest(record.senderKeyId) && digest(record.envelopeDigest)
    && Number.isSafeInteger(record.revision) && record.revision > 0 && Number.isInteger(record.slot) && record.slot >= 0 && record.slot < 1024
    && [...phases, "needs_review", ...(allowSuperseded ? ["superseded", "retiring"] : [])].includes(record.phase) && Object.keys(record).length === fields.length + 2;
  async function directory() {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const stat = await lstat(dirname(path));
    if (!stat.isDirectory() || stat.isSymbolicLink() || !safeMode(stat)) return fail();
  }
  async function load() {
    let file;
    let existed = false;
    try {
      const entry = await lstat(path);
      existed = true;
      if (!entry.isFile() || entry.isSymbolicLink() || !safeMode(entry)) return fail();
      file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const stat = await file.stat();
      if (!stat.isFile() || !safeMode(stat) || stat.size > 1048576 || stat.ino !== entry.ino || stat.dev !== entry.dev) return fail();
      const state = JSON.parse(await file.readFile("utf8"));
      if (state?.version !== 1 || !Object.keys(bound).every((key) => state.binding?.[key] === bound[key]) || !Array.isArray(state.records) || state.records.length > 1024 || !state.records.every(validRecord)) return fail();
      const current = state.records.filter(record => record.phase !== "superseded");
      if (new Set(state.records.map((record) => record.transferId)).size !== state.records.length || new Set(current.map((record) => record.slot)).size !== current.length) return fail();
      return state;
    } catch (error) {
      if (!existed && error?.code === "ENOENT") return { version: 1, binding: { ...bound }, records: [] };
      return fail();
    } finally { await file?.close(); }
  }
  async function save(state) {
    const temporary = `${path}.${randomUUID()}.tmp`;
    let file;
    try {
      file = await open(temporary, "wx", 0o600);
      await file.writeFile(JSON.stringify(state)); await file.sync(); await file.close(); file = undefined;
      await chmod(temporary, 0o600); await replaceFile(temporary, path);
      if (process.platform !== "win32") {
        const parent = await open(dirname(path), constants.O_RDONLY);
        try { await parent.sync(); } finally { await parent.close(); }
      }
    } finally { await file?.close(); await unlink(temporary).catch(() => undefined); }
  }
  const mutate = (operation, { onlyIfChanged = false } = {}) => exclusive(async () => {
    await fingerprintDiagnosticOperation("local_state_review", directory); let lock;
    try {
      lock = await fingerprintDiagnosticOperation("local_state_review", () => acquireFingerprintStateLock(`${path}.lock`));
      const state = await fingerprintDiagnosticOperation("local_state_review", load);
      const result = operation(state);
      if (!onlyIfChanged || result.changed) await fingerprintDiagnosticOperation("local_state_review", () => save(state));
      return { ...result };
    } finally { if (lock) await fingerprintDiagnosticOperation("local_state_review", () => lock.close()); }
  });
  return {
    list: () => exclusive(async () => { await fingerprintDiagnosticOperation("local_state_review", directory); return (await fingerprintDiagnosticOperation("local_state_review", load)).records.map((record) => ({ ...record })); }),
    reserve: (context, envelopeDigest, { capacity, occupiedSlots, mappedSlots, existingSlot, supersedeExisting = false }) => mutate((state) => {
      if (context?.installationId !== bound.installationId || context?.recipientId !== bound.kioskId || context?.recipientPairingId !== bound.pairingId || context.senderId === bound.kioskId) return fail();
      const request = Object.fromEntries(fields.map((field) => [field, field === "envelopeDigest" ? envelopeDigest : context[field]]));
      if (!validRecord({ ...request, slot: 0, phase: "reserved" })) return fail();
      const existing = state.records.find((record) => record.transferId === request.transferId);
      if (existing) {
        if (!fields.every((field) => existing[field] === request[field])) return fail();
        if (existing.phase === "superseded") {
          // A source may explicitly re-enroll a previously superseded model in
          // this same slot. Incoming manifests never request this permission.
          if (!allowSuperseded || !supersedeExisting || existingSlot !== existing.slot || !Number.isInteger(capacity) || capacity < 1 || capacity > 1024 || existingSlot >= capacity || !Array.isArray(occupiedSlots) || !occupiedSlots.includes(existingSlot) || !Array.isArray(mappedSlots) || !mappedSlots.includes(existingSlot)) return fail();
          const owners = state.records.filter(record => record.slot === existingSlot && record.phase !== "superseded");
          if (owners.some(record => record.phase !== "complete")) return fail();
          for (const record of owners) record.phase = "superseded";
          existing.phase = "complete";
        }
        return existing;
      }
      const history = state.records.filter((record) => record.senderId === request.senderId && record.enrollmentId === request.enrollmentId);
      if (history.some((record) => record.memberId !== request.memberId || record.revision >= request.revision || record.phase !== "complete")) return fail();
      if (!Number.isInteger(capacity) || capacity < 1 || capacity > 1024 || state.records.length >= 1024) return fail();
      for (const slots of [occupiedSlots, mappedSlots]) if (!Array.isArray(slots) || slots.length > 1024 || !slots.every((slot) => Number.isInteger(slot) && slot >= 0 && slot < capacity)) return fail();
      const unavailable = new Set([...occupiedSlots, ...mappedSlots, ...state.records.map((record) => record.slot)]);
      let slot = 0; while (unavailable.has(slot) && slot < capacity) slot += 1;
      if (existingSlot !== undefined) {
        if (!Number.isInteger(existingSlot) || existingSlot < 0 || existingSlot >= capacity || !occupiedSlots.includes(existingSlot) || !mappedSlots.includes(existingSlot)) return fail();
        const owners = state.records.filter(record => record.slot === existingSlot && record.phase !== "superseded");
        if (owners.length && (!allowSuperseded || !supersedeExisting || owners.some(record => record.phase !== "complete"))) return fail();
        for (const record of owners) record.phase = "superseded";
        slot = existingSlot;
      }
      if (slot >= capacity) throw new Error("Fingerprint reader has no available slot");
      const record = { ...request, slot, phase: "reserved" }; state.records.push(record); return record;
    }),
    suppressSlot: (slot, member) => mutate(state => {
      if (!allowSuperseded || !Number.isInteger(slot) || !memberId(member)) return fail();
      const records = state.records.filter(record => record.slot === slot && record.phase !== "superseded");
      if (records.some(record => record.memberId !== member || !["complete", "stored", "mapped"].includes(record.phase))) return fail();
      for (const record of records) record.phase = "superseded";
      return { suppressed: records.length };
    }),
    suppress: (context, slot, { pending = false } = {}) => mutate(state => {
      if (!allowSuperseded || context?.installationId !== bound.installationId || context?.recipientId !== bound.kioskId || context?.recipientPairingId !== bound.pairingId) return fail();
      const record = { ...Object.fromEntries(fields.map(field => [field, field === "envelopeDigest" ? "0".repeat(64) : context[field]])), slot, phase: pending ? "retiring" : "superseded" };
      if (!validRecord(record)) return fail();
      const existing = state.records.find(item => item.transferId === record.transferId);
      if (existing) {
        if (existing.memberId !== record.memberId || existing.slot !== slot) return fail();
        existing.phase = pending ? "retiring" : "superseded"; return existing;
      }
      if (state.records.length >= 1024) return fail();
      state.records.push(record); return record;
    }),
    // After the reader cleanup erased retired templates, drop superseded records for slots that are now empty so
    // cloud imports can reuse them. A record still owning a slot (any other phase) keeps every record for that slot.
    forgetSuperseded: (emptySlots) => mutate(state => {
      if (!allowSuperseded || !Array.isArray(emptySlots) || !emptySlots.every(slot => Number.isInteger(slot) && slot >= 0 && slot < 1024)) return fail();
      const empty = new Set(emptySlots), owned = new Set(state.records.filter(record => record.phase !== "superseded").map(record => record.slot));
      const before = state.records.length;
      state.records = state.records.filter(record => record.phase !== "superseded" || !empty.has(record.slot) || owned.has(record.slot));
      return { forgotten: before - state.records.length };
    }),
    // After a completed fingerprint reset, the reader cleanup found these slots unlinked. Their complete records are
    // history from before the reset; left as complete they would refuse a later unlink of whoever enrolls into the slot.
    releaseAfterReset: (slots) => mutate(state => {
      if (!allowSuperseded || !Array.isArray(slots) || !slots.every(slot => Number.isInteger(slot) && slot >= 0 && slot < 1024)) return fail();
      const released = new Set(slots); let count = 0;
      for (const record of state.records) if (record.phase === "complete" && released.has(record.slot)) { record.phase = "superseded"; count += 1; }
      return { released: count };
    }),
    // A member's typed ID changed (mapping-store rekeyByRoster, pendingJournalFollows). Each change names a slot, the
    // member ID its mapping has now (`to`) and every ID the mapping had since the journals last agreed with it (`from`).
    // The record that owns the slot (any phase but superseded) takes `to` when it carries one of those IDs, so a journal
    // left at an in-between ID by an interrupted earlier follow still ends where the mapping is. A superseded record is
    // history: it changes only when it is this very enrollment (`fingerprintId`), never because it shares the slot, so a
    // record of someone who had the slot before is left alone. All changes are read against the records as they were,
    // then written once: two members who swapped IDs both come out right. Running it again changes nothing, and the
    // file is not written when no record changes.
    rekeyMembers: (changes) => mutate(state => {
      const former = change => Array.isArray(change.from) ? change.from : [change.from];
      if (!Array.isArray(changes) || changes.length > 1024 || new Set(changes.map(change => change?.slot)).size !== changes.length
        || changes.some(change => !Number.isInteger(change?.slot) || change.slot < 0 || change.slot >= 1024 || !memberId(change.to) || !former(change).length || former(change).length > 8
          || former(change).some(value => !memberId(value) || value === change.to) || change.fingerprintId !== undefined && !id(change.fingerprintId))) return fail();
      const bySlot = new Map(changes.map(change => [change.slot, change])); let changed = 0;
      for (const record of state.records) {
        const change = bySlot.get(record.slot);
        if (!change || !former(change).includes(record.memberId) || record.phase === "superseded" && record.enrollmentId !== change.fingerprintId) continue;
        record.memberId = change.to; changed += 1;
      }
      return { changed };
    }, { onlyIfChanged: true }),
    advance: (transferId, expectedPhase, nextPhase) => mutate((state) => {
      const record = state.records.find((item) => item.transferId === transferId);
      if (!record || !phases.includes(expectedPhase) || (nextPhase !== "needs_review" && phases.indexOf(nextPhase) !== phases.indexOf(expectedPhase) + 1)) return fail();
      if (record.phase === nextPhase) return record;
      if (record.phase !== expectedPhase) return fail();
      record.phase = nextPhase; return record;
    }),
  };
}

/**
 * Applies member ID changes (mapping-store pendingJournalFollows) to the journal of every cloud storage generation of
 * one pairing: root/<vault id>/received.json, the same files Remove mapping reads. A change's fingerprintId counts only
 * in the generation its vaultId names. A generation without a journal is skipped, not created. Every generation is
 * tried; if any could not be read or written this throws after the others were done, and a repeat is safe. Returns how
 * many records changed.
 */
export async function rekeyFingerprintJournals(root, binding, changes) {
  let entries;
  try { entries = await readdir(root, { withFileTypes: true }); }
  catch (error) { if (error?.code === "ENOENT") return 0; throw error; }
  let changed = 0, failure;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !digest(entry.name)) continue;
    const path = join(root, entry.name, "received.json");
    try {
      try { await lstat(path); } catch (error) { if (error?.code === "ENOENT") continue; throw error; }
      const journal = createFingerprintJournal(path, { installationId: entry.name, kioskId: binding.kioskId, pairingId: binding.pairingId }, { allowSuperseded: true });
      changed += (await journal.rekeyMembers(changes.map(({ slot, from, to, vaultId, fingerprintId }) => ({ slot, from, to, ...(vaultId === entry.name && fingerprintId !== undefined ? { fingerprintId } : {}) })))).changed;
    } catch (error) { failure ??= error; }
  }
  if (failure) throw failure;
  return changed;
}
