// Fingerprint links held for review (ledger N30): what the heartbeat reports, and the remove_fingerprint_link command.
import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { heldLinks, linkReviewReason, linkReviewRoster, maximumReportedLinks, removalTarget } from "../apps/kiosk/src/fingerprint-link-review.mjs";
import { removeHeldLink } from "../apps/kiosk/src/reader-cleanup.mjs";
import { createMappingStore, heldForReassignedId } from "../apps/kiosk/src/mapping-store.mjs";
import { createKioskPollClient } from "../apps/kiosk/src/kiosk-poll.mjs";

const hex = character => character.repeat(64);
const binding = { installationId: hex("a"), kioskId: "synthetic-kiosk", pairingId: "synthetic-pairing" };
// Test Student B now has ID 1042; Test Student A (roster-a) left and was 1042. Test Student C (roster-c, 1077) left.
const roster = linkReviewRoster([{ rosterId: "roster-b", memberId: "1042" }, { rosterId: "roster-d", memberId: "1099" }]);

async function fixture(t, mappings, { occupied = Object.keys(mappings).map(Number), records = [] } = {}) {
  const root = await mkdtemp(join(tmpdir(), "kiosk-link-review-")); await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createMappingStore(join(root, "mappings.json")); await store.replace(mappings);
  const vaultRoot = join(root, "fingerprint-vault"), journalDirectory = join(vaultRoot, "synthetic-kiosk-synthetic-pairing", hex("a"));
  await mkdir(journalDirectory, { recursive: true, mode: 0o700 });
  const journal = join(journalDirectory, "received.json");
  await writeFile(journal, JSON.stringify({ version: 1, binding, records }), { mode: 0o600 });
  const stored = new Set(occupied), erased = [], suppressed = [];
  const sensor = { occupiedSlots: async () => [...stored].sort((a, b) => a - b), deleteTemplate: async slot => { erased.push(slot); stored.delete(slot); } };
  const remove = target => removeHeldLink({ sensor, mappings: store, target, isHeld: mapping => Boolean(linkReviewReason(mapping, roster)),
    suppress: async (slot, mapping) => { suppressed.push([slot, mapping.memberId]); }, vaultRoot, binding });
  return { store, stored, erased, suppressed, remove, journal };
}

const heldA = { memberId: "1042", finger: "unspecified", rosterId: "roster-a", held: heldForReassignedId };
const leftC = { memberId: "1077", finger: "unspecified", rosterId: "roster-c" };
const activeD = { memberId: "1099", finger: "unspecified", rosterId: "roster-d" };

test("the heartbeat lists held links with their reason, lowest slot first, and leaves active members out", () => {
  // A mapping without a roster identity is never judged here: the Worker resolves its member ID as a scan does, in any
  // case and through former IDs, so "1099" in another case or a changed ID may still be a working link.
  const legacy = { memberId: "0007", finger: "unspecified" }, legacyActive = { memberId: "1099", finger: "unspecified" };
  assert.deepEqual(heldLinks({ 31: leftC, 14: heldA, 3: activeD, 40: legacy, 41: legacyActive }, roster), [
    { slot: 14, memberId: "1042", rosterId: "roster-a", reason: "id_reassigned" },
    { slot: 31, memberId: "1077", rosterId: "roster-c", reason: "not_on_roster" },
  ]);
  assert.equal(linkReviewReason(legacy, roster), undefined);
  assert.deepEqual(heldLinks({}, roster), [], "nothing held reports an empty list, which clears the dashboard");
  assert.equal(heldLinks({ 14: heldA }, undefined), undefined, "before the kiosk has read the roster it reports nothing rather than guess");
  assert.equal(linkReviewRoster([{ rosterId: "bad id", memberId: "1" }]), undefined, "a malformed roster is not used");
});

test("a held mapping whose member is on the roster again is not held, whatever its stored hold says", async t => {
  const back = linkReviewRoster([{ rosterId: "roster-a", memberId: "1042-new" }, { rosterId: "roster-b", memberId: "1042" }]);
  assert.equal(linkReviewReason(heldA, back), undefined);
  assert.deepEqual(heldLinks({ 14: heldA }, back), []);
  const f = await fixture(t, { 14: heldA });
  await assert.rejects(removeHeldLink({ sensor: { occupiedSlots: async () => [14], deleteTemplate: async () => assert.fail("nothing is erased") }, mappings: f.store, target: { slot: 14, memberId: "1042", rosterId: "roster-a" },
    isHeld: mapping => Boolean(linkReviewReason(mapping, back)) }), /no longer held/);
});

test("the heartbeat lists only entries the Worker accepts: clean member IDs, each slot once", () => {
  const listed = heldLinks({ "7": leftC, "07": { ...leftC, rosterId: "roster-c2" }, 8: { ...leftC, memberId: " 1077" }, 9: { ...leftC, memberId: "10\u000777" }, 10: leftC }, roster);
  assert.deepEqual(listed.map(item => [item.slot, item.memberId]), [[7, "1077"], [10, "1077"]]);
});

test("the heartbeat list is capped at 50 links and carries no names", () => {
  const many = Object.fromEntries(Array.from({ length: 70 }, (_, slot) => [String(slot), { memberId: `left-${slot}`, finger: "unspecified", rosterId: `roster-left-${slot}` }]));
  const listed = heldLinks(many, roster);
  assert.equal(listed.length, maximumReportedLinks);
  assert.deepEqual(listed.map(item => item.slot), Array.from({ length: 50 }, (_, slot) => slot));
  for (const item of listed) assert.deepEqual(Object.keys(item).sort(), ["memberId", "reason", "rosterId", "slot"]);
});

test("command arguments are read strictly", () => {
  assert.deepEqual(removalTarget({ slot: 14, memberId: "1042", rosterId: "roster-a" }), { slot: 14, memberId: "1042", rosterId: "roster-a" });
  assert.deepEqual(removalTarget({ slot: 40, memberId: "0007", rosterId: null }), { slot: 40, memberId: "0007", rosterId: null });
  for (const invalid of [undefined, null, [], { slot: 14 }, { slot: -1, memberId: "1", rosterId: null }, { slot: 1024, memberId: "1", rosterId: null }, { slot: 1.5, memberId: "1", rosterId: null },
    { slot: 1, memberId: " 1", rosterId: null }, { slot: 1, memberId: "1", rosterId: "bad id" }, { slot: 1, memberId: "1", rosterId: null, extra: true }]) assert.equal(removalTarget(invalid), undefined, JSON.stringify(invalid));
});

test("Remove link erases the held slot's template, drops its mapping and forgets its superseded journal record", async t => {
  const record = { transferId: "synthetic-transfer", senderId: "cloud-vault", senderPairingId: hex("a"), senderKeyId: hex("a"), memberId: "1042", enrollmentId: "synthetic-enrollment", revision: 1, envelopeDigest: hex("b"), slot: 14, phase: "superseded" };
  const f = await fixture(t, { 14: heldA, 31: leftC, 3: activeD }, { records: [record] });
  assert.deepEqual(await f.remove({ slot: 14, memberId: "1042", rosterId: "roster-a" }), { removed: true, erased: true, journalsTidied: true });
  assert.deepEqual(f.erased, [14]); assert.deepEqual(f.suppressed, [[14, "1042"]]);
  assert.deepEqual(Object.keys(await f.store.read()).sort(), ["3", "31"], "only that link is removed");
  assert.deepEqual(JSON.parse(await readFile(f.journal, "utf8")).records, [], "the freed slot can take a cloud import again");
  assert.deepEqual(await f.remove({ slot: 14, memberId: "1042", rosterId: "roster-a" }), { removed: false, erased: false }, "a command delivered again changes nothing");
  assert.deepEqual(f.erased, [14]);
});

test("Remove link refuses a slot that was re-linked or is no longer held, and erases nothing", async t => {
  const f = await fixture(t, { 14: { memberId: "1099", finger: "unspecified", rosterId: "roster-d" }, 31: leftC, 3: activeD });
  await assert.rejects(f.remove({ slot: 14, memberId: "1042", rosterId: "roster-a" }), /Slot 14 is now linked to another member/);
  await assert.rejects(f.remove({ slot: 31, memberId: "1077", rosterId: "roster-other" }), /Slot 31 is now linked to another member/, "the roster identity must match too");
  await assert.rejects(f.remove({ slot: 3, memberId: "1099", rosterId: "roster-d" }), /no longer held/, "an active member's link is never erased");
  await f.store.replace({ ...(await f.store.read()), 40: { memberId: "0007", finger: "unspecified" } });
  await assert.rejects(f.remove({ slot: 40, memberId: "0007", rosterId: null }), /no longer held/, "a link without a roster identity is never erased from the dashboard");
  assert.deepEqual(f.erased, []); assert.deepEqual(f.suppressed, []);
  assert.equal(Object.keys(await f.store.read()).length, 4);
});

test("Remove link finishes a removal stopped after the erase: the empty slot's mapping is dropped without another erase", async t => {
  const f = await fixture(t, { 31: leftC }, { occupied: [] });
  assert.deepEqual(await f.remove({ slot: 31, memberId: "1077", rosterId: "roster-c" }), { removed: true, erased: false, journalsTidied: true });
  assert.deepEqual(f.erased, []); assert.deepEqual(await f.store.read(), {});
});

test("Remove link stops when the reader still reports the template, keeping the mapping held", async t => {
  const f = await fixture(t, { 31: leftC });
  f.stored.add(31);
  const sensor = { occupiedSlots: async () => [31], deleteTemplate: async () => undefined };
  await assert.rejects(removeHeldLink({ sensor, mappings: f.store, target: { slot: 31, memberId: "1077", rosterId: "roster-c" }, isHeld: () => true }), /still reports/);
  assert.deepEqual(Object.keys(await f.store.read()), ["31"]);
});

test("the mapping store removes a slot only while it links the expected member", async t => {
  const f = await fixture(t, { 14: heldA, 40: { memberId: "0007", finger: "unspecified" } });
  assert.equal(await f.store.removeIfLinked(14, { memberId: "1042", rosterId: "roster-other" }), false);
  assert.equal(await f.store.removeIfLinked(40, { memberId: "0007", rosterId: null }), true, "a link without a roster identity matches null");
  assert.equal(await f.store.removeIfLinked(40, { memberId: "0007", rosterId: null }), false);
  assert.deepEqual(Object.keys(await f.store.read()), ["14"]);
});

test("the kiosk poll accepts the remove_fingerprint_link command with its arguments", async () => {
  const command = { id: "synthetic-command", type: "remove_fingerprint_link", createdAt: "2026-12-20T12:00:00.000Z", arguments: { slot: 14, memberId: "1042", rosterId: "roster-a" } };
  const fetchImpl = async () => new Response(JSON.stringify({ protocol: 1, command }), { status: 200 });
  const client = createKioskPollClient({ apiUrl: "https://api.example.test", kioskToken: "synthetic-token", kioskId: "synthetic-kiosk", pairingId: "synthetic-pairing" }, { fetchImpl });
  assert.deepEqual((await client.poll()).command, command);
});
