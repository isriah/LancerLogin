// quick-check: covers apps/api/migrations/**
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import worker, { PlatformScheduler, type Env } from "../apps/api/src/index.ts";
import { createSessionCodec } from "../apps/api/src/runtime-security.ts";
import { changeUpdateChannel } from "../apps/api/src/update-channel.ts";
import { cancelWebUpdate, officialWebRelease, newerRelease, prepareWebUpdate, startWebUpdate, recordUpdateBackup, webUpdateStatus, latestUpdate, fixedWorkflowPath, updateCredentialMinimumValidityMs, resetControllerCache, updateChannelControllerName } from "../apps/api/src/web-updates.ts";
import { expirationHeader, parseGitHubExpiration, resetCredentialObservations } from "../apps/api/src/github-credential.ts";
import { sendAttendance } from "../apps/kiosk/src/cloud-client.mjs";
import { createFileQueue } from "../apps/kiosk/src/file-queue.mjs";
import { createReleaseDiscovery, releaseDiscovery, discoveryForcedFloorMs, discoveryTtlMs, officialReleaseUrl, releaseRequestHeaders } from "../apps/api/src/release-discovery.ts";

class D1 {
  sqlite = new DatabaseSync(":memory:");
  constructor() {
    const path = "apps/api/migrations";
    for (const file of readdirSync(path).sort()) this.sqlite.exec(readFileSync(join(path, file), "utf8"));
    this.sqlite.exec("INSERT INTO installations (id,created_at,auth_mode) VALUES ('primary','2026-01-01','local'); INSERT INTO users (id,installation_id,local_username,role,created_at) VALUES ('admin','primary','admin','admin','2026-01-01'), ('operator','primary','operator','operator','2026-01-01'); INSERT INTO organization_settings (installation_id,time_zone) VALUES ('primary','UTC');");
  }
  prepare(sql: string) {
    let params: unknown[] = []; const database = this;
    return { sql, bind(...values: unknown[]) { params = values; return this; },
      async first<T>() { return (database.sqlite.prepare(sql).get(...params as []) ?? null) as T | null; },
      async all<T>() { return { results: database.sqlite.prepare(sql).all(...params as []) as T[] }; },
      async run() {
        // D1 reports total_changes() deltas, including trigger writes, rather than direct statement changes.
        const before = Number(database.sqlite.prepare("SELECT total_changes() AS n").get()?.n);
        database.sqlite.prepare(sql).run(...params as []);
        const after = Number(database.sqlite.prepare("SELECT total_changes() AS n").get()?.n);
        return { success: true, meta: { changes: after - before } };
      } };
  }
  // As D1 does, a read in a batch returns its rows.
  async batch(statements: Array<{ sql: string; all(): Promise<unknown>; run(): Promise<unknown> }>) { return Promise.all(statements.map((statement) => /^\s*(?:SELECT|WITH)\b/i.test(statement.sql) || /\bRETURNING\b/i.test(statement.sql) ? statement.all() : statement.run())); }
}
const secret = "A".repeat(43);
function environment(database = new D1()): Env {
  return { APP_MODE: "configured", ALLOWED_ORIGIN: "https://example-dashboard.pages.dev", SESSION_KEY: secret,
    RELEASE_VERSION: "0.24.0", UPDATE_REPOSITORY: "example/private-install", WEB_UPDATE_TOKEN: "synthetic-token",
    WEB_UPDATE_TOKEN_EXPIRES_AT: new Date(Date.now() + 2 * 86_400_000).toISOString(), DB: database } as unknown as Env;
}
function release(tag = "v1.0.0") { const version = tag.slice(1); return { tag_name: tag, draft: false, prerelease: false, body: "Synthetic release notes",
  assets: ["install-lancerlogin.sh", "install-lancerlogin.sh.sha256", ...["arm64", "armv7"].flatMap((arch) => [`lancerlogin-kiosk-${version}-linux-${arch}.tar.gz`, `lancerlogin-kiosk-${version}-linux-${arch}.tar.gz.sha256`])].map((name) => ({ name })) }; }
const sha = "b".repeat(40);
async function withGitHub(run: (calls: Array<{ url: string; init?: RequestInit }>) => Promise<void>, dispatch?: (init?: RequestInit) => Promise<Response>, status?: object) {
  const previous = globalThis.fetch; const calls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = async (url, init) => {
    const path = String(url); calls.push({ url: path, init });
    if (path.includes("/dispatches")) return dispatch ? dispatch(init) : Response.json({ workflow_run_id: 123 });
    if (path.includes("/releases/latest")) return Response.json(release());
    if (path.includes("/commits/")) return Response.json({ sha });
    if (path.includes("/runs?")) return Response.json(status ?? { workflow_runs: [] });
    if (path.includes("/actions/runs/")) return Response.json(status ?? { path: ".github/workflows/upgrade-web.yml", display_title: "unknown", event: "workflow_dispatch", status: "waiting" });
    if (path.includes("/workflows/")) return Response.json({ state: "active", path: ".github/workflows/upgrade-web.yml" });
    return Response.json({ private: true });
  };
  try { await run(calls); } finally { globalThis.fetch = previous; }
}
async function prepared(env: Env) { await prepareWebUpdate(env); return (await latestUpdate(env))!; }

test("web release contract accepts strict stable majors and requires complete assets", () => {
  for (const tag of ["v0.24.0", "v1.0.0", "v12.3.4"]) assert.equal(officialWebRelease(release(tag))?.tag, tag);
  for (const tag of ["v01.0.0", "v1.2.3\n", "v1.2.3-rc1", "v1.2.3+build", "1.2.3"]) assert.equal(officialWebRelease(release(tag)), undefined);
  assert.equal(officialWebRelease({ ...release(), draft: true }), undefined);
  assert.equal(officialWebRelease({ ...release(), prerelease: true }), undefined);
  assert.equal(officialWebRelease({ ...release(), assets: [] }), undefined);
  assert.equal(newerRelease("v1.0.0", "0.24.0"), true);
  assert.equal(newerRelease("v12.0.0", "1.0.0"), true);
  assert.equal(newerRelease("v1.0.0", "1.0.0"), false);
  assert.equal(newerRelease("v1.0.0", "2.0.0"), false);
  assert.equal(fixedWorkflowPath(".github/workflows/upgrade-web.yml@main"), true);
  assert.equal(fixedWorkflowPath(".github/workflows/upgrade-web.yml@hostile"), false);
});

test("discovery coalesces a fixed authenticated feed and expires without extending successful time", async () => {
  let now = 100_000; let calls = 0; let finish!: (response: Response) => void;
  const credential = { WEB_UPDATE_TOKEN: "synthetic-token", WEB_UPDATE_TOKEN_EXPIRES_AT: new Date(now + 86_400_000).toISOString() };
  const discovery = createReleaseDiscovery({ now: () => now, fetcher: async (url, init) => {
    calls++; assert.equal(url, officialReleaseUrl); assert.equal(init?.redirect, "manual");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer synthetic-token");
    assert.equal(new Headers(init?.headers).get("user-agent"), "LancerLogin");
    return new Promise<Response>((resolve) => { finish = resolve; });
  } });
  const first = discovery.check(credential); assert.equal(discovery.check(credential), first); assert.equal(calls, 1);
  finish(Response.json({ ...release("v1.0.4"), html_url: "https://evil.test/notes" }));
  const result = await first;
  assert.equal(result.release?.html_url, "https://github.com/isriah/LancerLogin/releases/tag/v1.0.4");
  assert.equal(result.release?.body, "Synthetic release notes");
  now += discoveryTtlMs - 1;
  assert.equal((await discovery.check(credential)).checkedAt, 100_000); assert.equal(calls, 1);
  now++;
  const expired = discovery.check(credential); assert.equal(calls, 2); finish(Response.json(release("v1.0.5")));
  assert.equal((await expired).release?.tag_name, "v1.0.5");
});

test("discovery omits missing or expired credentials from the fixed public feed", async () => {
  let now = 100_000;
  for (const credential of [undefined, { WEB_UPDATE_TOKEN: "synthetic-token", WEB_UPDATE_TOKEN_EXPIRES_AT: new Date(now - 1).toISOString() }]) {
    const discovery = createReleaseDiscovery({ now: () => now, fetcher: async (_url, init) => {
      assert.equal(new Headers(init?.headers).has("authorization"), false);
      return Response.json(release("v1.0.4"));
    } });
    assert.equal((await discovery.check(credential)).fresh, true);
    now++;
  }
});

test("discovery sends a credential without an expiry and reads anonymously after GitHub rejects it", async () => {
  const credential = { WEB_UPDATE_TOKEN: "synthetic-rejected-token" };
  const seen: Array<string | null> = [];
  const fetcher = async (_url: unknown, init?: RequestInit) => {
    const authorization = new Headers(init?.headers).get("authorization"); seen.push(authorization);
    return authorization ? new Response(null, { status: 401 }) : Response.json(release("v1.0.4"));
  };
  try {
    const result = await createReleaseDiscovery({ fetcher }).check(credential);
    assert.equal(result.fresh, true); assert.equal(result.release?.tag_name, "v1.0.4");
    assert.deepEqual(seen, ["Bearer synthetic-rejected-token", null]);
    // Once rejected, later reads skip the credential instead of failing first.
    assert.equal(releaseRequestHeaders(credential).has("authorization"), false);
    assert.equal(releaseRequestHeaders({ WEB_UPDATE_TOKEN: "synthetic-token" }).get("authorization"), "Bearer synthetic-token");
  } finally { resetCredentialObservations(); }
});

test("discovery honors provider seconds/date/reset cooldowns and distinguishes unrelated403", async () => {
  for (const [status, headers, delay, code] of [
    [429, { "retry-after": "120" }, 120_000, "rate_limited"],
    [429, {}, 60_000, "rate_limited"],
    [429, { "retry-after": new Date(280_000).toUTCString() }, 180_000, "rate_limited"],
    [403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "3700" }, 3_600_000, "rate_limited"],
    [403, { "x-ratelimit-remaining": "1", "x-ratelimit-reset": "3700" }, 30_000, "provider_unavailable"],
    [503, { "retry-after": "120" }, 120_000, "provider_unavailable"],
  ] as const) {
    let now = 100_000; let calls = 0;
    const discovery = createReleaseDiscovery({ now: () => now, fetcher: async () => {
      calls++; return calls === 1 ? new Response("{}", { status, headers }) : Response.json(release("v1.0.4"));
    } });
    const failed = await discovery.check(); assert.equal(failed.code, code); assert.equal(failed.retryAt, now + delay);
    assert.equal(failed.fresh, false); now += delay - 1; await discovery.check(); assert.equal(calls, 1);
    now++; assert.equal((await discovery.check()).fresh, true); assert.equal(calls, 2);
  }
});

test("a forced check with the web-update credential reads GitHub at most once a minute; automatic and anonymous checks keep the 15-minute cache", async () => {
  let now = 100_000; let calls = 0; let tag = "v1.0.4";
  const credential = { WEB_UPDATE_TOKEN: "synthetic-token", WEB_UPDATE_TOKEN_EXPIRES_AT: new Date(now + 86_400_000).toISOString() };
  const fetcher = async (_url: unknown, init?: RequestInit) => { calls++; return Response.json({ ...release(tag), seen: new Headers(init?.headers).get("authorization") }); };
  const discovery = createReleaseDiscovery({ now: () => now, fetcher });
  assert.equal((await discovery.check(credential)).release?.tag_name, "v1.0.4"); assert.equal(calls, 1);
  tag = "v1.0.5"; now += 5 * 60_000;
  // Automatic checks are unchanged: the answer stays cached for 15 minutes.
  assert.equal((await discovery.check(credential)).release?.tag_name, "v1.0.4"); assert.equal(calls, 1);
  assert.equal(discovery.forcedRefreshAt(credential), 100_000 + discoveryForcedFloorMs);
  const forced = await discovery.check(credential, { force: true });
  assert.equal(calls, 2); assert.equal(forced.release?.tag_name, "v1.0.5"); assert.equal(forced.checkedAt, now); assert.equal(forced.checkedAgeMs, 0);
  // A second forced check within the minute reuses that answer and reports when GitHub was read.
  now += discoveryForcedFloorMs - 1; tag = "v1.0.6";
  const reused = await discovery.check(credential, { force: true });
  assert.equal(calls, 2); assert.equal(reused.release?.tag_name, "v1.0.5"); assert.equal(reused.checkedAgeMs, discoveryForcedFloorMs - 1); assert.equal(reused.fresh, true);
  now++; assert.equal((await discovery.check(credential, { force: true })).release?.tag_name, "v1.0.6"); assert.equal(calls, 3);
  // Without a usable credential (missing, expired) a forced check is an ordinary one: anonymous reads share the egress IP's limit.
  for (const anonymous of [undefined, { WEB_UPDATE_TOKEN: "synthetic-token", WEB_UPDATE_TOKEN_EXPIRES_AT: new Date(now - 1).toISOString() }]) {
    const plain = createReleaseDiscovery({ now: () => now, fetcher }); const before = calls;
    await plain.check(anonymous); now += 5 * 60_000;
    assert.equal(plain.forcedRefreshAt(anonymous), undefined);
    await plain.check(anonymous, { force: true }); assert.equal(calls, before + 1);
    now += discoveryTtlMs; await plain.check(anonymous, { force: true }); assert.equal(calls, before + 2);
  }
});

test("a forced check skips local failure backoff after a minute but never GitHub's Retry-After or rate-limit reset", async () => {
  const credential = { WEB_UPDATE_TOKEN: "synthetic-token" };
  for (const [failure, providerDelay] of [
    [() => { throw new TypeError("offline"); }, 0],
    [() => new Response("{}", { status: 503 }), 0],
    [() => new Response("{}", { status: 429, headers: { "retry-after": "600" } }), 600_000],
    [() => new Response("{}", { status: 503, headers: { "retry-after": "120" } }), 120_000],
    [(at: number) => new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String((at + 1_800_000) / 1000) } }), 1_800_000],
  ] as const) {
    let now = 100_000; let calls = 0; let failing = true;
    const discovery = createReleaseDiscovery({ now: () => now, fetcher: async () => { calls++; return failing ? failure(now) : Response.json(release("v1.0.4")); } });
    // Build up automatic backoff well beyond the one-minute floor.
    for (let attempt = 0; attempt < 5; attempt++) { const failed = await discovery.check(credential); now = failed.retryAt!; }
    const failed = await discovery.check(credential); assert.equal(calls, 6);
    assert.ok(failed.retryAt! - now >= 15 * 60_000 || providerDelay, "automatic backoff exceeds the floor");
    const wait = Math.max(discoveryForcedFloorMs, providerDelay);
    assert.equal(discovery.forcedRefreshAt(credential), now + wait);
    now += discoveryForcedFloorMs - 1; await discovery.check(credential, { force: true }); assert.equal(calls, 6);
    now = failed.attemptedAt! + wait - 1; await discovery.check(credential, { force: true }); assert.equal(calls, 6, "provider cooldown is honored");
    await discovery.check(credential); assert.equal(calls, 6, "automatic checks keep their backoff");
    now++; failing = false;
    if (now < failed.retryAt!) { await discovery.check(credential); assert.equal(calls, 6); }
    const recovered = await discovery.check(credential, { force: true });
    assert.equal(calls, 7); assert.equal(recovered.fresh, true); assert.equal(recovered.error, undefined);
  }
  // Anonymous forced checks still wait out the full backoff.
  let now = 100_000; let calls = 0;
  const anonymous = createReleaseDiscovery({ now: () => now, fetcher: async () => { calls++; return new Response("{}", { status: 503 }); } });
  for (let attempt = 0; attempt < 3; attempt++) now = (await anonymous.check()).retryAt!;
  const last = await anonymous.check(); assert.equal(calls, 4); assert.equal(last.retryAt, now + 240_000);
  now += discoveryForcedFloorMs; await anonymous.check(undefined, { force: true }); assert.equal(calls, 4);
  now = last.retryAt!; await anonymous.check(undefined, { force: true }); assert.equal(calls, 5);
});

test("discovery retains successful metadata as stale during bounded transient backoff", async () => {
  let now = 100_000; let failing = false; let calls = 0;
  const discovery = createReleaseDiscovery({ now: () => now, fetcher: async () => { calls++; if (failing) throw new TypeError("sensitive network details"); return Response.json(release("v1.0.4")); } });
  await discovery.check(); now += discoveryTtlMs; failing = true;
  for (const delay of [30_000, 60_000, 120_000, 240_000, 480_000, 900_000, 900_000]) {
    const result = await discovery.check(); assert.equal(result.retryAt, now + delay); assert.equal(result.code, "network");
    assert.equal(result.checkedAt, 100_000); assert.equal(result.attemptedAt, now); assert.equal(result.fresh, false);
    assert.equal(result.release?.tag_name, "v1.0.4"); assert.equal(JSON.stringify(result).includes("sensitive"), false);
    await discovery.check(); now += delay;
  }
  assert.equal(calls, 8); failing = false; assert.equal((await discovery.check()).fresh, true);
});

test("discovery aborts timeouts and rejects redirects, malformedJSON and incomplete releases", async () => {
  const stalled = createReleaseDiscovery({ timeoutMs: 10, fetcher: async (_url, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new Error("abort")), { once: true });
  }) });
  assert.equal((await stalled.check()).code, "timeout");
  for (const result of [Response.json(release(), { status: 302, headers: { location: "https://evil.test" } }), new Response("{"), Response.json({ ...release(), assets: [] }), Response.json({ ...release(), prerelease: true })]) {
    let calls = 0;
    const discovery = createReleaseDiscovery({ fetcher: async () => { calls++; return result; } });
    const checked = await discovery.check(); assert.equal(checked.fresh, false); assert.equal(calls, 1);
    assert.equal(checked.code, result.status === 302 ? "provider_unavailable" : "invalid_release");
  }
});

test("release discovery route authenticates before provider access and cannot authorize stale preparation", async () => {
  const env = environment(); env.RELEASE_VERSION = "1.0.3";
  await withGitHub(async (calls) => {
    const url = "https://api.test/admin/releases/latest?url=https://evil.test";
    assert.equal((await worker.fetch(new Request(url), env)).status, 401);
    const codec = createSessionCodec(secret);
    const operator = `lancerlogin_session=${await codec.issue({ userId: "operator", role: "operator" })}`;
    assert.equal((await worker.fetch(new Request(url, { headers: { cookie: operator } }), env)).status, 403);
    assert.equal(calls.length, 0);
    const cookie = `lancerlogin_session=${await codec.issue({ userId: "admin", role: "admin" })}`;
    const response = await worker.fetch(new Request(url, { headers: { cookie } }), env);
    assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal((await response.json()).fresh, true); assert.equal(calls.length, 1);
    // Discovery's display cache must not be used by preparation. The current feed here is older than installed.
    await assert.rejects(prepareWebUpdate(env), { code: "already_current" });
    assert.equal(calls.filter((call) => call.url === officialReleaseUrl).length, 2);
    assert.equal(await latestUpdate(env), null);
  });
});

test("release discovery route forces a GitHub read only for an Admin's Check for updates", async () => {
  const env = environment(); env.RELEASE_VERSION = "1.0.3";
  const seen: Array<{ force?: boolean } | undefined> = []; const original = releaseDiscovery.check;
  releaseDiscovery.check = (credential, options) => { seen.push(options); return original(credential, options); };
  try {
    await withGitHub(async () => {
      const codec = createSessionCodec(secret);
      const admin = `lancerlogin_session=${await codec.issue({ userId: "admin", role: "admin" })}`;
      const operator = `lancerlogin_session=${await codec.issue({ userId: "operator", role: "operator" })}`;
      const get = (query: string, cookie?: string, target = env) => worker.fetch(new Request(`https://api.test/admin/releases/latest${query}`, { headers: cookie ? { cookie } : {} }), target);
      assert.equal((await get("?refresh=now")).status, 401);
      assert.equal((await get("?refresh=now", operator)).status, 403);
      assert.deepEqual(seen, [], "the flag is read only after Admin authentication");
      const forced = await get("?refresh=now", admin); assert.equal(forced.status, 200);
      const body = await forced.json() as { refreshAfterMs?: number; checkedAgeMs?: number };
      assert.ok(typeof body.refreshAfterMs === "number" && body.refreshAfterMs >= 0 && body.refreshAfterMs <= discoveryForcedFloorMs);
      assert.ok(typeof body.checkedAgeMs === "number" && body.checkedAgeMs >= 0);
      for (const query of ["", "?refresh=1", "?refresh=later"]) assert.equal((await get(query, admin)).status, 200);
      assert.deepEqual(seen, [{ force: true }, { force: false }, { force: false }, { force: false }]);
      // Without the web-update credential the dashboard learns no early refresh time.
      const anonymous = { ...env, WEB_UPDATE_TOKEN: undefined } as unknown as Env;
      assert.equal(Object.hasOwn(await (await get("?refresh=now", admin, anonymous)).json() as object, "refreshAfterMs"), false);
    });
  } finally { releaseDiscovery.check = original; }
});

test("v1.0.4 preparation still pins a commit, requires its backup and dispatches exactly once", async () => {
  const env = environment(); env.RELEASE_VERSION = "1.0.3";
  const previous = globalThis.fetch; let dispatches = 0;
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    if (path.endsWith("/releases/latest")) return Response.json(release("v1.0.4"));
    if (path.endsWith("/commits/v1.0.4")) return Response.json({ sha });
    if (path.endsWith("/dispatches")) { dispatches++; assert.equal(JSON.parse(String(init?.body)).inputs.release_sha, sha); return Response.json({ workflow_run_id: 123 }); }
    if (path.includes("/workflows/")) return Response.json({ state: "active", path: ".github/workflows/upgrade-web.yml" });
    return Response.json({ private: true });
  };
  try {
    const view = await prepareWebUpdate(env, "admin"); const id = view.request!.requestId;
    assert.equal(view.request!.targetTag, "v1.0.4"); assert.equal(view.request!.targetCommit, sha);
    await assert.rejects(startWebUpdate(env, { requestId: id, backupSaved: true }), { code: "backup_required" });
    await recordUpdateBackup(env, id);
    await assert.rejects(startWebUpdate(env, { requestId: id, backupSaved: false }), { code: "backup_required" });
    await Promise.all([startWebUpdate(env, { requestId: id, backupSaved: true }), startWebUpdate(env, { requestId: id, backupSaved: true })]);
    assert.equal(dispatches, 1);
  } finally { globalThis.fetch = previous; }
});
test("simultaneous prepare/start and replay dispatch only one fixed request", async () => {
  const database = new D1(); const env = environment(database);
  await withGitHub(async (calls) => {
    await Promise.all([prepareWebUpdate(env, "admin"), prepareWebUpdate(env, "admin")]);
    assert.equal(database.sqlite.prepare("SELECT COUNT(*) AS n FROM web_update_requests").get()?.n, 1);
    const row = (await latestUpdate(env))!;
    await assert.rejects(startWebUpdate(env, { requestId: row.id, backupSaved: true }), { code: "backup_required" });
    await recordUpdateBackup(env, row.id);
    await Promise.all([startWebUpdate(env, { requestId: row.id, backupSaved: true }, "admin"), startWebUpdate(env, { requestId: row.id, backupSaved: true }, "admin")]);
    await startWebUpdate(env, { requestId: row.id, backupSaved: true }, "admin");
    assert.equal(database.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'web_update.prepared'").get()?.n, 1);
    assert.equal(database.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'web_update.started'").get()?.n, 1);
    const outbound = calls.filter((call) => call.url.endsWith("/dispatches")); assert.equal(outbound.length, 1);
    assert.deepEqual(JSON.parse(String(outbound[0]!.init?.body)), { ref: "main", inputs: { request_id: row.id, release_tag: "v1.0.0", release_sha: sha } });
    for (const call of calls.filter((entry) => entry.url.includes("/repos/isriah/LancerLogin"))) assert.equal(new Headers(call.init?.headers).get("authorization"), "Bearer synthetic-token");
    assert.equal(JSON.stringify(await latestUpdate(env)).includes("synthetic-token"), false);
  });
});
test("ambiguous dispatch reconciles exact request title; no blind redispatch", async () => {
  const env = environment(); let id = "";
  await withGitHub(async () => { const row = await prepared(env); id = row.id; await recordUpdateBackup(env, id); await startWebUpdate(env, { requestId: id, backupSaved: true }); await startWebUpdate(env, { requestId: id, backupSaved: true }); }, async () => { throw new Error("lost response"); });
  assert.equal((await latestUpdate(env))?.error_code, "dispatch_ambiguous");
  await withGitHub(async (calls) => { await webUpdateStatus(env); assert.equal(calls.some((call) => call.url.endsWith("/dispatches")), false); }, undefined, { workflow_runs: [{ id: 123, display_title: `LancerLogin web update ${id}`, path: ".github/workflows/upgrade-web.yml" }], display_title: `LancerLogin web update ${id}`, path: ".github/workflows/upgrade-web.yml", event: "workflow_dispatch", status: "queued" });
  assert.equal((await latestUpdate(env))?.run_id, "123");
});
test("definite credential rejection retains safe diagnostic and one-way request", async () => {
  const env = environment();
  await withGitHub(async (calls) => { const row = await prepared(env); await recordUpdateBackup(env, row.id); await startWebUpdate(env, { requestId: row.id, backupSaved: true }); await startWebUpdate(env, { requestId: row.id, backupSaved: true }); assert.equal(calls.filter((call) => call.url.endsWith("/dispatches")).length, 1); }, async () => new Response(null, { status: 401 }));
  assert.equal((await latestUpdate(env))?.error_code, "dispatch_credential_rejected");
  assert.equal((await latestUpdate(env))?.state, "failed");
  // The rejection is reported in setup readiness until GitHub accepts the token again.
  resetControllerCache();
  await withGitHub(async () => { assert.equal((await webUpdateStatus(env)).setup.dispatchCredential.state, "expiring"); });
  resetCredentialObservations();
});

test("a 401 from GitHub during preparation surfaces the fixed rejected-credential code", async () => {
  const env = environment(); const previous = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 401 });
  try { await assert.rejects(prepareWebUpdate(env), { code: "dispatch_credential_rejected" }); }
  finally { globalThis.fetch = previous; }
  resetControllerCache();
  globalThis.fetch = async () => new Response(null, { status: 401 });
  try { assert.equal((await webUpdateStatus(env)).setup.dispatchCredential.state, "rejected"); }
  finally { globalThis.fetch = previous; resetCredentialObservations(); resetControllerCache(); }
});

test("a dispatch credential without an expiry is usable and reported as non-expiring", async () => {
  const env = environment(); delete env.WEB_UPDATE_TOKEN_EXPIRES_AT;
  await withGitHub(async () => {
    assert.equal((await prepareWebUpdate(env)).request?.targetTag, "v1.0.0");
    resetControllerCache();
    assert.deepEqual((await webUpdateStatus(env)).setup.dispatchCredential, { state: "ready", expiresAt: null });
  });
  // An unreadable configured expiry still fails closed.
  await assert.rejects(prepareWebUpdate({ ...environment(), WEB_UPDATE_TOKEN_EXPIRES_AT: "soon" }), { code: "credential_expired" });
  resetControllerCache();
});

test("setup readiness reports a missing credential without failing status or calling GitHub", async () => {
  const env = environment(); delete env.WEB_UPDATE_TOKEN; delete env.WEB_UPDATE_TOKEN_EXPIRES_AT;
  await withGitHub(async (calls) => {
    const status = await webUpdateStatus(env);
    assert.deepEqual(status.setup, { repository: "example/private-install", credential: { state: "missing", expiresAt: null, source: "none", verifiedAt: null, removed: false, unreadable: false, selection: "none", savedWithoutContents: false, moduleChanges: "not_set_up" }, dispatchCredential: { state: "missing", expiresAt: null }, selectionCredential: { state: "missing", expiresAt: null }, controller: "unknown", workflow: "unknown",
      repositoryFiles: { state: "unknown", release: "v0.24.0", outdated: [], pullRequest: null }, refreshRun: { state: "unknown", runUrl: null, finishedAt: null, code: null, reason: null, failedStep: null } });
    assert.equal(status.request, null); assert.equal(calls.length, 0);
    await assert.rejects(prepareWebUpdate(env), { code: "credential_required" });
  });
  assert.equal((await webUpdateStatus({ ...env, UPDATE_REPOSITORY: undefined })).setup.repository, null);
});

test("setup readiness warns within 14 days and reports the controller version from one cached check", async () => {
  const env = environment(); env.WEB_UPDATE_TOKEN_EXPIRES_AT = new Date(Date.now() + 3 * 86_400_000).toISOString();
  env.MODULE_SELECTION_TOKEN = "synthetic-selection-token";
  const previous = globalThis.fetch; let probes = 0; let name = updateChannelControllerName; let status = 200;
  // Only the controller probe is counted; the repository file and refresh run checks have their own tests.
  globalThis.fetch = async (url) => { if (!/\/actions\/workflows\/upgrade-web\.yml$/.test(String(url))) return new Response(null, { status: 404 }); probes++; return status === 200 ? Response.json({ state: "active", path: ".github/workflows/upgrade-web.yml", name }) : new Response(null, { status }); };
  try {
    resetControllerCache();
    const setup = (await webUpdateStatus(env)).setup;
    assert.equal(setup.dispatchCredential.state, "expiring"); assert.equal(setup.dispatchCredential.expiresAt, env.WEB_UPDATE_TOKEN_EXPIRES_AT);
    assert.deepEqual(setup.selectionCredential, { state: "ready", expiresAt: null });
    assert.equal(setup.controller, "current");
    name = "Upgrade LancerLogin web"; await webUpdateStatus(env); assert.equal(probes, 1);
    resetControllerCache(); assert.equal((await webUpdateStatus(env)).setup.controller, "upgrade_required");
    status = 404; resetControllerCache(); assert.equal((await webUpdateStatus(env)).setup.controller, "missing");
    env.WEB_UPDATE_TOKEN_EXPIRES_AT = new Date(Date.now() - 1).toISOString();
    resetControllerCache(); const expired = (await webUpdateStatus(env)).setup;
    assert.equal(expired.dispatchCredential.state, "expired"); assert.equal(expired.controller, "unknown"); assert.equal(probes, 3);
  } finally { globalThis.fetch = previous; resetControllerCache(); }
});

test("GitHub's token expiration header refines a credential configured without an expiry", async () => {
  const env = environment(); delete env.WEB_UPDATE_TOKEN_EXPIRES_AT;
  const soon = new Date(Date.now() + 2 * 3_600_000); soon.setUTCMilliseconds(0);
  const header = `${soon.toISOString().slice(0, 10)} ${soon.toISOString().slice(11, 19)} UTC`;
  assert.equal(parseGitHubExpiration(header), soon.getTime());
  assert.equal(parseGitHubExpiration("2026-11-29 05:00:00 -0700"), Date.parse("2026-11-29T12:00:00Z"));
  assert.equal(parseGitHubExpiration("next week"), undefined);
  const previous = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ private: true }, { headers: { [expirationHeader]: header } });
  try {
    resetControllerCache();
    assert.deepEqual((await webUpdateStatus(env)).setup.dispatchCredential, { state: "expiring", expiresAt: soon.toISOString() });
    // The observed expiry now applies the 24-hour safety margin.
    await assert.rejects(prepareWebUpdate(env), { code: "credential_expiring" });
  } finally { globalThis.fetch = previous; resetCredentialObservations(); resetControllerCache(); }
});

test("dispatch permission, rate-limit and validation responses remain distinct definite failures", async () => {
  for (const scenario of [
    { status: 403, headers: {}, code: "credential_permission" },
    { status: 429, headers: { "retry-after": "60" }, code: "cooldown" },
    { status: 422, headers: {}, code: "workflow_invalid" },
  ]) {
    const env = environment(); let result: Awaited<ReturnType<typeof startWebUpdate>> | undefined;
    await withGitHub(async () => {
      const row = await prepared(env); await recordUpdateBackup(env, row.id);
      result = await startWebUpdate(env, { requestId: row.id, backupSaved: true });
    }, async () => new Response(null, { status: scenario.status, headers: scenario.headers }));
    assert.equal((await latestUpdate(env))?.state, "failed"); assert.equal((await latestUpdate(env))?.error_code, scenario.code);
    assert.ok(result); assert.equal(result.activeRequest, null); assert.equal(result.latestCompletedRequest?.errorCode, scenario.code);
  }
});

test("prepare requires a full credential safety margin", async () => {
  const env = environment(); env.WEB_UPDATE_TOKEN_EXPIRES_AT = new Date(Date.now() + updateCredentialMinimumValidityMs - 1_000).toISOString();
  await assert.rejects(prepareWebUpdate(env), { code: "credential_expiring" });
});
test("credential expiry, selectors, expiration and cross-installation IDs fail closed", async () => {
  const env = environment(); await assert.rejects(prepareWebUpdate({ ...env, WEB_UPDATE_TOKEN_EXPIRES_AT: "2020-01-01" }), { code: "credential_expired" });
  await withGitHub(async () => { const row = await prepared(env); await assert.rejects(startWebUpdate(env, { requestId: row.id, repository: "hostile/repo", backupSaved: true }), { code: "invalid_request" });
    await assert.rejects(startWebUpdate(env, { requestId: "11111111-1111-1111-1111-111111111111", backupSaved: true }), { code: "request_missing" });
    (env.DB as unknown as D1).sqlite.prepare("UPDATE web_update_requests SET expires_at = '2020-01-01' WHERE id = ?").run(row.id);
    await assert.rejects(startWebUpdate(env, { requestId: row.id, backupSaved: true }), { code: "request_expired" }); });
});
test("status preserves workflow-finalized success and never succeeds from GitHub alone", async () => {
  for (const finalized of [false, true]) {
    const database = new D1(); const env = environment(database); let id = "";
    await withGitHub(async () => { const row = await prepared(env); id = row.id; await recordUpdateBackup(env, id); await startWebUpdate(env, { requestId: id, backupSaved: true }); });
    database.sqlite.prepare("UPDATE web_update_requests SET executor_run_id = '123', state = ?, maintenance = ? WHERE id = ?").run(finalized ? "succeeded" : "verifying", finalized ? 0 : 1, id);
    await withGitHub(async () => { const result = await webUpdateStatus(env); assert.equal(result.request?.reloadReady, finalized); }, undefined, { path: ".github/workflows/upgrade-web.yml", display_title: `LancerLogin web update ${id}`, event: "workflow_dispatch", status: "completed", conclusion: "success" });
    assert.equal((await latestUpdate(env))?.state, finalized ? "succeeded" : "recovery_required");
  }
});
test("waiting approval, poll admission and safe preflight failure are durable", async () => {
  const database = new D1(); const env = environment(database); let id = "";
  await withGitHub(async () => { const row = await prepared(env); id = row.id; await recordUpdateBackup(env, id); await startWebUpdate(env, { requestId: id, backupSaved: true }); });
  const identity = { path: ".github/workflows/upgrade-web.yml", display_title: `LancerLogin web update ${id}`, event: "workflow_dispatch" };
  await withGitHub(async (calls) => { await Promise.all([webUpdateStatus(env), webUpdateStatus(env)]); assert.equal(calls.length, 1); }, undefined, { ...identity, status: "waiting" });
  assert.equal((await latestUpdate(env))?.state, "awaiting_approval");
  database.sqlite.exec("UPDATE web_update_requests SET last_poll_at = NULL");
  await withGitHub(async () => { await webUpdateStatus(env); }, undefined, { ...identity, status: "completed", conclusion: "failure" });
  assert.equal((await latestUpdate(env))?.state, "failed"); assert.equal((await latestUpdate(env))?.error_code, "preflight_failed");
});
test("unresolved dispatch retains recovery lock and never permits another active request", async () => {
  const database = new D1(); const env = environment(database);
  await withGitHub(async () => { const row = await prepared(env); await recordUpdateBackup(env, row.id); await startWebUpdate(env, { requestId: row.id, backupSaved: true }); }, async () => { throw new Error("uncertain"); });
  database.sqlite.exec("UPDATE web_update_requests SET started_at = '2020-01-01'");
  await withGitHub(async (calls) => { await webUpdateStatus(env); const result = await prepareWebUpdate(env); assert.equal(result.request?.state, "recovery_required"); assert.equal(calls.length, 1); });
  assert.equal((await latestUpdate(env))?.error_code, "dispatch_unresolved");
  assert.equal(database.sqlite.prepare("SELECT COUNT(*) AS n FROM web_update_requests").get()?.n, 1);
});
test("Worker binds the backup download to the request and maintenance keeps login available", async () => {
  const database = new D1(); const env = environment(database);
  const cookie = `lancerlogin_session=${await createSessionCodec(secret).issue({ userId: "admin", role: "admin" })}`;
  await withGitHub(async () => {
    const row = await prepared(env);
    const backup = await worker.fetch(new Request(`https://api.test/admin/data/backup?scope=installation&updateRequestId=${row.id}`, { headers: { cookie } }), env);
    assert.equal(backup.status, 200); assert.equal((await latestUpdate(env))?.backup_exported_at != null, true);
    const start = await worker.fetch(new Request("https://api.test/admin/web-updates/start", { method: "POST", headers: { cookie, origin: env.ALLOWED_ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ requestId: row.id, backupSaved: true }) }), env);
    assert.equal(start.status, 202);
  });
  database.sqlite.exec("UPDATE web_update_requests SET maintenance = 1, state = 'recovery_required'");
  const login = await worker.fetch(new Request("https://api.test/auth/local", { method: "POST" }), env);
  assert.equal(login.status, 415); // Authentication/content boundary remains reachable, not maintenance503.
  // So does the salt lookup that comes before every local sign-in.
  assert.equal((await worker.fetch(new Request("https://api.test/auth/local/params", { method: "POST" }), env)).status, 415);
});
test("Worker uses current Admin role, origin and strict no-selector prepare", async () => {
  const database = new D1(); const env = environment(database);
  const adminCookie = `lancerlogin_session=${await createSessionCodec(secret).issue({ userId: "admin", role: "admin" })}`;
  const request = (body: object, origin = env.ALLOWED_ORIGIN, cookie = adminCookie) => new Request("https://api.test/admin/web-updates/prepare", { method: "POST", headers: { "content-type": "application/json", origin, cookie }, body: JSON.stringify(body) });
  assert.equal((await worker.fetch(request({}, env.ALLOWED_ORIGIN, ""), env)).status, 401);
  assert.equal((await worker.fetch(request({}, "https://hostile.test"), env)).status, 403);
  assert.equal((await worker.fetch(request({ release: "v12.0.0" }), env)).status, 400);
  database.sqlite.exec("UPDATE users SET role = 'operator' WHERE id = 'admin'");
  assert.equal((await worker.fetch(request({}), env)).status, 403);
});

test("installation maintenance pauses cron and the production durable scheduler without updater configuration", async () => {
  const database = new D1(); const env = environment(database);
  await withGitHub(async () => { await prepared(env); });
  database.sqlite.exec("UPDATE web_update_requests SET state='recovery_required', maintenance=1");
  delete env.UPDATE_REPOSITORY;
  const before = database.sqlite.prepare("SELECT total_changes() AS n").get();
  await worker.scheduled({ cron: "*/5 * * * *" }, env);
  assert.deepEqual(database.sqlite.prepare("SELECT total_changes() AS n").get(), before);
  env.PLATFORM_SCHEDULER_MODE = "durable";
  env.PLATFORM_SCHEDULER = { idFromName: (name: string) => name, get: () => ({ fetch: async () => Response.json({}) }) };
  let alarm: number | null = null, writes = 0;
  // A poked job is due now, but maintenance holds it: the slice changes nothing and retries in 30 seconds.
  const scheduler = new PlatformScheduler({ storage: {
    get: async <T>(key: string) => (key === "pokes" ? { "core.discord-commands": Date.now() - 1_000 } : undefined) as T,
    put: async () => { writes++; },
    getAlarm: async () => alarm, setAlarm: async value => { alarm = value; }, deleteAlarm: async () => { alarm = null; },
  } }, env);
  await scheduler.alarm();
  assert.equal(writes, 0); assert.ok(alarm! > Date.now() + 25_000);
  // The cron is then only a watchdog and changes nothing in D1.
  await worker.scheduled({ cron: "*/5 * * * *" }, env);
  assert.deepEqual(database.sqlite.prepare("SELECT total_changes() AS n").get(), before);
  const login = await worker.fetch(new Request("https://api.test/auth/local", { method: "POST" }), env);
  assert.equal(login.status, 415);
  const blocked = await worker.fetch(new Request("https://api.test/kiosk/attendance", { method: "POST" }), env);
  assert.equal(blocked.status, 503);
  database.sqlite.exec("UPDATE web_update_requests SET maintenance=0");
  assert.notEqual((await worker.fetch(new Request("https://api.test/kiosk/attendance", { method: "POST" }), env)).status, 503);
});
test("operational locks survive category backup/delete and kiosk scans retry503 across restart", async () => {
  const database = new D1(); const env = environment(database);
  await withGitHub(async () => { await prepared(env); });
  database.sqlite.exec("UPDATE web_update_requests SET state = 'recovery_required', maintenance = 1");
  delete env.UPDATE_REPOSITORY;
  const temp = await mkdtemp(join(tmpdir(), "ll-synthetic-queue-")); const config = { apiUrl: "https://api.test", kioskToken: "synthetic" };
  const event = { eventId: "synthetic-event", memberId: "synthetic-member", occurredAt: new Date().toISOString() };
  try {
    const queue = createFileQueue(join(temp, "queue.json")); await queue.enqueue(event);
    const fetchImpl = async (url: string, init: RequestInit) => worker.fetch(new Request(url, init), env);
    assert.deepEqual(await queue.flush((scan: typeof event) => sendAttendance(config, scan, { fetchImpl })), []);
    const restarted = createFileQueue(join(temp, "queue.json")); assert.equal((await restarted.pending()).length, 1);
    assert.deepEqual(await restarted.flush((scan: typeof event) => sendAttendance(config, scan, { fetchImpl: async () => Response.json({ accepted: true, eventId: scan.eventId }) })), [event.eventId]);
    const response = await worker.fetch(new Request("https://api.test/kiosk/attendance", { method: "POST" }), env); assert.equal(response.status, 503); assert.equal(response.headers.get("retry-after"), "30");
    const cookie = `lancerlogin_session=${await createSessionCodec(secret).issue({ userId: "admin", role: "admin" })}`;
    const backup = await worker.fetch(new Request("https://api.test/admin/data/backup?scope=installation", { headers: { cookie } }), env);
    assert.equal(backup.status, 200); const content = await backup.json(); assert.equal("web_update_requests" in content.tables, false); assert.equal(JSON.stringify(content).includes("synthetic-token"), false);
    database.sqlite.exec("DELETE FROM installations WHERE id = 'primary'");
    assert.equal((await latestUpdate(env))?.state, "recovery_required");
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test("Check again rereads the setup checks from GitHub for an Admin on the dashboard origin, at most once every 30 seconds", async (t) => {
  const database = new D1(); const env = environment(database);
  const codec = createSessionCodec(secret);
  const adminCookie = `lancerlogin_session=${await codec.issue({ userId: "admin", role: "admin" })}`;
  const recheck = (body: object = {}, origin = env.ALLOWED_ORIGIN, cookie = adminCookie) => worker.fetch(new Request("https://api.test/admin/web-updates/setup/recheck", { method: "POST", headers: { "content-type": "application/json", origin, cookie }, body: JSON.stringify(body) }), env);
  const previous = globalThis.fetch; let runs: object[] = []; let probes = 0;
  globalThis.fetch = async (url) => {
    const path = String(url).replace("https://api.github.com", ""); probes++;
    if (path.includes("/refresh-web-update-credential.yml/runs")) return Response.json({ workflow_runs: runs });
    if (path.includes("/actions/workflows/upgrade-web.yml")) return Response.json({ state: "active", path: ".github/workflows/upgrade-web.yml", name: updateChannelControllerName });
    return new Response(null, { status: 404 });
  };
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    resetControllerCache();
    assert.equal((await webUpdateStatus(env)).setup.refreshRun.state, "none");
    // A run finishes on GitHub; status keeps answering from the two-minute cache.
    runs = [{ id: 7, status: "completed", conclusion: "success", updated_at: "2026-10-29T15:00:00Z" }]; probes = 0;
    assert.equal((await webUpdateStatus(env)).setup.refreshRun.state, "none"); assert.equal(probes, 0);
    assert.equal((await recheck({}, env.ALLOWED_ORIGIN, "")).status, 401);
    assert.equal((await recheck({}, env.ALLOWED_ORIGIN, `lancerlogin_session=${await codec.issue({ userId: "operator", role: "operator" })}`)).status, 403);
    assert.equal((await recheck({}, "https://hostile.test")).status, 403);
    assert.equal((await recheck({ refresh: true })).status, 400);
    assert.equal(probes, 0, "refused checks never reach GitHub");
    const first = await recheck();
    assert.equal(first.status, 200);
    const { setup } = await first.json() as { setup: { refreshRun: { state: string; runUrl: string } } };
    assert.equal(setup.refreshRun.state, "succeeded"); assert.equal(setup.refreshRun.runUrl, "https://github.com/example/private-install/actions/runs/7");
    assert.ok(probes > 0); const afterFirst = probes;
    // The recheck refreshed the cache, so ordinary status reads see the new state too.
    assert.equal((await webUpdateStatus(env)).setup.refreshRun.state, "succeeded"); assert.equal(probes, afterFirst);
    // Within 30 seconds another Check again answers from the cache without calling GitHub.
    runs = [{ id: 8, status: "completed", conclusion: "cancelled", updated_at: "2026-10-29T15:05:00Z" }];
    t.mock.timers.tick(29_000);
    assert.equal((await (await recheck()).json()).setup.refreshRun.state, "succeeded"); assert.equal(probes, afterFirst);
    // After it, Check again skips the still-valid two-minute cache.
    t.mock.timers.tick(1_000);
    const later = (await (await recheck()).json()).setup.refreshRun;
    assert.equal(later.state, "failed"); assert.equal(later.code, "run_cancelled"); assert.ok(probes > afterFirst);
  } finally { globalThis.fetch = previous; resetControllerCache(); }
});

test("Update repository files: an Admin on the dashboard origin opens the pull request, it is audited and status reports it", async () => {
  const database = new D1(); const env = environment(database); env.RELEASE_VERSION = "2.0.1";
  const codec = createSessionCodec(secret);
  const adminCookie = `lancerlogin_session=${await codec.issue({ userId: "admin", role: "admin" })}`;
  const request = (body: object | string = {}, origin = env.ALLOWED_ORIGIN, cookie = adminCookie) => new Request("https://api.test/admin/web-updates/repository-files", { method: "POST", headers: { "content-type": "application/json", origin, cookie }, body: typeof body === "string" ? body : JSON.stringify(body) });
  const text = "name: Upgrade LancerLogin web (update channels v2)\n";
  const sha1 = (value: string) => { const bytes = new TextEncoder().encode(value); return import("node:crypto").then(({ createHash }) => createHash("sha1").update(Buffer.concat([Buffer.from(`blob ${bytes.byteLength}\0`), bytes])).digest("hex")); };
  const releaseSha = await sha1(text);
  const previous = globalThis.fetch; const calls: Array<{ url: string; method?: string }> = []; let pullOpen = false;
  globalThis.fetch = async (url, init) => {
    const path = String(url).replace("https://api.github.com", ""); calls.push({ url: path, method: init?.method });
    if (path.startsWith("/repos/isriah/LancerLogin/contents/.github/workflows?ref=v2.0.1")) return Response.json([{ type: "file", path: ".github/workflows/upgrade-web.yml", sha: releaseSha }]);
    // main, and the exact commit the branch is built on.
    if (path.startsWith("/repos/example/private-install/contents/.github/workflows?ref=")) return Response.json([{ type: "file", path: ".github/workflows/upgrade-web.yml", sha: "e".repeat(40) }]);
    if (path.includes("/contents/")) return Response.json([]);
    if (path === `/repos/isriah/LancerLogin/git/blobs/${releaseSha}`) return Response.json({ encoding: "base64", content: Buffer.from(text).toString("base64") });
    if (path.startsWith("/repos/example/private-install/pulls")) return init?.method === "POST" ? (pullOpen = true, Response.json({ number: 3 }, { status: 201 })) : Response.json(pullOpen ? [{ number: 3 }] : []);
    if (path === "/repos/example/private-install/git/ref/heads/main") return Response.json({ object: { sha: "a".repeat(40) } });
    if (path === `/repos/example/private-install/git/commits/${"a".repeat(40)}`) return Response.json({ tree: { sha: "b".repeat(40) } });
    if (path === "/repos/example/private-install/git/trees") return Response.json({ sha: "c".repeat(40) }, { status: 201 });
    if (path === "/repos/example/private-install/git/commits") return Response.json({ sha: "d".repeat(40) }, { status: 201 });
    if (path === "/repos/example/private-install/git/refs") return Response.json({}, { status: 201 });
    if (path.includes("/refresh-web-update-credential.yml/runs")) return Response.json({ workflow_runs: [] });
    if (path.includes("/actions/workflows/upgrade-web.yml")) return Response.json({ state: "active", path: ".github/workflows/upgrade-web.yml", name: updateChannelControllerName });
    return new Response(null, { status: 404 });
  };
  try {
    resetControllerCache();
    const before = (await webUpdateStatus(env)).setup;
    assert.deepEqual(before.repositoryFiles, { state: "outdated", release: "v2.0.1", outdated: [".github/workflows/upgrade-web.yml"], pullRequest: null });
    assert.equal(before.refreshRun.state, "none");
    calls.length = 0;
    assert.equal((await worker.fetch(request({}, env.ALLOWED_ORIGIN, ""), env)).status, 401);
    assert.equal((await worker.fetch(request({}, env.ALLOWED_ORIGIN, `lancerlogin_session=${await codec.issue({ userId: "operator", role: "operator" })}`), env)).status, 403);
    assert.equal((await worker.fetch(request({}, "https://hostile.test"), env)).status, 403);
    assert.equal((await worker.fetch(request({ files: ["lancerlogin.modules.json"] }), env)).status, 400);
    assert.equal(calls.length, 0, "refused requests never reach GitHub");
    const created = await worker.fetch(request(), env);
    assert.equal(created.status, 201);
    assert.deepEqual(await created.json(), { pullRequest: { number: 3, url: "https://github.com/example/private-install/pull/3" }, created: true, release: "v2.0.1", files: [".github/workflows/upgrade-web.yml"] });
    const audit = database.sqlite.prepare("SELECT actor_user_id AS actor, target_id AS target, metadata_json AS metadata FROM audit_log WHERE action = 'web_update.repository_files_proposed'").all() as Array<{ actor: string; target: string; metadata: string }>;
    assert.deepEqual(audit.map((row) => ({ ...row, metadata: JSON.parse(row.metadata) })), [{ actor: "admin", target: "example/private-install", metadata: { release: "v2.0.1", changed: [".github/workflows/upgrade-web.yml"], removed: [], pullRequest: 3 } }]);
    // The proposal clears the cached comparison, so status shows the open pull request at once.
    assert.deepEqual((await webUpdateStatus(env)).setup.repositoryFiles.pullRequest, { number: 3, url: "https://github.com/example/private-install/pull/3" });
    const again = await worker.fetch(request(), env);
    assert.equal(again.status, 200); assert.equal((await again.json()).created, false);
    // A refusal names the permission to add.
    pullOpen = false;
    const fetchWith = globalThis.fetch;
    globalThis.fetch = async (url, init) => String(url).endsWith("/git/trees") ? new Response(JSON.stringify({ message: "Resource not accessible by personal access token" }), { status: 403 }) : fetchWith(url, init);
    const denied = await worker.fetch(request(), env);
    assert.equal(denied.status, 403); assert.equal((await denied.json()).code, "repository_files_contents_permission");
  } finally { globalThis.fetch = previous; resetControllerCache(); }
});

test("Update repository files: the audit entry for the launcher's transition pull request lists what it adds apart from what it removes", async () => {
  const database = new D1(); const env = environment(database); env.RELEASE_VERSION = "2.1.0";
  const codec = createSessionCodec(secret);
  const request = new Request("https://api.test/admin/web-updates/repository-files", { method: "POST", headers: { "content-type": "application/json", origin: env.ALLOWED_ORIGIN, cookie: `lancerlogin_session=${await codec.issue({ userId: "admin", role: "admin" })}` }, body: "{}" });
  const text = "name: LancerLogin\n";
  const bytes = new TextEncoder().encode(text);
  const launcherSha = (await import("node:crypto")).createHash("sha1").update(Buffer.concat([Buffer.from(`blob ${bytes.byteLength}\0`), bytes])).digest("hex");
  const launcher = ".github/workflows/lancerlogin.yml"; const retired = [".github/workflows/refresh-web-update-credential.yml", ".github/workflows/upgrade-web.yml"];
  const previous = globalThis.fetch; let pullOpen = false;
  globalThis.fetch = async (url, init) => {
    const path = String(url).replace("https://api.github.com", "");
    if (path.startsWith("/repos/isriah/LancerLogin/contents/.github/workflows?ref=v2.1.0")) return Response.json([{ type: "file", path: launcher, sha: launcherSha }]);
    // main, and the exact commit the branch is built on, still hold the earlier workflows.
    if (path.startsWith("/repos/example/private-install/contents/.github/workflows?ref=")) return Response.json([{ type: "file", path: retired[0], sha: "e".repeat(40) }, { type: "file", path: retired[1], sha: "f".repeat(40) }]);
    if (path.includes("/contents/")) return Response.json([]);
    if (path === `/repos/isriah/LancerLogin/git/blobs/${launcherSha}`) return Response.json({ encoding: "base64", content: Buffer.from(text).toString("base64") });
    if (path.startsWith("/repos/example/private-install/pulls")) return init?.method === "POST" ? (pullOpen = true, Response.json({ number: 4 }, { status: 201 })) : Response.json(pullOpen ? [{ number: 4 }] : []);
    if (path === "/repos/example/private-install/git/ref/heads/main") return Response.json({ object: { sha: "a".repeat(40) } });
    if (path === `/repos/example/private-install/git/commits/${"a".repeat(40)}`) return Response.json({ tree: { sha: "b".repeat(40) } });
    if (path === "/repos/example/private-install/git/trees") return Response.json({ sha: "c".repeat(40) }, { status: 201 });
    if (path === "/repos/example/private-install/git/commits") return Response.json({ sha: "d".repeat(40) }, { status: 201 });
    if (path === "/repos/example/private-install/git/refs") return Response.json({}, { status: 201 });
    return new Response(null, { status: 404 });
  };
  try {
    resetControllerCache();
    const created = await worker.fetch(request, env);
    assert.equal(created.status, 201);
    assert.deepEqual(await created.json(), { pullRequest: { number: 4, url: "https://github.com/example/private-install/pull/4" }, created: true, release: "v2.1.0", files: [launcher, ...retired], removed: retired });
    const audit = database.sqlite.prepare("SELECT metadata_json AS metadata FROM audit_log WHERE action = 'web_update.repository_files_proposed'").all() as Array<{ metadata: string }>;
    assert.deepEqual(audit.map((row) => JSON.parse(row.metadata)), [{ release: "v2.1.0", changed: [launcher], removed: retired, pullRequest: 4 }]);
  } finally { globalThis.fetch = previous; resetControllerCache(); }
});
test("Switch to the LancerLogin workflow: a token pending the switch opens the transition pull request with itself, within Workers Free's 50 subrequests, and status reports it after a reload", async () => {
  const database = new D1(); const env = environment(database); env.RELEASE_VERSION = "2.1.0";
  // The pasted token, saved pending the switch: it starts updates and opens this one pull request, never module commits.
  (env as unknown as { githubCredential: unknown }).githubCredential = { source: "stored", verifiedAt: null, removed: false, unreadable: false, selection: "none", savedWithoutContents: false, switchPending: true };
  const cookie = `lancerlogin_session=${await createSessionCodec(secret).issue({ userId: "admin", role: "admin" })}`;
  const text = "name: LancerLogin\n";
  const bytes = new TextEncoder().encode(text);
  const launcherSha = (await import("node:crypto")).createHash("sha1").update(Buffer.concat([Buffer.from(`blob ${bytes.byteLength}\0`), bytes])).digest("hex");
  const launcher = ".github/workflows/lancerlogin.yml"; const retired = [".github/workflows/refresh-web-update-credential.yml", ".github/workflows/upgrade-web.yml"];
  const previous = globalThis.fetch; let pullOpen = false; const calls: Array<{ path: string; authorization: string | null }> = [];
  globalThis.fetch = async (url, init) => {
    const path = String(url).replace("https://api.github.com", ""); calls.push({ path, authorization: new Headers(init?.headers).get("authorization") });
    if (path.startsWith("/repos/isriah/LancerLogin/contents/.github/workflows?ref=v2.1.0")) return Response.json([{ type: "file", path: launcher, sha: launcherSha }]);
    if (path.startsWith("/repos/example/private-install/contents/.github/workflows?ref=")) return Response.json([{ type: "file", path: retired[0], sha: "e".repeat(40) }, { type: "file", path: retired[1], sha: "f".repeat(40) }]);
    if (path.includes("/contents/")) return Response.json([]);
    if (path === `/repos/isriah/LancerLogin/git/blobs/${launcherSha}`) return Response.json({ encoding: "base64", content: Buffer.from(text).toString("base64") });
    if (path.startsWith("/repos/example/private-install/pulls")) return init?.method === "POST" ? (pullOpen = true, Response.json({ number: 12 }, { status: 201 })) : Response.json(pullOpen ? [{ number: 12 }] : []);
    if (path === "/repos/example/private-install/git/ref/heads/main") return Response.json({ object: { sha: "a".repeat(40) } });
    if (path === `/repos/example/private-install/git/commits/${"a".repeat(40)}`) return Response.json({ tree: { sha: "b".repeat(40) } });
    if (path === "/repos/example/private-install/git/trees") return Response.json({ sha: "c".repeat(40) }, { status: 201 });
    if (path === "/repos/example/private-install/git/commits") return Response.json({ sha: "d".repeat(40) }, { status: 201 });
    if (path === "/repos/example/private-install/git/refs") return Response.json({}, { status: 201 });
    if (path.includes("/actions/workflows/upgrade-web.yml")) return Response.json({ state: "active", path: ".github/workflows/upgrade-web.yml", name: updateChannelControllerName });
    return new Response(null, { status: 404 });
  };
  try {
    resetControllerCache();
    const created = await worker.fetch(new Request("https://api.test/admin/web-updates/repository-files", { method: "POST", headers: { "content-type": "application/json", origin: env.ALLOWED_ORIGIN, cookie }, body: "{}" }), env);
    assert.equal(created.status, 201);
    assert.deepEqual((await created.json() as { pullRequest: unknown }).pullRequest, { number: 12, url: "https://github.com/example/private-install/pull/12" });
    // Every private-repository call carries the saved token, and the whole button stays well inside 50 subrequests.
    assert.ok(calls.length <= 25, `${calls.length} GitHub requests`);
    assert.deepEqual([...new Set(calls.filter((call) => call.path.startsWith("/repos/example/")).map((call) => call.authorization))], ["Bearer synthetic-token"]);
    // After a reload the open pull request comes back from the repository files check: nothing needs storing.
    const status = await (await worker.fetch(new Request("https://api.test/admin/web-updates/status", { headers: { origin: env.ALLOWED_ORIGIN, cookie } }), env)).json() as { setup: { credential: { switchPending?: boolean }; repositoryFiles: { pullRequest: unknown; removed?: string[] } } };
    assert.equal(status.setup.credential.switchPending, true);
    assert.deepEqual(status.setup.repositoryFiles.pullRequest, { number: 12, url: "https://github.com/example/private-install/pull/12" });
    assert.deepEqual(status.setup.repositoryFiles.removed, retired);
    // Choosing the button again returns the same pull request.
    const again = await worker.fetch(new Request("https://api.test/admin/web-updates/repository-files", { method: "POST", headers: { "content-type": "application/json", origin: env.ALLOWED_ORIGIN, cookie }, body: "{}" }), env);
    assert.equal(again.status, 200); assert.equal((await again.json() as { created: boolean }).created, false);
    // The cached workflow checks belong to the pending token: once the switch is seen merged, the next read in any
    // isolate asks GitHub again instead of showing the earlier workflow for up to ten minutes.
    await webUpdateStatus(env); const cached = calls.length;
    await webUpdateStatus(env); assert.equal(calls.length, cached, "still pending: answered from the cache");
    (env as unknown as { githubCredential: { switchPending?: boolean } }).githubCredential.switchPending = undefined;
    await webUpdateStatus(env);
    assert.ok(calls.slice(cached).some((call) => call.path.includes("/actions/workflows/")), "the controller check is read again");
    assert.ok(calls.slice(cached).some((call) => call.path.startsWith("/repos/example/private-install/contents/.github/workflows?ref=")), "the repository files are read again");
  } finally { globalThis.fetch = previous; resetControllerCache(); }
});
test("Update repository files with a pasted token: refused while upgrade-web.yml would stay, allowed for the pull request that removes it, and never with the launcher disabled", async () => {
  const codec = createSessionCodec(secret);
  const cookie = `lancerlogin_session=${await codec.issue({ userId: "admin", role: "admin" })}`;
  const launcher = ".github/workflows/lancerlogin.yml"; const earlier = ".github/workflows/upgrade-web.yml";
  const { createHash } = await import("node:crypto");
  const blob = (text: string) => { const bytes = new TextEncoder().encode(text); return createHash("sha1").update(Buffer.concat([Buffer.from(`blob ${bytes.byteLength}\0`), bytes])).digest("hex"); };
  const origin = (source: "stored" | "legacy") => ({ source, verifiedAt: null, removed: false, unreadable: false, selection: source, savedWithoutContents: false });
  /** A deployment repository with upgrade-web.yml on main. The release ships the launcher from 2.1.0. */
  async function propose(version: string, source: "stored" | "legacy", launcherState?: string) {
    const database = new D1(); const env = environment(database); env.RELEASE_VERSION = version;
    (env as unknown as { githubCredential: unknown }).githubCredential = origin(source);
    const releaseFile = version === "2.1.0" ? { path: launcher, text: "name: LancerLogin\n" } : { path: earlier, text: "name: Upgrade LancerLogin web (update channels v2)\n" };
    const writes: string[] = []; const previous = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const path = String(url).replace("https://api.github.com", "");
      if (init?.method) writes.push(path);
      if (path.startsWith(`/repos/isriah/LancerLogin/contents/.github/workflows?ref=v${version}`)) return Response.json([{ type: "file", path: releaseFile.path, sha: blob(releaseFile.text) }]);
      if (path.startsWith("/repos/example/private-install/contents/.github/workflows?ref=")) return Response.json([{ type: "file", path: earlier, sha: "e".repeat(40) }]);
      if (path.includes("/contents/")) return Response.json([]);
      if (path === `/repos/isriah/LancerLogin/git/blobs/${blob(releaseFile.text)}`) return Response.json({ encoding: "base64", content: Buffer.from(releaseFile.text).toString("base64") });
      if (path === "/repos/example/private-install/actions/workflows/lancerlogin.yml") return launcherState ? Response.json({ state: launcherState, path: launcher }) : new Response(null, { status: 404 });
      if (path.startsWith("/repos/example/private-install/pulls")) return init?.method === "POST" ? Response.json({ number: 6 }, { status: 201 }) : Response.json([]);
      if (path === "/repos/example/private-install/git/ref/heads/main") return Response.json({ object: { sha: "a".repeat(40) } });
      if (path === `/repos/example/private-install/git/commits/${"a".repeat(40)}`) return Response.json({ tree: { sha: "b".repeat(40) } });
      if (path === "/repos/example/private-install/git/trees") return Response.json({ sha: "c".repeat(40) }, { status: 201 });
      if (path === "/repos/example/private-install/git/commits") return Response.json({ sha: "d".repeat(40) }, { status: 201 });
      if (path === "/repos/example/private-install/git/refs") return Response.json({}, { status: 201 });
      return new Response(null, { status: 404 });
    };
    try {
      resetControllerCache();
      const response = await worker.fetch(new Request("https://api.test/admin/web-updates/repository-files", { method: "POST", headers: { "content-type": "application/json", origin: env.ALLOWED_ORIGIN, cookie }, body: "{}" }), env);
      const body = await response.json() as { code?: string; error?: string; created?: boolean; removed?: string[] };
      const audits = database.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'web_update.repository_files_proposed'").get() as { n: number };
      return { status: response.status, body, writes, audits: audits.n };
    } finally { globalThis.fetch = previous; resetControllerCache(); }
  }
  // A pull request that keeps upgrade-web.yml is not opened with a pasted token: that is the exposure the guard forbids.
  const kept = await propose("2.0.1", "stored");
  assert.equal(kept.status, 409); assert.equal(kept.body.code, "token_contents_with_earlier_workflow");
  assert.match(kept.body.error ?? "", /upgrade-web\.yml/); assert.match(kept.body.error ?? "", /No change was made/); assert.doesNotMatch(kept.body.error ?? "", /please/i);
  assert.deepEqual(kept.writes, [], "nothing is written"); assert.equal(kept.audits, 0);
  // The earlier Worker secret is not a pasted token, so it keeps working as before.
  assert.equal((await propose("2.0.1", "legacy")).status, 201);
  // The one exception: the transition pull request, which removes upgrade-web.yml.
  const transition = await propose("2.1.0", "stored");
  assert.equal(transition.status, 201, JSON.stringify(transition.body)); assert.deepEqual(transition.body.removed, [earlier]);
  // An existing launcher that is enabled is fine; a disabled one refuses the transition, whatever the token.
  assert.equal((await propose("2.1.0", "stored", "active")).status, 201);
  for (const source of ["stored", "legacy"] as const) {
    const disabled = await propose("2.1.0", source, "disabled_manually");
    assert.equal(disabled.status, 409); assert.equal(disabled.body.code, "repository_files_launcher_disabled");
    assert.deepEqual(disabled.writes, []); assert.equal(disabled.audits, 0);
  }
});
test("Cancel withdraws only a prepared request, once, for an Admin on the dashboard origin, and holds the next preparation", async () => {
  const database = new D1(); const env = environment(database); const codec = createSessionCodec(secret);
  const adminCookie = `lancerlogin_session=${await codec.issue({ userId: "admin", role: "admin" })}`;
  const operatorCookie = `lancerlogin_session=${await codec.issue({ userId: "operator", role: "operator" })}`;
  const cancel = async (body: object, cookie = adminCookie, origin = env.ALLOWED_ORIGIN) => worker.fetch(new Request("https://api.test/admin/web-updates/cancel", { method: "POST", headers: { "content-type": "application/json", origin, cookie }, body: JSON.stringify(body) }), env);
  const audits = () => database.sqlite.prepare("SELECT actor_user_id AS actor, target_id AS target, metadata_json AS metadata FROM audit_log WHERE action = 'web_update.cancelled'").all() as Array<{ actor: string; target: string; metadata: string }>;
  await withGitHub(async (calls) => {
    // Nothing prepared: cancelling nothing is not an error.
    const nothing = await cancel({ requestId: crypto.randomUUID() });
    assert.equal(nothing.status, 200); assert.deepEqual(await nothing.json().then((body) => [body.cancelled, body.request]), [false, null]);
    const row = await prepared(env);
    // Only an Admin, only from the dashboard origin, and only the request id.
    assert.equal((await cancel({ requestId: row.id }, "")).status, 401);
    assert.equal((await cancel({ requestId: row.id }, operatorCookie)).status, 403);
    assert.equal((await cancel({ requestId: row.id }, adminCookie, "https://hostile.test")).status, 403);
    assert.equal((await cancel({ requestId: "not-a-request" })).status, 400);
    assert.equal((await cancel({ requestId: row.id, release: "v12.0.0" })).status, 400);
    assert.equal((await latestUpdate(env))?.state, "prepared");
    // The prepared request is withdrawn and audited once; the card's status has no active request left.
    const before = calls.length;
    const withdrawn = await cancel({ requestId: row.id });
    assert.equal(withdrawn.status, 200);
    const view = await withdrawn.json() as { cancelled: boolean; activeRequest: unknown; latestCompletedRequest: { state: string; errorCode: string } };
    assert.equal(view.cancelled, true); assert.equal(view.activeRequest, null);
    assert.deepEqual([view.latestCompletedRequest.state, view.latestCompletedRequest.errorCode], ["expired", "cancelled"]);
    assert.equal(calls.length, before, "cancel makes no GitHub request");
    assert.deepEqual(audits().map(({ actor, target, metadata }) => [actor, target, JSON.parse(metadata)]), [["admin", row.id, { release: "v1.0.0", mode: "release" }]]);
    // Idempotent: a second cancel changes nothing and writes no second record.
    const again = await cancel({ requestId: row.id });
    assert.equal(again.status, 200); assert.equal((await again.json() as { cancelled: boolean }).cancelled, false); assert.equal(audits().length, 1);
    // Cancel then prepare: the prepared request is no longer reused, so preparing again waits two minutes from when the
    // cancelled one was prepared, and asks GitHub nothing meanwhile.
    const held = calls.length;
    await assert.rejects(prepareWebUpdate(env, "admin"), { code: "cooldown" });
    assert.equal(calls.length, held);
    database.sqlite.prepare("UPDATE web_update_requests SET created_at = ? WHERE id = ?").run(new Date(Date.now() - 121_000).toISOString(), row.id);
    const fresh = await prepareWebUpdate(env, "admin");
    assert.equal(fresh.activeRequest?.state, "prepared"); assert.notEqual(fresh.activeRequest?.requestId, row.id);
  });
});
test("Cancel never withdraws a request that has been started, whichever of the two D1 runs first", async () => {
  const database = new D1(); const env = environment(database);
  const cookie = `lancerlogin_session=${await createSessionCodec(secret).issue({ userId: "admin", role: "admin" })}`;
  const cancel = async (requestId: string) => (await worker.fetch(new Request("https://api.test/admin/web-updates/cancel", { method: "POST", headers: { "content-type": "application/json", origin: env.ALLOWED_ORIGIN, cookie }, body: JSON.stringify({ requestId }) }), env)).json() as Promise<{ cancelled: boolean }>;
  const state = () => ({ ...database.sqlite.prepare("SELECT state, error_code AS code FROM web_update_requests ORDER BY created_at DESC, rowid DESC LIMIT 1").get() }) as { state: string; code: string | null };
  // A start that wins: the cancel sent while GitHub receives the dispatch finds the request already claimed.
  let during: Promise<{ cancelled: boolean }> | undefined;
  await withGitHub(async (calls) => {
    const row = await prepared(env); await recordUpdateBackup(env, row.id);
    await startWebUpdate(env, { requestId: row.id, backupSaved: true }, "admin");
    assert.equal((await during!).cancelled, false);
    assert.equal(calls.filter((call) => call.url.endsWith("/dispatches")).length, 1);
    assert.deepEqual(state(), { state: "queued", code: null });
    // And once it is running, cancel still changes nothing.
    assert.equal((await cancel(row.id)).cancelled, false); assert.equal(state().state, "queued");
  }, async () => { during = cancel((await latestUpdate(env))!.id); await during; return Response.json({ workflow_run_id: 123 }); });
  assert.equal(database.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'web_update.cancelled'").get()?.n, 0);
  // A cancel that wins: it lands after the start read the prepared request but before its claim, so the start's
  // conditional claim finds nothing prepared and nothing is dispatched.
  database.sqlite.exec("UPDATE web_update_requests SET state = 'succeeded', started_at = '2020-01-01'");
  let dispatches = 0; let cancelled: { cancelled: boolean } | undefined;
  await withGitHub(async () => {
    const row = await prepared(env); await recordUpdateBackup(env, row.id);
    // withGitHub's synthetic GitHub, which it restores afterwards; never the network.
    const previous = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const path = String(url);
      if (path.includes("/dispatches")) { dispatches++; return Response.json({ workflow_run_id: 456 }); }
      // The launcher check comes before the claim; the cancel arrives while it waits for GitHub.
      if (path.endsWith("/workflows/lancerlogin.yml")) { cancelled = await cancel(row.id); return new Response(null, { status: 404 }); }
      return previous(url, init);
    };
    const view = await startWebUpdate(env, { requestId: row.id, backupSaved: true }, "admin");
    assert.equal(cancelled?.cancelled, true); assert.equal(dispatches, 0);
    assert.deepEqual([view.request?.state, view.request?.errorCode, view.activeRequest], ["expired", "cancelled", null]);
  });
});
test("a cancelled request holds only the same preparation: another track or another mode is prepared at once", async () => {
  const database = new D1(); const env = environment(database);
  await withGitHub(async () => {
    const first = await prepared(env);
    assert.equal((await cancelWebUpdate(env, { requestId: first.id }, "admin")).cancelled, true);
    // The same preparation again is held.
    await assert.rejects(prepareWebUpdate(env, "admin"), { code: "cooldown" });
    // A track change since the cancelled request was prepared (here to Beta and back) changes what a preparation asks for.
    const setting = () => database.sqlite.prepare("SELECT update_channel_revision AS revision FROM installation_update_settings").get() as { revision: number };
    await changeUpdateChannel(env, { channel: "beta", revision: setting().revision, betaConfirmed: true }, "admin");
    await changeUpdateChannel(env, { channel: "stable", revision: setting().revision }, "admin");
    const second = await prepareWebUpdate(env, "admin");
    assert.equal(second.activeRequest?.state, "prepared"); assert.notEqual(second.activeRequest?.requestId, first.id);
    // Another mode is another preparation: module changes are not held by a cancelled release update. This installation
    // has no selection token, so that preparation stops at its own check instead.
    assert.equal((await cancelWebUpdate(env, { requestId: second.activeRequest!.requestId }, "admin")).cancelled, true);
    await assert.rejects(prepareWebUpdate(env, "admin", { mode: "modules" }), { code: "selection_credential_required" });
    // The track changes came before this request was prepared (in the same millisecond they would count as after it), so
    // the same release preparation again is held.
    database.sqlite.exec("UPDATE audit_log SET created_at = '2020-01-01' WHERE action = 'update_channel.changed'");
    await assert.rejects(prepareWebUpdate(env, "admin"), { code: "cooldown" });
  });
});
test("Cancel and its audit record are one batch, and a status read failing after it still reports the cancel", async () => {
  const database = new D1(); const env = environment(database);
  const batches: string[][] = []; let failRead = false;
  env.DB = {
    prepare: (sql: string) => { if (failRead && sql.includes("ORDER BY created_at DESC")) throw new Error("synthetic read failure"); return database.prepare(sql); },
    batch: async (statements: Array<{ sql: string; all(): Promise<unknown>; run(): Promise<unknown> }>) => { batches.push(statements.map((statement) => statement.sql)); return database.batch(statements); },
  } as unknown as Env["DB"];
  await withGitHub(async () => {
    const row = await prepared(env);
    failRead = true;
    const view = await cancelWebUpdate(env, { requestId: row.id }, "admin");
    assert.equal(view.cancelled, true); assert.deepEqual([view.request?.state, view.request?.errorCode, view.activeRequest], ["expired", "cancelled", null]);
    assert.equal(batches.length, 1);
    assert.ok(batches[0]!.some((sql) => sql.includes("web_update.cancelled")) && batches[0]!.some((sql) => sql.startsWith("UPDATE web_update_requests")));
    assert.equal(database.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'web_update.cancelled'").get()?.n, 1);
  });
});
