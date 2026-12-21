import { chmod, mkdir, open, readFile, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { replaceFile } from "./replace-file.mjs";

const maximumFormerMemberIds = 8;
export const heldForReassignedId = "member_id_reassigned";

function normalize(mappings) {
  if (!mappings || typeof mappings !== "object" || Array.isArray(mappings)) throw new Error("Invalid slot mappings");
  const clean = {};
  for (const [slot, value] of Object.entries(mappings)) {
    const mapping = typeof value === "string" ? { memberId: value, finger: "unspecified" } : value;
    if (!/^\d{1,4}$/.test(slot) || !mapping || typeof mapping.memberId !== "string" || !mapping.memberId.length || mapping.memberId.length > 100 || typeof mapping.finger !== "string" || mapping.finger.length > 40) throw new Error("Invalid slot mapping");
    clean[slot] = { memberId: mapping.memberId, finger: mapping.finger || "unspecified" };
    if (mapping.rosterId !== undefined) {
      if (typeof mapping.rosterId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(mapping.rosterId)) throw new Error("Invalid immutable roster identity");
      clean[slot].rosterId = mapping.rosterId;
    }
    if (mapping.formerMemberIds !== undefined) {
      // Member IDs this mapping had before its member's ID changed, kept until every journal has followed (rekeyByRoster).
      const former = mapping.formerMemberIds;
      if (clean[slot].rosterId === undefined || !Array.isArray(former) || !former.length || former.length > maximumFormerMemberIds || new Set(former).size !== former.length
        || former.some(value => typeof value !== "string" || !value.length || value.length > 100 || value === mapping.memberId)) throw new Error("Invalid member ID follow state");
      clean[slot].formerMemberIds = [...former];
    }
    if (mapping.held !== undefined) {
      // The member is not on the active roster and their typed ID now belongs to someone else: scans of this slot are refused.
      if (mapping.held !== heldForReassignedId || clean[slot].rosterId === undefined) throw new Error("Invalid slot mapping hold");
      clean[slot].held = heldForReassignedId;
    }
    if (mapping.enrollment !== undefined) {
      const enrollment = mapping.enrollment;
      if (!enrollment || Object.keys(enrollment).length !== 2 || typeof enrollment.id !== "string" || !/^[a-f0-9-]{36}$/.test(enrollment.id) || !Number.isSafeInteger(enrollment.occurredAt) || enrollment.occurredAt < 0) throw new Error("Invalid fingerprint enrollment identity");
      clean[slot].enrollment = { id: enrollment.id, occurredAt: enrollment.occurredAt };
    }
    if (mapping.cloud !== undefined) {
      const cloud = mapping.cloud;
      if (!cloud || Object.keys(cloud).length !== 3 || !/^[a-f0-9]{64}$/.test(cloud.vaultId) || !/^[a-f0-9]{64}$/.test(cloud.fingerprintId)
        || cloud.enrollmentId !== mapping.enrollment?.id) throw new Error("Invalid fingerprint upload receipt");
      clean[slot].cloud = { vaultId: cloud.vaultId, fingerprintId: cloud.fingerprintId, enrollmentId: cloud.enrollmentId };
    }
    if (mapping.review !== undefined) {
      // Preserve retired provenance rather than silently promoting an old
      // reviewed association into a new enrollment. Sharing rejects it.
      const review = mapping.review, hex = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
      const identifier = value => typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
      if (!review || Object.keys(review).length !== 10 || !hex(review.manifestId) || !Number.isSafeInteger(review.revision) || review.revision < 1
        || review.vaultId !== null && !hex(review.vaultId) || !identifier(review.reviewGrantId) || !hex(review.mappingDigest) || !hex(review.slotProof)
        || typeof review.originalMemberId !== "string" || !review.originalMemberId.length || review.originalMemberId.length > 100
        || review.approvedMemberId !== mapping.memberId || review.rosterId !== mapping.rosterId || !Number.isInteger(review.sourceSlot) || review.sourceSlot !== Number(slot)) throw new Error("Invalid fingerprint review provenance");
      clean[slot].review = { manifestId: review.manifestId, revision: review.revision, vaultId: review.vaultId, reviewGrantId: review.reviewGrantId,
        mappingDigest: review.mappingDigest, slotProof: review.slotProof, originalMemberId: review.originalMemberId, approvedMemberId: review.approvedMemberId, rosterId: review.rosterId, sourceSlot: review.sourceSlot };
    }
  }
  return clean;
}

// The active roster as a kiosk poll delivers it, as rosterId -> typed member ID. Anything malformed or ambiguous (a
// repeated rosterId or member ID, a value that is not a clean string) gives undefined, and the caller changes nothing.
// The credential mapping store (credential-store.mjs) reads the roster the same way.
export function rosterIdentities(roster) {
  if (!Array.isArray(roster) || roster.length > 10_000) return undefined;
  const byRosterId = new Map(), memberIds = new Set();
  for (const member of roster) {
    const rosterId = member?.rosterId, memberId = member?.memberId;
    if (typeof rosterId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(rosterId) || typeof memberId !== "string" || !memberId.length || memberId.length > 100
      || memberId !== memberId.trim() || /[\u0000-\u001f\u007f]/.test(memberId) || byRosterId.has(rosterId) || memberIds.has(memberId)) return undefined;
    byRosterId.set(rosterId, memberId); memberIds.add(memberId);
  }
  return byRosterId;
}

export function createMappingStore(path) {
  let tail = Promise.resolve();
  const exclusive = (operation) => { const result = tail.then(operation, operation); tail = result.then(() => undefined, () => undefined); return result; };
  async function read() {
    try { return normalize(JSON.parse(await readFile(path, "utf8"))); }
    catch (error) { if (error?.code === "ENOENT") return {}; throw error; }
  }
  async function persist(mappings) {
    const clean = normalize(mappings);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    let file;
    try {
      file = await open(temporary, "wx", 0o600);
      await file.writeFile(`${JSON.stringify(clean, null, 2)}\n`); await file.sync(); await file.close(); file = undefined;
      await chmod(temporary, 0o600); await replaceFile(temporary, path);
      if (process.platform !== "win32") {
        const directory = await open(dirname(path), "r");
        try { await directory.sync(); } finally { await directory.close(); }
      }
      return clean;
    } finally { await file?.close(); await unlink(temporary).catch(() => undefined); }
  }
  return {
    // Whether the mappings file is there and readable. A missing file reads as no mappings, which is not the same as
    // knowing that no member is linked: the reader cleanup releases nothing extra unless this is true.
    present: async () => { try { normalize(JSON.parse(await readFile(path, "utf8"))); return true; } catch { return false; } },
    read: () => exclusive(read),
    // The member a scan of this slot is for. A held mapping names nobody: the scan is refused as an unlinked fingerprint.
    memberForSlot: (slot) => exclusive(async () => { const mapping = (await read())[String(slot)]; return mapping?.held === undefined ? mapping?.memberId : undefined; }),
    /**
     * Who a scan of this slot is for: { memberId, rosterId? }, { held: true } for a held mapping (its scans are refused,
     * and the screen says why), or undefined for an unmapped slot. A scan sends the rosterId with the typed ID, so the
     * Worker records it for the enrolled member even when their old ID has been given to someone else since the last poll.
     */
    identityForSlot: (slot) => exclusive(async () => {
      const mapping = (await read())[String(slot)];
      if (!mapping) return undefined;
      if (mapping.held !== undefined) return { held: true };
      return { memberId: mapping.memberId, ...(mapping.rosterId ? { rosterId: mapping.rosterId } : {}) };
    }),
    replace: (mappings) => exclusive(() => persist(mappings)),
    replaceFromMaintenance: (input, { beforeRemove = async () => {} } = {}) => exclusive(async () => {
      const proposed = normalize(input), current = await read(), next = {};
      for (const [slot, previous] of Object.entries(current)) {
        const replacement = proposed[slot];
        if (!replacement || replacement.memberId !== previous.memberId || replacement.finger !== previous.finger) await beforeRemove(Number(slot), previous);
      }
      for (const [slot, mapping] of Object.entries(proposed)) {
        const previous = current[slot];
        // A local mapping editor may preserve an unchanged association, but
        // cannot fabricate immutable enrollment or review provenance. Changed
        // associations remain unverified until explicit new enrollment.
        next[slot] = previous && previous.memberId === mapping.memberId && previous.finger === mapping.finger
          ? previous : { memberId: mapping.memberId, finger: mapping.finger };
      }
      return persist(next);
    }),
    /**
     * Follows a member whose typed member ID changed. A mapping is matched by its rosterId only, never by the typed ID:
     * when the roster snapshot ({ rosterId, memberId } of every active member) has another member ID for that rosterId,
     * the mapping takes it, with its review provenance. Everything else about the mapping stays. Mappings without a
     * rosterId are left alone. The whole snapshot is applied in one write, so two members who swapped IDs never share
     * one on disk. Returns the changes, [{ slot, rosterId, from, to }].
     *
     * The ID a mapping had is remembered in its formerMemberIds until the fingerprint journals have followed
     * (pendingJournalFollows, confirmJournalFollows). A stop between the two writes, or a journal that failed, is then
     * finished by a later poll even when the ID has changed again or changed back meanwhile.
     *
     * A mapping whose rosterId is not in the snapshot belongs to a member who is not active. It is never re-keyed. If
     * its typed ID is now another member's, a scan of that finger would count for them, so the mapping is held:
     * memberForSlot answers undefined and the kiosk refuses the scan as a fingerprint that is not linked to an active
     * member. Once held, the mapping stays held for as long as its own rosterId is missing from the roster: when the
     * new holder gives the ID up again it becomes their former ID, which the server still resolves to them. The hold
     * ends only when the mapping's member is active again, and the mapping takes their current ID in the same write.
     * onHeld gets [{ slot, rosterId, held }] for the mappings whose hold changed.
     */
    rekeyByRoster: (roster, { onHeld } = {}) => exclusive(async () => {
      const members = rosterIdentities(roster);
      if (!members) return [];
      const holders = new Set(members.values());
      const current = await read(), next = {}, changes = [], holds = [];
      for (const [slot, mapping] of Object.entries(current)) {
        next[slot] = mapping;
        if (mapping.rosterId === undefined) continue;
        const { held: wasHeld, ...unheld } = mapping, to = members.get(mapping.rosterId);
        const held = to === undefined && (wasHeld !== undefined || holders.has(mapping.memberId));
        if (held !== (wasHeld !== undefined)) { next[slot] = held ? { ...unheld, held: heldForReassignedId } : unheld; holds.push({ slot: Number(slot), rosterId: mapping.rosterId, held }); }
        if (to === undefined || to === mapping.memberId) continue;
        const former = [...new Set([...(mapping.formerMemberIds ?? []), mapping.memberId])].filter(value => value !== to);
        // The journals have not followed several earlier changes. Wait for them instead of forgetting an ID they may hold.
        if (former.length > maximumFormerMemberIds) continue;
        const { formerMemberIds: _followed, ...rest } = unheld;
        next[slot] = { ...rest, memberId: to, ...(former.length ? { formerMemberIds: former } : {}), ...(mapping.review ? { review: { ...mapping.review, approvedMemberId: to } } : {}) };
        changes.push({ slot: Number(slot), rosterId: mapping.rosterId, from: mapping.memberId, to });
      }
      if (changes.length || holds.length) await persist(next);
      if (holds.length) onHeld?.(holds);
      return changes;
    }),
    /**
     * The mappings whose journals still have to follow a member ID change: [{ slot, rosterId, to, from: [ids],
     * vaultId?, fingerprintId? }]. `to` is the mapping's member ID now and `from` every ID it had since the journals
     * last agreed with it. vaultId and fingerprintId name the cloud storage copy of this very enrollment, when there is one.
     */
    pendingJournalFollows: () => exclusive(async () => Object.entries(await read()).filter(([, mapping]) => mapping.formerMemberIds)
      .map(([slot, mapping]) => ({ slot: Number(slot), rosterId: mapping.rosterId, to: mapping.memberId, from: [...mapping.formerMemberIds], ...(mapping.cloud ? { vaultId: mapping.cloud.vaultId, fingerprintId: mapping.cloud.fingerprintId } : {}) }))),
    /** The journals followed these (from pendingJournalFollows). A mapping that changed again meanwhile keeps its list. */
    confirmJournalFollows: (follows) => exclusive(async () => {
      const current = await read(), next = { ...current }; let confirmed = 0;
      for (const follow of Array.isArray(follows) ? follows : []) {
        const mapping = current[String(follow?.slot)];
        if (!mapping?.formerMemberIds || mapping.memberId !== follow.to || JSON.stringify(mapping.formerMemberIds) !== JSON.stringify(follow.from)) continue;
        const { formerMemberIds: _followed, ...rest } = mapping; next[String(follow.slot)] = rest; confirmed += 1;
      }
      if (confirmed) await persist(next);
      return confirmed;
    }),
    /**
     * Removes the mapping of this slot only while it still links the expected member: { memberId, rosterId }, rosterId
     * null for a mapping without one. Returns false, changing nothing, when the slot is unmapped or linked to anyone else.
     */
    removeIfLinked: (slot, expected) => exclusive(async () => {
      const current = await read(), mapping = current[String(slot)];
      if (!mapping || mapping.memberId !== expected?.memberId || (mapping.rosterId ?? null) !== (expected?.rosterId ?? null)) return false;
      const { [String(slot)]: _removed, ...rest } = current;
      await persist(rest);
      return true;
    }),
    confirmCloudUpload: (slot, expected, cloud) => exclusive(async () => {
      const current = await read(), mapping = current[String(slot)];
      if (!mapping || mapping.memberId !== expected.memberId || mapping.rosterId !== expected.rosterId || mapping.enrollment?.id !== expected.enrollment?.id)
        throw new Error("Fingerprint source changed before upload receipt");
      return persist({ ...current, [String(slot)]: { ...mapping, cloud } });
    }),
    assignIfUnmapped: (slot, memberId, finger = "synced fingerprint", enrollment, rosterId) => exclusive(async () => {
      const addition = normalize({ [String(slot)]: { memberId, finger, ...(enrollment ? { enrollment } : {}), ...(rosterId ? { rosterId } : {}) } });
      const current = await read(); const previous = current[String(slot)];
      if (previous) {
        if (previous.memberId !== memberId || rosterId && previous.rosterId !== rosterId) throw new Error("Sensor slot is already mapped to another member or roster identity");
        return previous;
      }
      return (await persist({ ...current, ...addition }))[String(slot)];
    }),
  };
}
