// quick-check: covers apps/api/migrations/**
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createHash, pbkdf2Sync, randomUUID } from "node:crypto";
import worker, { type Env } from "../apps/api/src/index.ts";
import { createSessionCodec } from "../apps/api/src/runtime-security.ts";
import { omitContestResubmissionFields } from "./fixtures/backup-versions.ts";
import { restoredSessionCookie } from "./fixtures/backup-database.ts";
import { verifyMemberPin } from "../apps/dashboard/src/web-kiosk/member-pin.ts";
import { verifyCachedPin } from "../apps/kiosk/src/member-pins.mjs";

const secret = "A".repeat(43);
const hash = (value: string) => createHash("sha256").update(value).digest("base64url");

test("dashboard enrollment is kiosk-bound, confirms a current member and accepts only ordered progress", async context => {
  const { database, call, pair } = await fixture(context);
  const device = await pair("Synthetic enrollment"), other = await pair("Synthetic other");
  database.sqlite.prepare("UPDATE kiosks SET last_seen_at=?,reader_online=1,authentication_method='fingerprint' WHERE id=?").run(new Date().toISOString(), device.kioskId);
  const path = `/admin/kiosks/${device.kioskId}/enrollment`;
  const started = await call(path, {}); assert.equal(started.status, 201, await started.clone().text());
  const { session } = await started.json() as { session: { id: string; state: string; expiresAt: string } };
  assert.equal(session.state, "waiting_member");
  assert.ok(Date.parse(session.expiresAt) - Date.now() <= 300_000);
  assert.equal((await call(path, {})).status, 409);
  const poll = await call("/kiosk/poll?v=1&enrollment=1", undefined, device.kioskToken);
  assert.equal((await poll.json() as { enrollment: { id: string } }).enrollment.id, session.id);
  assert.equal((await (await call("/kiosk/enrollment", undefined, other.kioskToken)).json() as { enrollment: unknown }).enrollment, null);
  const progress = `/kiosk/enrollment/${session.id}/progress`;
  assert.equal((await call(progress, { status: "enroll_wait_first" }, device.kioskToken)).status, 409);
  assert.equal((await call(`${path}/${session.id}`, { memberId: "member" }, undefined, "PATCH")).status, 200);
  assert.equal((await call(`${path}/${session.id}`, { memberId: "member" }, undefined, "PATCH")).status, 409);
  assert.equal((await call(progress, { status: "enroll_success" }, device.kioskToken)).status, 409);
  assert.equal((await call(progress, { status: "awaiting_confirmation" }, other.kioskToken)).status, 409);
  for (const status of ["awaiting_confirmation", "enroll_wait_first", "enroll_remove", "enroll_wait_second", "enroll_success"]) {
    const result = await call(progress, { status }, device.kioskToken); assert.equal(result.status, 200, await result.clone().text());
  }
  assert.equal((await call(progress, { status: "enroll_wait_first" }, device.kioskToken)).status, 409);
  assert.equal((await call(path, {})).status, 201);
});

test("enrollment authority expires and follows member, creator, pairing and kiosk revocation", async context => {
  const { database, call, pair } = await fixture(context);
  const device = await pair("Synthetic enrollment revocation");
  database.sqlite.prepare("UPDATE kiosks SET last_seen_at=?,reader_online=1,authentication_method='fingerprint' WHERE id=?").run(new Date().toISOString(), device.kioskId);
  const path = `/admin/kiosks/${device.kioskId}/enrollment`;
  const { session } = await (await call(path, {})).json() as { session: { id: string } };
  await call(`${path}/${session.id}`, { memberId: "member" }, undefined, "PATCH");
  for (const [revoke, restore] of [
    ["UPDATE members SET active=0 WHERE id='member'", "UPDATE members SET active=1 WHERE id='member'"],
    ["UPDATE users SET role='operator' WHERE id='admin'", "UPDATE users SET role='admin' WHERE id='admin'"],
    ["UPDATE kiosks SET configured_authentication_method='member_id'", "UPDATE kiosks SET configured_authentication_method='fingerprint'"],
  ]) {
    database.sqlite.exec(revoke);
    assert.equal((await (await call("/kiosk/enrollment", undefined, device.kioskToken)).json() as { enrollment: unknown }).enrollment, null);
    assert.equal((await call(`/kiosk/enrollment/${session.id}/progress`, { status: "enroll_wait_first" }, device.kioskToken)).status, 409);
    database.sqlite.exec(restore);
  }
  database.sqlite.prepare("UPDATE kiosk_enrollment_sessions SET expires_at=?").run(new Date(Date.now() - 1000).toISOString());
  assert.equal((await (await call("/kiosk/enrollment", undefined, device.kioskToken)).json() as { enrollment: unknown }).enrollment, null);
  assert.equal((await (await call(path)).json() as { session: { progress: string } }).session.progress, "expired");
  database.sqlite.exec("UPDATE kiosks SET active=0");
  assert.equal((await call("/kiosk/enrollment", undefined, device.kioskToken)).status, 401);
});

test("a revoked member grant does not block a fresh enrollment session", async context => {
  const { database, call, pair } = await fixture(context);
  const device = await pair("Synthetic enrollment recovery"), path = `/admin/kiosks/${device.kioskId}/enrollment`;
  database.sqlite.prepare("UPDATE kiosks SET last_seen_at=?,reader_online=1,authentication_method='fingerprint' WHERE id=?").run(new Date().toISOString(), device.kioskId);
  const { session } = await (await call(path, {})).json() as { session: { id: string } };
  await call(`${path}/${session.id}`, { memberId: "member" }, undefined, "PATCH");
  database.sqlite.exec("UPDATE members SET active=0 WHERE id='member'");
  const replacement = await call(path, {}); assert.equal(replacement.status, 201);
  assert.notEqual((await replacement.json() as { session: { id: string } }).session.id, session.id);
  assert.equal((await call(`/kiosk/enrollment/${session.id}/progress`, { status: "enroll_wait_first" }, device.kioskToken)).status, 409);
});

test("cancelled remote enrollment cannot resume and offline kiosks cannot start it", async context => {
  const { database, call, pair } = await fixture(context);
  const device = await pair("Synthetic enrollment cancel"), path = `/admin/kiosks/${device.kioskId}/enrollment`;
  assert.equal((await call(path, {})).status, 409);
  database.sqlite.prepare("UPDATE kiosks SET last_seen_at=?,reader_online=1,authentication_method='fingerprint' WHERE id=?").run(new Date().toISOString(), device.kioskId);
  const { session } = await (await call(path, {})).json() as { session: { id: string } };
  assert.equal((await call(`${path}/${session.id}`, undefined, undefined, "DELETE")).status, 403);
  assert.equal((await call(`${path}/${session.id}`, {}, undefined, "DELETE")).status, 200);
  assert.equal((await call(`${path}/${session.id}`, { memberId: "member" }, undefined, "PATCH")).status, 409);
  assert.equal((await call(`/kiosk/enrollment/${session.id}/progress`, { status: "enroll_wait_first" }, device.kioskToken)).status, 409);
});

type Statement = { sql: string; execute(): unknown };
const pairingRead = (sql: string) => sql.includes("SELECT id, kiosk_name AS kioskName FROM pairing_codes WHERE") && sql.includes("purpose = 'hardware'");

// Real SQLite with D1's atomic batch semantics. The optional read barrier makes
// both requests observe an unredeemed code before either transaction starts.
// The pairing route reads through the module-scoped database, which sends every
// read as a guarded batch, so the barrier applies to batches as well as first().
class Database {
  sqlite = new DatabaseSync(":memory:");
  pairingRace?: { reads: number; ready: Promise<void>; release(): void };
  constructor(legacySchema = false) {
    for (const name of readdirSync("apps/api/migrations").filter(name => name.endsWith(".sql") && (!legacySchema || (Number.parseInt(name, 10) <= 53 || name.startsWith("0073_") || name.startsWith("0081_") || name.startsWith("0090_") || name.startsWith("0091_") || name.startsWith("0100_") || name.startsWith("0119_")))).sort()) {
      this.sqlite.exec(readFileSync(join("apps/api/migrations", name), "utf8"));
    }
    this.sqlite.exec(`
      INSERT INTO installations(id,created_at,auth_mode) VALUES ('primary','2026-01-01','local');
      INSERT INTO users(id,installation_id,local_username,role,created_at) VALUES ('admin','primary','admin','admin','2026-01-01');
      INSERT INTO organization_settings(installation_id,time_zone) VALUES ('primary','UTC');
      INSERT INTO platform_module_administration(installation_id,revision,selection_completed) VALUES ('primary',0,1);
      INSERT INTO platform_module_administration_epochs(installation_id,revision) VALUES ('primary',0);
      INSERT INTO platform_module_epochs(installation_id,module_id,generation) VALUES ('primary','attendance',1);
      INSERT INTO platform_modules(installation_id,module_id,contract_version,generation,phase,setup_version,setup_complete) VALUES ('primary','attendance',1,1,'enabled',2,1);
      INSERT INTO members(id,installation_id,external_id,first_name,last_name,created_at) VALUES ('member','primary','SYN-001','Synthetic','Member','2026-01-01');
      INSERT INTO meetings(id,installation_id,title,starts_at,ends_at,created_by,created_at) VALUES ('meeting','primary','Synthetic meeting','2026-09-30T11:00:00Z','2026-09-30T13:00:00Z','admin','2026-01-01');
    `);
  }
  prepare(sql: string) {
    let params: unknown[] = []; const database = this;
    const statement = {
      sql,
      bind(...values: unknown[]) { params = values; return this; },
      async first<T>() {
        const row = database.sqlite.prepare(sql).get(...params as []) ?? null;
        if (pairingRead(sql)) await database.awaitPairingRace();
        return row as T | null;
      },
      async all<T>() { return { results: database.sqlite.prepare(sql).all(...params as []) as T[] }; },
      async run() { return this.execute(); },
      execute() {
        const query = database.sqlite.prepare(sql);
        const before = Number(database.sqlite.prepare("SELECT total_changes() AS n").get()?.n);
        const results = query.columns().length ? query.all(...params as []) : (query.run(...params as []), []);
        const after = Number(database.sqlite.prepare("SELECT total_changes() AS n").get()?.n);
        return { success: true, results, meta: { changes: after - before } };
      },
    };
    return statement;
  }
  async batch(statements: Statement[]) {
    this.sqlite.exec("BEGIN");
    let result: unknown[];
    try { result = statements.map(statement => statement.execute()); this.sqlite.exec("COMMIT"); }
    catch (error) { this.sqlite.exec("ROLLBACK"); throw error; }
    if (statements.some(statement => pairingRead(statement.sql))) await this.awaitPairingRace();
    return result;
  }
  // Called after a pairing read has run: the first read waits until the second has also run.
  async awaitPairingRace() {
    const race = this.pairingRace;
    if (!race) return;
    if (++race.reads === 2) race.release();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([race.ready, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Pairing race did not reach both reads")), 2_000); })]); }
    finally { clearTimeout(timer); }
  }
  racePairingReads() {
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    this.pairingRace = { reads: 0, ready, release };
  }
}

async function fixture(context: TestContext, legacySchema = false) {
  context.mock.timers.enable({ apis: ["Date"], now: new Date("2026-09-30T12:00:00Z") });
  context.mock.method(globalThis, "fetch", () => { throw new Error("No live provider access is permitted in this fixture"); });
  const database = new Database(legacySchema); context.after(() => database.sqlite.close());
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: secret, DB: database } as unknown as Env;
  let cookie = `lancerlogin_session=${await createSessionCodec(secret).issue({ userId: "admin", role: "admin" })}`;
  const call = async (path: string, body?: unknown, token?: string, method?: string) => {
    const result = await worker.fetch(new Request(`https://api.example.test${path}`, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: { ...(body === undefined ? {} : { "content-type": "application/json", origin: env.ALLOWED_ORIGIN }), ...(token ? { authorization: `Bearer ${token}` } : { cookie }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env);
    // An installation restore ends every earlier session and gives the restoring Admin a new cookie, as a browser keeps it.
    if (path === "/admin/data/restore") cookie = restoredSessionCookie(result) ?? cookie;
    return result;
  };
  const code = async (name: string) => {
    const result = await call("/admin/pairing-codes", { kioskName: name }); assert.equal(result.status, 201);
    return (await result.json() as { code: string }).code;
  };
  const pair = async (name: string) => {
    const result = await call("/kiosk/pair", { code: await code(name), kioskName: name }); assert.equal(result.status, 201);
    return await result.json() as { kioskId: string; kioskToken: string; pairingId: string };
  };
  return { database, call, code, pair };
}

test("retired peer endpoints fail closed while old clients receive disabled metadata", async context => {
  const { database, call, pair } = await fixture(context);
  const device = await pair("Synthetic entrance");
  assert.equal((await call("/admin/kiosks/fingerprint-sync")).status, 410);
  assert.equal((await call("/admin/kiosks/fingerprint-sync", { enabled: true }, undefined, "PATCH")).status, 410);
  assert.deepEqual(await (await call("/kiosk/fingerprint-sync", undefined, device.kioskToken)).json(), { enabled: false, syncId: null });
  for (const path of ["identity", "peers", "deliveries", "deliveries/obsolete/result"]) {
    for (const method of ["GET", "POST", "PUT", "DELETE"]) assert.equal((await call(`/kiosk/fingerprint-sync/${path}`, undefined, device.kioskToken, method)).status, 410);
  }
  const poll = await (await call("/kiosk/poll?v=1&fingerprints=1", undefined, device.kioskToken)).json() as { fingerprints: { peer: unknown } };
  assert.deepEqual(poll.fingerprints.peer, { status: "ok", enabled: false, syncId: null, deliveries: [] });
  assert.equal((await call("/kiosk/fingerprint-sync", undefined, "invalid-token")).status, 401);
});

test("real SQLite concurrent redemption consumes one code even at an identical timestamp", async (context) => {
  const { database, call, code } = await fixture(context);
  const key = await code("First entrance"); database.racePairingReads();
  const results = await Promise.all([call("/kiosk/pair", { code: key, kioskName: "First entrance" }), call("/kiosk/pair", { code: key, kioskName: "Second entrance" })]);
  // Both requests read the unredeemed code before either redeemed it.
  assert.equal(database.pairingRace?.reads, 2);
  assert.deepEqual(results.map(result => result.status).sort(), [201, 409]);
  assert.equal(database.sqlite.prepare("SELECT COUNT(*) AS n FROM kiosks WHERE active = 1").get()?.n, 1);
  assert.equal(database.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'kiosk.paired'").get()?.n, 1);
  database.pairingRace = undefined;
  assert.equal((await call("/kiosk/pair", { code: key, kioskName: "Third entrance" })).status, 401);
});

test("real SQLite web kiosks pair by code alone and replace only a kiosk that stopped checking in", async (context) => {
  const { database, call } = await fixture(context);
  const webCode = async (input: Record<string, unknown>) => call("/admin/pairing-codes", { kind: "web", ...input });
  const created = await webCode({ kioskName: "Test Web Kiosk A" }); assert.equal(created.status, 201);
  const { code, displayCode } = await created.json() as { code: string; displayCode: string };
  assert.equal(database.sqlite.prepare("SELECT kiosk_kind AS kind, kiosk_name AS name FROM pairing_codes WHERE code_hash = ?").get(hash(code))?.name, "Test Web Kiosk A");
  assert.equal((await call("/kiosk/pair", { code, kioskName: "Test Pi Kiosk B" })).status, 401);
  const paired = await call("/kiosk/pair", { code: displayCode.toLowerCase() }); assert.equal(paired.status, 201, await paired.clone().text());
  const web = await paired.json() as { kioskId: string; kioskToken: string; name: string; kind: string };
  assert.equal(web.name, "Test Web Kiosk A"); assert.equal(web.kind, "web");
  assert.deepEqual({ ...database.sqlite.prepare("SELECT kind, member_lookup, configured_authentication_method, authentication_method FROM kiosks WHERE id = ?").get(web.kioskId) }, { kind: "web", member_lookup: "entry", configured_authentication_method: "member_id", authentication_method: "member_id" });
  assert.equal((await call("/kiosk/pair", { code })).status, 401);
  const piCode = (await (await call("/admin/pairing-codes", { kioskName: "Test Pi Kiosk B" })).json() as { code: string; kind: string }).code;
  assert.equal((await call("/kiosk/pair", { code: piCode })).status, 401);
  assert.equal((await call(`/admin/kiosks/${web.kioskId}/commands`, { command: "reboot" })).status, 409);

  const heartbeat = await call("/kiosk/heartbeat", { readerOnline: true, authenticationMethod: "member_id", releaseVersion: "2.0.0-beta.20", pendingEvents: 0 }, web.kioskToken); assert.equal(heartbeat.status, 200);
  const live = await webCode({ kioskName: "test web kiosk a" }); assert.equal(live.status, 409);
  assert.deepEqual(await live.json(), { error: "An active kiosk already uses that name. Choose a distinct device name.", code: "kiosk_name_in_use" });
  assert.equal((await webCode({ kioskName: "Test Web Kiosk A", replaceKioskId: web.kioskId })).status, 409);
  assert.equal(database.sqlite.prepare("SELECT active FROM kiosks WHERE id = ?").get(web.kioskId)?.active, 1);

  context.mock.timers.tick(11 * 60_000);
  const offered = await webCode({ kioskName: "Test Web Kiosk A" }); assert.equal(offered.status, 409);
  assert.equal((await offered.json() as { replaceableKioskId?: string }).replaceableKioskId, web.kioskId);
  const replacement = await webCode({ kioskName: "Test Web Kiosk A", replaceKioskId: web.kioskId }); assert.equal(replacement.status, 201, await replacement.clone().text());
  assert.equal(database.sqlite.prepare("SELECT active FROM kiosks WHERE id = ?").get(web.kioskId)?.active, 0);
  assert.equal(database.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'kiosk.replaced' AND target_id = ?").get(web.kioskId)?.n, 1);
  assert.equal((await call("/kiosk/config", undefined, web.kioskToken)).status, 401);
  const next = await call("/kiosk/pair", { code: (await replacement.json() as { code: string }).code }); assert.equal(next.status, 201);
  assert.notEqual((await next.json() as { kioskId: string }).kioskId, web.kioskId);
  // A new web code cancels only earlier unused web codes, never a Pi code.
  const piLater = (await (await call("/admin/pairing-codes", { kioskName: "Test Pi Kiosk C" })).json() as { code: string }).code;
  const earlierWeb = (await (await webCode({ kioskName: "Test Web Kiosk D" })).json() as { code: string }).code;
  assert.equal((await webCode({ kioskName: "Test Web Kiosk E" })).status, 201);
  assert.equal((await call("/kiosk/pair", { code: earlierWeb })).status, 401);
  assert.equal((await call("/kiosk/pair", { code: piLater, kioskName: "Test Pi Kiosk C" })).status, 201);
});

test("real SQLite duplicate names fail without consuming the losing pairing code", async (context) => {
  const { database, call, pair } = await fixture(context);
  await pair("Front entrance");
  assert.equal((await call("/admin/pairing-codes", { kioskName: "FRONT ENTRANCE" })).status, 409);
  const key = randomUUID(); const id = randomUUID();
  database.sqlite.prepare("INSERT INTO pairing_codes(id,installation_id,code_hash,expires_at,created_by,created_at,purpose) VALUES (?,'primary',?,'2026-09-30T12:10:00Z','admin','2026-09-30T12:00:00Z','hardware')").run(id, hash(key.toUpperCase()));
  assert.equal((await call("/kiosk/pair", { code: key, kioskName: "front entrance" })).status, 409);
  assert.equal(database.sqlite.prepare("SELECT redeemed_at FROM pairing_codes WHERE id = ?").get(id)?.redeemed_at, null);
  assert.equal((await call("/kiosk/pair", { code: key, kioskName: "Side entrance" })).status, 201);
});

test("the kiosk list runs from the oldest pairing to the newest", async (context) => {
  const { database, call, pair } = await fixture(context);
  const newest = await pair("A paired last"); const oldest = await pair("B paired first");
  const pairedAt = database.sqlite.prepare("UPDATE kiosks SET created_at=? WHERE id=?");
  pairedAt.run("2026-02-01T00:00:00.000Z", newest.kioskId); pairedAt.run("2026-01-01T00:00:00.000Z", oldest.kioskId);
  const listed = (await (await call("/admin/kiosks")).json() as { kiosks: Array<{ id: string }> }).kiosks;
  assert.deepEqual(listed.map((kiosk) => kiosk.id), [oldest.kioskId, newest.kioskId]);
});

test("real SQLite kiosks retain independent health, commands, scan bindings and retirement", async (context) => {
  const { database, call, pair } = await fixture(context);
  const first = await pair("Front entrance"); const second = await pair("Side entrance");
  assert.notEqual(first.kioskToken, second.kioskToken); assert.notEqual(first.pairingId, second.pairingId);
  const heartbeat = (device: typeof first, pendingEvents: number) => call("/kiosk/heartbeat", { readerOnline: true, releaseVersion: "1.2.4", pendingEvents }, device.kioskToken);
  assert.equal((await heartbeat(first, 2)).status, 200); assert.equal((await heartbeat(second, 5)).status, 200);
  const status = await call("/admin/kiosks"); assert.equal(status.status, 200);
  const devices = (await status.json() as { kiosks: Array<{ id: string; pendingEvents: number; active: number }> }).kiosks;
  assert.equal(devices.length, 2); assert.equal(devices.find(device => device.id === first.kioskId)?.pendingEvents, 2);
  assert.equal(devices.find(device => device.id === second.kioskId)?.pendingEvents, 5);
  const queued = await call(`/admin/kiosks/${first.kioskId}/commands`, { command: "reload_display" }); assert.equal(queued.status, 202);
  const command = (await queued.json() as { command: { id: string } }).command;
  assert.equal((await (await call("/kiosk/commands", undefined, second.kioskToken)).json() as { command: unknown }).command, null);
  assert.equal((await call(`/kiosk/commands/${command.id}/result`, { success: true }, second.kioskToken)).status, 404);
  assert.equal((await call(`/kiosk/commands/${command.id}/result`, { success: true }, first.kioskToken)).status, 200);
  const event = { eventId: "synthetic-scan", memberId: "SYN-001", occurredAt: "2026-09-30T12:00:00Z", pairingId: first.pairingId };
  const mismatch = await call("/kiosk/attendance", event, second.kioskToken);
  assert.equal(mismatch.status, 409);
  // Kiosks key permanent rejection on this stable code, not on the message text.
  assert.equal((await mismatch.json() as { code?: string }).code, "pairing_mismatch");
  assert.equal(database.sqlite.prepare("SELECT COUNT(*) AS n FROM attendance_events").get()?.n, 0);
  assert.equal((await call("/kiosk/attendance", event, first.kioskToken)).status, 202);
  assert.equal((await call("/kiosk/attendance", event, first.kioskToken)).status, 200);
  assert.equal((await call(`/admin/kiosks/${first.kioskId}`, { confirmation: "RETIRE KIOSK" }, undefined, "DELETE")).status, 200);
  assert.equal((await heartbeat(first, 0)).status, 401); assert.equal((await heartbeat(second, 0)).status, 200);
  assert.equal(database.sqlite.prepare("SELECT COUNT(*) AS n FROM kiosks WHERE active = 1").get()?.n, 1);
});

test("heartbeat attention details reach the Kiosks page and report open cloud reviews only when the kiosk has some", async context => {
  const { database, call, pair } = await fixture(context);
  const device = await pair("Front entrance");
  const heartbeat = (attention?: unknown) => call("/kiosk/heartbeat", { readerOnline: true, releaseVersion: "2.0.0-beta.14", errorCategory: "offline_queue", ...(attention === undefined ? {} : { attention }) }, device.kioskToken);
  const insert = database.sqlite.prepare("INSERT INTO kiosk_scan_reviews(installation_id,kiosk_id,event_id,record_json,received_at,review_status) VALUES ('primary',?,?,'{}','2026-10-27T00:00:00Z',?)");
  for (const [eventId, status] of [["synthetic-a", "reviewed"], ["synthetic-b", "open"], ["synthetic-c", "reviewed"]]) insert.run(device.kioskId, eventId, status);
  const attention = { scansNeedReview: 3, clockConfirmed: false, clockPendingScans: 2, reviewSyncFailing: false };
  const reply = await heartbeat(attention); assert.equal(reply.status, 200, await reply.clone().text());
  assert.equal((await reply.json() as { openScanReviews?: number }).openScanReviews, 1, "two of the kiosk's three were reviewed in the dashboard");
  const listed = (await (await call("/admin/kiosks")).json() as { kiosks: Array<Record<string, unknown>> }).kiosks[0];
  assert.deepEqual([listed.scansNeedReview, listed.clockConfirmed, listed.clockPendingScans, listed.reviewSyncFailing], [3, 0, 2, 0]);
  const clear = await heartbeat({ ...attention, scansNeedReview: 0 });
  assert.equal("openScanReviews" in (await clear.json() as object), false, "nothing to review costs no cloud read");
  const legacy = await heartbeat(); assert.equal(legacy.status, 200);
  assert.equal("openScanReviews" in (await legacy.json() as object), false);
  const unknown = (await (await call("/admin/kiosks")).json() as { kiosks: Array<Record<string, unknown>> }).kiosks[0];
  assert.deepEqual([unknown.scansNeedReview, unknown.clockConfirmed, unknown.clockPendingScans, unknown.reviewSyncFailing], [null, null, null, null], "older kiosks report no details");
  for (const invalid of [{ ...attention, scansNeedReview: -1 }, { ...attention, clockConfirmed: "no" }, { ...attention, extra: 1 }, [attention]]) assert.equal((await heartbeat(invalid)).status, 400);
});

test("heartbeat storage details reach the Kiosks page leniently and clear when a kiosk reports none", async context => {
  const { database, call, pair } = await fixture(context);
  const device = await pair("Front entrance");
  const heartbeat = (storage?: unknown) => call("/kiosk/heartbeat", { readerOnline: true, releaseVersion: "2.1.0-beta.11", ...(storage === undefined ? {} : { storage }) }, device.kioskToken);
  const listed = async () => (await (await call("/admin/kiosks")).json() as { kiosks: Array<Record<string, unknown>> }).kiosks[0];
  const networkPin = { state: "unreadable", at: "2026-11-20T10:00:00.000Z" };
  const reply = await heartbeat({ networkPin, laterDetail: { synthetic: true } }); assert.equal(reply.status, 200, await reply.clone().text());
  assert.deepEqual((await listed()).storageDiagnostics, { networkPin }, "an unknown detail from a later kiosk is dropped");
  assert.equal((await listed()).errorCategory, null, "storage details never change the kiosk's health");
  for (const invalid of [{ networkPin: { state: "synthetic", at: networkPin.at } }, { networkPin: { state: "restored", at: "not a time" } }, [{ networkPin }], "synthetic", 1]) {
    await heartbeat({ networkPin });
    assert.equal((await heartbeat(invalid)).status, 200, "an invalid detail never refuses the heartbeat");
    assert.equal((await listed()).storageDiagnostics, null);
  }
  await heartbeat({ networkPin });
  assert.equal((await heartbeat({})).status, 200); assert.equal((await listed()).storageDiagnostics, null, "nothing to show clears the row");
  await heartbeat({ networkPin });
  assert.equal((await heartbeat()).status, 200); assert.equal((await listed()).storageDiagnostics, null, "a kiosk before 2.1.0-beta.11 sends none");
  database.sqlite.prepare("UPDATE kiosks SET storage_diagnostics = '{damaged'").run();
  assert.equal((await listed()).storageDiagnostics, null, "a damaged stored value shows nothing");
});

test("heartbeat set-aside counts reach the Kiosks page per queue and change nothing else", async context => {
  const { call, pair } = await fixture(context);
  const device = await pair("Front entrance");
  const heartbeat = (storage?: unknown) => call("/kiosk/heartbeat", { readerOnline: true, releaseVersion: "2.1.0-beta.11", pendingEvents: 0, ...(storage === undefined ? {} : { storage }) }, device.kioskToken);
  const listed = async () => (await (await call("/admin/kiosks")).json() as { kiosks: Array<Record<string, unknown>> }).kiosks[0];
  const attendance = { count: 2, lastAt: "2026-11-20T09:30:00.000Z" }, enrollmentReports = { count: 1, lastAt: null };
  const reply = await heartbeat({ setAside: { attendance, enrollmentReports, laterQueue: { count: 4, lastAt: null } } }); assert.equal(reply.status, 200, await reply.clone().text());
  const kiosk = await listed();
  assert.deepEqual(kiosk.storageDiagnostics, { setAside: { attendance, enrollmentReports } });
  assert.deepEqual([kiosk.errorCategory, kiosk.pendingEvents, kiosk.scansNeedReview], [null, 0, null], "set-aside entries are not waiting scans and change no other field");
  const networkPin = { state: "restored", at: "2026-11-20T10:00:00.000Z" };
  await heartbeat({ networkPin, setAside: { attendance, enrollmentReports: { count: 0, lastAt: null } } });
  assert.deepEqual((await listed()).storageDiagnostics, { networkPin, setAside: { attendance } }, "a queue with nothing set aside shows nothing");
  for (const invalid of [{ count: -1, lastAt: null }, { count: 1.5, lastAt: null }, { count: "2", lastAt: null }, { count: 2, lastAt: "synthetic" }, { count: 2 }, [attendance]]) {
    assert.equal((await heartbeat({ setAside: { attendance: invalid } })).status, 200, "an invalid count never refuses the heartbeat");
    assert.equal((await listed()).storageDiagnostics, null);
  }
});

test("rejected scans never degrade a kiosk while attendance stuck on it still does", async context => {
  const { call, pair } = await fixture(context);
  const device = await pair("Front entrance");
  const ok = { scansNeedReview: 0, clockConfirmed: true, clockPendingScans: 0, reviewSyncFailing: false };
  const category = async (errorCategory: string, attention?: Record<string, unknown>, pendingEvents = 0) => {
    const reply = await call("/kiosk/heartbeat", { readerOnline: true, releaseVersion: "2.0.0-beta.14", errorCategory, pendingEvents, ...(attention ? { attention: { ...ok, ...attention } } : {}) }, device.kioskToken);
    assert.equal(reply.status, 200, await reply.clone().text());
    return ((await (await call("/admin/kiosks")).json()) as { kiosks: Array<{ errorCategory: string | null; reviewSyncFailing: number | null }> }).kiosks[0]!;
  };
  assert.equal((await category("offline_queue", { scansNeedReview: 4 })).errorCategory, null, "unreviewed rejected scans alone");
  const failing = await category("cloud_sync", { scansNeedReview: 2, reviewSyncFailing: true });
  assert.equal(failing.errorCategory, null, "a failed review upload alone"); assert.equal(failing.reviewSyncFailing, 1, "the failure stays visible to Debug tools");
  assert.equal((await category("offline_queue", { scansNeedReview: 4, clockConfirmed: false })).errorCategory, "offline_queue", "an unconfirmed clock holds attendance");
  assert.equal((await category("offline_queue", { clockPendingScans: 3 })).errorCategory, "offline_queue", "scans saved while the clock was unconfirmed");
  assert.equal((await category("cloud_sync", { reviewSyncFailing: true }, 5)).errorCategory, "cloud_sync", "attendance waiting to upload behind a review failure");
  assert.equal((await category("reader", { scansNeedReview: 1 })).errorCategory, "reader");
  assert.equal((await category("offline_queue")).errorCategory, "offline_queue", "older kiosks report no causes and keep their category");
});

test("fingerprint match scores are recorded for every uploaded scan and the minimum score reaches kiosks", async context => {
  const { database, call, pair } = await fixture(context);
  const device = await pair("Front entrance");
  const match = async () => await (await call("/admin/kiosks/fingerprint-match")).json() as { minimumScore: number; recent: { scans: number; lowest: number | null; below150: number } };
  assert.equal((await match()).minimumScore, 0, "every reader match is accepted until an Admin sets a minimum");
  for (const invalid of [{ minimumScore: -1 }, { minimumScore: 1001 }, { minimumScore: 1.5 }, { minimumScore: 120, extra: 1 }, {}]) assert.equal((await call("/admin/kiosks/fingerprint-match", invalid, undefined, "PUT")).status, 400);
  const saved = await call("/admin/kiosks/fingerprint-match", { minimumScore: 120 }, undefined, "PUT"); assert.equal(saved.status, 200, await saved.clone().text());
  assert.equal((await match()).minimumScore, 120);
  assert.equal(database.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action='kiosk.fingerprint_minimum_score_changed'").get()?.n, 1);
  const polled = await (await call("/kiosk/poll?v=1&config=1", undefined, device.kioskToken)).json() as { configuration: { settings: { fingerprintMinimumScore: number } } };
  assert.equal(polled.configuration.settings.fingerprintMinimumScore, 120);
  const legacy = await (await call("/kiosk/config", undefined, device.kioskToken)).json() as { settings: { fingerprintMinimumScore: number } };
  assert.equal(legacy.settings.fingerprintMinimumScore, 120);
  const scan = (eventId: string, memberId: string, matchScore?: unknown) => call("/kiosk/attendance", { eventId, memberId, occurredAt: "2026-09-30T12:00:00Z", pairingId: device.pairingId, ...(matchScore === undefined ? {} : { matchScore }) }, device.kioskToken);
  assert.equal((await scan("synthetic-accepted", "SYN-001", 143)).status, 202);
  assert.equal((await scan("synthetic-unknown", "SYN-NOT-ON-ROSTER", 61)).status, 404, "a rejected scan keeps its rejection");
  assert.equal((await scan("synthetic-invalid-score", "SYN-001", "high")).status, 200, "an invalid score never refuses the scan");
  assert.equal((await scan("synthetic-no-score", "SYN-001")).status, 200);
  assert.deepEqual(database.sqlite.prepare("SELECT kiosk_event_id AS eventId,match_score AS score,kiosk_id AS kioskId FROM kiosk_scan_matches ORDER BY kiosk_event_id").all().map(row => ({ ...row })),
    [{ eventId: "synthetic-accepted", score: 143, kioskId: device.kioskId }, { eventId: "synthetic-unknown", score: 61, kioskId: device.kioskId }]);
  const recent = (await match()).recent; assert.deepEqual([recent.scans, recent.lowest, recent.below150], [2, 61, 2]);
  const attention = { scansNeedReview: 0, clockConfirmed: true, clockPendingScans: 0, reviewSyncFailing: false };
  assert.equal((await call("/kiosk/heartbeat", { readerOnline: true, releaseVersion: "2.0.0-beta.14", attention: { ...attention, weakMatches: 3 } }, device.kioskToken)).status, 200);
  const listed = await (await call("/admin/kiosks")).json() as { kiosks: Array<{ weakMatches: number | null }> };
  assert.equal(listed.kiosks[0].weakMatches, 3);
  assert.equal((await call("/kiosk/heartbeat", { readerOnline: true, releaseVersion: "2.0.0-beta.14", attention: { ...attention, weakMatches: -1 } }, device.kioskToken)).status, 400);
});

test("the reader cleanup command is queued only for kiosks that report reader counts", async context => {
  const { database, call, pair } = await fixture(context);
  const device = await pair("Front entrance");
  const erase = () => call(`/admin/kiosks/${device.kioskId}/commands`, { command: "erase_unlinked_fingerprints" });
  const refused = await erase(); assert.equal(refused.status, 409, "a kiosk before 2.0.0-beta.14 would reject the unknown command");
  assert.match((await refused.json() as { error: string }).error, /2.0.0-beta.14/);
  const attention = { scansNeedReview: 0, clockConfirmed: true, clockPendingScans: 0, reviewSyncFailing: false, weakMatches: 0 };
  const heartbeat = (extra: Record<string, unknown>) => call("/kiosk/heartbeat", { readerOnline: true, releaseVersion: "2.0.0-beta.14", attention: { ...attention, ...extra } }, device.kioskToken);
  for (const invalid of [{ readerTemplates: 190 }, { readerTemplates: 190, linkedTemplates: -1 }, { readerTemplates: 2000, linkedTemplates: 1 }]) assert.equal((await heartbeat(invalid)).status, 400);
  assert.equal((await heartbeat({ readerTemplates: 190, linkedTemplates: 113 })).status, 200);
  const listed = await (await call("/admin/kiosks")).json() as { kiosks: Array<{ readerTemplates: number; linkedTemplates: number }> };
  assert.deepEqual([listed.kiosks[0].readerTemplates, listed.kiosks[0].linkedTemplates], [190, 113]);
  const queued = await erase(); assert.equal(queued.status, 202, await queued.clone().text());
  const polled = await (await call("/kiosk/poll?v=1", undefined, device.kioskToken)).json() as { command: { type: string } };
  assert.equal(polled.command.type, "erase_unlinked_fingerprints");
  assert.equal(database.sqlite.prepare("SELECT COUNT(*) AS n FROM kiosk_commands WHERE command_type='erase_unlinked_fingerprints'").get()?.n, 1);
});

// Fingerprint links held for review (N30). Test Student A (test-a) left and their former ID 1042 is now Test Student B's;
// Test Student C (test-c) left the roster.
const heldA = { slot: 14, memberId: "1042", rosterId: "test-a", reason: "id_reassigned" };
const heldC = { slot: 31, memberId: "1077", rosterId: "test-c", reason: "not_on_roster" };
const linkAttention = { scansNeedReview: 0, clockConfirmed: true, clockPendingScans: 0, reviewSyncFailing: false };
function addLinkReviewMembers(database: { sqlite: DatabaseSync }) {
  database.sqlite.exec(`INSERT INTO members(id,installation_id,external_id,first_name,last_name,active,created_at) VALUES
    ('test-a','primary','1042-left','Test Student','A',0,'2026-01-01'),('test-b','primary','1042','Test Student','B',1,'2026-01-01'),('test-c','primary','1077','Test Student','C',0,'2026-01-01');`);
}

test("heartbeat fingerprint links are validated per entry, named by the Worker and kept until the kiosk reports again", async context => {
  const { database, call, pair } = await fixture(context);
  addLinkReviewMembers(database);
  database.sqlite.exec("INSERT INTO member_former_ids(installation_id,external_id,member_id,changed_at) VALUES ('primary','0042-OLD','member','2026-01-01')");
  const device = await pair("Test Kiosk A");
  const heartbeat = (links?: unknown) => call("/kiosk/heartbeat", { readerOnline: true, releaseVersion: "2.1.0", attention: { ...linkAttention, ...(links === undefined ? {} : { fingerprintLinkReview: links }) } }, device.kioskToken);
  const listed = async () => (await (await call("/admin/kiosks")).json() as { kiosks: Array<{ fingerprintLinkReview: unknown }> }).kiosks[0]!.fingerprintLinkReview;
  const reply = await heartbeat(); assert.equal(reply.status, 200);
  assert.deepEqual((await reply.json() as { features?: string[] }).features, ["fingerprintLinkReview", "scanRosterId"], "the Worker says it accepts the field, and keeps refused scans' roster IDs");
  assert.equal(await listed(), null, "a kiosk that reports nothing holds nothing");
  const legacy = { slot: 40, memberId: "0007", rosterId: null, reason: "not_on_roster" };
  assert.equal((await heartbeat([heldA, heldC, legacy])).status, 200);
  assert.deepEqual(await listed(), [
    { ...heldA, memberName: "Test Student A", ownerName: "Test Student B" },
    { ...heldC, memberName: "Test Student C" },
    legacy,
  ]);
  // A link without a roster identity whose member ID a scan still resolves (in another case, or a former ID) is working.
  await heartbeat([legacy, { ...legacy, slot: 41, memberId: "syn-001" }, { ...legacy, slot: 42, memberId: "0042-old" }, { ...legacy, slot: 43, memberId: "member" }]);
  assert.deepEqual(await listed(), [legacy], "only the legacy link nobody active answers to is listed");
  // A bad entry is dropped and the rest kept: an optional field never refuses the heartbeat.
  const bad = [[heldA], [{ ...heldA, reason: "synthetic" }], [{ ...heldA, rosterId: null, slot: 1 }], [{ ...heldA, slot: 1024 }], [{ ...heldA, slot: -1 }], [{ ...heldA, slot: 2, memberId: "" }],
    [{ ...heldA, slot: 3, memberId: " 1042" }], [{ ...heldA, slot: 4, memberId: "x".repeat(101) }], [{ ...heldA, slot: 5, rosterId: "bad id" }], [{ ...heldA, slot: 6, memberName: "Test Student A" }], ["synthetic"], [null]].flat();
  const reply2 = await heartbeat([heldC, ...bad]); assert.equal(reply2.status, 200, await reply2.clone().text());
  assert.deepEqual((await listed() as Array<{ slot: number }>).map(item => item.slot), [31, 14], "a repeated slot keeps its first entry; invalid entries are dropped");
  const many = Array.from({ length: 120 }, (_, slot) => ({ slot, memberId: `left-${slot}`, rosterId: `left-${slot}`, reason: "not_on_roster" }));
  assert.equal((await heartbeat(many)).status, 200);
  assert.equal((await listed() as unknown[]).length, 50, "at most 50 are kept");
  assert.equal((await heartbeat(Array.from({ length: 201 }, () => heldA))).status, 400, "a list longer than any kiosk sends is refused");
  await heartbeat([heldA]);
  for (const absent of [undefined, "synthetic", { slot: 1 }]) {
    assert.equal((await heartbeat(absent)).status, 200);
    assert.equal((await listed() as unknown[]).length, 1, "no list (the first heartbeat after a restart, or an older kiosk) leaves the last one");
  }
  assert.equal((await call("/kiosk/heartbeat", { readerOnline: true, releaseVersion: "2.1.0" }, device.kioskToken)).status, 200);
  assert.equal((await listed() as unknown[]).length, 1, "the same release without the field keeps the list");
  // A kiosk moved to another release (one before 2.1.0 never sends the field or knows Remove link) clears it, so the
  // Worker never queues a command that kiosk's poll would refuse.
  assert.equal((await call("/kiosk/heartbeat", { readerOnline: true, releaseVersion: "2.0.0" }, device.kioskToken)).status, 200);
  assert.equal(await listed(), null);
  assert.equal((await call(`/admin/kiosks/${device.kioskId}/commands`, { command: "remove_fingerprint_link", link: { slot: 14, memberId: "1042", rosterId: "test-a" } })).status, 409);
  await heartbeat([heldA]);
  assert.equal((await heartbeat([])).status, 200); assert.equal(await listed(), null, "an empty list clears the card");
  database.sqlite.prepare("UPDATE kiosks SET fingerprint_link_review = '[{damaged'").run();
  assert.equal(await listed(), null, "a damaged stored value shows nothing");
});

test("retiring a kiosk and deleting the roster clear its held fingerprint links", async context => {
  const { database, call, pair } = await fixture(context);
  addLinkReviewMembers(database);
  const stored = (id: string) => database.sqlite.prepare("SELECT fingerprint_link_review AS links FROM kiosks WHERE id=?").get(id)?.links;
  const first = await pair("Test Kiosk A"), second = await pair("Test Kiosk B");
  for (const device of [first, second]) await call("/kiosk/heartbeat", { readerOnline: true, releaseVersion: "2.1.0", attention: { ...linkAttention, fingerprintLinkReview: [heldA] } }, device.kioskToken);
  assert.equal((await call(`/admin/kiosks/${first.kioskId}`, { confirmation: "RETIRE KIOSK" }, undefined, "DELETE")).status, 200);
  assert.equal(stored(first.kioskId), null);
  assert.ok(stored(second.kioskId));
  database.sqlite.exec("DELETE FROM attendance_events; DELETE FROM attendance_corrections;");
  const deleted = await call("/admin/data", { scope: "roster", confirmation: "DELETE ROSTER" }, undefined, "DELETE"); assert.equal(deleted.status, 200, await deleted.clone().text());
  assert.equal(stored(second.kioskId), null, "the IDs it named are gone with the roster");
});

test("Remove link queues one held link for an Admin, reaches the kiosk with its arguments and shows as pending until it is gone", async context => {
  const { database, call, pair } = await fixture(context);
  addLinkReviewMembers(database);
  database.sqlite.exec("INSERT INTO users(id,installation_id,local_username,role,created_at) VALUES ('operator','primary','operator','operator','2026-01-01');");
  const device = await pair("Test Kiosk A");
  const heartbeat = (links: unknown[]) => call("/kiosk/heartbeat", { readerOnline: true, releaseVersion: "2.1.0", attention: { ...linkAttention, fingerprintLinkReview: links } }, device.kioskToken);
  const remove = (link: unknown, extra: Record<string, unknown> = {}) => call(`/admin/kiosks/${device.kioskId}/commands`, { command: "remove_fingerprint_link", link, ...extra });
  const links = async () => (await (await call("/admin/kiosks")).json() as { kiosks: Array<{ fingerprintLinkReview: Array<{ slot: number; removal?: { state: string; message?: string | null } }> | null }> }).kiosks[0]!.fingerprintLinkReview;
  const target = { slot: 14, memberId: "1042", rosterId: "test-a" };
  assert.equal((await remove(target)).status, 409, "a link the kiosk never reported");
  await heartbeat([heldA, heldC]);
  for (const invalid of [undefined, { slot: 14 }, { ...target, slot: "14" }, { ...target, reason: "id_reassigned" }]) assert.equal((await remove(invalid)).status, 400, JSON.stringify(invalid));
  assert.equal((await call(`/admin/kiosks/${device.kioskId}/commands`, { command: "reboot", link: target })).status, 400, "no other command takes a link");
  const refusedOther = await remove({ ...target, rosterId: "test-b" }); assert.equal(refusedOther.status, 409, "the link must match what the kiosk reported, roster identity included");
  // A legacy link (no roster identity) whose member ID a scan still resolves is never erased, even if a kiosk lists it.
  database.sqlite.prepare("UPDATE kiosks SET fingerprint_link_review = ? WHERE id = ?").run(JSON.stringify([heldA, heldC, { slot: 41, memberId: "syn-001", rosterId: null, reason: "not_on_roster" }]), device.kioskId);
  assert.equal((await remove({ slot: 41, memberId: "syn-001", rosterId: null })).status, 409);
  const operatorCookie = `lancerlogin_session=${await createSessionCodec(secret).issue({ userId: "operator", role: "operator" })}`;
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: secret, DB: database } as unknown as Env;
  const byOperator = await worker.fetch(new Request(`https://api.example.test/admin/kiosks/${device.kioskId}/commands`, { method: "POST", headers: { cookie: operatorCookie, origin: env.ALLOWED_ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ command: "remove_fingerprint_link", link: target }) }), env);
  assert.equal(byOperator.status, 403, "only an Admin may erase a fingerprint, as with Erase unlinked fingerprints");
  const queued = await remove(target); assert.equal(queued.status, 202, await queued.clone().text());
  assert.equal((await remove(target)).status, 409, "one waiting removal per link");
  assert.deepEqual((await links())?.map(item => [item.slot, item.removal?.state]), [[14, "pending"], [31, undefined]]);
  const audit = database.sqlite.prepare("SELECT metadata_json AS metadata FROM audit_log WHERE action='kiosk.command_queued'").all() as Array<{ metadata: string }>;
  assert.equal(audit.length, 1); assert.deepEqual(JSON.parse(audit[0]!.metadata).link, target);
  const polled = await (await call("/kiosk/poll?v=1", undefined, device.kioskToken)).json() as { command: { id: string; type: string; arguments: unknown } };
  assert.equal(polled.command.type, "remove_fingerprint_link"); assert.deepEqual(polled.command.arguments, target);
  const legacy = await (await call("/kiosk/commands", undefined, device.kioskToken)).json() as { command: { arguments: unknown } };
  assert.deepEqual(legacy.command.arguments, target, "kiosks that poll the older endpoint get the arguments too");
  assert.equal((await call(`/kiosk/commands/${polled.command.id}/result`, { success: true, message: "Removed the link in slot 14." }, device.kioskToken)).status, 200);
  assert.equal((await links())?.[0]?.removal?.state, "pending", "until the kiosk's next heartbeat no longer lists it");
  context.mock.timers.tick(1000);
  await heartbeat([heldC]);
  assert.deepEqual((await links())?.map(item => [item.slot, item.removal]), [[31, undefined]]);
  // A refusal shows on its row, and the Admin can try again.
  const second = await remove({ slot: 31, memberId: "1077", rosterId: "test-c" }); assert.equal(second.status, 202);
  const { command } = await (await call("/kiosk/poll?v=1", undefined, device.kioskToken)).json() as { command: { id: string } };
  await call(`/kiosk/commands/${command.id}/result`, { success: false, message: "Slot 31 is now linked to another member, so nothing was erased." }, device.kioskToken);
  assert.deepEqual((await links())?.[0]?.removal, { state: "failed", message: "Slot 31 is now linked to another member, so nothing was erased." });
  const other = await (await call("/kiosk/poll?v=1", undefined, device.kioskToken)).json() as { command: unknown };
  assert.equal(other.command, null);
  await call(`/admin/kiosks/${device.kioskId}/commands`, { command: "reload_display" });
  const reload = await (await call("/kiosk/poll?v=1", undefined, device.kioskToken)).json() as { command: Record<string, unknown> };
  assert.equal("arguments" in reload.command, false, "commands without arguments carry no field");
});

test("a Remove link queued after a kiosk moved to an older release is withdrawn by its first heartbeat there, not left to block its polls (N30)", async (context) => {
  const { database, call, pair } = await fixture(context);
  addLinkReviewMembers(database);
  const device = await pair("Test Kiosk A");
  const target = { slot: 14, memberId: "1042", rosterId: "test-a" };
  assert.equal((await call("/kiosk/heartbeat", { readerOnline: true, releaseVersion: "2.1.0", attention: { ...linkAttention, fingerprintLinkReview: [heldA, heldC] } }, device.kioskToken)).status, 200);
  // The kiosk is moved to a release before 2.1.0; before its first heartbeat there, an Admin removes a link it reported.
  assert.equal((await call(`/admin/kiosks/${device.kioskId}/commands`, { command: "remove_fingerprint_link", link: target })).status, 202);
  await call(`/admin/kiosks/${device.kioskId}/commands`, { command: "reload_display" });
  // A heartbeat from the same release without the list (a restart) keeps the command.
  assert.equal((await call("/kiosk/heartbeat", { readerOnline: true, releaseVersion: "2.1.0" }, device.kioskToken)).status, 200);
  assert.equal(database.sqlite.prepare("SELECT COUNT(*) AS n FROM kiosk_commands WHERE command_type = 'remove_fingerprint_link' AND completed_at IS NULL").get()!.n, 1);
  assert.equal((await call("/kiosk/heartbeat", { readerOnline: true, releaseVersion: "2.0.0-beta.24", attention: { scansNeedReview: 0, clockConfirmed: true, clockPendingScans: 0, reviewSyncFailing: false } }, device.kioskToken)).status, 200);
  assert.deepEqual({ ...database.sqlite.prepare("SELECT success, result_message AS message, completed_at IS NOT NULL AS completed FROM kiosk_commands WHERE command_type = 'remove_fingerprint_link'").get() }, { success: 0, message: "Not sent: the kiosk now runs another release, which may not support Remove link. Remove the link again once the kiosk reports it as held.", completed: 1 }, "the removal is withdrawn, with the reason");
  const polled = await (await call("/kiosk/poll?v=1", undefined, device.kioskToken)).json() as { command: { type: string } };
  assert.equal(polled.command.type, "reload_display", "the older kiosk is sent only commands it knows");
});

test("a Remove link that lands after the downgraded kiosk's first heartbeat is never delivered, and does not block its polls (N30 review)", async (context) => {
  const { database, call, pair } = await fixture(context);
  addLinkReviewMembers(database);
  const device = await pair("Test Kiosk A");
  await call("/kiosk/heartbeat", { readerOnline: true, releaseVersion: "2.1.0", attention: { ...linkAttention, fingerprintLinkReview: [heldA] } }, device.kioskToken);
  // The queue request read the held list before the heartbeat cleared it, and writes its command after the withdrawal.
  await call("/kiosk/heartbeat", { readerOnline: true, releaseVersion: "2.0.0-beta.24", attention: linkAttention }, device.kioskToken);
  context.mock.timers.tick(1000);
  database.sqlite.prepare("INSERT INTO kiosk_commands(id,installation_id,kiosk_id,command_type,created_by,created_at,command_arguments) VALUES ('test-late-removal','primary',?,'remove_fingerprint_link','admin',?,?)").run(device.kioskId, new Date().toISOString(), JSON.stringify({ slot: 14, memberId: "1042", rosterId: "test-a" }));
  context.mock.timers.tick(1000);
  await call(`/admin/kiosks/${device.kioskId}/commands`, { command: "reload_display" });
  const polled = await (await call("/kiosk/poll?v=1", undefined, device.kioskToken)).json() as { command: { type: string } | null };
  assert.equal(polled.command?.type, "reload_display", "the removal is skipped while the kiosk holds no list");
  const legacy = await (await call("/kiosk/commands", undefined, device.kioskToken)).json() as { command: { type: string } | null };
  assert.equal(legacy.command?.type, "reload_display", "on the older endpoint too");
});

test("a kiosk updated to a newer release keeps a waiting Remove link when its first heartbeat names the field, and an unchanged release costs no withdrawal (N30 review)", async (context) => {
  const { database, call, pair } = await fixture(context);
  addLinkReviewMembers(database);
  const device = await pair("Test Kiosk A");
  await call("/kiosk/heartbeat", { readerOnline: true, releaseVersion: "2.1.0-beta.25", attention: { ...linkAttention, fingerprintLinkReview: [heldA] } }, device.kioskToken);
  assert.equal((await call(`/admin/kiosks/${device.kioskId}/commands`, { command: "remove_fingerprint_link", link: { slot: 14, memberId: "1042", rosterId: "test-a" } })).status, 202);
  const statements: string[] = []; const prepare = database.prepare.bind(database);
  context.mock.method(database, "prepare", (sql: string) => { statements.push(sql); return prepare(sql); });
  const pending = () => database.sqlite.prepare("SELECT COUNT(*) AS n FROM kiosk_commands WHERE command_type = 'remove_fingerprint_link' AND completed_at IS NULL").get()!.n;
  assert.equal((await call("/kiosk/heartbeat", { readerOnline: true, releaseVersion: "2.1.0-beta.25", attention: linkAttention }, device.kioskToken)).status, 200);
  assert.equal(statements.some((sql) => sql.includes("UPDATE kiosk_commands")), false, "a heartbeat on the same release adds no statement");
  // The update restarts the kiosk; it has not read the roster yet, so it names the field without a list.
  assert.equal((await call("/kiosk/heartbeat", { readerOnline: true, releaseVersion: "2.1.0-beta.26", attention: { ...linkAttention, fingerprintLinkReview: null } }, device.kioskToken)).status, 200);
  assert.equal(pending(), 1, "the removal still waits");
  assert.equal(database.sqlite.prepare("SELECT fingerprint_link_review IS NOT NULL AS held FROM kiosks WHERE id = ?").get(device.kioskId)!.held, 1, "and so does the list it was queued against");
  const polled = await (await call("/kiosk/poll?v=1", undefined, device.kioskToken)).json() as { command: { type: string } };
  assert.equal(polled.command.type, "remove_fingerprint_link");
  // Moved back to a release that does not name the field: withdrawn.
  assert.equal((await call("/kiosk/heartbeat", { readerOnline: true, releaseVersion: "2.0.0-beta.24", attention: linkAttention }, device.kioskToken)).status, 200);
  assert.equal(pending(), 0);
});

test("migration 0121 keeps kiosk command history and both indexes while allowing Remove link with its arguments only", () => {
  const sqlite = new DatabaseSync(":memory:");
  const files = readdirSync("apps/api/migrations").filter(name => name.endsWith(".sql")).sort();
  for (const name of files.filter(name => name < "0121")) sqlite.exec(readFileSync(join("apps/api/migrations", name), "utf8"));
  sqlite.exec(`INSERT INTO installations(id,created_at,auth_mode) VALUES ('primary','2026-01-01','local');
    INSERT INTO users(id,installation_id,local_username,role,created_at) VALUES ('admin','primary','admin','admin','2026-01-01');
    INSERT INTO pairing_codes(id,installation_id,code_hash,expires_at,created_by,created_at,purpose) VALUES ('code','primary','code-hash','2026-01-02','admin','2026-01-01','hardware');
    INSERT INTO kiosks(id,installation_id,pairing_code_id,name,token_hash,active,created_at,reader_templates,linked_templates) VALUES ('kiosk','primary','code','Test Kiosk A','hash',1,'2026-01-01',12,10);
    INSERT INTO kiosk_commands(id,installation_id,kiosk_id,command_type,created_by,created_at,completed_at,success,result_message,requested_release_version,update_channel,requested_release_sha)
      VALUES ('history','primary','kiosk','install_latest','admin','2026-10-01','2026-10-01',1,'Verified kiosk update started','v2.0.0-beta.13','beta','synthetic-sha'),
      ('erase','primary','kiosk','erase_unlinked_fingerprints','admin','2026-10-02',NULL,NULL,NULL,NULL,'stable',NULL);`);
  const remove = (id: string, args: string | null) => sqlite.prepare("INSERT INTO kiosk_commands(id,installation_id,kiosk_id,command_type,created_by,created_at,command_arguments) VALUES (?,'primary','kiosk','remove_fingerprint_link','admin','2026-12-20',?)").run(id, args);
  assert.throws(() => sqlite.exec("INSERT INTO kiosk_commands(id,installation_id,kiosk_id,command_type,created_by,created_at) VALUES ('early','primary','kiosk','remove_fingerprint_link','admin','2026-12-20')"));
  for (const name of files.filter(name => name >= "0121")) sqlite.exec(readFileSync(join("apps/api/migrations", name), "utf8"));
  assert.deepEqual(sqlite.prepare("SELECT id,command_type,result_message,requested_release_version,update_channel,requested_release_sha,command_arguments FROM kiosk_commands ORDER BY id").all().map(row => ({ ...row })), [
    { id: "erase", command_type: "erase_unlinked_fingerprints", result_message: null, requested_release_version: null, update_channel: "stable", requested_release_sha: null, command_arguments: null },
    { id: "history", command_type: "install_latest", result_message: "Verified kiosk update started", requested_release_version: "v2.0.0-beta.13", update_channel: "beta", requested_release_sha: "synthetic-sha", command_arguments: null },
  ]);
  remove("remove", JSON.stringify({ slot: 14, memberId: "1042", rosterId: "test-a" }));
  assert.throws(() => remove("no-arguments", null), "Remove link always names its link");
  assert.throws(() => remove("not-json", "{slot"), "arguments are JSON");
  assert.throws(() => remove("too-long", JSON.stringify({ memberId: "x".repeat(1100) })));
  assert.throws(() => sqlite.exec(`INSERT INTO kiosk_commands(id,installation_id,kiosk_id,command_type,created_by,created_at,command_arguments) VALUES ('reboot','primary','kiosk','reboot','admin','2026-12-20','{"slot":1}')`), "no other command carries arguments");
  for (const index of ["idx_kiosk_commands_pending", "idx_kiosk_commands_created"]) assert.ok(sqlite.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=? AND tbl_name='kiosk_commands'").get(index), index);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'kiosk_commands_before%'").get()?.n, 0);
  assert.deepEqual({ ...sqlite.prepare("SELECT reader_templates,linked_templates,fingerprint_link_review FROM kiosks").get() }, { reader_templates: 12, linked_templates: 10, fingerprint_link_review: null });
  sqlite.close();
});

test("migration 0085 keeps kiosk command history while allowing the reader cleanup command", () => {
  const sqlite = new DatabaseSync(":memory:");
  const files = readdirSync("apps/api/migrations").filter(name => name.endsWith(".sql")).sort();
  for (const name of files.filter(name => name < "0085")) sqlite.exec(readFileSync(join("apps/api/migrations", name), "utf8"));
  sqlite.exec(`INSERT INTO installations(id,created_at,auth_mode) VALUES ('primary','2026-01-01','local');
    INSERT INTO users(id,installation_id,local_username,role,created_at) VALUES ('admin','primary','admin','admin','2026-01-01');
    INSERT INTO pairing_codes(id,installation_id,code_hash,expires_at,created_by,created_at,purpose) VALUES ('code','primary','code-hash','2026-01-02','admin','2026-01-01','hardware');
    INSERT INTO kiosks(id,installation_id,pairing_code_id,name,token_hash,active,created_at) VALUES ('kiosk','primary','code','Front','hash',1,'2026-01-01');
    INSERT INTO kiosk_commands(id,installation_id,kiosk_id,command_type,created_by,created_at,completed_at,success,result_message,requested_release_version,update_channel,requested_release_sha)
      VALUES ('history','primary','kiosk','install_latest','admin','2026-10-01','2026-10-01',1,'Verified kiosk update started','v2.0.0-beta.13','beta','synthetic-sha');`);
  assert.throws(() => sqlite.exec("INSERT INTO kiosk_commands(id,installation_id,kiosk_id,command_type,created_by,created_at) VALUES ('early','primary','kiosk','erase_unlinked_fingerprints','admin','2026-10-02')"));
  for (const name of files.filter(name => name >= "0085")) sqlite.exec(readFileSync(join("apps/api/migrations", name), "utf8"));
  assert.deepEqual({ ...sqlite.prepare("SELECT command_type,result_message,requested_release_version,update_channel,requested_release_sha FROM kiosk_commands WHERE id='history'").get() },
    { command_type: "install_latest", result_message: "Verified kiosk update started", requested_release_version: "v2.0.0-beta.13", update_channel: "beta", requested_release_sha: "synthetic-sha" });
  sqlite.exec("INSERT INTO kiosk_commands(id,installation_id,kiosk_id,command_type,created_by,created_at) VALUES ('erase','primary','kiosk','erase_unlinked_fingerprints','admin','2026-10-02')");
  assert.throws(() => sqlite.exec("INSERT INTO kiosk_commands(id,installation_id,kiosk_id,command_type,created_by,created_at) VALUES ('bad','primary','kiosk','format_disk','admin','2026-10-02')"));
  assert.ok(sqlite.prepare("SELECT name FROM sqlite_master WHERE name='idx_kiosk_commands_pending'").get());
  sqlite.close();
});

test("migration 0087 dismisses open rejected-scan reviews and keeps their evidence and existing notes", () => {
  const sqlite = new DatabaseSync(":memory:");
  const files = readdirSync("apps/api/migrations").filter(name => name.endsWith(".sql")).sort();
  for (const name of files.filter(name => name < "0087")) sqlite.exec(readFileSync(join("apps/api/migrations", name), "utf8"));
  sqlite.exec(`INSERT INTO installations(id,created_at,auth_mode) VALUES ('primary','2026-01-01','local');
    INSERT INTO users(id,installation_id,local_username,role,created_at) VALUES ('admin','primary','admin','admin','2026-01-01');
    INSERT INTO pairing_codes(id,installation_id,code_hash,expires_at,created_by,created_at,purpose) VALUES ('code','primary','code-hash','2026-01-02','admin','2026-01-01','hardware');
    INSERT INTO kiosks(id,installation_id,pairing_code_id,name,token_hash,active,created_at) VALUES ('kiosk','primary','code','Test Kiosk A','hash',1,'2026-01-01');
    INSERT INTO kiosk_scan_reviews(installation_id,kiosk_id,event_id,record_json,received_at,review_status,reviewed_at,review_note) VALUES
      ('primary','kiosk','synthetic-open','{"memberId":"SYN-001"}','2026-10-27T00:00:00Z','open',NULL,NULL),
      ('primary','kiosk','synthetic-reviewed','{"memberId":"SYN-002"}','2026-10-27T00:00:00Z','reviewed','2026-10-28T00:00:00Z','Checked by Test Admin');`);
  for (const name of files.filter(name => name >= "0087")) sqlite.exec(readFileSync(join("apps/api/migrations", name), "utf8"));
  const rows = sqlite.prepare("SELECT event_id AS eventId,record_json AS record,review_status AS status,reviewed_at AS reviewedAt,review_note AS note FROM kiosk_scan_reviews ORDER BY event_id").all().map(row => ({ ...row })) as Array<Record<string, string>>;
  assert.deepEqual(rows.map(row => [row.eventId, row.status, row.record]), [["synthetic-open", "reviewed", '{"memberId":"SYN-001"}'], ["synthetic-reviewed", "reviewed", '{"memberId":"SYN-002"}']]);
  assert.match(rows[0]!.reviewedAt!, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(rows[0]!.note, "Dismissed automatically when rejected-scan review moved to Debug tools");
  assert.deepEqual([rows[1]!.reviewedAt, rows[1]!.note], ["2026-10-28T00:00:00Z", "Checked by Test Admin"], "earlier reviews keep their notes");
  sqlite.close();
});

test("append-only upgrade retains the legacy kiosk credential and its queued scan compatibility", async (context) => {
  const { database, call, pair } = await fixture(context, true);
  const first = await pair("Existing entrance");
  database.sqlite.prepare("UPDATE kiosks SET pairing_bound = 0 WHERE id = ?").run(first.kioskId);
  const before = database.sqlite.prepare("SELECT * FROM kiosks WHERE id = ?").get(first.kioskId);
  assert.ok(database.sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'idx_one_active_kiosk'").get());
  database.sqlite.exec(readFileSync("apps/api/migrations/0054_multi_kiosk_authority.sql", "utf8"));
  assert.equal(database.sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'idx_one_active_kiosk'").get(), undefined);
  assert.deepEqual(database.sqlite.prepare("SELECT * FROM kiosks WHERE id = ?").get(first.kioskId), before);
  const second = await pair("Additional entrance");
  assert.equal((await call("/kiosk/config", undefined, first.kioskToken)).status, 200);
  assert.equal((await call("/kiosk/config", undefined, second.kioskToken)).status, 200);
  const event = { eventId: "legacy-queued-scan", memberId: "SYN-001", occurredAt: "2026-09-30T12:00:00Z" };
  assert.equal((await call("/kiosk/attendance", { ...event, eventId: "foreign-bound-scan", pairingId: second.pairingId }, first.kioskToken)).status, 409);
  assert.equal((await call("/kiosk/attendance", event, first.kioskToken)).status, 202);
  assert.equal((await call("/kiosk/attendance", { ...event, eventId: "unbound-new-scan" }, second.kioskToken)).status, 409);
  assert.equal(database.sqlite.prepare("SELECT COUNT(*) AS n FROM kiosks WHERE active = 1").get()?.n, 2);
});

test("authentication choices are isolated per kiosk across configuration, combined polling and heartbeats", async context => {
  const { database, call, pair } = await fixture(context);
  const first = await pair("Fingerprint entrance"), second = await pair("Badge entrance");
  const update = (id: string, authenticationMethod: string) => call(`/admin/kiosks/${id}/authentication-method`, { authenticationMethod }, undefined, "PATCH");
  assert.equal((await update(second.kioskId, "nfc")).status, 200);
  assert.equal((await update(first.kioskId, "camera")).status, 400);
  assert.equal((await update("missing", "qr")).status, 404);
  assert.equal((await call("/admin/kiosks/authentication-method", { authenticationMethod: "qr" }, undefined, "PATCH")).status, 400);
  database.sqlite.exec("UPDATE organization_settings SET kiosk_authentication_method='qr'");
  for (const [device, expected] of [[first, "fingerprint"], [second, "nfc"]] as const) {
    const config = await (await call("/kiosk/config", undefined, device.kioskToken)).json() as any;
    const poll = await (await call("/kiosk/poll?v=1&config=1", undefined, device.kioskToken)).json() as any;
    assert.equal(config.settings.authenticationMethod, expected);
    assert.equal(poll.configuration.settings.authenticationMethod, expected);
    assert.equal(config.settings.token, undefined);
  }
  assert.equal((await call("/kiosk/heartbeat", { readerOnline: true, authenticationMethod: "rfid", releaseVersion: "1.2.6", pendingEvents: 0 }, second.kioskToken)).status, 200);
  const kiosks = (await (await call("/admin/kiosks")).json() as any).kiosks;
  assert.equal(kiosks.find((item: any) => item.id === first.kioskId).configuredAuthenticationMethod, "fingerprint");
  const badge = kiosks.find((item: any) => item.id === second.kioskId);
  assert.equal(badge.configuredAuthenticationMethod, "nfc"); assert.equal(badge.authenticationMethod, "rfid");
  const audit = database.sqlite.prepare("SELECT target_id, metadata_json FROM audit_log WHERE action='kiosk.authentication_method_updated'").get();
  assert.equal(audit?.target_id, second.kioskId); assert.deepEqual(JSON.parse(String(audit?.metadata_json)), { previousMethod: "fingerprint", authenticationMethod: "nfc", previousMemberLookup: "entry", memberLookup: "entry", previousRequirePin: false, requirePin: false, previousDiscordCode: false, discordCode: false, previousDiscordCodeBackup: "offline", discordCodeBackup: "offline" });
  assert.equal((await call(`/admin/kiosks/${second.kioskId}`, { confirmation: "RETIRE KIOSK" }, undefined, "DELETE")).status, 200);
  assert.equal((await update(second.kioskId, "qr")).status, 404);
  database.sqlite.exec("UPDATE platform_modules SET phase='disabled' WHERE module_id='attendance'");
  assert.equal((await update(first.kioskId, "qr")).status, 403);
  assert.equal(database.sqlite.prepare("SELECT configured_authentication_method AS method FROM kiosks WHERE id=?").get(first.kioskId)?.method, "fingerprint");
  database.sqlite.exec("UPDATE platform_modules SET phase='enabled' WHERE module_id='attendance'");
  assert.equal((await call("/kiosk/poll?v=1&config=1", undefined, second.kioskToken)).status, 401);
});

test("additive per-kiosk migration preserves the effective configured method and separate reported state", () => {
  const database = new DatabaseSync(":memory:");
  try {
    for (const file of readdirSync("apps/api/migrations").filter(name => Number.parseInt(name, 10) < 73).sort()) database.exec(readFileSync(`apps/api/migrations/${file}`, "utf8"));
    database.exec(`INSERT INTO installations(id,created_at,auth_mode) VALUES('primary','2026-01-01','local');
      INSERT INTO users(id,installation_id,local_username,role,created_at) VALUES('admin','primary','admin','admin','2026-01-01');
      INSERT INTO pairing_codes(id,installation_id,code_hash,expires_at,created_by,created_at) VALUES('pair-one','primary','code-one','2026-01-02','admin','2026-01-01'),('pair-two','primary','code-two','2026-01-02','admin','2026-01-01'),('pair-new','primary','code-new','2026-01-02','admin','2026-01-01');
      INSERT INTO organization_settings(installation_id,kiosk_authentication_method,time_zone) VALUES('primary','qr','UTC');
      INSERT INTO kiosks(id,installation_id,pairing_code_id,name,token_hash,active,created_at,authentication_method) VALUES
      ('online','primary','pair-one','Online','hash-one',1,'2026-01-01','rfid'),
      ('retired','primary','pair-two','Retired','hash-two',0,'2026-01-01','fingerprint');`);
    const before = database.prepare("SELECT id,token_hash,active,authentication_method FROM kiosks ORDER BY id").all();
    database.exec(readFileSync("apps/api/migrations/0073_per_kiosk_authentication.sql", "utf8"));
    assert.deepEqual(database.prepare("SELECT id,token_hash,active,authentication_method FROM kiosks ORDER BY id").all(), before);
    assert.deepEqual(database.prepare("SELECT configured_authentication_method AS method FROM kiosks").all().map(row => row.method), ["qr", "qr"]);
    database.exec("INSERT INTO kiosks(id,installation_id,pairing_code_id,name,token_hash,active,created_at) VALUES('new','primary','pair-new','New','hash-new',1,'2026-01-01')");
    assert.equal(database.prepare("SELECT configured_authentication_method AS method FROM kiosks WHERE id='new'").get()?.method, "fingerprint");
    assert.throws(() => database.exec("UPDATE kiosks SET configured_authentication_method='camera'"), /CHECK constraint/);
  } finally { database.close(); }
});

test("manual attendance treats a blank participation start as the roster-added date and an explicit date still wins", async context => {
  const { database, call } = await fixture(context);
  database.sqlite.exec(`INSERT INTO members(id,installation_id,external_id,first_name,last_name,email,created_at,attendance_required_from) VALUES
      ('test-a','primary','TEST-A','Test Student','A','student-a@example.test','2026-09-15T08:00:00Z',NULL),
      ('test-b','primary','TEST-B','Test Student','B','student-b@example.test','2026-09-15T08:00:00Z','2026-09-05');
    INSERT INTO meetings(id,installation_id,title,starts_at,ends_at,created_by,created_at) VALUES
      ('test-before','primary','Test meeting before roster','2026-09-10T18:00:00Z','2026-09-10T20:00:00Z','admin','2026-09-01'),
      ('test-after','primary','Test meeting after roster','2026-09-20T18:00:00Z','2026-09-20T20:00:00Z','admin','2026-09-01');`);
  const record = (eventId: string, memberId: string, meetingId: string, day: string) => call("/attendance", { eventId, memberId, meetingId, occurredAt: `${day}T18:05:00Z` });
  const before = await record("test-blank-before", "TEST-A", "test-before", "2026-09-10"); assert.equal(before.status, 409);
  assert.deepEqual(await before.json().then((body: { code?: string; error?: string }) => [body.code, body.error]), ["participation_not_started", "Attendance for Test Student begins on 2026-09-15"]);
  assert.equal((await record("test-blank-after", "TEST-A", "test-after", "2026-09-20")).status, 202);
  assert.equal((await record("test-explicit-before", "TEST-B", "test-before", "2026-09-10")).status, 202, "an explicit earlier date overrides the roster-added date");
  assert.deepEqual(database.sqlite.prepare("SELECT member_id AS memberId,meeting_id AS meetingId FROM attendance_events WHERE kiosk_event_id LIKE 'test-%' ORDER BY kiosk_event_id").all().map(row => ({ ...row })), [{ memberId: "test-a", meetingId: "test-after" }, { memberId: "test-b", meetingId: "test-before" }]);
});

test("real SQLite member PINs: Require PIN, setup by approval and at the kiosk, wrong tries, lockout, offline checks and resets", async context => {
  const { database, call } = await fixture(context);
  database.sqlite.exec(`INSERT INTO users(id,installation_id,local_username,role,created_at) VALUES ('operator','primary','operator','operator','2026-01-01');
    INSERT INTO members(id,installation_id,external_id,first_name,last_name,email,created_at) VALUES ('test-b','primary','TEST-B','Test Student','B','test-student-b@example.test','2026-01-01');`);
  const operatorCookie = `lancerlogin_session=${await createSessionCodec(secret).issue({ userId: "operator", role: "operator" })}`;
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: secret, DB: database } as unknown as Env;
  const operator = (path: string, method: string, body?: unknown, origin = env.ALLOWED_ORIGIN) => worker.fetch(new Request(`https://api.example.test${path}`, { method, headers: { cookie: operatorCookie, ...(origin ? { origin } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env);
  const pairWeb = async (name: string) => {
    const { code } = await (await call("/admin/pairing-codes", { kioskName: name, kind: "web" })).json() as { code: string };
    const paired = await call("/kiosk/pair", { code }); assert.equal(paired.status, 201);
    return await paired.json() as { kioskId: string; kioskToken: string; pairingId: string };
  };
  const a = await pairWeb("Test Web Kiosk A"), b = await pairWeb("Test Web Kiosk B");
  const json = async (result: Response) => await result.json() as any;
  const audits = (action: string) => database.sqlite.prepare("SELECT metadata_json AS metadata FROM audit_log WHERE action = ? ORDER BY created_at, rowid").all(action).map(row => JSON.parse(String(row.metadata)));
  const pinRow = () => ({ ...database.sqlite.prepare("SELECT failed_attempts, locked_until FROM member_pins WHERE member_id = 'member'").get() });
  const pinCode = async (result: Response) => { const body = await json(result); return typeof body.code === "string" && body.code.startsWith("pin_") ? body.code : undefined; };
  const rosterMember = async (result: Response, memberId = "SYN-001") => (await json(result)).members.find((member: { memberId: string }) => member.memberId === memberId);
  let event = 0;
  const scan = (body: Record<string, unknown>, token = a.kioskToken) => call("/kiosk/attendance", { eventId: `test-pin-${++event}`, memberId: "SYN-001", occurredAt: new Date().toISOString(), pairingId: token === a.kioskToken ? a.pairingId : b.pairingId, ...body }, token);

  // Require PIN only with the member ID method; it is reported to the dashboard and the kiosk.
  const required = await call(`/admin/kiosks/${a.kioskId}/authentication-method`, { authenticationMethod: "member_id", requirePin: true }, undefined, "PATCH");
  assert.equal(required.status, 200); assert.equal((await json(required)).requirePin, true);
  assert.equal((await call(`/admin/kiosks/${a.kioskId}/authentication-method`, { authenticationMethod: "member_id", requirePin: "yes" }, undefined, "PATCH")).status, 400);
  assert.equal((await json(await call("/admin/kiosks"))).kiosks.find((kiosk: { id: string }) => kiosk.id === a.kioskId).requirePin, true);
  const config = (await json(await call("/kiosk/config", undefined, a.kioskToken))).settings;
  assert.equal(config.requirePin, true); assert.deepEqual(config.pinLockout, { enabled: false, attempts: 5, minutes: 15 });
  assert.deepEqual((await json(await call("/kiosk/poll?v=1&config=1", undefined, a.kioskToken))).configuration.settings, config);
  assert.equal((await json(await call("/kiosk/config", undefined, b.kioskToken))).settings.requirePin, false);

  // Only a Require PIN kiosk receives PIN data, under its own ETag.
  const firstRoster = await call("/kiosk/roster", undefined, a.kioskToken); const firstEtag = firstRoster.headers.get("etag")!;
  assert.match(firstEtag, /^"kiosk-roster-v1-pin-\d+"$/);
  assert.deepEqual(await rosterMember(firstRoster), { rosterId: "member", memberId: "SYN-001", firstName: "Synthetic", lastName: "Member", pin: null, pinLockedUntil: null });
  const otherRoster = await call("/kiosk/roster", undefined, b.kioskToken);
  assert.doesNotMatch(otherRoster.headers.get("etag")!, /pin/); assert.equal((await json(otherRoster)).members.some((member: object) => "pin" in member || "pinLockedUntil" in member), false);

  // Scans need a PIN, and a member without one is told so.
  const missing = await scan({}); assert.equal(missing.status, 400); assert.equal(await pinCode(missing), "pin_required");
  const malformed = await scan({ pin: "12a4" }); assert.equal(malformed.status, 400); assert.equal((await json(malformed)).code, "invalid_pin");
  const notSet = await scan({ pin: "2468" }); assert.equal(notSet.status, 409); assert.equal(await pinCode(notSet), "pin_not_set");
  assert.equal((await scan({ memberId: "TEST-B", pin: "2468" }, b.kioskToken)).status, 202, "a kiosk without Require PIN ignores pin");

  // Setup by approval: only this kiosk sees its request, and only an approved one sets a PIN.
  const asked = await call("/kiosk/pin-requests", { memberId: "SYN-001" }, a.kioskToken); assert.equal(asked.status, 201);
  const { request } = await json(asked); assert.equal(request.status, "pending"); assert.equal(Date.parse(request.expiresAt) - Date.now(), 600_000);
  assert.equal((await json(await call("/kiosk/pin-requests", { memberId: "member" }, a.kioskToken))).request.id, request.id);
  const wrongKiosk = await call("/kiosk/pin-requests", { memberId: "SYN-001" }, b.kioskToken); assert.equal(wrongKiosk.status, 409); assert.equal(await pinCode(wrongKiosk), "pin_not_required");
  assert.equal((await call(`/kiosk/pin-requests/${request.id}`, undefined, b.kioskToken)).status, 404);
  const early = await call(`/kiosk/pin-requests/${request.id}/pin`, { pin: "2468" }, a.kioskToken); assert.equal(early.status, 409); assert.equal(await pinCode(early), "pin_request_not_approved");
  const listed = await json(await call(`/admin/kiosks/${a.kioskId}/pin-requests`));
  assert.deepEqual(listed.requests, [{ id: request.id, member: { rosterId: "member", memberId: "SYN-001", firstName: "Synthetic", lastName: "Member" }, createdAt: new Date().toISOString(), expiresAt: request.expiresAt }]);
  assert.equal((await operator(`/admin/pin-requests/${request.id}/approve`, "POST", {}, "")).status, 403, "approval requires the dashboard origin");
  const approved = await operator(`/admin/pin-requests/${request.id}/approve`, "POST", {}); assert.equal(approved.status, 200, await approved.clone().text());
  assert.equal((await json(approved)).request.status, "approved");
  assert.equal(await pinCode(await operator(`/admin/pin-requests/${request.id}/approve`, "POST", {})), "pin_request_not_pending");
  assert.equal((await json(await call(`/kiosk/pin-requests/${request.id}`, undefined, a.kioskToken))).request.status, "approved");
  assert.equal((await call(`/kiosk/pin-requests/${request.id}/pin`, { pin: "246" }, a.kioskToken)).status, 400);
  const chosen = await call(`/kiosk/pin-requests/${request.id}/pin`, { pin: "2468" }, a.kioskToken); assert.equal(chosen.status, 201, await chosen.clone().text());
  assert.equal((await json(await call(`/kiosk/pin-requests/${request.id}`, undefined, a.kioskToken))).request.status, "used");
  const stored = database.sqlite.prepare("SELECT * FROM member_pins WHERE member_id = 'member'").get()!;
  assert.equal(stored.pin_iterations, 2_000); assert.equal(stored.set_kiosk_id, a.kioskId); assert.equal(stored.failed_attempts, 0);
  assert.equal(Buffer.from(String(stored.pin_salt), "base64").length, 16);
  assert.equal(pbkdf2Sync("2468", Buffer.from(String(stored.pin_salt), "base64"), 2_000, 32, "sha256").toString("base64"), stored.pin_hash, "kiosks can check the cached hash with the same PBKDF2 parameters");
  assert.deepEqual(audits("pin_request.approved"), [{ kioskId: a.kioskId, memberId: "member" }]);
  assert.deepEqual(audits("member_pin.set"), [{ via: "pin_request", requestId: request.id, kioskId: a.kioskId, kioskName: "Test Web Kiosk A" }]);

  // The roster carries the hash once it is set, under a new ETag.
  const pinRoster = await call("/kiosk/roster", undefined, a.kioskToken); const pinEtag = pinRoster.headers.get("etag");
  assert.notEqual(pinEtag, firstEtag);
  assert.deepEqual((await rosterMember(pinRoster)).pin, { hash: stored.pin_hash, salt: stored.pin_salt, iterations: 2_000 });
  assert.equal(await pinCode(await call("/kiosk/pin-requests", { memberId: "SYN-001" }, a.kioskToken)), "pin_already_set");

  // A correct PIN records the scan. With lockout off, wrong tries count but never lock, and a correct PIN clears them.
  // (The throttle's free tries; the throttle itself has its own test.)
  const recorded = await scan({ pin: "2468" }); assert.ok(recorded.status === 202 || recorded.status === 200, String(recorded.status)); assert.equal(await pinCode(recorded), undefined);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const wrong = await scan({ pin: "1111" }); assert.equal(wrong.status, 403);
    assert.deepEqual(await json(wrong), { error: "Wrong PIN.", code: "pin_incorrect" });
  }
  assert.deepEqual(pinRow(), { failed_attempts: 4, locked_until: null });
  assert.equal((await json(await call("/admin/members/member/pin"))).pin.failedAttempts, 4);
  assert.equal(await pinCode(await scan({ pin: "2468" })), undefined);
  assert.equal(pinRow().failed_attempts, 0);

  // Lockout settings are Admin-only and validated.
  assert.equal((await operator("/admin/settings/pin-lockout", "PUT", { enabled: true, attempts: 3, minutes: 10 })).status, 403);
  for (const invalid of [{ enabled: true, attempts: 2, minutes: 10 }, { enabled: true, attempts: 21, minutes: 10 }, { enabled: true, attempts: 3, minutes: 0 }, { enabled: true, attempts: 3, minutes: 1441 }, { enabled: "on", attempts: 3, minutes: 10 }, { enabled: true, attempts: 3, minutes: 10, extra: 1 }, { enabled: true, attempts: 3.5, minutes: 10 }]) {
    assert.equal((await call("/admin/settings/pin-lockout", invalid, undefined, "PUT")).status, 400, JSON.stringify(invalid));
  }
  const saved = await call("/admin/settings/pin-lockout", { enabled: true, attempts: 3, minutes: 10 }, undefined, "PUT");
  assert.equal(saved.status, 200); assert.deepEqual(await json(saved), { enabled: true, attempts: 3, minutes: 10 });
  assert.deepEqual(await json(await call("/admin/settings/pin-lockout")), { enabled: true, attempts: 3, minutes: 10 });
  assert.deepEqual((await json(await call("/kiosk/config", undefined, a.kioskToken))).settings.pinLockout, { enabled: true, attempts: 3, minutes: 10 });
  assert.equal(audits("settings.pin_lockout_updated").length, 1);

  // With lockout on, the third wrong try locks for 10 minutes; even the right PIN is then refused.
  assert.deepEqual(await json(await scan({ pin: "1111" })), { error: "Wrong PIN.", code: "pin_incorrect", attemptsLeft: 2 });
  assert.deepEqual(await json(await scan({ pin: "1111" })), { error: "Wrong PIN.", code: "pin_incorrect", attemptsLeft: 1 });
  const lockedUntil = new Date(Date.now() + 600_000).toISOString();
  assert.deepEqual(await json(await scan({ pin: "1111" })), { error: "Wrong PIN.", code: "pin_incorrect", attemptsLeft: 0, lockedUntil });
  const locked = await scan({ pin: "2468" }); assert.equal(locked.status, 423); assert.deepEqual(await json(locked), { error: "This PIN is locked after too many wrong tries.", code: "pin_locked", lockedUntil });
  assert.equal(audits("member_pin.locked").length, 1); assert.equal(audits("member_pin.locked")[0].lockedUntil, lockedUntil);
  const lockedRoster = await call("/kiosk/roster", undefined, a.kioskToken);
  assert.notEqual(lockedRoster.headers.get("etag"), pinEtag);
  assert.equal((await rosterMember(lockedRoster)).pinLockedUntil, lockedUntil);
  assert.deepEqual((await json(await operator("/admin/members/member/pin", "GET"))).pin, { set: true, setAt: stored.set_at, setKioskName: "Test Web Kiosk A", failedAttempts: 3, lockedUntil });

  // A scan the kiosk checked offline against its cached hash is recorded even while locked: the device accepted it.
  assert.equal(await pinCode(await scan({ pinCheck: "offline" })), undefined);
  assert.equal((await scan({ pinCheck: "online" })).status, 400);

  // Unlock clears the lock and the count.
  assert.equal((await operator("/admin/members/member/pin/unlock", "POST", {}, "")).status, 403);
  const unlocked = await operator("/admin/members/member/pin/unlock", "POST", {}); assert.equal(unlocked.status, 200);
  assert.deepEqual((await json(unlocked)).pin, { set: true, setAt: stored.set_at, setKioskName: "Test Web Kiosk A", failedAttempts: 0, lockedUntil: null });
  assert.equal(audits("member_pin.unlocked").length, 1);

  // Wrong tries made offline count once the kiosk syncs, and can lock; tries against an older PIN do not.
  assert.equal((await call("/kiosk/pin-failures", { failures: [{ memberId: "SYN-001", count: 0, lastAt: new Date().toISOString() }] }, a.kioskToken)).status, 400);
  assert.deepEqual(await json(await call("/kiosk/pin-failures", { failures: [{ memberId: "SYN-001", count: 3, lastAt: new Date().toISOString() }] }, b.kioskToken)), { recorded: 0 });
  assert.deepEqual(await json(await call("/kiosk/pin-failures", { failures: [{ memberId: "SYN-001", count: 2, lastAt: "2026-01-01T00:00:00.000Z" }, { memberId: "NOBODY", count: 2, lastAt: new Date().toISOString() }] }, a.kioskToken)), { recorded: 0 });
  assert.deepEqual(await json(await call("/kiosk/pin-failures", { failures: [{ memberId: "SYN-001", count: 3, lastAt: new Date().toISOString() }] }, a.kioskToken)), { recorded: 3 });
  assert.deepEqual(pinRow(), { failed_attempts: 3, locked_until: lockedUntil });
  assert.equal(audits("member_pin.locked").length, 2); assert.equal(audits("member_pin.locked")[1].via, "offline_report");
  // After the lock runs out, the member starts a fresh count.
  context.mock.timers.tick(600_000);
  assert.deepEqual(await json(await scan({ pin: "1111" })), { error: "Wrong PIN.", code: "pin_incorrect", attemptsLeft: 2 });
  // Turning lockout off ends every lock.
  await call("/kiosk/pin-failures", { failures: [{ memberId: "SYN-001", count: 5, lastAt: new Date().toISOString() }] }, a.kioskToken);
  assert.notEqual(pinRow().locked_until, null);
  assert.equal((await call("/admin/settings/pin-lockout", { enabled: false, attempts: 3, minutes: 10 }, undefined, "PUT")).status, 200);
  assert.equal(pinRow().locked_until, null);

  // Kiosk maintenance sets a PIN for a member without one, and resets it.
  const set = await call("/kiosk/pins", { memberId: "TEST-B", pin: "1357" }, a.kioskToken); assert.equal(set.status, 201, await set.clone().text());
  assert.equal(await pinCode(await call("/kiosk/pins", { memberId: "TEST-B", pin: "9753" }, a.kioskToken)), "pin_already_set");
  assert.equal(await pinCode(await call("/kiosk/pins", { memberId: "TEST-B", pin: "9753" }, b.kioskToken)), "pin_not_required");
  assert.equal((await json(await call("/kiosk/pins", { memberId: "test-b", pin: "97" }, a.kioskToken))).code, "invalid_pin");
  assert.deepEqual(audits("member_pin.set").at(-1), { via: "kiosk_maintenance", kioskId: a.kioskId, kioskName: "Test Web Kiosk A" });
  assert.equal((await scan({ memberId: "TEST-B", pinCheck: "offline" })).status, 202);
  assert.deepEqual(await json(await call("/kiosk/pins/TEST-B/reset", {}, a.kioskToken)), { reset: true });
  assert.deepEqual(await json(await call("/kiosk/pins/TEST-B/reset", {}, a.kioskToken)), { reset: false });
  assert.deepEqual(audits("member_pin.reset"), [{ via: "kiosk_maintenance", kioskId: a.kioskId, kioskName: "Test Web Kiosk A" }]);

  // A dashboard reset removes the PIN; the member then asks again.
  assert.equal((await operator("/admin/members/member/pin", "DELETE", undefined, "")).status, 403);
  const reset = await operator("/admin/members/member/pin", "DELETE"); assert.equal(reset.status, 200);
  assert.deepEqual((await json(reset)).pin, { set: false, setAt: null, setKioskName: null, failedAttempts: 0, lockedUntil: null });
  assert.equal(audits("member_pin.reset").length, 2); assert.equal(audits("member_pin.reset")[1].via, "dashboard");
  assert.equal(await pinCode(await scan({ pin: "2468" })), "pin_not_set");

  // Declined and expired requests never set a PIN; an approval is good for 5 minutes.
  const declineId = (await json(await call("/kiosk/pin-requests", { memberId: "SYN-001" }, a.kioskToken))).request.id;
  assert.equal((await json(await operator(`/admin/pin-requests/${declineId}/decline`, "POST", {}))).request.status, "declined");
  assert.equal(audits("pin_request.declined").length, 1);
  assert.equal(await pinCode(await call(`/kiosk/pin-requests/${declineId}/pin`, { pin: "2468" }, a.kioskToken)), "pin_request_not_approved");
  const staleId = (await json(await call("/kiosk/pin-requests", { memberId: "SYN-001" }, a.kioskToken))).request.id;
  assert.notEqual(staleId, declineId);
  context.mock.timers.tick(600_001);
  assert.equal((await json(await call(`/kiosk/pin-requests/${staleId}`, undefined, a.kioskToken))).request.status, "expired");
  assert.equal((await json(await call(`/admin/kiosks/${a.kioskId}/pin-requests`))).requests.length, 0);
  assert.equal(await pinCode(await operator(`/admin/pin-requests/${staleId}/approve`, "POST", {})), "pin_request_not_pending");
  const lateId = (await json(await call("/kiosk/pin-requests", { memberId: "SYN-001" }, a.kioskToken))).request.id;
  const lateApproval = await json(await operator(`/admin/pin-requests/${lateId}/approve`, "POST", {}));
  assert.equal(Date.parse(lateApproval.request.expiresAt) - Date.now(), 300_000);
  context.mock.timers.tick(300_001);
  assert.equal(await pinCode(await call(`/kiosk/pin-requests/${lateId}/pin`, { pin: "2468" }, a.kioskToken)), "pin_request_not_approved");
  assert.equal(database.sqlite.prepare("SELECT COUNT(*) AS n FROM member_pins WHERE member_id = 'member'").get()?.n, 0);
  // Audit metadata carries random kiosk and request UUIDs, which contain a 4-digit PIN by chance roughly once in 200 runs.
  const audited = database.sqlite.prepare("SELECT metadata_json AS metadata FROM audit_log").all().map(row => String(row.metadata ?? "").replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")).join("\n");
  assert.doesNotMatch(audited, /2468|1357|1111/, "a PIN is never audited");

  // A save that leaves Require PIN out keeps it; turning it off stops PIN data at once.
  assert.equal((await json(await call(`/admin/kiosks/${a.kioskId}/authentication-method`, { authenticationMethod: "member_id", memberLookup: "search" }, undefined, "PATCH"))).requirePin, true);
  assert.equal((await json(await call(`/admin/kiosks/${a.kioskId}/authentication-method`, { authenticationMethod: "member_id", requirePin: false }, undefined, "PATCH"))).requirePin, false);
  const plain = await call("/kiosk/roster", undefined, a.kioskToken);
  assert.doesNotMatch(plain.headers.get("etag")!, /pin/); assert.equal((await json(plain)).members.some((member: object) => "pin" in member), false);
  assert.equal(await pinCode(await scan({})), undefined, "without Require PIN the scan goes straight to attendance");
});

test("Require PIN turns on only at a Pi kiosk whose reported release asks for PINs; web kiosks, turning it off and other saves are never blocked", async context => {
  const { database, call, pair } = await fixture(context);
  const patch = (id: string, body: Record<string, unknown>) => call(`/admin/kiosks/${id}/authentication-method`, { authenticationMethod: "member_id", ...body }, undefined, "PATCH");
  const stored = (id: string) => ({ ...database.sqlite.prepare("SELECT require_pin AS requirePin, member_lookup AS lookup, discord_code AS discordCode FROM kiosks WHERE id = ?").get(id) });
  const audits = () => Number(database.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'kiosk.authentication_method_updated'").get()?.n);
  const refused = async (id: string, body: Record<string, unknown>, why: string) => {
    const before = [stored(id), audits()]; const result = await patch(id, body);
    assert.equal(result.status, 409, why);
    assert.deepEqual(await result.json(), { error: "Update this kiosk before turning on Require PIN. Kiosks older than 2.1.0-beta.3 do not ask for a PIN, so every scan would be refused.", code: "kiosk_update_required_for_pin" }, why);
    assert.deepEqual([stored(id), audits()], before, `${why}: nothing is saved or audited`);
  };
  const saved = async (id: string, body: Record<string, unknown>, requirePin: boolean, why: string) => {
    const result = await patch(id, body); assert.equal(result.status, 200, `${why}: ${await result.clone().text()}`);
    assert.equal((await result.json() as { requirePin: boolean }).requirePin, requirePin, why); assert.equal(stored(id).requirePin, requirePin ? 1 : 0, why);
  };
  const pi = await pair("Test Pi Kiosk A");
  const reports = async (releaseVersion: string) => assert.equal((await call("/kiosk/heartbeat", { readerOnline: true, releaseVersion }, pi.kioskToken)).status, 200);

  // Unknown: the kiosk has not reported a release yet. Everything but turning Require PIN on still saves.
  await refused(pi.kioskId, { requirePin: true }, "no reported release");
  await saved(pi.kioskId, { memberLookup: "search" }, false, "another field");
  await saved(pi.kioskId, { requirePin: false }, false, "leaving it off");
  assert.equal((await call(`/admin/kiosks/${pi.kioskId}/authentication-method`, { authenticationMethod: "nfc" }, undefined, "PATCH")).status, 200);
  await saved(pi.kioskId, {}, false, "back to member ID");
  // Releases from before member PINs on the Pi, with or without the v, and builds that are not an official release.
  for (const release of ["1.2.6", "2.0.1", "2.1.0-beta.1", "2.1.0-beta.2", "v2.1.0-beta.2", "development", "2.1.0-dev.pin-gate.abcdef0"]) {
    await reports(release); await refused(pi.kioskId, { requirePin: true }, release);
    // "Require PIN for the backup method" on a Discord code kiosk is the same setting.
    await refused(pi.kioskId, { discordCode: true, requirePin: true }, `${release} with Discord code`);
  }
  // The first release with member PINs on the Pi, and everything after it, including later prereleases and stable.
  for (const release of ["2.1.0-beta.3", "v2.1.0-beta.3", "2.1.0-beta.4", "2.1.0-beta.10", "2.1.0", "2.1.1", "2.2.0-beta.1", "3.0.0"]) {
    await reports(release); await saved(pi.kioskId, { requirePin: true }, true, release); await saved(pi.kioskId, { requirePin: false }, false, `${release} off`);
  }
  // A Pi kiosk that states its release when it pairs has it from the start: Require PIN can be turned on before its first
  // heartbeat. The release is trimmed and stored as a heartbeat stores it, and shown to the dashboard.
  const pairStating = async (name: string, releaseVersion: unknown) => {
    const created = await call("/admin/pairing-codes", { kioskName: name }); assert.equal(created.status, 201);
    const paired = await call("/kiosk/pair", { code: (await created.json() as { code: string }).code, kioskName: name, releaseVersion }); assert.equal(paired.status, 201, `${name}: ${await paired.clone().text()}`);
    const kiosk = await paired.json() as { kioskId: string; kioskToken: string };
    return { ...kiosk, release: database.sqlite.prepare("SELECT release_version AS release, last_seen_at AS lastSeenAt FROM kiosks WHERE id = ?").get(kiosk.kioskId) };
  };
  const current = await pairStating("Test Pi Kiosk Current", " 2.1.0-beta.10 ");
  assert.deepEqual({ ...current.release }, { release: "2.1.0-beta.10", lastSeenAt: null });
  assert.equal((await (await call("/admin/kiosks")).json() as { kiosks: { id: string; releaseVersion?: string | null }[] }).kiosks.find(kiosk => kiosk.id === current.kioskId)?.releaseVersion, "2.1.0-beta.10");
  await saved(current.kioskId, { requirePin: true }, true, "stated when pairing, no heartbeat yet");
  // The stated release is held to the same rule as a reported one: too old, or not an official release, is refused.
  for (const [index, release] of ["2.1.0-beta.2", "development"].entries()) {
    const old = await pairStating(`Test Pi Kiosk Stated ${index}`, release);
    assert.equal(old.release?.release, release); await refused(old.kioskId, { requirePin: true }, `stated ${release}`);
  }
  // A kiosk that states none (every kiosk before 2.1.0-beta.10), or something a heartbeat would not take, pairs as
  // before with no release, and is refused until its first heartbeat reports one.
  for (const [index, release] of [undefined, null, "", "   ", 21, "2".repeat(41), { version: "2.1.0" }].entries()) {
    const silent = await pairStating(`Test Pi Kiosk Silent ${index}`, release);
    assert.equal(silent.release?.release, null, JSON.stringify(release)); await refused(silent.kioskId, { requirePin: true }, `stated ${JSON.stringify(release)}`);
    if (index === 0) { assert.equal((await call("/kiosk/heartbeat", { readerOnline: true, releaseVersion: "2.1.0-beta.9" }, silent.kioskToken)).status, 200); await saved(silent.kioskId, { requirePin: true }, true, "after the first heartbeat"); }
  }
  // A later heartbeat still decides: the release the kiosk reports replaces the one it stated.
  assert.equal((await call("/kiosk/heartbeat", { readerOnline: true, releaseVersion: "2.1.0-beta.2" }, current.kioskToken)).status, 200);
  await saved(current.kioskId, { requirePin: false }, false, "turning it off"); await refused(current.kioskId, { requirePin: true }, "reported an older release since");
  // A web kiosk pairs with its code alone; a release sent with it is not stored, and it is never blocked.
  const webCode = await call("/admin/pairing-codes", { kioskName: "Test Web Kiosk Stated", kind: "web" }); assert.equal(webCode.status, 201, await webCode.clone().text());
  const webPaired = await call("/kiosk/pair", { code: (await webCode.json() as { code: string }).code, releaseVersion: "1.0.0" }); assert.equal(webPaired.status, 201);
  const webStated = await webPaired.json() as { kioskId: string };
  assert.equal(database.sqlite.prepare("SELECT release_version AS release FROM kiosks WHERE id = ?").get(webStated.kioskId)?.release, null);
  await saved(webStated.kioskId, { requirePin: true }, true, "a web kiosk");

  // A kiosk that already has Require PIN on is never forced off: other saves keep it, and it can still be turned off.
  await saved(pi.kioskId, { requirePin: true }, true, "on while current"); await reports("2.0.1");
  await saved(pi.kioskId, { memberLookup: "entry" }, true, "a save that leaves it out");
  await saved(pi.kioskId, { requirePin: true, memberLookup: "search" }, true, "a save that repeats it");
  await saved(pi.kioskId, { requirePin: false }, false, "turning it off");
  await refused(pi.kioskId, { requirePin: true }, "turning it back on at the old release");

  // Web kiosks run the current dashboard code, so they are never blocked, whatever they report or before they report.
  const { code } = await (await call("/admin/pairing-codes", { kioskName: "Test Web Kiosk A", kind: "web" })).json() as { code: string };
  const web = await (await call("/kiosk/pair", { code })).json() as { kioskId: string; kioskToken: string };
  await saved(web.kioskId, { requirePin: true }, true, "web kiosk with no reported release"); await saved(web.kioskId, { requirePin: false }, false, "web off");
  assert.equal((await call("/kiosk/heartbeat", { readerOnline: true, authenticationMethod: "member_id", releaseVersion: "2.0.0-beta.20" }, web.kioskToken)).status, 200);
  await saved(web.kioskId, { requirePin: true }, true, "web kiosk reporting an old release");
});

test("a kiosk keeps member search when a save leaves the lookup out, and starts on entry after another method", async context => {
  const { database, call, pair } = await fixture(context); const kiosk = await pair("Test Lookup Kiosk");
  assert.equal((await call("/kiosk/heartbeat", { readerOnline: true, releaseVersion: "2.1.0-beta.3" }, kiosk.kioskToken)).status, 200);
  const save = async (body: Record<string, unknown>) => { const result = await call(`/admin/kiosks/${kiosk.kioskId}/authentication-method`, body, undefined, "PATCH"); assert.equal(result.status, 200, await result.clone().text()); return (await result.json() as { memberLookup: string }).memberLookup; };
  const stored = () => database.sqlite.prepare("SELECT member_lookup AS lookup FROM kiosks WHERE id = ?").get(kiosk.kioskId)?.lookup;
  const lastAudit = () => { const row = JSON.parse(String(database.sqlite.prepare("SELECT metadata_json FROM audit_log WHERE action = 'kiosk.authentication_method_updated' ORDER BY created_at DESC, rowid DESC LIMIT 1").get()?.metadata_json)); return [row.previousMemberLookup, row.memberLookup]; };
  assert.equal(await save({ authenticationMethod: "member_id" }), "entry", "a kiosk new to member ID starts on entry");
  assert.equal(await save({ authenticationMethod: "member_id", memberLookup: "search" }), "search"); assert.equal(stored(), "search");
  // Saves that leave the lookup out, as a save of Require PIN alone does, keep member search.
  assert.equal(await save({ authenticationMethod: "member_id", requirePin: true }), "search");
  assert.equal(await save({ authenticationMethod: "member_id" }), "search");
  assert.equal(stored(), "search"); assert.deepEqual(lastAudit(), ["search", "search"]);
  assert.equal(await save({ authenticationMethod: "member_id", memberLookup: "entry" }), "entry", "naming entry still changes it");
  assert.equal(await save({ authenticationMethod: "member_id" }), "entry");
  // Another method resets the lookup, so member ID starts on entry again.
  assert.equal(await save({ authenticationMethod: "member_id", memberLookup: "search" }), "search");
  assert.equal(await save({ authenticationMethod: "nfc" }), "entry"); assert.equal(stored(), "entry");
  assert.equal(await save({ authenticationMethod: "member_id" }), "entry");
  // An older row that kept "search" under another method does not bring it back.
  database.sqlite.prepare("UPDATE kiosks SET configured_authentication_method = 'nfc', member_lookup = 'search' WHERE id = ?").run(kiosk.kioskId);
  assert.equal(await save({ authenticationMethod: "member_id" }), "entry");
});

test("real SQLite member PINs: 2,000 iterations, rehash of older PINs on a correct PIN, and the online throttle", async context => {
  const { database, call } = await fixture(context);
  const { code } = await (await call("/admin/pairing-codes", { kioskName: "Test Web Kiosk A", kind: "web" })).json() as { code: string };
  const kiosk = await (await call("/kiosk/pair", { code })).json() as { kioskId: string; kioskToken: string; pairingId: string };
  assert.equal((await call(`/admin/kiosks/${kiosk.kioskId}/authentication-method`, { authenticationMethod: "member_id", requirePin: true }, undefined, "PATCH")).status, 200);
  const json = async (result: Response) => await result.json() as any;
  // Later correct scans may be refused by attendance (checked out, complete); only the PIN step matters here.
  const pinCode = async (result: Response) => { const body = await json(result); return typeof body.code === "string" && body.code.startsWith("pin_") ? body.code : undefined; };
  let event = 0;
  const scan = (pin: string) => call("/kiosk/attendance", { eventId: `test-throttle-${++event}`, memberId: "SYN-001", occurredAt: new Date().toISOString(), pairingId: kiosk.pairingId, pin }, kiosk.kioskToken);
  const row = () => ({ ...database.sqlite.prepare("SELECT pin_hash, pin_salt, pin_iterations, set_at, failed_attempts, locked_until, throttle_failures, throttle_until, updated_at FROM member_pins WHERE member_id = 'member'").get() }) as Record<string, any>;
  const revision = () => Number(database.sqlite.prepare("SELECT revision FROM kiosk_roster_revision WHERE installation_id = 'primary'").get()?.revision);
  const derived = context.mock.method(crypto.subtle, "deriveBits");
  const writes: string[] = []; const prepare = database.prepare.bind(database);
  context.mock.method(database, "prepare", (sql: string) => { if (/^\s*(?:INSERT|UPDATE|DELETE)\b[\s\S]*member_pins/i.test(sql)) writes.push(sql); return prepare(sql); });

  // New PINs are hashed at 2,000 iterations, and both kiosk verifiers accept them.
  assert.equal((await call("/kiosk/pins", { memberId: "SYN-001", pin: "2468" }, kiosk.kioskToken)).status, 201);
  const created = row();
  assert.equal(created.pin_iterations, 2_000);
  assert.equal(pbkdf2Sync("2468", Buffer.from(created.pin_salt, "base64"), 2_000, 32, "sha256").toString("base64"), created.pin_hash);
  const cached = { hash: created.pin_hash, salt: created.pin_salt, iterations: 2_000 };
  assert.equal(await verifyMemberPin("2468", cached), true); assert.equal(await verifyMemberPin("2469", cached), false);
  assert.equal(await verifyCachedPin("2468", cached), true); assert.equal(await verifyCachedPin("2469", cached), false);

  // An older 100,000-iteration hash still checks. A wrong PIN never rehashes it.
  const oldSalt = Buffer.alloc(16, 7);
  database.sqlite.prepare("UPDATE member_pins SET pin_hash = ?, pin_salt = ?, pin_iterations = 100000, set_at = '2026-01-01T00:00:00.000Z', failed_attempts = 2 WHERE member_id = 'member'")
    .run(pbkdf2Sync("2468", oldSalt, 100_000, 32, "sha256").toString("base64"), oldSalt.toString("base64"));
  const legacy = row(); const legacyRevision = revision();
  const wrongOld = await scan("1111"); assert.equal(wrongOld.status, 403); assert.deepEqual(await json(wrongOld), { error: "Wrong PIN.", code: "pin_incorrect" });
  assert.deepEqual([row().pin_hash, row().pin_salt, row().pin_iterations, row().failed_attempts], [legacy.pin_hash, legacy.pin_salt, 100_000, 3]);
  assert.equal(revision(), legacyRevision, "a wrong try that only counts does not bump the roster");
  // The correct PIN is accepted and rehashed at 2,000 with a new salt; set_at stays and the roster revision moves on.
  const rosterBefore = (await call("/kiosk/roster", undefined, kiosk.kioskToken)).headers.get("etag");
  const right = await scan("2468"); assert.ok(right.status === 202 || right.status === 200, String(right.status));
  const rehashed = row();
  assert.equal(rehashed.pin_iterations, 2_000); assert.notEqual(rehashed.pin_salt, legacy.pin_salt);
  assert.equal(pbkdf2Sync("2468", Buffer.from(rehashed.pin_salt, "base64"), 2_000, 32, "sha256").toString("base64"), rehashed.pin_hash);
  assert.equal(rehashed.set_at, "2026-01-01T00:00:00.000Z", "the member did not set a PIN");
  assert.deepEqual([rehashed.failed_attempts, rehashed.locked_until, rehashed.throttle_failures, rehashed.throttle_until], [0, null, 0, null]);
  assert.equal(revision(), legacyRevision + 1);
  const rosterAfter = await call("/kiosk/roster", undefined, kiosk.kioskToken);
  assert.notEqual(rosterAfter.headers.get("etag"), rosterBefore);
  assert.deepEqual((await json(rosterAfter)).members.find((member: { memberId: string }) => member.memberId === "SYN-001").pin, { hash: rehashed.pin_hash, salt: rehashed.pin_salt, iterations: 2_000 });
  assert.equal(await verifyCachedPin("2468", { hash: legacy.pin_hash, salt: legacy.pin_salt, iterations: 100_000 }), true, "a kiosk's older cached hash still matches until it syncs");
  // A correct PIN already at 2,000 with nothing to clear: the write that claims the try before the PIN is checked, and the
  // write that clears the claim. The hash is not written again, and the throttle ends where it was.
  writes.length = 0;
  assert.equal(await pinCode(await scan("2468")), undefined, "the PIN step passed"); assert.equal(writes.length, 2); assert.equal(writes.some(sql => /pin_hash = ?|pin_salt = ?d/.test(sql.split("WHERE")[0])), false); assert.equal(row().pin_hash, rehashed.pin_hash);
  assert.deepEqual([row().failed_attempts, row().locked_until, row().throttle_failures, row().throttle_until], [0, null, 0, null]);

  // The throttle: five wrong PINs in a row are free, then each try waits 30 s, 1 min, then 5 min, repeating.
  for (let attempt = 1; attempt <= 4; attempt += 1) assert.deepEqual(await json(await scan("1111")), { error: "Wrong PIN.", code: "pin_incorrect" });
  const fifth = await scan("1111"); assert.equal(fifth.status, 403);
  assert.deepEqual(await json(fifth), { error: "Wrong PIN.", code: "pin_incorrect", retryAt: new Date(Date.now() + 30_000).toISOString() });
  const refuse = async (pin: string, seconds: number, message: string) => {
    const hashes = derived.mock.callCount(); writes.length = 0; const before = row();
    const refused = await scan(pin); assert.equal(refused.status, 429);
    assert.deepEqual(await json(refused), { error: message, code: "pin_throttled", retryAt: before.throttle_until, retryAfterSeconds: seconds });
    assert.equal(derived.mock.callCount(), hashes, "refused before any PBKDF2 work"); assert.deepEqual(writes.map(sql => /^UPDATE member_pins SET throttle_until = CASE/.test(sql)), [true], "only the claim is sent, and it finds no row to claim"); assert.deepEqual(row(), before, "a refused try changes nothing");
  };
  // Refused the same way whether the PIN is right or wrong.
  await refuse("2468", 30, "Too many wrong PINs. Try again in 30 seconds.");
  await refuse("1111", 30, "Too many wrong PINs. Try again in 30 seconds.");
  context.mock.timers.tick(29_000);
  await refuse("2468", 1, "Too many wrong PINs. Try again in 1 second.");
  context.mock.timers.tick(1_000);
  assert.deepEqual(await json(await scan("1111")), { error: "Wrong PIN.", code: "pin_incorrect", retryAt: new Date(Date.now() + 60_000).toISOString() });
  await refuse("2468", 60, "Too many wrong PINs. Try again in 1 minute.");
  context.mock.timers.tick(60_000);
  assert.deepEqual(await json(await scan("1111")), { error: "Wrong PIN.", code: "pin_incorrect", retryAt: new Date(Date.now() + 300_000).toISOString() });
  await refuse("2468", 300, "Too many wrong PINs. Try again in 5 minutes.");
  context.mock.timers.tick(239_000);
  await refuse("2468", 61, "Too many wrong PINs. Try again in 2 minutes.");
  context.mock.timers.tick(61_000);
  assert.deepEqual(await json(await scan("1111")), { error: "Wrong PIN.", code: "pin_incorrect", retryAt: new Date(Date.now() + 300_000).toISOString() }, "capped at 5 minutes");
  assert.deepEqual([row().throttle_failures, row().failed_attempts], [8, 8]);
  // A correct PIN once the wait is over resets it: the next wrong PIN is free again.
  context.mock.timers.tick(300_000);
  assert.equal(await pinCode(await scan("2468")), undefined, "the PIN step passed");
  assert.deepEqual([row().throttle_failures, row().throttle_until, row().failed_attempts], [0, null, 0]);
  assert.deepEqual(await json(await scan("1111")), { error: "Wrong PIN.", code: "pin_incorrect" });
  // An Operator unlock also ends the wait.
  for (let attempt = 2; attempt <= 5; attempt += 1) await scan("1111");
  assert.equal((await scan("2468")).status, 429);
  assert.equal((await call("/admin/members/member/pin/unlock", {})).status, 200);
  assert.deepEqual([row().throttle_failures, row().throttle_until], [0, null]);
  assert.equal(await pinCode(await scan("2468")), undefined, "the PIN step passed");
  // Wrong tries reported from offline checks count toward lockout but never toward the throttle.
  assert.deepEqual(await json(await call("/kiosk/pin-failures", { failures: [{ memberId: "SYN-001", count: 9, lastAt: new Date().toISOString() }] }, kiosk.kioskToken)), { recorded: 9 });
  assert.deepEqual([row().failed_attempts, row().throttle_failures, row().throttle_until], [9, 0, null]);
  assert.equal(await pinCode(await scan("2468")), undefined, "the PIN step passed");

  // Lockout still works when an Admin turns it on: here it locks on the seventh wrong try, and the lock wins.
  assert.equal((await call("/admin/settings/pin-lockout", { enabled: true, attempts: 7, minutes: 10 }, undefined, "PUT")).status, 200);
  for (let attempt = 1; attempt <= 4; attempt += 1) assert.deepEqual(await json(await scan("1111")), { error: "Wrong PIN.", code: "pin_incorrect", attemptsLeft: 7 - attempt });
  assert.deepEqual(await json(await scan("1111")), { error: "Wrong PIN.", code: "pin_incorrect", attemptsLeft: 2, retryAt: new Date(Date.now() + 30_000).toISOString() });
  context.mock.timers.tick(30_000);
  assert.deepEqual(await json(await scan("1111")), { error: "Wrong PIN.", code: "pin_incorrect", attemptsLeft: 1, retryAt: new Date(Date.now() + 60_000).toISOString() });
  context.mock.timers.tick(60_000);
  const lockedUntil = new Date(Date.now() + 600_000).toISOString();
  assert.deepEqual(await json(await scan("1111")), { error: "Wrong PIN.", code: "pin_incorrect", attemptsLeft: 0, lockedUntil, retryAt: new Date(Date.now() + 300_000).toISOString() });
  const locked = await scan("2468"); assert.equal(locked.status, 423);
  assert.deepEqual(await json(locked), { error: "This PIN is locked after too many wrong tries.", code: "pin_locked", lockedUntil });
  // After the lock runs out the correct PIN is accepted and clears both.
  context.mock.timers.tick(600_000);
  assert.equal(await pinCode(await scan("2468")), undefined, "the PIN step passed");
  assert.deepEqual([row().failed_attempts, row().locked_until, row().throttle_failures, row().throttle_until], [0, null, 0, null]);
});

test("migration 0098 adds the throttle columns to existing member PINs without bumping the kiosk roster", () => {
  const sqlite = new DatabaseSync(":memory:");
  for (const name of readdirSync("apps/api/migrations").filter(name => name.endsWith(".sql") && name < "0098").sort()) sqlite.exec(readFileSync(join("apps/api/migrations", name), "utf8"));
  sqlite.exec(`INSERT INTO installations(id,created_at,auth_mode) VALUES ('primary','2026-01-01','local');
    INSERT INTO members(id,installation_id,external_id,first_name,last_name,created_at) VALUES ('member','primary','SYN-001','Synthetic','Member','2026-01-01');
    INSERT INTO member_pins(installation_id,member_id,pin_hash,pin_salt,pin_iterations,set_at,failed_attempts,updated_at) VALUES ('primary','member','aGFzaA==','c2FsdA==',100000,'2026-01-01',2,'2026-01-01');
    INSERT OR IGNORE INTO kiosk_roster_revision(installation_id,revision) VALUES ('primary',0);`);
  const revision = () => Number(sqlite.prepare("SELECT revision FROM kiosk_roster_revision").get()?.revision);
  const before = revision();
  sqlite.exec(readFileSync("apps/api/migrations/0098_member_pin_throttle.sql", "utf8"));
  assert.deepEqual({ ...sqlite.prepare("SELECT pin_iterations, failed_attempts, throttle_failures, throttle_until FROM member_pins").get() }, { pin_iterations: 100_000, failed_attempts: 2, throttle_failures: 0, throttle_until: null });
  sqlite.exec("UPDATE member_pins SET throttle_failures = 6, throttle_until = '2026-01-01T00:05:00.000Z'");
  assert.equal(revision(), before, "throttle changes never bump the kiosk roster");
  assert.throws(() => sqlite.exec("UPDATE member_pins SET throttle_failures = -1"), /CHECK/);
  sqlite.exec("UPDATE member_pins SET pin_iterations = 2000");
  assert.equal(revision(), before + 1, "a rehash does");
  assert.throws(() => sqlite.exec("UPDATE member_pins SET pin_iterations = 100001"), /CHECK/);
  sqlite.close();
});

test("real SQLite installation backups carry member PINs, Require PIN and lockout, and schema 46 backups restore without them", async context => {
  const { database, call } = await fixture(context);
  database.sqlite.exec(`INSERT INTO platform_module_assignment_epochs VALUES ('primary', 'admin', 0);
    INSERT INTO platform_module_assignment_revisions VALUES ('primary', 'admin', 0);
    INSERT INTO platform_module_setup_progress(installation_id,module_id,step_id,setup_version,outcome,completed_at,completed_by) VALUES
      ('primary','attendance','rules',2,'completed','2026-01-01','admin'), ('primary','attendance','meeting',2,'completed','2026-01-01','admin'),
      ('primary','attendance','input',2,'completed','2026-01-01','admin'), ('primary','attendance','calendar',2,'skipped','2026-01-01','admin'),
      ('primary','attendance','discord',2,'skipped','2026-01-01','admin');
    INSERT INTO members(id,installation_id,external_id,first_name,last_name,email,created_at) VALUES ('test-b','primary','TEST-B','Test Student','B','test-student-b@example.test','2026-01-01');`);
  const { code } = await (await call("/admin/pairing-codes", { kioskName: "Test Web Kiosk A", kind: "web" })).json() as { code: string };
  const kiosk = await (await call("/kiosk/pair", { code })).json() as { kioskId: string; kioskToken: string };
  assert.equal((await call(`/admin/kiosks/${kiosk.kioskId}/authentication-method`, { authenticationMethod: "member_id", requirePin: true }, undefined, "PATCH")).status, 200);
  assert.equal((await call("/kiosk/pins", { memberId: "SYN-001", pin: "2468" }, kiosk.kioskToken)).status, 201);
  assert.equal((await call("/kiosk/pin-requests", { memberId: "TEST-B" }, kiosk.kioskToken)).status, 201);
  assert.equal((await call("/admin/settings/pin-lockout", { enabled: true, attempts: 4, minutes: 30 }, undefined, "PUT")).status, 200);
  // The online throttle's state is operational and never travels in a backup; a restore starts it over.
  database.sqlite.exec("UPDATE member_pins SET throttle_failures = 6, throttle_until = '2026-09-30T12:05:00.000Z'");
  const { throttle_failures: _failures, throttle_until: _until, ...pin } = { ...database.sqlite.prepare("SELECT * FROM member_pins").get() };

  const exported = await call("/admin/data/backup?scope=installation"); assert.equal(exported.status, 200, await exported.clone().text());
  const backup = await exported.json() as any;
  assert.equal(backup.schemaVersion, 59);
  assert.deepEqual(backup.tables.member_pins, [pin]);
  assert.equal(backup.tables.kiosks[0].require_pin, 1);
  assert.deepEqual([backup.tables.organization_settings[0].pin_lockout_enabled, backup.tables.organization_settings[0].pin_lockout_attempts, backup.tables.organization_settings[0].pin_lockout_minutes], [1, 4, 30]);
  assert.equal("pin_setup_requests" in backup.tables, false, "PIN requests are short-lived and never travel");
  assert.ok(backup.ownership.core.tables.includes("member_pins"));
  const roster = await (await call("/admin/data/backup?scope=roster")).json() as any;
  assert.equal("member_pins" in roster.tables, false, "roster backups never carry PIN hashes");

  const restore = (source: unknown) => call("/admin/data/restore", { scope: "installation", confirmation: "RESTORE INSTALLATION", backup: source });
  for (const corrupt of [
    (copy: any) => { copy.tables.member_pins[0].member_id = "missing-member"; },
    (copy: any) => { copy.tables.member_pins[0].pin_iterations = 200_000; },
    (copy: any) => { copy.tables.kiosks[0].require_pin = 2; },
    (copy: any) => { copy.tables.organization_settings[0].pin_lockout_attempts = 50; },
  ]) {
    const copy = structuredClone(backup); corrupt(copy);
    const refused = await restore(copy); assert.equal(refused.status, 400);
    assert.match((await refused.json() as { error: string }).error, /invalid member PIN|Require PIN setting|PIN lockout setting is invalid/);
  }
  database.sqlite.exec("DELETE FROM member_pins; UPDATE organization_settings SET pin_lockout_enabled = 0");
  const restored = await restore(backup); assert.equal(restored.status, 200, await restored.clone().text());
  assert.deepEqual({ ...database.sqlite.prepare("SELECT * FROM member_pins").get() }, { ...pin, throttle_failures: 0, throttle_until: null });
  assert.equal(database.sqlite.prepare("SELECT require_pin AS requirePin FROM kiosks").get()?.requirePin, 1);
  assert.deepEqual({ ...database.sqlite.prepare("SELECT pin_lockout_enabled AS enabled, pin_lockout_attempts AS attempts, pin_lockout_minutes AS minutes FROM organization_settings").get() }, { enabled: 1, attempts: 4, minutes: 30 });
  assert.equal(database.sqlite.prepare("SELECT COUNT(*) AS n FROM pin_setup_requests").get()?.n, 0);

  // A schema 46 backup restores with no PINs, Require PIN off and lockout at its defaults.
  const legacy = structuredClone(backup); legacy.schemaVersion = 46; omitContestResubmissionFields(legacy);
  assert.equal("member_pins" in legacy.tables, false); assert.equal("require_pin" in legacy.tables.kiosks[0], false);
  const older = await restore(legacy); assert.equal(older.status, 200, await older.clone().text());
  assert.equal(database.sqlite.prepare("SELECT COUNT(*) AS n FROM member_pins").get()?.n, 0);
  assert.equal(database.sqlite.prepare("SELECT require_pin AS requirePin FROM kiosks").get()?.requirePin, 0);
  assert.deepEqual({ ...database.sqlite.prepare("SELECT pin_lockout_enabled AS enabled, pin_lockout_attempts AS attempts, pin_lockout_minutes AS minutes FROM organization_settings").get() }, { enabled: 0, attempts: 5, minutes: 15 });
  // A schema 46 backup that names the new table is refused.
  const mislabeled = structuredClone(backup); mislabeled.schemaVersion = 46;
  assert.equal((await restore(mislabeled)).status, 400);
});

test("real SQLite waiting PIN request counts ride on the module refresh, and one route lists every kiosk's requests", async context => {
  const { database, call } = await fixture(context);
  database.sqlite.exec(`INSERT INTO users(id,installation_id,local_username,role,created_at) VALUES ('operator','primary','operator','operator','2026-01-01');
    INSERT INTO members(id,installation_id,external_id,first_name,last_name,email,created_at) VALUES ('test-b','primary','TEST-B','Test Student','B','test-student-b@example.test','2026-01-01'), ('test-c','primary','TEST-C','Test Student','C','test-student-c@example.test','2026-01-01');`);
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: secret, DB: database } as unknown as Env;
  type Claims = { userId: string; role: string };
  const as = async (claims: Claims | undefined, path: string, method = "GET") => worker.fetch(new Request(`https://api.example.test${path}`, { method, headers: { ...(claims ? { cookie: `lancerlogin_session=${await createSessionCodec(secret).issue(claims as { userId: string; role: "operator" })}` } : {}), ...(method === "GET" ? {} : { origin: env.ALLOWED_ORIGIN, "content-type": "application/json" }) }, ...(method === "GET" ? {} : { body: "{}" }) }), env);
  const operator: Claims = { userId: "operator", role: "operator" };
  // The counts and the list are read as the Admin: this fixture's Operator, inserted directly, has no Attendance workspace.
  const admin: Claims = { userId: "admin", role: "admin" };
  const json = async (result: Response) => await result.json() as any;
  const pairWeb = async (name: string) => {
    const { code } = await json(await call("/admin/pairing-codes", { kioskName: name, kind: "web" }));
    const paired = await json(await call("/kiosk/pair", { code }));
    assert.equal((await call(`/admin/kiosks/${paired.kioskId}/authentication-method`, { authenticationMethod: "member_id", requirePin: true }, undefined, "PATCH")).status, 200);
    return paired as { kioskId: string; kioskToken: string };
  };
  // Named so the list's order by kiosk name differs from the order the kiosks were paired in.
  const b = await pairWeb("Test Web Kiosk B"), a = await pairWeb("Test Web Kiosk A");
  const ask = async (kiosk: { kioskToken: string }, memberId: string) => { const result = await call("/kiosk/pin-requests", { memberId }, kiosk.kioskToken); assert.equal(result.status, 201, await result.clone().text()); return (await json(result)).request.id as string; };
  const counts = async (claims = admin) => (await json(await as(claims, "/platform/modules"))).pinRequests;
  const listed = async () => (await json(await as(admin, "/admin/kiosks/pin-requests"))).requests as { id: string; kioskId: string; kioskName: string; member: { memberId: string }; createdAt: string; expiresAt: string }[];
  const byKiosk = (entries: { kioskId: string; count: number }[]) => entries.sort((left, right) => left.kioskId < right.kioskId ? -1 : 1);

  // Nothing waiting: the counts are there and empty, and the snapshot is otherwise unchanged.
  assert.deepEqual(await counts(), { total: 0, kiosks: [] });
  const snapshot = await json(await as(admin, "/platform/modules"));
  assert.equal(typeof snapshot.revision, "number"); assert.ok(Array.isArray(snapshot.modules));
  assert.deepEqual(await listed(), []);

  // Only a signed-in Admin or Operator gets the counts or the list.
  for (const path of ["/platform/modules", "/admin/kiosks/pin-requests"]) {
    assert.equal((await as(undefined, path)).status, 401, `${path} needs a session`);
    const other = await as({ userId: "operator", role: "member" }, path);
    assert.ok([401, 403].includes(other.status), `${path} refuses a role that is neither Admin nor Operator (${other.status})`);
    const refused = await json(other);
    assert.equal("pinRequests" in refused, false); assert.equal("requests" in refused, false);
  }
  assert.ok((await as(admin, "/admin/kiosks/pin-requests", "POST")).status >= 400, "the list is read-only");
  // An Operator without the Attendance workspace gets neither, as with every route under /admin/kiosks.
  const noWorkspace = await as(operator, "/admin/kiosks/pin-requests");
  assert.ok(noWorkspace.status >= 400, String(noWorkspace.status)); assert.equal("requests" in await json(noWorkspace), false);

  // Two at kiosk A, one at kiosk B.
  const first = await ask(a, "SYN-001");
  context.mock.timers.tick(120_000);
  const second = await ask(a, "TEST-B"), third = await ask(b, "TEST-C");
  assert.deepEqual(await counts(), { total: 3, kiosks: byKiosk([{ kioskId: a.kioskId, count: 2 }, { kioskId: b.kioskId, count: 1 }]) });
  const all = await listed();
  assert.deepEqual(all.map(({ id, kioskName, member }) => [id, kioskName, member.memberId]), [[first, "Test Web Kiosk A", "SYN-001"], [second, "Test Web Kiosk A", "TEST-B"], [third, "Test Web Kiosk B", "TEST-C"]]);
  assert.deepEqual(Object.keys(all[0]!).sort(), ["createdAt", "expiresAt", "id", "kioskId", "kioskName", "member"]);
  // The dialog's rows are the ones each kiosk's Manage page lists.
  for (const kiosk of [a, b]) assert.deepEqual((await json(await as(admin, `/admin/kiosks/${kiosk.kioskId}/pin-requests`))).requests.map((request: { id: string }) => request.id), all.filter((request) => request.kioskId === kiosk.kioskId).map((request) => request.id));

  // Cost: one read of pin_setup_requests each, whatever is waiting, and no write. The count is answered from the index.
  const prepared: string[] = []; const prepare = database.prepare.bind(database);
  const recording = context.mock.method(database, "prepare", (sql: string) => { prepared.push(sql); return prepare(sql); });
  await counts(); const countReads = prepared.filter((sql) => sql.includes("pin_setup_requests"));
  assert.equal(countReads.length, 1); assert.match(countReads[0]!, /^SELECT /);
  const plan = database.sqlite.prepare(`EXPLAIN QUERY PLAN ${countReads[0]}`).all(new Date().toISOString()).map((row) => String(row.detail)).join("\n");
  assert.match(plan, /SEARCH r USING COVERING INDEX pin_setup_requests_kiosk \(installation_id=\? AND kiosk_id=\? AND status=\? AND expires_at>\?\)/, plan);
  assert.doesNotMatch(plan, /SCAN r\b|pin_setup_requests_kiosk \(installation_id=\?\)/, plan);
  prepared.length = 0; await listed();
  assert.equal(prepared.filter((sql) => sql.includes("pin_setup_requests")).length, 1);
  assert.equal(prepared.some((sql) => /^\s*(?:INSERT|UPDATE|DELETE)/i.test(sql)), false);
  recording.mock.restore();

  // An answered request leaves the counts and the list at once.
  assert.equal((await as(operator, `/admin/pin-requests/${second}/approve`, "POST")).status, 200);
  assert.deepEqual(await counts(), { total: 2, kiosks: byKiosk([{ kioskId: a.kioskId, count: 1 }, { kioskId: b.kioskId, count: 1 }]) });
  assert.equal((await as(operator, `/admin/pin-requests/${third}/decline`, "POST")).status, 200);
  assert.deepEqual(await counts(), { total: 1, kiosks: [{ kioskId: a.kioskId, count: 1 }] });
  assert.deepEqual((await listed()).map((request) => request.id), [first]);

  // A request stops counting the moment its 10 minutes run out: `first` was made 2 minutes before this one.
  const fourth = await ask(b, "TEST-C");
  context.mock.timers.tick(480_000 - 1);
  assert.equal((await counts()).total, 2);
  context.mock.timers.tick(1);
  assert.deepEqual(await counts(), { total: 1, kiosks: [{ kioskId: b.kioskId, count: 1 }] });
  assert.deepEqual((await listed()).map((request) => request.id), [fourth]);

  // A retired kiosk's requests are not counted or listed: its Manage page is gone.
  database.sqlite.prepare("UPDATE kiosks SET active = 0 WHERE id = ?").run(b.kioskId);
  assert.deepEqual(await counts(), { total: 0, kiosks: [] });
  assert.deepEqual(await listed(), []);

  // The counts never make module access unavailable: without them the snapshot still arrives.
  context.mock.method(database, "prepare", (sql: string) => { if (sql.includes("(SELECT COUNT(*) FROM pin_setup_requests r")) throw new Error("synthetic count failure"); return prepare(sql); });
  const degraded = await as(admin, "/platform/modules");
  assert.equal(degraded.status, 200); const body = await json(degraded);
  assert.equal("pinRequests" in body, false); assert.ok(Array.isArray(body.modules));
});

test("the waiting PIN request counts are sent only with the Attendance workspace", async context => {
  const { database, call } = await fixture(context);
  const modules = async () => await (await call("/platform/modules")).json() as { modules: { id: string; workspaceReady: boolean }[]; pinRequests?: unknown };
  assert.deepEqual((await modules()).pinRequests, { total: 0, kiosks: [] });
  // Attendance setup undone: the snapshot reports no workspace, and carries no counts.
  database.sqlite.exec("UPDATE platform_modules SET setup_complete = 0 WHERE module_id = 'attendance'");
  const without = await modules();
  assert.equal(without.modules.find((module) => module.id === "attendance")?.workspaceReady, false);
  assert.equal("pinRequests" in without, false);
});

// Ledger N34 (a): a kiosk scan of a fingerprint, badge or code names the roster member it was linked to. Test Student A
// (member) changed ID SYN-001 -> SYN-101, and SYN-001 now belongs to Test Student B (test-b), before the kiosk polled.
test("a kiosk scan with a roster ID counts for that member, never for the new holder of the typed ID", async context => {
  const { database, call, pair } = await fixture(context);
  database.sqlite.exec(`UPDATE members SET external_id='SYN-101' WHERE id='member';
    INSERT INTO members(id,installation_id,external_id,first_name,last_name,active,created_at) VALUES ('test-b','primary','SYN-001','Test Student','B',1,'2026-01-01'), ('test-gone','primary','SYN-777','Test Student','Gone',0,'2026-01-01');`);
  const device = await pair("Test Kiosk A");
  let sequence = 0;
  const scan = (body: Record<string, unknown>) => call("/kiosk/attendance", { eventId: `roster-scan-${++sequence}`, occurredAt: "2026-09-30T12:00:00Z", pairingId: device.pairingId, rescanSupported: true, ...body }, device.kioskToken);
  const recordedFor = () => database.sqlite.prepare("SELECT member_id AS memberId FROM attendance_events ORDER BY occurred_at, rowid").all().map(row => row.memberId);

  const named = await scan({ memberId: "SYN-001", rosterId: "member" });
  assert.equal(named.status, 202, await named.clone().text());
  assert.deepEqual((await named.json() as { member: { id: string; externalId: string } }).member, { id: "member", externalId: "SYN-101", displayName: "Synthetic Member" });
  assert.deepEqual(recordedFor(), ["member"]);

  // An older kiosk sends no roster ID: the typed ID resolves as it always has, to its current holder.
  context.mock.timers.tick(5 * 60_000);
  const legacy = await scan({ memberId: "SYN-001", occurredAt: "2026-09-30T12:05:00Z" });
  assert.equal(legacy.status, 202, await legacy.clone().text());
  assert.deepEqual(recordedFor(), ["member", "test-b"]);
  const nulled = await scan({ memberId: "SYN-001", rosterId: null, occurredAt: "2026-09-30T12:06:00Z" });
  assert.ok([200, 202].includes(nulled.status), "a null roster ID is no roster ID");
  assert.equal((await nulled.json() as { member?: { id: string } }).member?.id ?? "test-b", "test-b");
  const before = recordedFor().length;

  // A roster member who is not active is refused as one, even though the typed ID belongs to an active member.
  const inactive = await scan({ memberId: "SYN-777", rosterId: "test-gone" });
  assert.equal(inactive.status, 404);
  assert.equal((await inactive.json() as { code: string }).code, "roster_inactive");
  const unknown = await scan({ memberId: "SYN-001", rosterId: "no-such-member" });
  assert.equal(unknown.status, 404, "an unknown roster ID never falls back to the typed ID");
  // A malformed roster ID, or one sent with a Discord code, is an invalid scan the kiosk settles for review.
  for (const body of [{ memberId: "SYN-001", rosterId: "bad id!" }, { memberId: "SYN-001", rosterId: 7 }, { memberId: "SYN-001", rosterId: "x".repeat(129) }, { discordCode: "123456", rosterId: "member" }]) {
    const refused = await scan(body);
    assert.equal(refused.status, 400, JSON.stringify(body));
    assert.equal((await refused.json() as { code: string }).code, "invalid_scan");
  }
  assert.equal(recordedFor().length, before, "nothing else was recorded");

  // Manual attendance from the dashboard ignores a roster ID: the Admin names the member.
  const manual = await call("/attendance", { eventId: "manual-roster-id", memberId: "SYN-001", rosterId: "member", meetingId: "meeting", occurredAt: "2026-09-30T12:10:00Z" });
  assert.equal(manual.status, 202, await manual.clone().text());
  assert.equal((await manual.json() as { member: { id: string } }).member.id, "test-b", "SYN-001 is Test Student B");
});

test("refused scans keep their roster ID for review, and the review names the member as they are now", async context => {
  const { database, call, pair } = await fixture(context);
  database.sqlite.exec(`UPDATE members SET external_id='SYN-101', active=0 WHERE id='member';
    INSERT INTO members(id,installation_id,external_id,first_name,last_name,active,created_at) VALUES ('test-b','primary','SYN-001','Test Student','B',1,'2026-01-01');`);
  const device = await pair("Test Kiosk A");
  const heartbeat = await call("/kiosk/heartbeat", { readerOnline: true, releaseVersion: "2.1.0" }, device.kioskToken);
  assert.ok((await heartbeat.json() as { features: string[] }).features.includes("scanRosterId"));
  const record = { eventId: "refused-roster-scan", memberId: "SYN-001", occurredAt: "2026-09-30T12:00:00Z", pairingId: device.pairingId, reasonCode: "roster_inactive", httpStatus: 404, reviewStatus: "open" };
  const upload = (records: unknown[]) => call("/kiosk/scan-reviews", { records }, device.kioskToken);
  // Uploaded first without the roster ID (before the kiosk saw the feature), then with it: the same scan, and the stored
  // copy gains the roster ID.
  assert.equal((await upload([record])).status, 200);
  const again = await upload([{ ...record, rosterId: "member" }]);
  assert.equal(again.status, 200, await again.clone().text());
  assert.equal((await upload([{ ...record, rosterId: "member", memberId: "SYN-002" }])).status, 409, "other evidence is still a conflict");
  assert.equal((await upload([{ ...record, eventId: "bad-roster-id", rosterId: "bad id!" }])).status, 400);
  const second = { ...record, eventId: "named-roster-scan", rosterId: "member" };
  assert.equal((await upload([second])).status, 200);
  assert.equal((await upload([second])).status, 200, "the same upload again");
  // Sent again without the roster ID (a restarted kiosk, a Worker rolled back and forward): the same scan, and the stored
  // copy keeps its roster ID. Anything else that differs is still a conflict.
  assert.equal((await upload([(({ rosterId: _rosterId, ...rest }) => rest)(second)])).status, 200, "a record stored with a roster ID is the same as one without");
  assert.equal((await upload([{ ...(({ rosterId: _rosterId, ...rest }) => rest)(second), reasonCode: "no_eligible_meeting" }])).status, 409);
  assert.equal((await upload([{ ...second, rosterId: "test-b" }])).status, 409, "another roster ID is another scan");
  const stored = () => Object.fromEntries(database.sqlite.prepare("SELECT event_id AS eventId, record_json AS record FROM kiosk_scan_reviews").all().map(row => [row.eventId, JSON.parse(String(row.record))]));
  assert.equal(stored()["named-roster-scan"].rosterId, "member");
  assert.equal(stored()["refused-roster-scan"].rosterId, "member", "the copy stored without the roster ID was upgraded");
  assert.equal((await upload([record])).status, 200, "and the record without it still matches");

  const listed = await (await call("/admin/kiosks/scan-reviews?status=open&offset=0")).json() as { records: { eventId: string; memberId: string; rosterId?: string; rosterMember?: unknown }[] };
  const byEvent = Object.fromEntries(listed.records.map(item => [item.eventId, item]));
  assert.equal(byEvent["refused-roster-scan"]!.rosterId, "member");
  assert.deepEqual(byEvent["refused-roster-scan"]!.rosterMember, { memberId: "SYN-101", name: "Synthetic Member", active: false });
  assert.equal(byEvent["named-roster-scan"]!.memberId, "SYN-001");
  assert.deepEqual(byEvent["named-roster-scan"]!.rosterMember, { memberId: "SYN-101", name: "Synthetic Member", active: false }, "Test Student A as they are now, not Test Student B");
});
