// N34 end to end with the production kiosk service, a real Worker and D1, and a synthetic reader: enroll a fingerprint,
// change the member's ID on the server, let the kiosk poll, then tap the finger and remove the mapping.
import test from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, writeFile, rm, chmod, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createNetworkPinStore } from "../apps/kiosk/src/network-pin.mjs";
import { pollIntervals } from "../apps/kiosk/src/kiosk-poll.mjs";
import { createKioskPollCloud } from "./fixtures/kiosk-poll-cloud.mjs";

const intervals = Object.fromEntries(Object.entries(pollIntervals).map(([name, ms]) => [name, ms / 4]));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, timeout, description, diagnostics) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await check()) return; await wait(100); }
  assert.fail(`Timed out waiting for ${description}${diagnostics ? ": " + JSON.stringify(await diagnostics()) : ""}`);
}
async function startKiosk(root, device, apiUrl) {
  const directory = join(root, device); await mkdir(directory, { recursive: true, mode: 0o700 }); await chmod(directory, 0o700);
  const env = { ...process.env, NODE_ENV: "development", LANCERLOGIN_KIOSK_PORT: "0", LANCERLOGIN_KIOSK_HOST: "127.0.0.1", LANCERLOGIN_SENSOR_PATH: "synthetic", SYNTHETIC_POLL_INTERVALS: JSON.stringify(intervals) };
  for (const [key, name] of Object.entries({ CONFIG: "pairing.json", NETWORK_PIN: "network-pin.json", QUEUE: "attendance-queue.json", MAPPINGS: "slot-mappings.json", BRANDING: "branding.json", AUTHENTICATION: "authentication.json", CREDENTIAL_MAPPINGS: "credential-mappings.json", ROSTER_CACHE: "roster-cache.json", FINGERPRINT_SYNC: "fingerprint-sync", FINGERPRINT_VAULT: "fingerprint-vault", FINGERPRINT_RESET: "fingerprint-reset", FINGERPRINT_REVIEW: "fingerprint-review" })) env[`LANCERLOGIN_${key}`] = join(directory, name);
  await writeFile(env.LANCERLOGIN_CONFIG, JSON.stringify({ apiUrl, kioskId: device, pairingId: device, kioskToken: device, kioskName: `Synthetic ${device}` }), { mode: 0o600 });
  await createNetworkPinStore(env.LANCERLOGIN_NETWORK_PIN).set("123456");
  const child = fork(new URL("./fixtures/kiosk-poll-runtime-child.mjs", import.meta.url), [], { env, execArgv: ["--experimental-test-module-mocks"], stdio: ["ignore", "pipe", "pipe", "ipc"] });
  let diagnostics = "", output = ""; child.stderr.on("data", chunk => { diagnostics += chunk; }); child.stdout.on("data", chunk => { output += chunk; });
  const port = await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error(`Synthetic child startup timed out: ${diagnostics}`)), 5000); child.on("message", message => { if (message.ready) { clearTimeout(timer); resolve(message.port); } }); child.once("exit", () => { clearTimeout(timer); reject(new Error(`Synthetic child failed: ${diagnostics}`)); }); });
  let sequence = 0;
  const kiosk = { directory, vaultRoot: join(env.LANCERLOGIN_FINGERPRINT_VAULT, `${device}-${device}`), output: () => output,
    request: (path, body, method = body === undefined ? "GET" : "POST") => fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(8000) }),
    health: async () => (await kiosk.request("/health")).json(),
    reader: (input = {}) => { const id = ++sequence; return new Promise(resolve => { const listener = message => { if (message.id === id) { child.off("message", listener); resolve(message); } }; child.on("message", listener); child.send({ ...input, id }); }); },
    mappings: () => readFile(env.LANCERLOGIN_MAPPINGS, "utf8").then(JSON.parse).catch(error => { if (error.code === "ENOENT") return {}; throw error; }),
    async journals() { const found = []; for (const name of await readdir(kiosk.vaultRoot).catch(() => [])) found.push(...JSON.parse(await readFile(join(kiosk.vaultRoot, name, "received.json"), "utf8")).records); return found; },
    async stop() { if (child.exitCode === null && child.signalCode === null) { const stopped = once(child, "exit"); child.kill(); await stopped; } },
  };
  try {
    if (!(await kiosk.health()).clock.verified) {
      assert.equal((await kiosk.request("/network/unlock", { pin: "123456" })).status, 200);
      const confirmed = await kiosk.request("/maintenance/clock", { currentTime: new Date().toISOString() });
      assert.ok(confirmed.ok || (await kiosk.health()).clock.verified);
      await kiosk.request("/network/session", undefined, "DELETE");
    }
    return kiosk;
  } catch (error) { await kiosk.stop(); throw error; }
}

test("a fingerprint kiosk follows a member ID changed on the server: mapping, journal, health, scan and Remove mapping", { timeout: 120000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "kiosk-member-id-change-")), cloud = await createKioskPollCloud(); let kiosk, second;
  t.after(async () => { await kiosk?.stop(); await second?.stop(); await cloud.close(); await rm(root, { recursive: true, force: true }); });
  const enabled = await cloud.admin("/admin/kiosks/fingerprint-vault", { enabled: true, confirmation: "ENABLE CLOUD FINGERPRINT STORAGE" }, "PATCH"); assert.equal(enabled.status, 200, await enabled.text());
  kiosk = await startKiosk(root, "one", cloud.apiUrl);
  const vault = async () => (await kiosk.health()).fingerprintSync.vault;
  assert.equal((await kiosk.request("/network/unlock", { pin: "123456" })).status, 200);
  assert.equal((await kiosk.request("/operator-presence", { action: "enter", pageId: "synthetic-maintenance", mode: "maintenance" })).status, 200);
  await until(async () => (await kiosk.health()).fingerprintSync.reset.state === "ready", 10000, "initial reset authority");

  // Enrolled under the old typed ID and saved to cloud storage, so the mapping carries rosterId, enrollment and a receipt.
  assert.equal((await kiosk.request("/enroll", { memberId: "synthetic-member", slot: 0 })).status, 201);
  await kiosk.reader({ present: false });
  await until(async () => Boolean((await kiosk.mappings())[0]?.cloud) && (await vault()).state === "ready", 30000, "upload of the enrollment", vault);
  const before = (await kiosk.mappings())[0];
  assert.equal(before.memberId, "synthetic-member"); assert.equal(before.rosterId, "member");
  assert.ok((await kiosk.journals()).length >= 1); assert.ok((await kiosk.journals()).every(record => record.memberId === "synthetic-member"));
  const stored = () => cloud.db.prepare("SELECT fingerprint_id AS fingerprintId, member_id AS rosterId, ciphertext FROM kiosk_fingerprint_vault_templates").all().then(result => result.results);
  const uploaded = await stored();
  assert.deepEqual(uploaded.map(({ fingerprintId, rosterId }) => [fingerprintId, rosterId]), [[before.cloud.fingerprintId, "member"]]);

  // The Admin changes the member's ID in the dashboard.
  const changed = await cloud.admin("/admin/members/member", { memberId: "renamed-member" }, "PATCH"); assert.equal(changed.status, 200, await changed.text());
  // The mapping takes the new ID first and forgets the old one in a second write, once the journals have followed.
  await until(async () => { const mapping = (await kiosk.mappings())[0]; return mapping?.memberId === "renamed-member" && mapping.formerMemberIds === undefined; }, 20000, "the mapping to follow the new member ID and forget the old one", async () => ({ mappings: await kiosk.mappings(), vault: await vault() }));
  assert.deepEqual((await kiosk.mappings())[0], { ...before, memberId: "renamed-member" }, "rosterId, enrollment, finger and the upload receipt are kept");
  assert.ok((await kiosk.journals()).every(record => record.memberId === "renamed-member"), "the journal followed before the mapping was written");
  assert.match(kiosk.output(), /Fingerprint slot 0 now follows the changed member ID of roster member member/);
  assert.doesNotMatch(kiosk.output(), /synthetic-member|renamed-member/, "the log line names the slot and roster identity only");

  // Cloud storage sees a current mapping: ready, not "mapping_review", and it stays that way over further polls.
  const pollsBefore = cloud.records.filter(record => record.path === "/kiosk/poll" && record.fingerprints && record.status === 200).length;
  await until(() => cloud.records.filter(record => record.path === "/kiosk/poll" && record.fingerprints && record.status === 200).length >= pollsBefore + 2, 20000, "two more fingerprint polls");
  const health = await vault();
  assert.equal(health.state, "ready", JSON.stringify(health)); assert.notEqual(health.reasonCode, "mapping_review");
  assert.deepEqual((await kiosk.reader()).occupied, [0], "the reader was not written to");
  assert.equal((await kiosk.reader()).imports, 0);
  assert.equal((await kiosk.mappings())[0].formerMemberIds, undefined, "the mapping forgot the old ID once the journal had followed");

  // The cloud copy survives the change (migration 0120): the same template is still stored for the same member, and a
  // kiosk that never had it reads the catalog, finds it under the new member ID and imports it.
  assert.deepEqual(await stored(), uploaded, "the server kept the member's stored fingerprint, unchanged");
  second = await startKiosk(root, "two", cloud.apiUrl);
  assert.equal((await second.request("/network/unlock", { pin: "123456" })).status, 200);
  assert.equal((await second.request("/operator-presence", { action: "enter", pageId: "synthetic-maintenance", mode: "maintenance" })).status, 200);
  await until(async () => Object.keys(await second.mappings()).length === 1, 30000, "the second kiosk to import the stored fingerprint", async () => ({ mappings: await second.mappings(), sync: (await second.health()).fingerprintSync }));
  assert.deepEqual(Object.values(await second.mappings()).map(({ memberId, rosterId }) => [memberId, rosterId]), [["renamed-member", "member"]], "listed and imported under the new member ID");
  assert.equal((await second.reader()).imports, 1);
  assert.ok((await second.journals()).every(record => record.memberId === "renamed-member"));

  // A tap is recorded for the same member.
  await kiosk.request("/operator-presence", { action: "leave", pageId: "synthetic-maintenance", generation: 1, mode: "maintenance" });
  assert.equal((await kiosk.request("/operator-presence", { action: "enter", pageId: "synthetic-attendance", mode: "attendance" })).status, 200);
  await kiosk.reader({ present: false }); await wait(500); await kiosk.reader({ present: true, slot: 0 });
  await until(async () => (await cloud.db.prepare("SELECT count(*) AS n FROM attendance_events WHERE source='kiosk'").first()).n === 1, 15000, "the scan to be recorded", async () => ({ health: await kiosk.health() }));
  await kiosk.reader({ present: false });
  assert.equal((await cloud.db.prepare("SELECT member_id AS memberId FROM attendance_events WHERE source='kiosk'").first()).memberId, "member");
  assert.equal((await kiosk.health()).pendingEvents, 0);

  // Remove mapping still works: it checks the journal against the mapping's member ID.
  const removed = await kiosk.request("/mappings/0", undefined, "DELETE"); assert.equal(removed.status, 200, await removed.clone().text());
  assert.deepEqual(await kiosk.mappings(), {});
  assert.ok((await kiosk.journals()).every(record => record.phase === "superseded" && record.memberId === "renamed-member"));
});

// Ledger N34 (a): a fingerprint scan queued offline, then the member's ID changes and the old ID goes to another member
// before the kiosk hears of it. The scan names its roster member, so it counts for them, never for the new holder.
test("a fingerprint scan queued before an ID change counts for its member, not the member given the old ID", { timeout: 120000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "kiosk-scan-roster-id-")), cloud = await createKioskPollCloud(); let kiosk;
  t.after(async () => { await kiosk?.stop(); await cloud.close(); await rm(root, { recursive: true, force: true }); });
  kiosk = await startKiosk(root, "one", cloud.apiUrl);
  assert.equal((await kiosk.request("/network/unlock", { pin: "123456" })).status, 200);
  assert.equal((await kiosk.request("/operator-presence", { action: "enter", pageId: "synthetic-maintenance", mode: "maintenance" })).status, 200);
  await until(async () => (await kiosk.health()).fingerprintSync.reset.state === "ready", 10000, "initial reset authority");
  assert.equal((await kiosk.request("/enroll", { memberId: "synthetic-member", slot: 0 })).status, 201);
  await kiosk.reader({ present: false });
  assert.equal((await kiosk.mappings())[0].rosterId, "member");
  await kiosk.request("/operator-presence", { action: "leave", pageId: "synthetic-maintenance", generation: 1, mode: "maintenance" });
  assert.equal((await kiosk.request("/operator-presence", { action: "enter", pageId: "synthetic-attendance", mode: "attendance" })).status, 200);

  // Offline: the scan waits in the queue under the old typed ID.
  cloud.offline.add("one");
  await wait(500); await kiosk.reader({ present: true, slot: 0 });
  await until(async () => (await kiosk.health()).pendingEvents === 1, 15000, "the scan to be queued", () => kiosk.health());
  await kiosk.reader({ present: false });

  // Meanwhile the Admin changes the member's ID and gives the old one to a new member.
  assert.equal((await cloud.admin("/admin/members/member", { memberId: "renamed-member" }, "PATCH")).status, 200);
  const added = await cloud.admin("/admin/members", { members: [{ memberId: "synthetic-member", firstName: "Test Student", lastName: "New" }], formerIds: "take" });
  assert.equal(added.status, 201, await added.clone().text());
  const newcomer = (await cloud.db.prepare("SELECT id FROM members WHERE external_id = 'synthetic-member'").first()).id;
  assert.notEqual(newcomer, "member");

  cloud.offline.delete("one");
  await until(async () => (await cloud.db.prepare("SELECT count(*) AS n FROM attendance_events WHERE source='kiosk'").first()).n === 1, 30000, "the queued scan to be recorded", () => kiosk.health());
  assert.equal((await cloud.db.prepare("SELECT member_id AS memberId FROM attendance_events WHERE source='kiosk'").first()).memberId, "member", "the enrolled member, not the new holder of the old ID");
  await until(async () => (await kiosk.health()).pendingEvents === 0, 10000, "the queue to empty");
  // The poll then re-keys the mapping to the member's new ID.
  await until(async () => (await kiosk.mappings())[0]?.memberId === "renamed-member", 20000, "the mapping to follow the new member ID");
});

// Ledger N34 (b), (f): an RFID badge follows its member's new ID, is held once the member left and their ID went to someone
// else, and the maintenance page and the screen say why.
test("an RFID badge follows an ID change, is held when the ID is reassigned, and says why", { timeout: 120000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "kiosk-credential-roster-id-")), cloud = await createKioskPollCloud(); let kiosk;
  t.after(async () => { await kiosk?.stop(); await cloud.close(); await rm(root, { recursive: true, force: true }); });
  assert.equal((await cloud.admin("/admin/kiosks/one/authentication-method", { authenticationMethod: "rfid" }, "PATCH")).status, 200);
  kiosk = await startKiosk(root, "one", cloud.apiUrl);
  await until(async () => (await kiosk.health()).authenticationMethod === "rfid", 20000, "the kiosk to use RFID", () => kiosk.health());
  assert.equal((await kiosk.request("/network/unlock", { pin: "123456" })).status, 200);
  assert.equal((await kiosk.request("/maintenance/members")).status, 200);
  const linked = await kiosk.request("/credential-mappings", { credential: "SYNTHETIC-BADGE", memberId: "synthetic-member", label: "Test badge" });
  assert.equal(linked.status, 201, await linked.clone().text());
  assert.equal((await linked.json()).mapping.rosterId, "member");
  const listed = async () => (await (await kiosk.request("/credential-mappings")).json()).mappings;
  const scan = async () => {
    assert.equal((await kiosk.request("/operator-presence", { action: "enter", pageId: "synthetic-attendance", mode: "attendance" })).status, 200);
    const response = await kiosk.request("/identity", { method: "rfid", credential: "SYNTHETIC-BADGE" });
    assert.equal(response.status, 202, await response.clone().text());
  };

  // The ID changes: the badge follows, and its scan is recorded for the member.
  assert.equal((await cloud.admin("/admin/members/member", { memberId: "renamed-member" }, "PATCH")).status, 200);
  await until(async () => (await listed())[0]?.memberId === "renamed-member", 20000, "the badge to follow the new member ID", listed);
  assert.match(kiosk.output(), /Credential mapping [^ ]+ now follows the changed member ID of roster member member/);
  await scan();
  await until(async () => (await cloud.db.prepare("SELECT count(*) AS n FROM attendance_events WHERE source='kiosk'").first()).n === 1, 15000, "the badge scan to be recorded", () => kiosk.health());
  assert.equal((await cloud.db.prepare("SELECT member_id AS memberId FROM attendance_events WHERE source='kiosk'").first()).memberId, "member");

  // The member leaves; their ID is not anyone else's yet: the maintenance page says they are no longer on the roster.
  assert.equal((await cloud.admin("/admin/members/member", { active: false }, "PATCH")).status, 200);
  await until(async () => (await listed())[0]?.reason === "not_on_roster", 20000, "the not-on-roster reason", listed);
  assert.equal((await listed())[0].held, undefined);
  // The ID is given to a new member: the badge is held and never signs them in.
  assert.equal((await cloud.admin("/admin/members/member", { memberId: "archived-member" }, "PATCH")).status, 200);
  const added = await cloud.admin("/admin/members", { members: [{ memberId: "renamed-member", firstName: "Test Student", lastName: "New" }], formerIds: "take" });
  assert.equal(added.status, 201, await added.clone().text());
  await until(async () => (await listed())[0]?.reason === "id_reassigned", 20000, "the badge to be held", listed);
  assert.equal((await listed())[0].held, "member_id_reassigned");
  assert.equal((await listed())[0].memberId, "renamed-member", "a held badge keeps its member's last ID");
  // Its scan is refused with a clear message, and nothing is recorded.
  await kiosk.request("/maintenance/members");
  await scan();
  await until(async () => (await (await kiosk.request("/display-state")).json()).display.message === "Link held for review", 10000, "the held message on the screen", async () => (await (await kiosk.request("/display-state")).json()).display);
  assert.match((await (await kiosk.request("/display-state")).json()).display.detail, /no longer on the roster under the same record\. Link the badge again\./);
  await wait(1000);
  assert.equal((await cloud.db.prepare("SELECT count(*) AS n FROM attendance_events WHERE source='kiosk'").first()).n, 1, "no scan for the new holder");
});
