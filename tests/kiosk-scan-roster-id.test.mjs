// Ledger N34 (a), (b), (f) on the Pi kiosk: a scan names the roster member a fingerprint, badge or code was linked to,
// RFID, NFC and QR mappings follow a member ID change by roster ID and are held when the ID went to someone else, and a
// held link says why. Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createCredentialStore } from "../apps/kiosk/src/credential-store.mjs";
import { createMappingStore, heldForReassignedId } from "../apps/kiosk/src/mapping-store.mjs";
import { createRosterCache } from "../apps/kiosk/src/roster-cache.mjs";
import { resolveIdentityObservation } from "../apps/kiosk/src/identity-resolver.mjs";
import { identityHeldState } from "../apps/kiosk/src/identity-methods.mjs";
import { createIdentityScanner, createScanner, fingerprintObservation } from "../apps/kiosk/src/scanner.mjs";
import { createScanReviewGate } from "../apps/kiosk/src/scan-review-sync.mjs";
import { scanReviewRecordsFor, scanRosterIdFeature, sendAttendance } from "../apps/kiosk/src/cloud-client.mjs";
import { createFileQueue } from "../apps/kiosk/src/file-queue.mjs";
import { linkReviewReason, linkReviewRoster } from "../apps/kiosk/src/fingerprint-link-review.mjs";

async function temporary(t, name) { const directory = await mkdtemp(join(tmpdir(), `${name}-`)); t.after(() => rm(directory, { recursive: true, force: true })); return directory; }
let ids = 0;
const credentialStore = (path) => createCredentialStore(path, { secretBytes: () => Buffer.alloc(32, 5), id: () => `badge-${++ids}`, now: () => "2026-12-20T12:00:00.000Z" });
async function rosterCacheWith(t, members) {
  const cache = createRosterCache(join(await temporary(t, "roster"), "roster.json"));
  await cache.replace(members);
  return cache;
}

test("a credential mapping keeps the roster member it was linked to and follows their changed member ID", async (t) => {
  const path = join(await temporary(t, "credential-follow"), "credentials.json"), store = credentialStore(path);
  const badge = await store.add({ method: "rfid", credential: "BADGE-A", memberId: "1001", rosterId: "roster-a" });
  assert.equal(badge.rosterId, "roster-a");
  assert.equal(badge.digest, undefined, "the credential digest never leaves the store");
  await store.add({ method: "qr", credential: "CODE-B", memberId: "1002", rosterId: "roster-b" });
  const result = await store.rekeyByRoster([{ rosterId: "roster-a", memberId: "2001" }, { rosterId: "roster-b", memberId: "1002" }]);
  assert.deepEqual(result, { changes: [{ id: badge.id, rosterId: "roster-a", from: "1001", to: "2001" }], holds: [], filled: 0 });
  assert.deepEqual(await store.resolve("rfid", "BADGE-A"), { ...badge, memberId: "2001" });
  // A fresh store reads the same file: the change is on disk.
  assert.equal((await credentialStore(path).resolve("rfid", "BADGE-A")).memberId, "2001");
  // Nothing left to follow: no write.
  const written = (await stat(path)).mtimeMs;
  assert.deepEqual(await store.rekeyByRoster([{ rosterId: "roster-a", memberId: "2001" }, { rosterId: "roster-b", memberId: "1002" }]), { changes: [], holds: [], filled: 0 });
  assert.equal((await stat(path)).mtimeMs, written);
  // Two members who swap IDs are both followed in one write.
  const swapped = await store.rekeyByRoster([{ rosterId: "roster-a", memberId: "1002" }, { rosterId: "roster-b", memberId: "2001" }]);
  assert.equal(swapped.changes.length, 2);
  assert.equal((await store.resolve("rfid", "BADGE-A")).memberId, "1002");
  assert.equal((await store.resolve("qr", "CODE-B")).memberId, "2001");
});

test("a credential mapping whose member left while their ID went to someone else is held, never given to the new holder", async (t) => {
  const store = credentialStore(join(await temporary(t, "credential-hold"), "credentials.json"));
  const badge = await store.add({ method: "nfc", credential: "TAG-A", memberId: "1001", rosterId: "roster-a" });
  // The member left; their ID is free: not held, the Worker refuses the scan as a member who is not active.
  assert.deepEqual((await store.rekeyByRoster([{ rosterId: "roster-b", memberId: "1002" }])).holds, []);
  assert.equal((await store.resolve("nfc", "TAG-A")).held, undefined);
  // Their ID is given to someone else: held.
  const held = await store.rekeyByRoster([{ rosterId: "roster-b", memberId: "1002" }, { rosterId: "roster-c", memberId: "1001" }]);
  assert.deepEqual(held, { changes: [], holds: [{ id: badge.id, rosterId: "roster-a", held: true }], filled: 0 });
  assert.deepEqual(await store.resolve("nfc", "TAG-A"), { ...badge, held: heldForReassignedId }, "the mapping keeps its member and typed ID");
  // The new holder gives the ID up again: still held while the mapping's own member is not active.
  assert.deepEqual((await store.rekeyByRoster([{ rosterId: "roster-c", memberId: "3001" }])).holds, []);
  assert.equal((await store.resolve("nfc", "TAG-A")).held, heldForReassignedId);
  // The member comes back with a new ID: the hold ends and the mapping takes the ID in the same write.
  const back = await store.rekeyByRoster([{ rosterId: "roster-a", memberId: "4001" }, { rosterId: "roster-c", memberId: "1001" }]);
  assert.deepEqual(back, { changes: [{ id: badge.id, rosterId: "roster-a", from: "1001", to: "4001" }], holds: [{ id: badge.id, rosterId: "roster-a", held: false }], filled: 0 });
  assert.deepEqual(await store.resolve("nfc", "TAG-A"), { ...badge, memberId: "4001" });
});

test("credential mappings saved before roster IDs get one whenever an active member holds their typed ID, and are never held for it", async (t) => {
  const path = join(await temporary(t, "credential-fill"), "credentials.json");
  // Linked as a release before 2.1.0 did: no roster ID.
  const store = credentialStore(path);
  const a = await store.add({ method: "rfid", credential: "OLD-A", memberId: "1001" }), offSeason = await store.add({ method: "rfid", credential: "OLD-OFF", memberId: "9009" });
  assert.equal(a.rosterId, undefined);
  // A malformed or ambiguous roster changes nothing; neither does a roster with no members (no mass change, no flag).
  for (const roster of [null, [], [{ rosterId: "roster-a", memberId: "1001" }, { rosterId: "roster-a", memberId: "1002" }], [{ rosterId: "bad id!", memberId: "1001" }]]) {
    assert.deepEqual(await store.rekeyByRoster(roster), { changes: [], holds: [], filled: 0 });
  }
  assert.deepEqual(await store.resolve("rfid", "OLD-OFF"), offSeason, "untouched by the empty roster");
  assert.deepEqual(await store.rekeyByRoster([{ rosterId: "roster-a", memberId: "1001" }, { rosterId: "roster-b", memberId: "1002" }]), { changes: [], holds: [], filled: 1 });
  assert.equal((await store.resolve("rfid", "OLD-A")).rosterId, "roster-a");
  assert.deepEqual(await store.resolve("rfid", "OLD-OFF"), offSeason, "nobody active holds 9009: left as it is, unheld");
  // Refused locally while nobody active holds 9009, in neutral words.
  const cached = await rosterCacheWith(t, [{ rosterId: "roster-a", memberId: "1001", firstName: "Test Student", lastName: "A" }]);
  const refused = await resolveIdentityObservation({ method: "rfid", input: { credential: "OLD-OFF" }, credentials: store, rosterCache: cached });
  assert.deepEqual(refused, { status: "unknown", message: "Badge not active", detail: "This badge isn't linked to an active member. Ask an Admin for help." });
  // The member comes back for the season: a later poll fills it in, and it works again.
  assert.deepEqual(await store.rekeyByRoster([{ rosterId: "roster-a", memberId: "1001" }, { rosterId: "roster-off", memberId: "9009" }]), { changes: [], holds: [], filled: 1 });
  assert.equal((await credentialStore(path).resolve("rfid", "OLD-OFF")).rosterId, "roster-off", "and that is on disk");
  const back = await rosterCacheWith(t, [{ rosterId: "roster-off", memberId: "9009", firstName: "Test Student", lastName: "Off" }]);
  assert.deepEqual(await resolveIdentityObservation({ method: "rfid", input: { credential: "OLD-OFF" }, credentials: store, rosterCache: back }), { status: "identified", memberId: "9009", rosterId: "roster-off", identityKey: `rfid:${offSeason.id}` });
  // From then on the filled mappings follow their members.
  await store.rekeyByRoster([{ rosterId: "roster-a", memberId: "2001" }, { rosterId: "roster-off", memberId: "9009" }]);
  assert.equal((await store.resolve("rfid", "OLD-A")).memberId, "2001");
  // The file never carries a first-poll flag or a relink hold.
  const saved = JSON.parse(await (await import("node:fs/promises")).readFile(path, "utf8"));
  assert.equal("rosterIdsFilled" in saved, false);
  assert.ok(saved.mappings.every(mapping => mapping.held === undefined));
});

test("the credential file refuses a malformed roster ID or hold instead of trusting it", async (t) => {
  const directory = await temporary(t, "credential-invalid");
  const valid = { id: "badge", method: "rfid", memberId: "1001", digest: "a".repeat(64), label: "RFID credential", createdAt: "2026-12-20T00:00:00.000Z" };
  for (const mapping of [{ ...valid, rosterId: "bad id!" }, { ...valid, rosterId: 7 }, { ...valid, held: heldForReassignedId }, { ...valid, rosterId: "roster-a", held: "yes" }, { ...valid, held: "relink_required" }]) {
    const path = join(directory, `${ids++}.json`);
    await writeFile(path, JSON.stringify({ version: 1, secret: Buffer.alloc(32, 5).toString("base64"), mappings: [mapping] }));
    await assert.rejects(credentialStore(path).list(), /invalid format/);
  }
  const path = join(directory, "valid.json");
  await writeFile(path, JSON.stringify({ version: 1, secret: Buffer.alloc(32, 5).toString("base64"), mappings: [{ ...valid, rosterId: "roster-a", held: heldForReassignedId }] }));
  const { digest: _digest, ...listed } = valid;
  assert.deepEqual((await credentialStore(path).list())[0], { ...listed, rosterId: "roster-a", held: heldForReassignedId });
  await assert.rejects(credentialStore(join(directory, "add.json")).add({ method: "rfid", credential: "X", memberId: "1001", rosterId: "bad id!" }), /active roster member/);
});

test("a badge or code scan names its roster member; a typed member ID does not", async (t) => {
  const credentials = credentialStore(join(await temporary(t, "resolve"), "credentials.json"));
  const rosterCache = await rosterCacheWith(t, [{ rosterId: "roster-a", memberId: "2001", firstName: "Test Student", lastName: "A" }, { rosterId: "roster-c", memberId: "1001", firstName: "Test Student", lastName: "C" }]);
  const linked = await credentials.add({ method: "rfid", credential: "BADGE-A", memberId: "1001", rosterId: "roster-a" });
  // The mapping still has the old ID (no poll yet), the cached roster the new one, and the old ID is someone else's now:
  // the scan is for roster-a under their current ID, never for Test Student C.
  assert.deepEqual(await resolveIdentityObservation({ method: "rfid", input: { credential: "BADGE-A" }, credentials, rosterCache }), { status: "identified", memberId: "2001", rosterId: "roster-a", identityKey: `rfid:${linked.id}` });
  // A typed member ID goes as typed: whoever holds it now.
  assert.deepEqual(await resolveIdentityObservation({ method: "member_id", input: { memberId: "1001" }, credentials, rosterCache }), { status: "identified", memberId: "1001", identityKey: "member:1001" });

  // A held mapping says why.
  await credentials.rekeyByRoster([{ rosterId: "roster-c", memberId: "1001" }]);
  assert.deepEqual(await resolveIdentityObservation({ method: "rfid", input: { credential: "BADGE-A" }, credentials, rosterCache }), { status: "unknown", ...identityHeldState("rfid") });
  // Said neutrally: the same person deleted and added again gets a new record too.
  assert.equal(identityHeldState("rfid").detail, "This badge's member is no longer on the roster under the same record. Link the badge again.");
});

test("a linked badge whose member is not on the cached roster is refused, as held when its typed ID is someone else's", async (t) => {
  const credentials = credentialStore(join(await temporary(t, "resolve-missing"), "credentials.json"));
  await credentials.add({ method: "qr", credential: "CODE-A", memberId: "1001", rosterId: "roster-a" });
  await credentials.add({ method: "qr", credential: "CODE-B", memberId: "1002", rosterId: "roster-b" });
  const rosterCache = await rosterCacheWith(t, [{ rosterId: "roster-c", memberId: "1001", firstName: "Test Student", lastName: "C" }]);
  const a = await resolveIdentityObservation({ method: "qr", input: { credential: "CODE-A" }, credentials, rosterCache });
  assert.deepEqual(a, { status: "unknown", ...identityHeldState("qr") }, "never Test Student C, who holds 1001 now");
  const b = await resolveIdentityObservation({ method: "qr", input: { credential: "CODE-B" }, credentials, rosterCache });
  assert.equal(b.status, "unknown"); assert.equal(b.message, "QR code not active"); assert.equal(b.detail, "This QR code isn't linked to an active member. Ask an Admin for help.");
  // A cached roster from a Worker that sends no roster identities: the typed ID decides, as before, and the rosterId goes along.
  const legacyCache = await rosterCacheWith(t, [{ memberId: "1001", firstName: "Test Student", lastName: "A" }]);
  assert.deepEqual(await resolveIdentityObservation({ method: "qr", input: { credential: "CODE-A" }, credentials, rosterCache: legacyCache }), { status: "identified", memberId: "1001", rosterId: "roster-a", identityKey: "qr:" + (await credentials.resolve("qr", "CODE-A")).id });
});

test("a fingerprint scan carries the slot's roster ID; a held slot says why on the screen", async (t) => {
  const mappings = createMappingStore(join(await temporary(t, "slots"), "slots.json"));
  await mappings.replace({ 1: { memberId: "2001", finger: "unspecified", rosterId: "roster-a" }, 2: { memberId: "1003", finger: "unspecified", rosterId: "roster-gone", held: heldForReassignedId }, 3: { memberId: "LEGACY", finger: "unspecified" } });
  assert.deepEqual(await mappings.identityForSlot(1), { memberId: "2001", rosterId: "roster-a" });
  assert.deepEqual(await mappings.identityForSlot(2), { held: true });
  assert.deepEqual(await mappings.identityForSlot(3), { memberId: "LEGACY" });
  assert.equal(await mappings.identityForSlot(4), undefined);
  assert.deepEqual(fingerprintObservation(await mappings.identityForSlot(1), 1, { matchScore: 90 }), { status: "identified", memberId: "2001", rosterId: "roster-a", identityKey: "fingerprint:1", matchScore: 90 });
  assert.deepEqual(fingerprintObservation(await mappings.identityForSlot(2), 2), { status: "unknown", ...identityHeldState("fingerprint") });
  assert.equal(identityHeldState("fingerprint").detail, "This fingerprint's member is no longer on the roster under the same record. Ask an Admin to remove the link, then re-enroll the fingerprint.");
  assert.deepEqual(fingerprintObservation(undefined, 4), { status: "unknown", detail: "This fingerprint is not linked to an active roster member" });

  // Through the scanner: the held slot shows "Link held for review", the linked slot queues a scan with its rosterId.
  const shown = [], queued = [];
  let slot = 2;
  const scanner = createScanner({ scanSensor: async () => ({ status: "match", slot }), mappings, setLed: async () => {}, onReader: () => {}, onCloud: () => {},
    queue: { pending: async () => [], enqueue: async (event) => { queued.push(event); return true; } }, loadPairing: async () => ({ pairingId: "pairing" }),
    flushAttendance: async () => ({ acknowledgements: [] }), onDisplay: async (id, overrides) => { shown.push({ id, ...overrides }); }, delay: async () => {}, flushWaitMs: 1 });
  await scanner.tick();
  assert.deepEqual(shown.at(-1), { id: "unknown", ...identityHeldState("fingerprint") });
  assert.deepEqual(queued, [], "a held slot records nothing");
  slot = 1; await scanner.tick();
  assert.equal(queued.length, 1); assert.equal(queued[0].memberId, "2001"); assert.equal(queued[0].rosterId, "roster-a");
  slot = 3; await scanner.tick();
  assert.equal(queued.length, 2); assert.equal("rosterId" in queued[1], false, "a mapping without one sends none");
});

test("the identity scanner drops a malformed roster ID instead of sending it", async () => {
  const queued = [];
  let observation = { status: "identified", memberId: "1001", rosterId: "bad id!", identityKey: "rfid:x" };
  const scanner = createIdentityScanner({ captureIdentity: async () => observation, queue: { pending: async () => [], enqueue: async (event) => { queued.push(event); return true; } }, loadPairing: async () => ({ pairingId: "pairing" }), flushAttendance: async () => ({ acknowledgements: [] }), onDisplay: async () => {}, onCloud: () => {}, delay: async () => {}, flushWaitMs: 1 });
  await scanner.tick();
  assert.equal(queued.length, 1); assert.equal("rosterId" in queued[0], false);
  observation = { ...observation, rosterId: "roster-a", identityKey: "rfid:y" }; await scanner.tick();
  assert.equal(queued[1].rosterId, "roster-a");
});

test("a scan sends its roster ID with the member ID, never with a Discord code, and a refused one keeps it for review", async (t) => {
  const bodies = [];
  const fetchImpl = async (_url, options) => { bodies.push(JSON.parse(options.body)); return new Response(JSON.stringify({ eventId: bodies.at(-1).eventId, accepted: true }), { status: 202, headers: { "content-type": "application/json" } }); };
  const config = { apiUrl: "https://api.example.test", kioskToken: "token" };
  await sendAttendance(config, { eventId: "e1", memberId: "1001", rosterId: "roster-a", occurredAt: "2026-12-20T12:00:00.000Z" }, { fetchImpl });
  await sendAttendance(config, { eventId: "e2", memberId: "1001", occurredAt: "2026-12-20T12:00:00.000Z" }, { fetchImpl });
  await sendAttendance(config, { eventId: "e3", memberId: "1001", rosterId: "bad id!", occurredAt: "2026-12-20T12:00:00.000Z" }, { fetchImpl });
  await sendAttendance(config, { eventId: "e4", discordCode: "123456", rosterId: "roster-a", occurredAt: "2026-12-20T12:00:00.000Z" }, { fetchImpl });
  assert.equal(bodies[0].rosterId, "roster-a"); assert.equal(bodies[0].memberId, "1001");
  assert.equal("rosterId" in bodies[1], false); assert.equal("rosterId" in bodies[2], false);
  assert.equal("rosterId" in bodies[3], false); assert.equal("memberId" in bodies[3], false);

  // A refused scan keeps its rosterId in the retained record. It is uploaded only to a Worker that keeps it.
  const queue = createFileQueue(join(await temporary(t, "queue"), "queue.json"));
  await queue.enqueue({ eventId: "refused", memberId: "1001", rosterId: "roster-a", occurredAt: "2026-12-20T12:00:00.000Z", pairingId: "pairing" });
  await queue.flush(async () => ({ accepted: false, rejected: true, status: 404, code: "roster_inactive" }));
  const [record] = await queue.rejections();
  assert.equal(record.rosterId, "roster-a"); assert.equal(record.memberId, "1001");
  assert.equal(scanRosterIdFeature, "scanRosterId");
  assert.deepEqual(scanReviewRecordsFor([record], false), [(({ rosterId: _rosterId, ...rest }) => rest)(record)]);
  assert.deepEqual(scanReviewRecordsFor([record], true), [record]);
});

test("the maintenance page's reasons for held links read the same for fingerprints and badges", () => {
  const roster = linkReviewRoster([{ rosterId: "roster-c", memberId: "1001" }]);
  assert.equal(linkReviewReason({ memberId: "1001", rosterId: "roster-a", held: heldForReassignedId }, roster), "id_reassigned");
  assert.equal(linkReviewReason({ memberId: "1002", rosterId: "roster-b" }, roster), "not_on_roster");
  assert.equal(linkReviewReason({ memberId: "1001", rosterId: "roster-c" }, roster), undefined);
  assert.equal(linkReviewReason({ memberId: "1001" }, roster), undefined, "a legacy link is matched by the Worker, as a scan is");
});

test("the maintenance page shows each held link's reason and never the new holder's name", async () => {
  const { maintenanceApp } = await import("../apps/kiosk/src/maintenance-ui.mjs");
  assert.match(maintenanceApp, /Held: this " \+ thing \+ "'s member \(ID " \+ memberId \+ "\) is no longer on the roster under the same record\. Scans are refused\. " \+ action/);
  assert.doesNotMatch(maintenanceApp, /older release|relink/, "a badge from before roster IDs is never held for it");
  assert.match(maintenanceApp, /Held: member ID " \+ memberId \+ " is no longer on the roster\. Scans are refused\./);
  assert.match(maintenanceApp, /cell\.textContent = reason \? memberId : name/);
  assert.match(maintenanceApp, /mappingHolds = results\[1\]\.status === "fulfilled" \? results\[1\]\.value\.holds \|\| \{\} : \{\}/);
  // The script still parses.
  const AsyncFunction = (async () => {}).constructor;
  assert.doesNotThrow(() => new AsyncFunction(maintenanceApp.replace(/^import .*$/gm, "")));
});

test("review records wait for this pairing's first heartbeat reply, and carry roster IDs only while the Worker names the feature, across restarts", async (t) => {
  const path = join(await temporary(t, "review-gate"), "scan-review-features.json");
  const gate = createScanReviewGate(path, { feature: "scanRosterId" });
  assert.equal(await gate.ready("kiosk:pairing"), false, "no upload before a reply");
  assert.equal(await gate.rosterIdAccepted("kiosk:pairing"), false);
  await gate.reply("kiosk:pairing", ["fingerprintLinkReview", "scanRosterId"]);
  assert.equal(await gate.ready("kiosk:pairing"), true); assert.equal(await gate.ready("kiosk:other-pairing"), false);
  assert.equal(await gate.rosterIdAccepted("kiosk:pairing"), true);
  // A restart: the reply and the Worker's answer are known before the first heartbeat, so nothing goes out on a guess.
  const restarted = createScanReviewGate(path, { feature: "scanRosterId" });
  assert.equal(await restarted.ready("kiosk:pairing"), true);
  assert.equal(await restarted.rosterIdAccepted("kiosk:pairing"), true);
  assert.equal(await restarted.ready("kiosk:new-pairing"), false, "kept per pairing: a new pairing waits for its reply");
  assert.equal(await restarted.rosterIdAccepted("kiosk:new-pairing"), false);
  // A Worker rolled back: its reply no longer names the feature, and that is kept too.
  await restarted.reply("kiosk:pairing", ["fingerprintLinkReview"]);
  assert.equal(await restarted.rosterIdAccepted("kiosk:pairing"), false);
  const again = createScanReviewGate(path, { feature: "scanRosterId" });
  assert.equal(await again.ready("kiosk:pairing"), true); assert.equal(await again.rosterIdAccepted("kiosk:pairing"), false);
  // An unreadable file is no reply.
  await writeFile(path, "not json");
  assert.equal(await createScanReviewGate(path, { feature: "scanRosterId" }).ready("kiosk:pairing"), false);
});

test("the service uploads review records only once this pairing's Worker has answered a heartbeat", async () => {
  const { readFile } = await import("node:fs/promises");
  const service = await readFile(new URL("../apps/kiosk/src/service.mjs", import.meta.url), "utf8");
  assert.match(service, /const reviewReady = await scanReviewGate\.ready\(pairingBinding\(config\)\)\.catch\(\(\) => false\);\n\s*if \(reviewReady\) await scanReviewSync\.tick\(config\)/);
  assert.match(service, /scanReviewRecordsFor\(records, await scanReviewGate\.rosterIdAccepted\(pairingBinding\(config\)\)\)/);
  assert.match(service, /await scanReviewGate\.reply\(binding, reply\?\.features\)[^\n]*\n(?:[^\n]*\n)?\s*if \(!reviewReady\) \{/);
  assert.equal(service.match(/scanReviewSync\.tick\(config\)/g).length, 2, "no other upload path");
});
