// A member's typed member ID can change (N34). The kiosk follows the member by rosterId: fingerprint mappings, the
// cloud storage journal, the cached roster and the offline wrong PIN ledger.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createMappingStore, heldForReassignedId } from "../apps/kiosk/src/mapping-store.mjs";
import { createFingerprintJournal, rekeyFingerprintJournals } from "../apps/kiosk/src/fingerprint-journal.mjs";
import { createFingerprintVault } from "../apps/kiosk/src/fingerprint-vault.mjs";
import { createRosterCache, createRosterRefresh, memberIdChanges, visibleMember } from "../apps/kiosk/src/roster-cache.mjs";
import { createPinFailureStore } from "../apps/kiosk/src/member-pins.mjs";

const hex = (seed) => createHash("sha256").update(String(seed)).digest("hex");
const enrollment = (seed) => ({ id: `00000000-0000-4000-8000-${String(seed).padStart(12, "0")}`, occurredAt: 1_700_000_000_000 + seed });
async function temporary(t, name) { const directory = await mkdtemp(join(tmpdir(), `${name}-`)); t.after(() => rm(directory, { recursive: true, force: true })); return directory; }
// Each hostile roster is unusable as a whole: nothing in it may be applied.
const hostileRosters = (valid) => [
  null, undefined, "roster", 7, {}, { members: valid },
  [...valid, { rosterId: valid[0].rosterId, memberId: "duplicate-roster-id" }],
  [...valid, { rosterId: "another", memberId: valid[0].memberId }],
  [{ rosterId: valid[0].rosterId, memberId: 42 }], [{ rosterId: valid[0].rosterId, memberId: ["NEW"] }], [{ rosterId: 7, memberId: "NEW" }],
  [{ rosterId: valid[0].rosterId, memberId: "NEW\u0000" }], [{ rosterId: valid[0].rosterId, memberId: "NEW\nID" }], [{ rosterId: valid[0].rosterId, memberId: " NEW" }],
  [{ rosterId: valid[0].rosterId, memberId: "" }], [{ rosterId: valid[0].rosterId, memberId: "x".repeat(101) }], [{ rosterId: "bad id!", memberId: "NEW" }],
  [null], [valid[0], undefined], Array.from({ length: 10_001 }, (_, index) => ({ rosterId: `r${index}`, memberId: `m${index}` })),
];

test("a fingerprint mapping follows its member to a new member ID and keeps everything else", async (t) => {
  const path = join(await temporary(t, "rekey-simple"), "mappings.json"), store = createMappingStore(path);
  const cloud = { vaultId: hex("vault"), fingerprintId: hex("fingerprint"), enrollmentId: enrollment(1).id };
  await store.replace({
    3: { memberId: "OLD", finger: "right index", rosterId: "roster-a", enrollment: enrollment(1), cloud },
    4: { memberId: "OLD", finger: "left index", rosterId: "roster-a" },
    5: { memberId: "STAYS", finger: "unspecified", rosterId: "roster-b" },
  });
  const changes = await store.rekeyByRoster([{ rosterId: "roster-a", memberId: "NEW" }, { rosterId: "roster-b", memberId: "STAYS" }]);
  assert.deepEqual(changes, [{ slot: 3, rosterId: "roster-a", from: "OLD", to: "NEW" }, { slot: 4, rosterId: "roster-a", from: "OLD", to: "NEW" }]);
  // Until the journals have followed, each mapping remembers the ID it had.
  const follows = await store.pendingJournalFollows();
  assert.deepEqual(follows, [{ slot: 3, rosterId: "roster-a", to: "NEW", from: ["OLD"], vaultId: cloud.vaultId, fingerprintId: cloud.fingerprintId }, { slot: 4, rosterId: "roster-a", to: "NEW", from: ["OLD"] }]);
  assert.deepEqual((await createMappingStore(path).read())[3].formerMemberIds, ["OLD"], "and that is on disk");
  assert.equal(await store.confirmJournalFollows(follows), 2);
  assert.deepEqual(await store.pendingJournalFollows(), []);
  assert.deepEqual(await store.read(), {
    3: { memberId: "NEW", finger: "right index", rosterId: "roster-a", enrollment: enrollment(1), cloud },
    4: { memberId: "NEW", finger: "left index", rosterId: "roster-a" },
    5: { memberId: "STAYS", finger: "unspecified", rosterId: "roster-b" },
  });
  assert.equal(await store.memberForSlot(3), "NEW");
  // Nothing left to follow: no change and no write.
  const written = (await stat(path)).mtimeMs;
  assert.deepEqual(await store.rekeyByRoster([{ rosterId: "roster-a", memberId: "NEW" }, { rosterId: "roster-b", memberId: "STAYS" }]), []);
  assert.equal((await stat(path)).mtimeMs, written);
});

test("two members who swapped member IDs are both followed in one write", async (t) => {
  const path = join(await temporary(t, "rekey-swap"), "mappings.json"), store = createMappingStore(path);
  await store.replace({ 1: { memberId: "A", finger: "unspecified", rosterId: "roster-1" }, 2: { memberId: "B", finger: "unspecified", rosterId: "roster-2" }, 9: { memberId: "A", finger: "thumb", rosterId: "roster-1" } });
  const changes = await store.rekeyByRoster([{ rosterId: "roster-1", memberId: "B" }, { rosterId: "roster-2", memberId: "A" }]);
  assert.deepEqual(changes, [{ slot: 1, rosterId: "roster-1", from: "A", to: "B" }, { slot: 2, rosterId: "roster-2", from: "B", to: "A" }, { slot: 9, rosterId: "roster-1", from: "A", to: "B" }]);
  assert.deepEqual(Object.fromEntries(Object.entries(await store.read()).map(([slot, mapping]) => [slot, `${mapping.rosterId}:${mapping.memberId}`])), { 1: "roster-1:B", 2: "roster-2:A", 9: "roster-1:B" });
});

test("mappings without a rosterId, and members missing from the roster, are never touched or matched by typed ID", async (t) => {
  const path = join(await temporary(t, "rekey-skip"), "mappings.json"), store = createMappingStore(path);
  const before = {
    1: { memberId: "OLD", finger: "unspecified" },                                   // legacy: no rosterId
    2: { memberId: "INACTIVE", finger: "unspecified", rosterId: "roster-inactive" }, // not in the snapshot
    3: { memberId: "OLD", finger: "unspecified", rosterId: "roster-a" },
  };
  await store.replace(before);
  // The legacy mapping's typed ID "OLD" now belongs to roster-third: with no rosterId the kiosk cannot tell, and leaves it.
  const changes = await store.rekeyByRoster([{ rosterId: "roster-a", memberId: "NEW" }, { rosterId: "roster-third", memberId: "OLD" }]);
  assert.deepEqual(changes, [{ slot: 3, rosterId: "roster-a", from: "OLD", to: "NEW" }]);
  assert.deepEqual(await store.read(), { ...before, 3: { ...before[3], memberId: "NEW", formerMemberIds: ["OLD"] } });
  assert.equal(await store.memberForSlot(2), "INACTIVE");
});

test("review provenance follows the member ID so the mapping still loads", async (t) => {
  const path = join(await temporary(t, "rekey-review"), "mappings.json"), store = createMappingStore(path);
  const review = { manifestId: hex("manifest"), revision: 2, vaultId: null, reviewGrantId: "grant-1", mappingDigest: hex("mapping"), slotProof: hex("proof"), originalMemberId: "ORIGINAL", approvedMemberId: "OLD", rosterId: "roster-a", sourceSlot: 6 };
  await store.replace({ 6: { memberId: "OLD", finger: "unspecified", rosterId: "roster-a", review } });
  assert.deepEqual(await store.rekeyByRoster([{ rosterId: "roster-a", memberId: "NEW" }]), [{ slot: 6, rosterId: "roster-a", from: "OLD", to: "NEW" }]);
  // A fresh store re-reads and re-validates the file: approvedMemberId must agree with memberId.
  assert.deepEqual(await createMappingStore(path).read(), { 6: { memberId: "NEW", finger: "unspecified", rosterId: "roster-a", formerMemberIds: ["OLD"], review: { ...review, approvedMemberId: "NEW" } } });
});

test("a hostile roster changes no mapping and does not throw", async (t) => {
  const path = join(await temporary(t, "rekey-hostile"), "mappings.json"), store = createMappingStore(path);
  await store.replace({ 1: { memberId: "OLD", finger: "unspecified", rosterId: "roster-a" }, 2: { memberId: "OTHER", finger: "unspecified", rosterId: "roster-b" } });
  const saved = await readFile(path, "utf8");
  for (const roster of hostileRosters([{ rosterId: "roster-a", memberId: "NEW" }])) {
    assert.deepEqual(await store.rekeyByRoster(roster, { onHeld: () => assert.fail("a hostile roster must not hold a mapping") }), []);
    assert.equal(await readFile(path, "utf8"), saved);
  }
  // A prototype-named rosterId is data, not a lookup into Object.prototype.
  assert.deepEqual(await store.rekeyByRoster([{ rosterId: "constructor", memberId: "NEW" }, { rosterId: "toString", memberId: "X" }]), []);
  assert.deepEqual(await store.pendingJournalFollows(), []);
  // Follow state a store did not write is refused when the file is read, like any other malformed mapping.
  for (const [field, value] of [["formerMemberIds", []], ["formerMemberIds", ["OLD"]], ["formerMemberIds", ["A", "A"]], ["formerMemberIds", [7]], ["formerMemberIds", Array.from({ length: 9 }, (_, index) => `id-${index}`)], ["held", true], ["held", "other"]])
    await assert.rejects(createMappingStore(join(path, "..", "other.json")).replace({ 1: { memberId: "OLD", finger: "unspecified", rosterId: "roster-a", [field]: value } }), /Invalid/);
  await assert.rejects(createMappingStore(join(path, "..", "other.json")).replace({ 1: { memberId: "OLD", finger: "unspecified", held: heldForReassignedId } }), /Invalid/, "a hold needs a rosterId");
  assert.deepEqual(await store.rekeyByRoster([{ rosterId: "roster-a", memberId: "NEW" }]), [{ slot: 1, rosterId: "roster-a", from: "OLD", to: "NEW" }]);
});

test("a mapping of an inactive member whose typed ID is now someone else's is held, never re-keyed, and released when safe", async (t) => {
  const path = join(await temporary(t, "rekey-held"), "mappings.json"), store = createMappingStore(path);
  const before = { 2: { memberId: "1001", finger: "unspecified", rosterId: "roster-inactive", enrollment: enrollment(2) }, 3: { memberId: "1002", finger: "unspecified", rosterId: "roster-b" } };
  await store.replace(before);
  const holds = [];
  // roster-inactive is not on the active roster, and roster-new now has their typed ID.
  const taken = [{ rosterId: "roster-new", memberId: "1001" }, { rosterId: "roster-b", memberId: "1002" }];
  assert.deepEqual(await store.rekeyByRoster(taken, { onHeld: (changed) => holds.push(...changed) }), [], "the mapping is not re-keyed to anyone");
  assert.deepEqual(holds, [{ slot: 2, rosterId: "roster-inactive", held: true }]);
  assert.deepEqual(await store.read(), { ...before, 2: { ...before[2], held: heldForReassignedId } }, "the mapping is kept, with everything it had, for an Admin to remove");
  assert.equal(await store.memberForSlot(2), undefined, "a scan of the slot finds no member, so the kiosk refuses it as an unlinked fingerprint");
  assert.equal(await createMappingStore(path).memberForSlot(2), undefined, "also after a restart");
  assert.equal(await store.memberForSlot(3), "1002");
  // Repeating the same roster changes and writes nothing.
  const written = (await stat(path)).mtimeMs;
  assert.deepEqual(await store.rekeyByRoster(taken, { onHeld: () => assert.fail("already held") }), []);
  assert.equal((await stat(path)).mtimeMs, written);
  // The new holder is renamed away. "1001" is now their former ID, which the server still resolves to them, so the
  // slot must stay held: nobody active holds the ID, and a scan would still count for the wrong member.
  const renamedAway = [{ rosterId: "roster-new", memberId: "2001" }, { rosterId: "roster-b", memberId: "1002" }];
  for (let poll = 0; poll < 3; poll += 1) assert.deepEqual(await store.rekeyByRoster(renamedAway, { onHeld: () => assert.fail("the hold must not change") }), []);
  assert.equal(await store.memberForSlot(2), undefined, "still refused over polls where nobody holds the ID");
  assert.equal((await createMappingStore(path).read())[2].held, heldForReassignedId);
  assert.equal((await stat(path)).mtimeMs, written, "and nothing was rewritten");
  // Only the member's own return to the roster ends the hold, and the mapping takes their current ID in the same write.
  assert.deepEqual(await store.rekeyByRoster([...renamedAway, { rosterId: "roster-inactive", memberId: "3001" }], { onHeld: (changed) => holds.push(...changed) }), [{ slot: 2, rosterId: "roster-inactive", from: "1001", to: "3001" }]);
  assert.deepEqual(holds.at(-1), { slot: 2, rosterId: "roster-inactive", held: false });
  assert.equal(await store.memberForSlot(2), "3001");
  assert.deepEqual(await store.read(), { ...before, 2: { ...before[2], memberId: "3001", formerMemberIds: ["1001"] } });
  // Reactivated under the same ID (nobody took it meanwhile, or it was given back): the hold ends and nothing is re-keyed.
  const other = createMappingStore(join(path, "..", "same-id.json"));
  await other.replace({ 2: before[2] });
  await other.rekeyByRoster([{ rosterId: "roster-new", memberId: "1001" }]); assert.equal(await other.memberForSlot(2), undefined);
  assert.deepEqual(await other.rekeyByRoster([{ rosterId: "roster-new", memberId: "2001" }, { rosterId: "roster-inactive", memberId: "1001" }]), []);
  assert.deepEqual(await other.read(), { 2: before[2] }); assert.equal(await other.memberForSlot(2), "1001");
});

// A cloud storage generation as the vault controller lays it out: <root>/<kiosk>-<pairing>/<vault id>/received.json.
const config = { kioskId: "kiosk-1", pairingId: "pairing-1" };
function generation(directory, vaultId) {
  const path = join(directory, `${config.kioskId}-${config.pairingId}`, vaultId, "received.json");
  const journal = createFingerprintJournal(path, { installationId: vaultId, ...config }, { allowSuperseded: true });
  const context = (fingerprintId, memberId) => ({ installationId: vaultId, senderId: "cloud-vault", senderPairingId: vaultId, senderKeyId: vaultId, recipientId: config.kioskId, recipientPairingId: config.pairingId, memberId, enrollmentId: fingerprintId,
    transferId: hex(JSON.stringify(["LancerLogin vault import v1", vaultId, config.kioskId, config.pairingId, fingerprintId])), revision: 1 });
  async function complete(fingerprintId, memberId, occupiedSlots) {
    let record = await journal.reserve(context(fingerprintId, memberId), hex(`envelope:${fingerprintId}`), { capacity: 200, occupiedSlots, mappedSlots: occupiedSlots });
    for (const [from, to] of [["reserved", "stored"], ["stored", "mapped"], ["mapped", "complete"]]) record = await journal.advance(record.transferId, from, to);
    return record;
  }
  const members = async () => (await journal.list()).map((record) => [record.slot, record.memberId, record.phase]);
  return { path, journal, context, complete, members };
}
const vaultFor = (directory) => createFingerprintVault({ directory, config, client: {}, sensor: {}, templates: {}, mappings: {}, withSensor: (operation) => operation(), fetchRoster: async () => ({ members: [] }) });
// What the service does on a poll, after rekeyByRoster: the journals follow the mappings, then the mappings forget.
async function followJournals(store, root) {
  const follows = await store.pendingJournalFollows();
  if (!follows.length) return 0;
  const changed = await rekeyFingerprintJournals(root, config, follows);
  await store.confirmJournalFollows(follows);
  return changed;
}

test("the journals of every cloud storage generation follow the change, so Remove mapping, replace and retire still work", async (t) => {
  const directory = await temporary(t, "rekey-journal"), root = join(directory, `${config.kioskId}-${config.pairingId}`);
  const current = generation(directory, hex("vault-current")), earlier = generation(directory, hex("vault-earlier"));
  // Slots 0 and 1 belong to the member whose ID changes; slot 2 to someone else who keeps the same typed ID.
  const kept = await current.complete(hex("fp-0"), "OLD", []); const second = await current.complete(hex("fp-1"), "OLD", [0]); const other = await current.complete(hex("fp-2"), "OLD-NEIGHBOUR", [0, 1]);
  const old = await earlier.complete(hex("fp-earlier"), "OLD", []);
  assert.deepEqual([kept.slot, second.slot, other.slot, old.slot], [0, 1, 2, 0]);
  const store = createMappingStore(join(directory, "mappings.json"));
  await store.replace({ 0: { memberId: "OLD", finger: "unspecified", rosterId: "roster-a" }, 1: { memberId: "OLD", finger: "unspecified", rosterId: "roster-a" }, 2: { memberId: "OLD-NEIGHBOUR", finger: "unspecified", rosterId: "roster-n" } });
  assert.equal((await store.rekeyByRoster([{ rosterId: "roster-a", memberId: "NEW" }, { rosterId: "roster-n", memberId: "OLD-NEIGHBOUR" }])).length, 2);
  const mapping = async (slot) => (await store.read())[slot];

  // Before the journals follow, a re-keyed mapping cannot be unlinked: this is the failure the follow prevents.
  await assert.rejects(vaultFor(directory).suppressLocal(0, await mapping(0)), /local/i);

  assert.equal(await followJournals(store, root), 3);
  assert.deepEqual(await current.members(), [[0, "NEW", "complete"], [1, "NEW", "complete"], [2, "OLD-NEIGHBOUR", "complete"]]);
  assert.deepEqual(await earlier.members(), [[0, "NEW", "complete"]]);
  assert.deepEqual(await store.pendingJournalFollows(), [], "the mappings forget the old ID once every journal has it");
  // Repeating the journal step changes and writes nothing.
  const written = (await stat(current.path)).mtimeMs;
  assert.equal(await rekeyFingerprintJournals(root, config, [{ slot: 0, from: ["OLD"], to: "NEW" }, { slot: 1, from: ["OLD"], to: "NEW" }]), 0);
  assert.equal((await stat(current.path)).mtimeMs, written);

  // Remove mapping (maintenance) and replace (re-enrollment) both go through suppressLocal with the mapping's new ID.
  await vaultFor(directory).suppressLocal(0, await mapping(0));
  assert.deepEqual((await current.members()).filter(([slot]) => slot === 0), [[0, "NEW", "superseded"]]);
  assert.deepEqual(await earlier.members(), [[0, "NEW", "superseded"]]);
  // Retirement arrives from the cloud catalog under the new ID and must match the record for slot 1.
  assert.equal((await current.journal.suppress(current.context(hex("fp-1"), "NEW"), 1, { pending: true })).phase, "retiring");
  assert.equal((await current.journal.suppress(current.context(hex("fp-1"), "NEW"), 1)).phase, "superseded");
  // The neighbour was never touched and still unlinks under their own ID.
  await vaultFor(directory).suppressLocal(2, await mapping(2));
});

test("a journal left behind by an interrupted follow still ends where the mapping is, after a further change or a change back", async (t) => {
  for (const [name, finalId] of [["a second change", "NEW-2"], ["a change back to the original ID", "OLD"]]) {
    const directory = await temporary(t, "rekey-journal-interrupted"), root = join(directory, `${config.kioskId}-${config.pairingId}`), vault = generation(directory, hex("vault"));
    await vault.complete(hex("fp-0"), "OLD", []);
    const store = createMappingStore(join(directory, "mappings.json"));
    await store.replace({ 0: { memberId: "OLD", finger: "unspecified", rosterId: "roster-a" } });
    // First change: the mapping and the journal are written, then the kiosk stops before the mapping forgets "OLD".
    await store.rekeyByRoster([{ rosterId: "roster-a", memberId: "NEW-1" }]);
    assert.equal(await rekeyFingerprintJournals(root, config, await store.pendingJournalFollows()), 1);
    assert.deepEqual(await vault.members(), [[0, "NEW-1", "complete"]]);
    // After the restart the roster has moved on. The journal holds "NEW-1", which is neither the original nor the final ID.
    const restarted = createMappingStore(join(directory, "mappings.json"));
    assert.deepEqual(await restarted.rekeyByRoster([{ rosterId: "roster-a", memberId: finalId }]), [{ slot: 0, rosterId: "roster-a", from: "NEW-1", to: finalId }], name);
    assert.deepEqual((await restarted.pendingJournalFollows())[0].from, finalId === "OLD" ? ["NEW-1"] : ["OLD", "NEW-1"]);
    await followJournals(restarted, root);
    assert.deepEqual(await vault.members(), [[0, finalId, "complete"]], name);
    assert.deepEqual(await restarted.read(), { 0: { memberId: finalId, finger: "unspecified", rosterId: "roster-a" } }, name);
    await vaultFor(directory).suppressLocal(0, (await restarted.read())[0]);
  }
  // The other order of the stop: the mapping was written and no journal was. A poll with an unchanged roster finishes it.
  const directory = await temporary(t, "rekey-journal-unstarted"), root = join(directory, `${config.kioskId}-${config.pairingId}`), vault = generation(directory, hex("vault"));
  await vault.complete(hex("fp-0"), "OLD", []);
  const store = createMappingStore(join(directory, "mappings.json"));
  await store.replace({ 0: { memberId: "OLD", finger: "unspecified", rosterId: "roster-a" } });
  await store.rekeyByRoster([{ rosterId: "roster-a", memberId: "NEW" }]);
  const restarted = createMappingStore(join(directory, "mappings.json"));
  assert.deepEqual(await restarted.rekeyByRoster([{ rosterId: "roster-a", memberId: "NEW" }]), []);
  assert.equal(await followJournals(restarted, root), 1);
  assert.deepEqual(await vault.members(), [[0, "NEW", "complete"]]);
});

test("when one generation's journal cannot be written the others still follow, and the failed one catches up later", async (t) => {
  const directory = await temporary(t, "rekey-journal-failed"), root = join(directory, `${config.kioskId}-${config.pairingId}`);
  const first = generation(directory, hex("vault-1")), second = generation(directory, hex("vault-2"));
  await first.complete(hex("fp-1"), "OLD", []); await second.complete(hex("fp-2"), "OLD", []);
  const store = createMappingStore(join(directory, "mappings.json"));
  await store.replace({ 0: { memberId: "OLD", finger: "unspecified", rosterId: "roster-a" } });
  const intact = await readFile(first.path, "utf8");
  await writeFile(first.path, "{ not json");
  await store.rekeyByRoster([{ rosterId: "roster-a", memberId: "NEW-1" }]);
  await assert.rejects(followJournals(store, root), /local/i);
  assert.deepEqual(await second.members(), [[0, "NEW-1", "complete"]], "the readable generation followed");
  assert.deepEqual((await store.pendingJournalFollows())[0].from, ["OLD"], "the mapping still remembers the ID the failed journal holds");
  // The ID changes again while the first generation is still unreadable, then that journal becomes readable.
  await store.rekeyByRoster([{ rosterId: "roster-a", memberId: "NEW-2" }]);
  await assert.rejects(followJournals(store, root), /local/i);
  assert.deepEqual(await second.members(), [[0, "NEW-2", "complete"]]);
  await writeFile(first.path, intact);
  assert.equal(await followJournals(store, root), 1);
  assert.deepEqual(await first.members(), [[0, "NEW-2", "complete"]], "left at the original ID, it ends at the final one");
  assert.deepEqual(await second.members(), [[0, "NEW-2", "complete"]]);
  assert.deepEqual(await store.read(), { 0: { memberId: "NEW-2", finger: "unspecified", rosterId: "roster-a" } });
});

test("a superseded record follows only when it is the mapping's own enrollment, not because it shares the slot", async (t) => {
  const directory = await temporary(t, "rekey-journal-superseded"), root = join(directory, `${config.kioskId}-${config.pairingId}`), vault = generation(directory, hex("vault"));
  // Slot 0 was first someone else's, under the typed ID "OLD"; that fingerprint was removed (superseded).
  await vault.complete(hex("fp-before"), "OLD", []);
  await vault.journal.suppressSlot(0, "OLD");
  // The member whose ID changes later uploaded their own enrollment from slot 0, also as "OLD", and it was superseded too.
  let own = await vault.journal.reserve(vault.context(hex("fp-own"), "OLD"), hex("envelope-own"), { capacity: 200, occupiedSlots: [0], mappedSlots: [0], existingSlot: 0, supersedeExisting: true });
  for (const [from, to] of [["reserved", "stored"], ["stored", "mapped"], ["mapped", "complete"]]) own = await vault.journal.advance(own.transferId, from, to);
  await vault.journal.suppressSlot(0, "OLD");
  assert.deepEqual(await vault.members(), [[0, "OLD", "superseded"], [0, "OLD", "superseded"]]);
  // Without the enrollment's identity nothing superseded changes.
  assert.equal(await rekeyFingerprintJournals(root, config, [{ slot: 0, from: ["OLD"], to: "NEW" }]), 0);
  // With it, only the mapping's own record does; a receipt for another vault generation does not count here.
  assert.equal(await rekeyFingerprintJournals(root, config, [{ slot: 0, from: ["OLD"], to: "NEW", vaultId: hex("another-vault"), fingerprintId: hex("fp-own") }]), 0);
  assert.equal(await rekeyFingerprintJournals(root, config, [{ slot: 0, from: ["OLD"], to: "NEW", vaultId: hex("vault"), fingerprintId: hex("fp-own") }]), 1);
  assert.deepEqual((await vault.journal.list()).map((record) => [record.enrollmentId === hex("fp-own") ? "own" : "before", record.memberId, record.phase]), [["before", "OLD", "superseded"], ["own", "NEW", "superseded"]]);
  // The same fingerprint enrolled again into its slot reserves under the new ID.
  const again = await vault.journal.reserve(vault.context(hex("fp-own"), "NEW"), hex("envelope-own"), { capacity: 200, occupiedSlots: [0], mappedSlots: [0], existingSlot: 0, supersedeExisting: true });
  assert.deepEqual([again.slot, again.memberId, again.phase], [0, "NEW", "complete"]);
});

test("a swap in the journal moves both members, and hostile changes are refused without writing", async (t) => {
  const directory = await temporary(t, "rekey-journal-swap"), root = join(directory, `${config.kioskId}-${config.pairingId}`), vault = generation(directory, hex("vault"));
  await vault.complete(hex("fp-a"), "A", []); await vault.complete(hex("fp-b"), "B", [0]);
  const saved = await readFile(vault.path, "utf8");
  for (const hostile of [null, "x", [{ slot: 0, from: "A", to: "A" }], [{ slot: 0, from: ["A", "B"], to: "B" }], [{ slot: -1, from: "A", to: "B" }], [{ slot: 0.5, from: "A", to: "B" }], [{ slot: 0, from: 1, to: "B" }], [{ slot: 0, from: [], to: "B" }], [{ slot: 0, to: "B" }],
    [{ slot: 0, from: Array.from({ length: 9 }, (_, index) => `id-${index}`), to: "B" }], [{ slot: 0, from: "A", to: "B\u0007" }], [{ slot: 0, from: "A", to: " B" }], [{ slot: 0, from: "A", to: "B", fingerprintId: "not an id!" }],
    [{ slot: 0, from: "A", to: "B" }, { slot: 0, from: "A", to: "C" }], [undefined], Array.from({ length: 1025 }, (_, slot) => ({ slot: slot % 1024, from: "A", to: "B" }))]) {
    await assert.rejects(vault.journal.rekeyMembers(hostile), /local/i);
    assert.equal(await readFile(vault.path, "utf8"), saved);
  }
  assert.equal(await rekeyFingerprintJournals(root, config, [{ slot: 0, from: ["A"], to: "B" }, { slot: 1, from: ["B"], to: "A" }]), 2);
  assert.deepEqual(await vault.members(), [[0, "B", "complete"], [1, "A", "complete"]]);
  // No journals at all (cloud storage never on), and folders that are not generations, are simply skipped.
  assert.equal(await rekeyFingerprintJournals(join(directory, "missing"), config, [{ slot: 0, from: ["A"], to: "B" }]), 0);
  await writeFile(join(root, "not-a-generation"), "{}");
  assert.equal(await rekeyFingerprintJournals(root, config, [{ slot: 5, from: ["A"], to: "B" }]), 0);
});

test("the cached roster keeps rosterId without showing it, and reports member ID changes by rosterId only", async (t) => {
  const path = join(await temporary(t, "rekey-roster"), "roster.json"), cache = createRosterCache(path);
  const saved = await cache.replace([{ rosterId: "roster-a", memberId: "OLD", firstName: "Test", lastName: "Student A" }, { memberId: "LEGACY", firstName: "Test", lastName: "Student B" }, { rosterId: "bad id!", memberId: "ODD", firstName: "Test", lastName: "Student C" }, { rosterId: 7, memberId: "NUM", firstName: "Test", lastName: "Student D" }]);
  assert.deepEqual(saved.map((member) => member.rosterId), ["roster-a", undefined, undefined, undefined]);
  assert.equal((await createRosterCache(path).find("OLD")).rosterId, "roster-a", "rosterId survives a restart");
  assert.deepEqual(visibleMember(saved[0]), { memberId: "OLD", firstName: "Test", lastName: "Student A" });

  const before = [{ rosterId: "r1", memberId: "A" }, { rosterId: "r2", memberId: "B" }, { rosterId: "r3", memberId: "C" }, { memberId: "LEGACY" }, { rosterId: "r5", memberId: "GONE" }];
  assert.deepEqual(memberIdChanges(before, [{ rosterId: "r1", memberId: "B" }, { rosterId: "r2", memberId: "A" }, { rosterId: "r3", memberId: "C" }, { rosterId: "r9", memberId: "LEGACY" }, { rosterId: "r6", memberId: "GONE" }]),
    [{ rosterId: "r1", from: "A", to: "B" }, { rosterId: "r2", from: "B", to: "A" }], "a swap gives both moves; a typed ID that another rosterId now holds is not a move");
  assert.deepEqual(memberIdChanges(before, before), []);
  for (const hostile of [null, "x", {}, [null], [{ rosterId: "r1", memberId: 5 }], [{ rosterId: "r1", memberId: "X" }, { rosterId: "r1", memberId: "Y" }], [{ rosterId: "r1", memberId: "X" }, { rosterId: "r2", memberId: "X" }]]) {
    assert.deepEqual(memberIdChanges(before, hostile), []); assert.deepEqual(memberIdChanges(hostile, before), []);
  }
});

const lockout = { enabled: true, attempts: 3, minutes: 10 };
const noon = Date.parse("2026-11-01T12:00:00.000Z");

test("offline wrong PIN tries and a lock follow the member to their new ID", async (t) => {
  const path = join(await temporary(t, "rekey-pin"), "pin-failures.json"), store = createPinFailureStore(path, { now: () => noon });
  for (let tries = 0; tries < 3; tries += 1) await store.recordFailure("OLD", lockout);
  await store.recordFailure("BYSTANDER", lockout);
  const locked = await store.lockedUntil("OLD"); assert.equal(locked, "2026-11-01T12:10:00.000Z");
  assert.equal(await store.moveMembers([{ rosterId: "roster-a", from: "OLD", to: "NEW" }]), 1);
  assert.equal(await store.lockedUntil("OLD"), null); assert.equal(await store.lockedUntil("NEW"), locked);
  assert.deepEqual((await store.pending()).map(({ memberId, count }) => [memberId, count]).sort(), [["BYSTANDER", 1], ["NEW", 3]]);
  // It is on disk: a restart still refuses the member under the new ID and never under the old one.
  const restarted = createPinFailureStore(path, { now: () => noon });
  assert.equal(await restarted.lockedUntil("NEW"), locked); assert.equal(await restarted.lockedUntil("OLD"), null);
  // A run of wrong tries short of a lock carries over too: one more try under the new ID reaches the limit.
  await restarted.recordFailure("STREAK", lockout); await restarted.recordFailure("STREAK", lockout);
  await restarted.moveMembers([{ from: "STREAK", to: "STREAK-NEW" }]);
  assert.deepEqual(await restarted.recordFailure("STREAK-NEW", lockout), { attemptsLeft: 0, lockedUntil: "2026-11-01T12:10:00.000Z" });
  // What an earlier holder left under an ID does not pass to the member who moves in with tries of their own.
  await restarted.recordFailure("EARLIER", lockout); await restarted.recordFailure("EARLIER", lockout); await restarted.recordFailure("MOVER", lockout);
  assert.equal(await restarted.moveMembers([{ from: "MOVER", to: "EARLIER" }]), 1);
  assert.deepEqual(await restarted.recordFailure("EARLIER", lockout), { attemptsLeft: 1 }, "the mover's one try, not the earlier holder's two");
});

test("moving the same members twice erases nothing, and a move with nothing to move leaves the new ID alone", async (t) => {
  const path = join(await temporary(t, "rekey-pin-twice"), "pin-failures.json"), store = createPinFailureStore(path, { now: () => noon });
  for (let tries = 0; tries < 3; tries += 1) await store.recordFailure("OLD", lockout);         // locked, three unreported
  await store.recordFailure("RUN", lockout); await store.recordFailure("RUN", lockout);        // a run of two
  const moves = [{ from: "OLD", to: "NEW" }, { from: "RUN", to: "RUN-NEW" }];
  assert.equal(await store.moveMembers(moves), 2);
  const once = await readFile(path, "utf8");
  // The same moves again: a refresh that ran twice, or one repeated after a stop before the roster cache was written.
  assert.equal(await store.moveMembers(moves), 0);
  assert.equal(await readFile(path, "utf8"), once, "nothing is rewritten");
  assert.equal(await store.lockedUntil("NEW"), "2026-11-01T12:10:00.000Z");
  assert.deepEqual((await store.pending()).map(({ memberId, count }) => [memberId, count]).sort(), [["NEW", 3], ["RUN-NEW", 2]]);
  assert.deepEqual(await store.recordFailure("RUN-NEW", lockout), { attemptsLeft: 0, lockedUntil: "2026-11-01T12:10:00.000Z" }, "the run of two is still there");
  // A member with nothing recorded moves to an ID that has an entry: the entry stays exactly as it is.
  const before = await readFile(path, "utf8");
  assert.equal(await store.moveMembers([{ from: "CLEAN", to: "NEW" }]), 0);
  assert.equal(await readFile(path, "utf8"), before);
  // Also with a frozen report: the tries it holds under the old ID are all that is left there, and a repeat moves nothing.
  await store.recordFailure("FROZEN", lockout); await store.report(); await store.recordFailure("FROZEN", lockout);
  assert.equal(await store.moveMembers([{ from: "FROZEN", to: "FROZEN-NEW" }]), 1);
  const moved = await readFile(path, "utf8");
  assert.equal(await store.moveMembers([{ from: "FROZEN", to: "FROZEN-NEW" }]), 0);
  assert.equal(await readFile(path, "utf8"), moved);
  assert.deepEqual(await store.recordFailure("FROZEN-NEW", lockout), { attemptsLeft: 0, lockedUntil: "2026-11-01T12:10:00.000Z" }, "the run of two moved once and stayed");
});

test("two members who swapped IDs each keep their own PIN tries and lock, also when the swap is applied twice", async (t) => {
  const path = join(await temporary(t, "rekey-pin-swap"), "pin-failures.json"), store = createPinFailureStore(path, { now: () => noon });
  for (let tries = 0; tries < 3; tries += 1) await store.recordFailure("A", lockout);  // member 1, locked
  await store.recordFailure("B", lockout);                                           // member 2, one wrong try
  const swap = [{ rosterId: "roster-1", from: "A", to: "B" }, { rosterId: "roster-2", from: "B", to: "A" }];
  assert.equal(await store.moveMembers(swap), 2);
  const check = async (ledger, when) => {
    assert.equal(await ledger.lockedUntil("B"), "2026-11-01T12:10:00.000Z", `member 1 is now B and still locked ${when}`);
    assert.equal(await ledger.lockedUntil("A"), null, `member 2 is now A and was never locked ${when}`);
    assert.deepEqual((await ledger.pending()).map(({ memberId, count }) => [memberId, count]).sort(), [["A", 1], ["B", 3]]);
  };
  await check(store, "after the swap");
  // The kiosk stopped before the roster cache was written, so the next refresh finds the same swap. It must not swap back.
  const restarted = createPinFailureStore(path, { now: () => noon });
  assert.equal(await restarted.moveMembers(swap), 0);
  await check(restarted, "after the swap was applied again");
  assert.deepEqual(await restarted.recordFailure("A", lockout), { attemptsLeft: 1 }, "member 2's run of one continues under A");
  // A real swap back later is a different move for each rosterId and is applied.
  assert.equal(await restarted.moveMembers([{ rosterId: "roster-1", from: "B", to: "A" }, { rosterId: "roster-2", from: "A", to: "B" }]), 2);
  assert.equal(await restarted.lockedUntil("A"), "2026-11-01T12:10:00.000Z"); assert.equal(await restarted.lockedUntil("B"), null);
  // A change back with nothing to move forgets the earlier move, so the same change made again later is not skipped.
  const other = createPinFailureStore(join(path, "..", "other.json"), { now: () => noon });
  await other.recordFailure("X", lockout); await other.moveMembers([{ rosterId: "r", from: "X", to: "Y" }]); await other.forget("Y");
  await other.moveMembers([{ rosterId: "r", from: "Y", to: "X" }]);
  await other.recordFailure("X", lockout);
  assert.equal(await other.moveMembers([{ rosterId: "r", from: "X", to: "Y" }]), 1);
  assert.deepEqual((await other.pending()).map(({ memberId }) => memberId), ["Y"]);
});

test("an interrupted swap where only one member had an entry does not hand that entry to the other member", async (t) => {
  const directory = await temporary(t, "rekey-pin-half-swap"), rosterPath = join(directory, "roster.json"), ledgerPath = join(directory, "pin-failures.json");
  const earlier = rosterOf(["r1", "A"], ["r2", "B"]), swapped = rosterOf(["r1", "B"], ["r2", "A"]);
  const cache = createRosterCache(rosterPath), ledger = createPinFailureStore(ledgerPath, { now: () => noon });
  await cache.replace(earlier.members);
  for (let tries = 0; tries < 3; tries += 1) await ledger.recordFailure("A", lockout);   // only r1 has an entry: locked under A
  // The ledger moves the swap, then the roster cache cannot be written (or the kiosk stops).
  const failingCache = { read: () => cache.read(), replace: async (value, options, hooks) => { await hooks.beforeWrite(await cache.read(), swapped.members); throw new Error("cache write failed"); } };
  await assert.rejects(createRosterRefresh({ rosterCache: failingCache, pinFailures: ledger, fetchRoster: async () => swapped })({}), /cache write failed/);
  assert.equal(await ledger.lockedUntil("B"), "2026-11-01T12:10:00.000Z", "r1's lock moved to B");
  assert.deepEqual((await cache.read()).map(({ memberId }) => memberId), ["A", "B"], "the cache still has the earlier roster");
  // After a restart the refresh finds the same swap. r1 is skipped; r2's move from B must not take r1's entry to A.
  const restarted = createPinFailureStore(ledgerPath, { now: () => noon });
  await createRosterRefresh({ rosterCache: createRosterCache(rosterPath), pinFailures: restarted, fetchRoster: async () => swapped })({});
  assert.equal(await restarted.lockedUntil("B"), "2026-11-01T12:10:00.000Z", "r1 is B and still locked");
  assert.equal(await restarted.lockedUntil("A"), null, "r2 is A and was never locked");
  assert.deepEqual((await restarted.pending()).map(({ memberId, count }) => [memberId, count]), [["B", 3]]);
  // The entry carries the rosterId it was moved for, so even without the record of earlier moves r2 cannot take it.
  const saved = JSON.parse(await readFile(ledgerPath, "utf8")); assert.equal(saved.members.B.rosterId, "r1"); assert.deepEqual(saved.followed, { r1: "B", r2: "A" });
  await writeFile(ledgerPath, JSON.stringify({ ...saved, followed: undefined }));
  const forgetful = createPinFailureStore(ledgerPath, { now: () => noon });
  assert.equal(await forgetful.moveMembers([{ rosterId: "r2", from: "B", to: "A" }]), 0);
  assert.equal(await forgetful.lockedUntil("B"), "2026-11-01T12:10:00.000Z"); assert.equal(await forgetful.lockedUntil("A"), null);
  // r1's own next change still takes it.
  assert.equal(await forgetful.moveMembers([{ rosterId: "r1", from: "B", to: "C" }]), 1);
  assert.equal(await forgetful.lockedUntil("C"), "2026-11-01T12:10:00.000Z");
});

test("tries already frozen in a report are not sent again under the new ID", async (t) => {
  let ids = 0;
  const path = join(await temporary(t, "rekey-pin-report"), "pin-failures.json"), store = createPinFailureStore(path, { now: () => noon, newId: () => `report-${++ids}` }), off = { enabled: false };
  await store.recordFailure("OLD", off); await store.recordFailure("OLD", off);
  const frozen = await store.report(); assert.deepEqual(frozen.failures.map(({ memberId, count }) => [memberId, count]), [["OLD", 2]]);
  await store.recordFailure("OLD", off);                       // made while the report was on its way
  await store.moveMembers([{ from: "OLD", to: "NEW" }]);
  assert.deepEqual(await store.report(), frozen, "the frozen report is resent exactly as it was saved");
  await store.acknowledge(frozen.failures, frozen.id);
  const next = await store.report();
  assert.deepEqual(next.failures.map(({ memberId, count }) => [memberId, count]), [["NEW", 1]], "only the try the server has not seen follows under the new ID");
  await store.acknowledge(next.failures, next.id); assert.equal(await store.report(), null);
});

test("hostile PIN ledger moves change nothing and do not throw", async (t) => {
  const path = join(await temporary(t, "rekey-pin-hostile"), "pin-failures.json"), store = createPinFailureStore(path, { now: () => noon });
  await store.recordFailure("OLD", lockout); await store.recordFailure("OTHER", lockout);
  const saved = await readFile(path, "utf8");
  for (const hostile of [null, undefined, "x", {}, [], [null], [{ from: "OLD" }], [{ from: "OLD", to: 5 }], [{ from: "OLD", to: "OLD" }], [{ from: "OLD", to: "" }], [{ from: "OLD", to: "x".repeat(101) }], [{ rosterId: 7, from: "OLD", to: "NEW" }], [{ rosterId: "", from: "OLD", to: "NEW" }],
    [{ from: "OLD", to: "NEW" }, { from: "OLD", to: "NEWER" }], [{ from: "OLD", to: "NEW" }, { from: "OTHER", to: "NEW" }]]) {
    assert.equal(await store.moveMembers(hostile), 0);
    assert.equal(await readFile(path, "utf8"), saved);
  }
  // A ledger file whose record of earlier moves is malformed still loads.
  await writeFile(path, JSON.stringify({ version: 1, members: JSON.parse(saved).members, followed: ["x", 7] }));
  assert.equal(await createPinFailureStore(path, { now: () => noon }).moveMembers([{ rosterId: "0", from: "OLD", to: "NEW" }]), 1);
});

// A roster as /kiosk/roster returns it, and the refresh the service runs with it.
const rosterOf = (...members) => ({ members: members.map(([rosterId, memberId]) => ({ rosterId, memberId, firstName: "Test", lastName: `Student ${rosterId}` })) });

test("overlapping roster refreshes run one after the other, so a change is moved once", async (t) => {
  const directory = await temporary(t, "rekey-refresh"), cache = createRosterCache(join(directory, "roster.json")), ledger = createPinFailureStore(join(directory, "pin-failures.json"), { now: () => noon });
  await cache.replace(rosterOf(["r1", "A"], ["r2", "B"]).members);
  for (let tries = 0; tries < 3; tries += 1) await ledger.recordFailure("A", lockout);
  await ledger.recordFailure("B", lockout);
  const applied = []; let fetching = 0, overlapped = false;
  const pinFailures = { moveMembers: async (moves) => { applied.push(moves.map(({ from, to }) => `${from}>${to}`).join()); await new Promise((resolve) => setTimeout(resolve, 20)); return ledger.moveMembers(moves); } };
  const refresh = createRosterRefresh({ rosterCache: cache, pinFailures, fetchRoster: async () => { overlapped ||= fetching > 0; fetching += 1; await new Promise((resolve) => setTimeout(resolve, 20)); fetching -= 1; return rosterOf(["r1", "B"], ["r2", "A"]); } });
  // Two callers at once (the configuration poll and a maintenance page, say), each with the swapped roster.
  const [first, second] = await Promise.all([refresh({}), refresh({})]);
  assert.deepEqual(first, second); assert.equal(overlapped, false, "the second refresh fetched only after the first finished");
  assert.deepEqual(applied, ["A>B,B>A"], "the second refresh compared against the cache the first wrote and found nothing to move");
  assert.equal(await ledger.lockedUntil("B"), "2026-11-01T12:10:00.000Z"); assert.equal(await ledger.lockedUntil("A"), null);
  assert.deepEqual((await cache.read()).map(({ rosterId, memberId }) => [rosterId, memberId]), [["r1", "B"], ["r2", "A"]]);
  // A refresh that fails does not stop the ones after it.
  const recovering = createRosterRefresh({ rosterCache: cache, pinFailures, fetchRoster: (() => { let calls = 0; return async () => { if (++calls === 1) throw new Error("offline"); return rosterOf(["r1", "B"], ["r2", "A"]); }; })() });
  const [failed, worked] = await Promise.allSettled([recovering({}), recovering({})]);
  assert.equal(failed.status, "rejected"); assert.equal(worked.status, "fulfilled");
});

test("a PIN move that fails is not lost: the roster cache waits for it and the next refresh retries", async (t) => {
  const directory = await temporary(t, "rekey-refresh-retry"), rosterPath = join(directory, "roster.json"), ledgerPath = join(directory, "pin-failures.json");
  const cache = createRosterCache(rosterPath), ledger = createPinFailureStore(ledgerPath, { now: () => noon });
  await cache.replace(rosterOf(["r1", "A"], ["r2", "B"]).members);
  for (let tries = 0; tries < 3; tries += 1) await ledger.recordFailure("A", lockout);
  await ledger.recordFailure("B", lockout);
  let fail = true;
  const refresh = createRosterRefresh({ rosterCache: cache, fetchRoster: async () => rosterOf(["r1", "B"], ["r2", "A"]), pinFailures: { moveMembers: (moves) => fail ? Promise.reject(new Error("disk full")) : ledger.moveMembers(moves) } });
  await assert.rejects(refresh({}), /disk full/);
  assert.deepEqual((await cache.read()).map(({ memberId }) => memberId), ["A", "B"], "the cache still holds the earlier roster");
  assert.equal(await ledger.lockedUntil("A"), "2026-11-01T12:10:00.000Z", "and the lock is where it was");
  fail = false;
  await refresh({});
  assert.equal(await ledger.lockedUntil("B"), "2026-11-01T12:10:00.000Z"); assert.equal(await ledger.lockedUntil("A"), null);
  assert.deepEqual((await cache.read()).map(({ memberId }) => memberId), ["B", "A"]);
  // The kiosk stops after the ledger moved the swap and before the cache was written: after the restart the refresh
  // finds the same swap again, and the ledger does not swap the members back.
  await writeFile(rosterPath, JSON.stringify({ version: 1, members: rosterOf(["r1", "A"], ["r2", "B"]).members }));
  const restartedLedger = createPinFailureStore(ledgerPath, { now: () => noon });
  await createRosterRefresh({ rosterCache: createRosterCache(rosterPath), pinFailures: restartedLedger, fetchRoster: async () => rosterOf(["r1", "B"], ["r2", "A"]) })({});
  assert.equal(await restartedLedger.lockedUntil("B"), "2026-11-01T12:10:00.000Z"); assert.equal(await restartedLedger.lockedUntil("A"), null);
});
