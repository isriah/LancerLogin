// quick-check: covers apps/api/migrations/**
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import worker, { type Env } from "../apps/api/src/index.ts";
import { createSessionCodec } from "../apps/api/src/runtime-security.ts";
import { legacyPassword, reauthenticate, storedPassword } from "./fixtures/passwords.ts";
import { latestUpdate, recordUpdateBackup, startWebUpdate } from "../apps/api/src/web-updates.ts";
import { clearPluginReleaseCache, commitPluginChange as commitReviewedChange, freshUntil, pluginReviewToken, reviewValidityMs, lookupPluginRelease, newestTrackRelease, parseAllowlist, pendingChanges, pluginManagementState, pluginVersionAt, pluginVersionInfo, readPluginMetadata, releaseIndexTtlMs, reauthenticationWindowMs, reviewPluginChange, selectionCredentialState, sourceAllowed, type InstalledPlugins } from "../apps/api/src/plugin-selection.ts";
import { credentialStatus, resetCredentialObservations } from "../apps/api/src/github-credential.ts";
import { parseSelectionFile, serializeSelection } from "../packages/shared/src/module-selection.ts";
import { applyCoreMigrations } from "./fixtures/d1-database.ts";

class D1 {
  sqlite = new DatabaseSync(":memory:");
  constructor() {
    applyCoreMigrations(this.sqlite);
    this.sqlite.exec("INSERT INTO installations (id,created_at,auth_mode) VALUES ('primary','2026-01-01','local'); INSERT INTO users (id,installation_id,local_username,role,created_at) VALUES ('admin','primary','admin','admin','2026-01-01'), ('operator','primary','operator','operator','2026-01-01'); INSERT INTO organization_settings (installation_id,time_zone) VALUES ('primary','UTC');");
  }
  prepare(sql: string) {
    let params: unknown[] = []; const database = this;
    return { bind(...values: unknown[]) { params = values; return this; },
      async first<T>() { database.count(); return (database.sqlite.prepare(sql).get(...params as []) ?? null) as T | null; },
      async all<T>() { database.count(); return { results: database.sqlite.prepare(sql).all(...params as []) as T[] }; },
      async run() {
        database.count();
        const before = Number(database.sqlite.prepare("SELECT total_changes() AS n").get()?.n);
        database.sqlite.prepare(sql).run(...params as []);
        return { success: true, meta: { changes: Number(database.sqlite.prepare("SELECT total_changes() AS n").get()?.n) - before } };
      } };
  }
  /** D1 subrequests: each statement run on its own, and each batch, counts once. */
  subrequests = 0; private batching = false;
  count() { if (!this.batching) this.subrequests++; }
  async batch(statements: Array<{ run(): Promise<unknown> }>) {
    this.subrequests++; this.batching = true;
    try { const results = []; for (const statement of statements) results.push(await statement.run()); return results; } finally { this.batching = false; }
  }
}

const secret = "A".repeat(43);
const origin = "https://example-dashboard.pages.dev";
const selectionToken = "synthetic-selection-token";
const dispatchToken = "synthetic-dispatch-token";
const pluginCommit = "c".repeat(40); const nextCommit = "d".repeat(40); const releaseSha = "b".repeat(40);
const carpoolSource = "https://github.com/example/lancerlogin-carpool.git";
const outreachSource = "https://github.com/isriah/lancerlogin-outreach.git";
const installed: InstalledPlugins = { "hour-tracking": { source: outreachSource, commit: "e".repeat(40), official: true } };

function environment(database = new D1()): Env & { DB: D1 } {
  return { APP_MODE: "configured", ALLOWED_ORIGIN: origin, SESSION_KEY: secret, RELEASE_VERSION: "2.0.0-beta.11", UPDATE_REPOSITORY: "example/private-install",
    WEB_UPDATE_TOKEN: dispatchToken, WEB_UPDATE_TOKEN_EXPIRES_AT: new Date(Date.now() + 2 * 86_400_000).toISOString(),
    MODULE_SELECTION_TOKEN: selectionToken, MODULE_SELECTION_TOKEN_EXPIRES_AT: new Date(Date.now() + 30 * 86_400_000).toISOString(), DB: database } as unknown as Env & { DB: D1 };
}
const blob = (text: string) => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest("hex");

/** A synthetic GitHub: the private repository's files, plugin package metadata and dispatch. */
class GitHub {
  files = new Map<string, string>();
  calls: Array<{ url: string; method: string; authorization: string | null; body?: string }> = [];
  pluginPackage: object | number | string = { name: "carpool", version: "1.0.0", type: "module", lancerlogin: { moduleId: "carpool", contract: 1, core: ">=2.0.0-beta.11 <3.0.0", tablePrefix: "carpool_", entries: { manifest: "./src/manifest.ts", api: "./src/api.ts" }, migrations: "./migrations" } };
  conflictNextPut = false; putStatus?: number;
  /** The plugin repository's published releases, newest publication first, and what each tag resolves to. */
  releases: object[] | number = [
    { tag_name: "v1.1.0-nightly.20261025", draft: false, prerelease: true, immutable: true, html_url: "https://github.com/example/lancerlogin-carpool/releases/tag/v1.1.0-nightly.20261025" },
    { tag_name: "v1.0.1", draft: false, prerelease: false, immutable: false },
    { tag_name: "v1.1.0-nightly.20261026", draft: true, prerelease: true, immutable: true },
    { tag_name: "v1.1.0-beta.1", draft: false, prerelease: true, immutable: false },
    { tag_name: "v1.0.0", draft: false, prerelease: false, immutable: true, html_url: "https://github.com/example/lancerlogin-carpool/releases/tag/v1.0.0" },
    { tag_name: "v0.9.0-beta.1", draft: false, prerelease: true, immutable: true },
  ];
  tags: Record<string, string> = { "v1.0.0": "1".repeat(40), "v1.1.0-nightly.20261025": "2".repeat(40) };
  /** The official Outreach plugin repository, for LancerLogin's release pin. */
  outreach: { releases: object[]; tags: Record<string, string> } | number = 404;
  install(): () => void {
    const previous = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input)); const method = init?.method ?? "GET"; const headers = new Headers(init?.headers);
      this.calls.push({ url: url.href, method, authorization: headers.get("authorization"), body: typeof init?.body === "string" ? init.body : undefined });
      assert.equal(init?.redirect, "manual");
      assert.equal(url.origin, "https://api.github.com");
      const path = url.pathname;
      if (path === "/repos/example/private-install") return Response.json({ private: true });
      const file = /^\/repos\/example\/private-install\/contents\/(.+)$/.exec(path);
      if (file) {
        assert.equal(headers.get("authorization"), `Bearer ${selectionToken}`);
        const name = decodeURIComponent(file[1]!);
        if (method === "PUT") {
          assert.equal(name, "lancerlogin.modules.json");
          if (this.putStatus) return new Response(null, { status: this.putStatus });
          const body = JSON.parse(String(init?.body)) as { content: string; sha?: string; branch: string };
          assert.equal(body.branch, "main");
          const current = this.files.get(name);
          if (this.conflictNextPut || (current === undefined ? body.sha !== undefined : body.sha !== blob(current))) { this.conflictNextPut = false; return new Response(null, { status: 409 }); }
          const text = Buffer.from(body.content, "base64").toString("utf8"); this.files.set(name, text);
          return Response.json({ content: { sha: blob(text) }, commit: { sha: "f".repeat(40) } }, { status: current === undefined ? 201 : 200 });
        }
        const text = this.files.get(name);
        return text === undefined ? new Response(null, { status: 404 }) : Response.json({ type: "file", sha: blob(text), encoding: "base64", content: Buffer.from(text).toString("base64"), size: text.length });
      }
      if (path === "/repos/example/lancerlogin-carpool/releases") {
        assert.ok([null, `Bearer ${selectionToken}`].includes(headers.get("authorization")), "public plugin reads carry the stored selection credential or none, and only to api.github.com");
        if (typeof this.releases === "number") return new Response(null, { status: this.releases });
        return Response.json(url.searchParams.get("page") === "1" ? this.releases : []);
      }
      if (path === "/repos/example/lancerlogin-carpool/tags") {
        assert.ok([null, `Bearer ${selectionToken}`].includes(headers.get("authorization")), "public plugin reads carry the stored selection credential or none, and only to api.github.com");
        if (typeof this.releases === "number") return new Response(null, { status: this.releases });
        return Response.json(url.searchParams.get("page") === "1" ? Object.entries(this.tags).map(([name, sha]) => ({ name, commit: { sha } })) : []);
      }
      const outreach = /^\/repos\/isriah\/lancerlogin-outreach\/(releases|tags)$/.exec(path);
      if (outreach) {
        assert.ok([null, `Bearer ${selectionToken}`].includes(headers.get("authorization")), "public plugin reads carry the stored selection credential or none, and only to api.github.com");
        if (typeof this.outreach === "number") return new Response(null, { status: this.outreach });
        if (url.searchParams.get("page") !== "1") return Response.json([]);
        return Response.json(outreach[1] === "releases" ? this.outreach.releases : Object.entries(this.outreach.tags).map(([name, sha]) => ({ name, commit: { sha } })));
      }
      const tag = /^\/repos\/example\/lancerlogin-carpool\/commits\/(.+)$/.exec(path);
      if (tag) {
        assert.ok([null, `Bearer ${selectionToken}`].includes(headers.get("authorization")), "public plugin reads carry the stored selection credential or none, and only to api.github.com");
        const sha = this.tags[decodeURIComponent(tag[1]!)];
        return sha ? Response.json({ sha }) : new Response(null, { status: 404 });
      }
      if (path.startsWith("/repos/example/lancerlogin-carpool/contents/")) {
        assert.ok([null, `Bearer ${selectionToken}`].includes(headers.get("authorization")), "public plugin reads carry the stored selection credential or none, and only to api.github.com");
        if (path.endsWith("/package.json")) return typeof this.pluginPackage === "number" ? new Response(null, { status: this.pluginPackage }) : typeof this.pluginPackage === "string" ? new Response(this.pluginPackage) : Response.json(this.pluginPackage);
        if (path.endsWith("/migrations")) return Response.json([{ type: "file", name: "0001_carpool.sql" }, { type: "file", name: "README.md" }]);
      }
      if (path === "/repos/example/private-install/actions/workflows/upgrade-web.yml") return Response.json({ state: "active", path: ".github/workflows/upgrade-web.yml", name: "Upgrade LancerLogin web (update channels v2)" });
      if (path === "/repos/isriah/LancerLogin/commits/v2.0.0-beta.11") return Response.json({ sha: releaseSha });
      if (path.endsWith("/dispatches")) return Response.json({ workflow_run_id: 77 });
      return new Response(null, { status: 404 });
    };
    return () => { globalThis.fetch = previous; };
  }
}
async function withGitHub(run: (github: GitHub) => Promise<void>, github = new GitHub()) {
  const restore = github.install();
  try { await run(github); } finally { restore(); }
}
// One clock reading: freshUntil requires the session to span exactly its lifetime, and two readings can differ by a millisecond.
const signedInAt = Date.now();
const fresh = { userId: "admin", expiresAt: signedInAt + 8 * 3_600_000, authenticatedAt: signedInAt };
/** An Admin who signed in long before the change: module changes need no recent sign-in (since 2026-11-28). */
const signedInEarlier = { userId: "admin", expiresAt: signedInAt + 8 * 3_600_000 - 3 * reauthenticationWindowMs, authenticatedAt: signedInAt - 3 * reauthenticationWindowMs };
const add = { action: "add", id: "carpool", source: carpoolSource, commit: pluginCommit };
/** Commit as the dashboard does: with the value the review of this exact change, against this selection, returned. */
const commitPluginChange: typeof commitReviewedChange = async (env, principal, input, installed) =>
  commitReviewedChange(env, principal, { ...input, reviewToken: await pluginReviewToken(env, principal.userId, input, String(input.selectionSha)) }, installed);

test("selection parsing, serialization, pending changes and allowlists follow composition's rules", () => {
  const document = parseSelectionFile(serializeSelection({ modules: [{ id: "carpool", source: carpoolSource, commit: pluginCommit }] }));
  assert.deepEqual(document.modules, [{ id: "carpool", source: carpoolSource, commit: pluginCommit }]);
  assert.throws(() => parseSelectionFile(JSON.stringify({ format: 1, modules: [{ id: "carpool", source: carpoolSource, commit: "main" }] })), /full 40-character/);
  assert.throws(() => parseSelectionFile(JSON.stringify({ format: 1, modules: [{ id: "carpool", source: "https://token@github.com/a/b.git", commit: pluginCommit }] })), /credentials/);
  assert.deepEqual(pendingChanges(document, installed), [{ kind: "add", id: "carpool", source: carpoolSource, commit: pluginCommit }]);
  assert.deepEqual(pendingChanges({ modules: [], officialModules: false }, installed), [{ kind: "remove", id: "hour-tracking", installedCommit: "e".repeat(40) }]);
  assert.deepEqual(pendingChanges({ modules: [] }, { "hour-tracking": { ...installed["hour-tracking"]!, selected: true } }), [{ kind: "revert", id: "hour-tracking", installedCommit: "e".repeat(40) }]);
  assert.deepEqual(pendingChanges({ modules: [{ id: "hour-tracking", source: outreachSource, commit: nextCommit }] }, installed), [{ kind: "upgrade", id: "hour-tracking", source: outreachSource, commit: nextCommit, installedCommit: "e".repeat(40) }]);
  const allowlist = parseAllowlist(JSON.stringify({ format: 1, allowedSources: ["github.com/example", "git.example.org"] }));
  assert.equal(sourceAllowed(carpoolSource, allowlist), true);
  assert.equal(sourceAllowed("https://github.com/other/plugin.git", allowlist), false);
  assert.equal(sourceAllowed("https://git.example.org/anyone/plugin.git", allowlist), true);
  assert.equal(sourceAllowed(carpoolSource, parseAllowlist("{")), false, "an invalid allowlist refuses every source");
  assert.equal(sourceAllowed(carpoolSource, { state: "none" }), true);
});

test("a plugin's release track is an optional selection field: absent means stable, and unknown values are refused", () => {
  const entry = { id: "carpool", source: carpoolSource, commit: pluginCommit };
  const parse = (value: unknown) => parseSelectionFile(JSON.stringify(value));
  assert.deepEqual(parse({ format: 1, modules: [entry] }).modules, [entry], "a file written before tracks stays valid");
  assert.deepEqual(parse({ format: 1, modules: [{ ...entry, track: "nightly" }] }).modules, [{ ...entry, track: "nightly" }]);
  assert.deepEqual(parse({ format: 1, modules: [{ ...entry, track: "stable" }] }).modules, [entry], "an explicit stable track is the default");
  for (const track of ["beta", "Nightly", "", 1, null]) assert.throws(() => parse({ format: 1, modules: [{ ...entry, track }] }), /track .* is not supported; use "stable" or "nightly", or leave it out for stable/, JSON.stringify(track));
  assert.equal(serializeSelection({ modules: [{ ...entry, track: "nightly" }, { ...entry, id: "other", source: "https://github.com/example/other.git" }] }), `${JSON.stringify({ format: 1, modules: [{ ...entry, track: "nightly" }, { ...entry, id: "other", source: "https://github.com/example/other.git" }] }, null, 2)}\n`);
  // Composition builds the pinned commit; pending changes ignore the track.
  assert.deepEqual(pendingChanges(parse({ format: 1, modules: [{ id: "hour-tracking", source: outreachSource, commit: "e".repeat(40), track: "nightly" }] }), installed), []);
});

test("a selection credential without an expiry is ready, and GitHub's 401 surfaces the fixed rejected code", async () => {
  const env = environment(); delete env.MODULE_SELECTION_TOKEN_EXPIRES_AT;
  assert.deepEqual(selectionCredentialState(env), { state: "ready", expiresAt: null });
  assert.equal(selectionCredentialState({ ...env, MODULE_SELECTION_TOKEN_EXPIRES_AT: "2020-01-01T00:00:00.000Z" }).state, "expired");
  assert.equal(selectionCredentialState({ ...env, MODULE_SELECTION_TOKEN: undefined }).state, "missing");
  await withGitHub(async () => { assert.equal((await reviewPluginChange(env, add, installed)).action, "add"); });
  const previous = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 401 });
  try { await assert.rejects(reviewPluginChange(env, add, installed), { code: "selection_credential_rejected" }); }
  finally { globalThis.fetch = previous; resetCredentialObservations(); }
});

test("Upgrade offers the newest published, immutable release on the plugin's track, read without credentials", async () => {
  await withGitHub(async (github) => {
    assert.deepEqual(await newestTrackRelease(carpoolSource, "stable"), { track: "stable", release: { tag: "v1.0.0", kind: "stable", commit: "1".repeat(40), url: "https://github.com/example/lancerlogin-carpool/releases/tag/v1.0.0" } }, "mutable, draft and nightly releases never reach Stable");
    assert.deepEqual((await newestTrackRelease(carpoolSource, "nightly")).release, { tag: "v1.1.0-nightly.20261025", kind: "nightly", commit: "2".repeat(40), url: "https://github.com/example/lancerlogin-carpool/releases/tag/v1.1.0-nightly.20261025" });
    github.releases = [{ tag_name: "v1.1.0-nightly.20261025", draft: false, prerelease: true, immutable: true }];
    assert.match((await newestTrackRelease(carpoolSource, "stable")).reason!, /No published, immutable release is on the Stable track/);
    github.releases = 404;
    assert.match((await newestTrackRelease(carpoolSource, "nightly")).reason!, /not found, or its repository is private/);
    assert.match((await newestTrackRelease("https://git.example.org/example/carpool.git", "stable")).reason!, /only for github.com sources/);
    await assert.rejects(lookupPluginRelease({ id: "carpool", source: carpoolSource, track: "beta" }), { code: "invalid_request" });
    await assert.rejects(lookupPluginRelease({ id: "carpool", source: carpoolSource }), { code: "invalid_request" });
    await assert.rejects(lookupPluginRelease({ id: "carpool", source: "https://token@github.com/a/b.git", track: "stable" }), { code: "invalid_request" });
    await assert.rejects(lookupPluginRelease({ id: "carpool", source: carpoolSource, track: "stable", commit: pluginCommit }), { code: "invalid_request" });
    assert.ok(github.calls.length > 0);
    for (const call of github.calls) { assert.equal(call.authorization, null); assert.equal(call.method, "GET"); assert.equal(call.url.includes("private-install"), false); }
  });
});

type LookupCall = { url: string; authorization: string | null; redirect: RequestRedirect | undefined };
/** A stub GitHub for release lookups: `answer` decides each response; every request is recorded. */
async function withReleaseStub(answer: (path: string, authorization: string | null) => Response, run: (calls: LookupCall[]) => Promise<void>) {
  const previous = globalThis.fetch; const calls: LookupCall[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input)); const authorization = new Headers(init?.headers).get("authorization");
    calls.push({ url: url.href, authorization, redirect: init?.redirect });
    return answer(url.pathname, authorization);
  };
  try { await run(calls); } finally { globalThis.fetch = previous; resetCredentialObservations(); }
}
const carpoolReleases = () => Response.json([{ tag_name: "v1.0.0", draft: false, prerelease: false, immutable: true }]);
const carpoolCommit = () => Response.json({ sha: "1".repeat(40) });
const publicAnswer = (path: string) => path.endsWith("/releases") ? carpoolReleases() : path.includes("/commits/") ? carpoolCommit() : new Response(null, { status: 404 });
const lookupInput = { id: "carpool", source: carpoolSource, track: "stable" };

test("the release lookup sends a stored selection credential to api.github.com only, and is anonymous without one", async () => {
  await withReleaseStub((path) => publicAnswer(path), async (calls) => {
    assert.equal((await lookupPluginRelease(lookupInput, environment())).release?.commit, "1".repeat(40));
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(new URL(call.url).origin, "https://api.github.com"); assert.equal(call.redirect, "manual");
      assert.equal(call.authorization, `Bearer ${selectionToken}`, "releases and the tag's commit are read with the credential");
    }
    calls.length = 0;
    const env = environment();
    for (const without of [{ ...env, MODULE_SELECTION_TOKEN: undefined }, { ...env, MODULE_SELECTION_TOKEN_EXPIRES_AT: "2020-01-01T00:00:00.000Z" }, undefined]) {
      assert.equal((await lookupPluginRelease(lookupInput, without)).release?.tag, "v1.0.0");
    }
    assert.equal(calls.length, 6);
    for (const call of calls) assert.equal(call.authorization, null, "no stored, or an expired, credential reads anonymously");
    calls.length = 0;
    // Another host never receives a request, let alone the credential.
    assert.match((await newestTrackRelease("https://git.example.org/example/carpool.git", "stable", selectionToken)).reason!, /only for github.com sources/);
    assert.equal(calls.length, 0);
  });
});

test("the release lookup never follows a redirect with the selection credential", async () => {
  await withReleaseStub(() => new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } }), async (calls) => {
    // A real fetch with redirect: "manual" hands back the 3xx; the lookup must stop there.
    assert.match((await newestTrackRelease(carpoolSource, "stable", selectionToken)).reason!, /could not be reached/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.redirect, "manual");
    assert.equal(calls.some((call) => !call.url.startsWith("https://api.github.com/")), false);
  });
});

test("only a rate limit is reported as a cooldown; any other 403 is a refusal", async () => {
  const cooldown = /GitHub requires a cooldown before releases can be looked up/;
  const refused = /^GitHub refused the release lookup\. Enter the commit you reviewed\.$/;
  const cases: Array<[number, Record<string, string>, RegExp]> = [
    [429, {}, cooldown],
    [403, { "x-ratelimit-remaining": "0" }, cooldown],
    [403, { "retry-after": "60" }, cooldown],
    [403, {}, refused],
    [403, { "x-ratelimit-remaining": "4999" }, refused],
  ];
  for (const [status, headers, reason] of cases) {
    await withReleaseStub(() => new Response(null, { status, headers }), async (calls) => {
      assert.match((await newestTrackRelease(carpoolSource, "stable")).reason!, reason, `${status} ${JSON.stringify(headers)}`);
      assert.equal(calls.length, 1);
    });
  }
  // With the credential, a rate limit is reported as it is, without a second, anonymous request.
  await withReleaseStub(() => new Response(null, { status: 429 }), async (calls) => {
    assert.match((await newestTrackRelease(carpoolSource, "stable", selectionToken)).reason!, cooldown);
    assert.deepEqual(calls.map((call) => call.authorization), [`Bearer ${selectionToken}`]);
  });
});

test("a rejected or refused selection credential falls back to an anonymous lookup", async () => {
  // 401: GitHub rejects the credential. The lookup retries anonymously, stays anonymous, and the status shows the rejection.
  await withReleaseStub((path, authorization) => authorization ? new Response(null, { status: 401 }) : publicAnswer(path), async (calls) => {
    const env = environment();
    assert.equal((await lookupPluginRelease(lookupInput, env)).release?.commit, "1".repeat(40));
    assert.deepEqual(calls.map((call) => call.authorization), [`Bearer ${selectionToken}`, null, null]);
    assert.equal(credentialStatus("selection", selectionToken, env.MODULE_SELECTION_TOKEN_EXPIRES_AT).state, "rejected", "Settings > Modules reports the rejected credential");
    calls.length = 0;
    assert.equal((await lookupPluginRelease(lookupInput, env)).release?.tag, "v1.0.0");
    assert.deepEqual(calls.map((call) => call.authorization), [null, null], "a credential GitHub rejected is not sent again");
  });
  // A 403 refusal without a rate limit (for example an organization that blocks fine-grained tokens) also falls back.
  await withReleaseStub((path, authorization) => authorization ? new Response(null, { status: 403 }) : publicAnswer(path), async (calls) => {
    assert.equal((await newestTrackRelease(carpoolSource, "stable", selectionToken)).release?.tag, "v1.0.0");
    assert.deepEqual(calls.map((call) => call.authorization), [`Bearer ${selectionToken}`, null, null]);
  });
  // Rejected credential and anonymous lookup both refused: the anonymous answer is reported, never worse than before.
  await withReleaseStub((_path, authorization) => new Response(null, { status: authorization ? 401 : 403, headers: authorization ? {} : { "x-ratelimit-remaining": "0" } }), async () => {
    assert.match((await newestTrackRelease(carpoolSource, "stable", selectionToken)).reason!, /cooldown/);
  });
});

const published = (tag_name: string) => ({ tag_name, draft: false, prerelease: !/^v\d+\.\d+\.\d+$/.test(tag_name), immutable: true });
const versionReleases = () => ({
  releases: [published("v1.2.0-nightly.20261027"), published("v1.1.0-beta.1"), published("v1.0.1"), published("v1.0.0"), { ...published("v0.9.0"), draft: true }],
  tags: { "v1.2.0-nightly.20261027": "5".repeat(40), "v1.1.0-beta.1": "4".repeat(40), "v1.0.1": "3".repeat(40), "v1.0.0": "1".repeat(40), "v0.9.0": "9".repeat(40) } as Record<string, string>,
});

test("plugin versions: the release at the pinned commit and the newest release on its track, read anonymously and cached", async () => {
  clearPluginReleaseCache();
  const github = new GitHub(); Object.assign(github, versionReleases());
  const realNow = Date.now; let now = realNow();
  Date.now = () => now;
  try {
    await withGitHub(async () => {
      // Stable offers stable releases only.
      assert.deepEqual(await pluginVersionInfo(carpoolSource, "1".repeat(40), "stable"), { version: "v1.0.0", latest: { tag: "v1.0.1", kind: "stable", commit: "3".repeat(40) }, latestUnavailable: false, updateAvailable: true });
      assert.deepEqual(await pluginVersionInfo(carpoolSource, "3".repeat(40), "stable"), { version: "v1.0.1", latest: { tag: "v1.0.1", kind: "stable", commit: "3".repeat(40) }, latestUnavailable: false, updateAvailable: false });
      // Nightly also offers beta and nightly prereleases; the highest version wins.
      assert.deepEqual((await pluginVersionInfo(carpoolSource, "3".repeat(40), "nightly")).latest, { tag: "v1.2.0-nightly.20261027", kind: "nightly", commit: "5".repeat(40) });
      assert.equal((await pluginVersionInfo(carpoolSource, "4".repeat(40), "nightly")).updateAvailable, true);
      // An unreleased commit, and a draft release's commit, have no version and are never reported as outdated.
      assert.deepEqual(await pluginVersionInfo(carpoolSource, "8".repeat(40), "stable"), { version: null, latest: { tag: "v1.0.1", kind: "stable", commit: "3".repeat(40) }, latestUnavailable: false, updateAvailable: false });
      assert.equal((await pluginVersionInfo(carpoolSource, "9".repeat(40), "stable")).version, null);
      // Cached for ten minutes per repository: one read of releases and one of tags so far.
      const reads = () => github.calls.filter((call) => /lancerlogin-carpool\/(releases|tags)/.test(call.url)).length;
      assert.equal(reads(), 2);
      github.releases = [published("v2.0.0"), ...versionReleases().releases]; github.tags = { ...versionReleases().tags, "v2.0.0": "6".repeat(40) };
      assert.equal((await pluginVersionInfo(carpoolSource, "1".repeat(40), "stable")).latest?.tag, "v1.0.1");
      now += releaseIndexTtlMs + 1;
      assert.equal((await pluginVersionInfo(carpoolSource, "1".repeat(40), "stable")).latest?.tag, "v2.0.0");
      assert.equal(reads(), 4);
      // A failure never throws: the latest version is unavailable, and the lookup is retried after a minute.
      now += releaseIndexTtlMs + 1; github.releases = 500;
      assert.deepEqual(await pluginVersionInfo(carpoolSource, "1".repeat(40), "stable"), { version: null, latest: null, latestUnavailable: true, updateAvailable: false });
      await new Promise((resolve) => setImmediate(resolve));
      Object.assign(github, versionReleases());
      assert.equal((await pluginVersionInfo(carpoolSource, "1".repeat(40), "stable")).latestUnavailable, true, "a failure is cached briefly");
      now += 61_000;
      assert.equal((await pluginVersionInfo(carpoolSource, "1".repeat(40), "stable")).latestUnavailable, false);
      // Other hosts are not looked up.
      assert.equal((await pluginVersionInfo("https://git.example.org/example/carpool.git", "1".repeat(40), "stable")).latestUnavailable, true);
      for (const call of github.calls) { assert.equal(call.authorization, null); assert.equal(call.url.includes("git.example.org"), false); }
    }, github);
  } finally { Date.now = realNow; clearPluginReleaseCache(); }
});

const indexAnswer = (path: string) => path.endsWith("/releases") ? carpoolReleases() : path.endsWith("/tags") ? Response.json([{ name: "v1.0.0", commit: { sha: "1".repeat(40) } }]) : new Response(null, { status: 404 });
const carpoolPackage = () => Response.json({ version: "1.0.0", lancerlogin: { moduleId: "carpool", contract: -1 } });

test("Settings > Modules versions read the release index with the stored selection credential, on api.github.com only", async () => {
  clearPluginReleaseCache();
  try {
    await withReleaseStub((path) => indexAnswer(path), async (calls) => {
      assert.deepEqual(await pluginVersionInfo(carpoolSource, "1".repeat(40), "stable", environment()), { version: "v1.0.0", latest: { tag: "v1.0.0", kind: "stable", commit: "1".repeat(40) }, latestUnavailable: false, updateAvailable: false });
      assert.equal(calls.length, 2);
      for (const call of calls) { assert.equal(new URL(call.url).origin, "https://api.github.com"); assert.equal(call.redirect, "manual"); assert.equal(call.authorization, `Bearer ${selectionToken}`); }
      clearPluginReleaseCache(); calls.length = 0;
      assert.equal(await pluginVersionAt(carpoolSource, "1".repeat(40), { ...environment(), MODULE_SELECTION_TOKEN: undefined }), "v1.0.0");
      assert.deepEqual(calls.map((call) => call.authorization), [null, null], "without a stored credential the index is read anonymously");
      calls.length = 0;
      assert.equal((await pluginVersionInfo("https://git.example.org/example/carpool.git", "1".repeat(40), "stable", environment())).latestUnavailable, true);
      assert.equal(calls.length, 0, "another host is never contacted");
    });
    // A rejected credential falls back to anonymous reads; the versions are still shown.
    clearPluginReleaseCache();
    await withReleaseStub((path, authorization) => authorization ? new Response(null, { status: 401 }) : indexAnswer(path), async (calls) => {
      assert.equal((await pluginVersionInfo(carpoolSource, "1".repeat(40), "stable", environment())).latestUnavailable, false);
      assert.equal(calls.filter((call) => call.authorization).length >= 1, true);
      assert.equal(calls.filter((call) => !call.authorization).length, 2, "each of releases and tags is read anonymously once");
    });
    // A redirect is never followed: the latest version is unavailable.
    clearPluginReleaseCache();
    await withReleaseStub(() => new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } }), async (calls) => {
      assert.equal((await pluginVersionInfo(carpoolSource, "1".repeat(40), "stable", environment())).latestUnavailable, true);
      assert.equal(calls.length, 2);
      for (const call of calls) { assert.equal(new URL(call.url).origin, "https://api.github.com"); assert.equal(call.redirect, "manual"); }
    });
  } finally { clearPluginReleaseCache(); }
});

test("the Settings > Modules status passes the stored selection credential to version reads", async () => {
  clearPluginReleaseCache();
  try {
    await withGitHub(async (github) => {
      await pluginManagementState(environment(), { installed: { carpool: { source: carpoolSource, commit: "1".repeat(40) } } });
      const reads = github.calls.filter((call) => /lancerlogin-carpool\/(releases|tags)/.test(call.url));
      assert.equal(reads.length, 2);
      for (const call of reads) assert.equal(call.authorization, `Bearer ${selectionToken}`);
    });
  } finally { clearPluginReleaseCache(); }
});

test("plugin metadata for review is read from api.github.com with the stored credential, falling back and reporting like releases", async () => {
  const metadata = (token?: string) => readPluginMetadata(carpoolSource, pluginCommit, "carpool", "2.0.0", token);
  await withReleaseStub((path) => path.endsWith("/contents/package.json") ? carpoolPackage() : new Response(null, { status: 404 }), async (calls) => {
    assert.match((await metadata(selectionToken)).reason!, /module contract -1/, "package.json was read");
    assert.equal(calls.length, 1);
    assert.equal(new URL(calls[0]!.url).origin, "https://api.github.com"); assert.equal(calls[0]!.redirect, "manual");
    assert.equal(calls[0]!.authorization, `Bearer ${selectionToken}`);
    calls.length = 0;
    assert.match((await metadata()).reason!, /module contract -1/);
    assert.equal(calls[0]!.authorization, null);
    calls.length = 0;
    assert.equal((await readPluginMetadata("https://git.example.org/example/carpool.git", pluginCommit, "carpool", "2.0.0", selectionToken)).state, "unknown");
    assert.equal(calls.length, 0, "another host is never contacted");
  });
  // Rejected (401) or refused (403) credential: the read is repeated anonymously.
  for (const status of [401, 403]) {
    await withReleaseStub((path, authorization) => authorization ? new Response(null, { status }) : carpoolPackage(), async (calls) => {
      assert.match((await metadata(selectionToken)).reason!, /module contract -1/);
      assert.deepEqual(calls.map((call) => call.authorization), [`Bearer ${selectionToken}`, null]);
    });
  }
  // A redirect is never followed.
  await withReleaseStub(() => new Response(null, { status: 302, headers: { location: "https://raw.githubusercontent.com/example/carpool/package.json" } }), async (calls) => {
    assert.match((await metadata(selectionToken)).reason!, /could not be reached/);
    assert.equal(calls.length, 1);
  });
  // Only a rate limit is a cooldown; any other 403 is a refusal.
  for (const [status, headers, reason] of [[429, {}, /requires a cooldown/], [403, { "x-ratelimit-remaining": "0" }, /requires a cooldown/], [403, {}, /GitHub refused to let the module repository be inspected/]] as Array<[number, Record<string, string>, RegExp]>) {
    await withReleaseStub(() => new Response(null, { status, headers }), async () => { assert.match((await metadata()).reason!, reason, `${status} ${JSON.stringify(headers)}`); });
  }
});

test("the plugin status carries versions per installed plugin, LancerLogin's pinned version and versioned pending changes", async () => {
  clearPluginReleaseCache();
  const env = environment();
  const github = new GitHub(); Object.assign(github, versionReleases());
  const pin = (JSON.parse(readFileSync("scripts/official-modules.json", "utf8")) as { modules: Array<{ id: string; commit: string }> }).modules.find((entry) => entry.id === "hour-tracking")!;
  github.outreach = { releases: [published("v0.2.1"), published("v0.2.0")], tags: { "v0.2.1": "7".repeat(40), "v0.2.0": pin.commit } };
  github.files.set("lancerlogin.modules.json", serializeSelection({ modules: [{ id: "carpool", source: carpoolSource, commit: "3".repeat(40) }] }));
  const plugins: InstalledPlugins = { "hour-tracking": { source: outreachSource, commit: pin.commit, official: true }, carpool: { source: carpoolSource, commit: "1".repeat(40), official: false, selected: true } };
  try {
    await withGitHub(async () => {
      const state = await pluginManagementState(env, { installed: plugins });
      const outreach = state.installed.find((item) => item.id === "hour-tracking")!; const carpool = state.installed.find((item) => item.id === "carpool")!;
      assert.deepEqual({ version: outreach.version, latest: outreach.latest?.tag, updateAvailable: outreach.updateAvailable, releasePinVersion: outreach.releasePinVersion, track: outreach.track }, { version: "v0.2.0", latest: "v0.2.1", updateAvailable: true, releasePinVersion: "v0.2.0", track: "stable" });
      assert.deepEqual({ version: carpool.version, latest: carpool.latest?.tag, updateAvailable: carpool.updateAvailable }, { version: "v1.0.0", latest: "v1.0.1", updateAvailable: true });
      assert.equal("releasePinVersion" in carpool, false, "only official plugins following LancerLogin's pin report it");
      assert.deepEqual(state.pending, [{ kind: "upgrade", id: "carpool", source: carpoolSource, commit: "3".repeat(40), installedCommit: "1".repeat(40), version: "v1.0.1", installedVersion: "v1.0.0" }]);
      // GitHub failures leave the status intact and mark the latest version unavailable.
      clearPluginReleaseCache(); github.releases = 503; github.outreach = 503;
      const degraded = await pluginManagementState(env, { installed: plugins });
      assert.equal(degraded.error, null);
      for (const item of degraded.installed) { assert.equal(item.latestUnavailable, true); assert.equal(item.latest, null); assert.equal(item.version, null); }
      assert.deepEqual(degraded.pending.map((change) => [change.version, change.installedVersion]), [[null, null]]);
    }, github);
  } finally { clearPluginReleaseCache(); }
});

test("changing a plugin's release track is a reviewed, audited plugin change", async () => {
  const env = environment();
  await withGitHub(async (github) => {
    github.files.set("lancerlogin.modules.json", serializeSelection({ modules: [{ id: "carpool", source: carpoolSource, commit: pluginCommit }] }));
    const withCarpool: InstalledPlugins = { ...installed, carpool: { source: carpoolSource, commit: pluginCommit, selected: true } };
    const current = () => blob(github.files.get("lancerlogin.modules.json")!);
    const toNightly = { action: "upgrade", id: "carpool", source: carpoolSource, commit: pluginCommit, track: "nightly" };
    const review = await reviewPluginChange(env, toNightly, withCarpool);
    assert.equal(review.track, "nightly"); assert.equal(review.previousTrack, "stable");
    await assert.rejects(reviewPluginChange(env, { ...toNightly, track: "weekly" }, withCarpool), { code: "invalid_request" });
    await assert.rejects(reviewPluginChange(env, { action: "remove", id: "carpool", track: "stable" }, withCarpool), { code: "invalid_request" });
    await assert.rejects(reviewPluginChange(env, { ...toNightly, track: "stable" }, withCarpool), { code: "unchanged" });
    assert.equal(review.trustRequired, false, "the source is the one the selection records");
    await assert.rejects(commitPluginChange(env, fresh, { ...toNightly, selectionSha: current(), trustConfirmed: false }, withCarpool), { code: "invalid_request" });
    github.files.set("lancerlogin.plugin-sources.json", JSON.stringify({ format: 1, allowedSources: ["github.com/trusted"] }));
    await assert.rejects(commitPluginChange(env, fresh, { ...toNightly, selectionSha: current(), trustConfirmed: true }, withCarpool), { code: "source_not_allowed" });
    github.files.delete("lancerlogin.plugin-sources.json");
    // A same-source change needs neither the trust acknowledgement nor a recent sign-in.
    const result = await commitPluginChange(env, signedInEarlier, { ...toNightly, selectionSha: current() }, withCarpool);
    assert.equal(result.committed.track, "nightly");
    assert.deepEqual(JSON.parse(github.files.get("lancerlogin.modules.json")!).modules, [{ id: "carpool", source: carpoolSource, commit: pluginCommit, track: "nightly" }]);
    const put = github.calls.filter((call) => call.method === "PUT").at(-1)!;
    assert.match(JSON.parse(put.body!).message, /^Set plugin carpool release track to nightly\n\nRequested in LancerLogin Settings > Modules by Admin user admin\./);
    const audit = JSON.parse(String(env.DB.sqlite.prepare("SELECT metadata_json AS metadata FROM audit_log WHERE action = 'module_selection.changed' ORDER BY created_at DESC LIMIT 1").get()?.metadata));
    assert.equal(audit.track, "nightly"); assert.equal(audit.previousTrack, "stable"); assert.equal(audit.commit, pluginCommit);
    // An upgrade that names no track keeps the plugin's track; returning to Stable removes the field.
    await commitPluginChange(env, fresh, { action: "upgrade", id: "carpool", source: carpoolSource, commit: nextCommit, selectionSha: current(), trustConfirmed: true }, withCarpool);
    assert.equal(JSON.parse(github.files.get("lancerlogin.modules.json")!).modules[0].track, "nightly");
    assert.match(JSON.parse(github.calls.filter((call) => call.method === "PUT").at(-1)!.body!).message, /^Pin plugin carpool at dddddddddddd on the nightly track/);
    await commitPluginChange(env, fresh, { action: "upgrade", id: "carpool", source: carpoolSource, commit: nextCommit, track: "stable", selectionSha: current(), trustConfirmed: true }, withCarpool);
    assert.deepEqual(JSON.parse(github.files.get("lancerlogin.modules.json")!).modules, [{ id: "carpool", source: carpoolSource, commit: nextCommit }]);
    // An official module that the selection does not pin can move to Nightly; the selection then pins it.
    await commitPluginChange(env, fresh, { action: "upgrade", id: "hour-tracking", source: outreachSource, commit: "e".repeat(40), track: "nightly", selectionSha: current(), trustConfirmed: true }, withCarpool);
    assert.deepEqual(JSON.parse(github.files.get("lancerlogin.modules.json")!).modules.at(-1), { id: "hour-tracking", source: outreachSource, commit: "e".repeat(40), track: "nightly" });
  });
});

test("freshness requires a recent full sign-in session, never a short-lived state token", () => {
  const now = Date.now();
  assert.ok(freshUntil({ userId: "a", authenticatedAt: now, expiresAt: now + 8 * 3_600_000 }));
  assert.equal(freshUntil({ userId: "a", authenticatedAt: now - reauthenticationWindowMs - 1, expiresAt: now - reauthenticationWindowMs - 1 + 8 * 3_600_000 }), null);
  assert.equal(freshUntil({ userId: "a", authenticatedAt: now, expiresAt: now + 10 * 60_000 }), null);
  assert.equal(freshUntil({ userId: "a", expiresAt: now + 8 * 3_600_000 }), null);
});

test("review shows source, commit, compatibility and declarations without running plugin code or contacting the plugin's host", async () => {
  const env = environment();
  await withGitHub(async (github) => {
    const review = await reviewPluginChange(env, add, installed);
    assert.equal(review.source, carpoolSource); assert.equal(review.commit, pluginCommit);
    assert.equal(review.metadata?.state, "compatible"); assert.equal(review.metadata?.tablePrefix, "carpool_");
    assert.deepEqual(review.metadata?.migrations, ["0001_carpool.sql"]);
    assert.match(review.trustStatement, /same access as LancerLogin/); assert.match(review.declaredNote, /does not run module code/);
    assert.equal(review.selectionSha, "0".repeat(40));
    github.pluginPackage = { ...github.pluginPackage as object, lancerlogin: { moduleId: "carpool", contract: 1, core: ">=3.0.0", tablePrefix: "carpool_", entries: {} } };
    assert.equal((await reviewPluginChange(env, add, installed)).metadata?.state, "incompatible");
    // A repository that declares more than one module is refused, at review and again at commit.
    const single = github.pluginPackage as { lancerlogin: object };
    github.pluginPackage = { ...single, lancerlogin: { ...single.lancerlogin, moduleId: ["carpool", "rideshare"] } };
    await assert.rejects(reviewPluginChange(env, add, installed), { code: "multiple_modules", message: /declares 2 modules \(carpool, rideshare\)\. A module repository must provide exactly one module/ });
    github.pluginPackage = { ...single, lancerlogin: { ...single.lancerlogin, modules: { carpool: {}, rideshare: {} } } };
    await assert.rejects(reviewPluginChange(env, add, installed), { code: "multiple_modules" });
    await assert.rejects(commitPluginChange(env, fresh, { ...add, selectionSha: "0".repeat(40), trustConfirmed: true }, installed), { code: "multiple_modules" });
    assert.equal(github.calls.some((call) => call.method === "PUT"), false);
    github.pluginPackage = 404;
    assert.equal((await reviewPluginChange(env, add, installed)).metadata?.state, "unknown");
    assert.equal((await reviewPluginChange(env, { ...add, source: "https://git.example.org/example/carpool.git" }, installed)).metadata?.state, "unknown");
    await assert.rejects(reviewPluginChange(env, { ...add, commit: "abc1234" }, installed), { code: "invalid_request" });
    await assert.rejects(reviewPluginChange(env, { ...add, id: "attendance" }, installed), { code: "first_party_module" });
    await assert.rejects(reviewPluginChange(env, { ...add, extra: true }, installed), { code: "invalid_request" });
    // Public plugin reads use the stored credential only on api.github.com (the fake refuses any other origin); other hosts are never contacted.
    for (const call of github.calls) { assert.equal(new URL(call.url).origin, "https://api.github.com"); assert.equal(call.url.includes("git.example.org"), false); }
    assert.ok(github.calls.some((call) => call.url.includes("/lancerlogin-carpool/contents/package.json") && call.authorization === `Bearer ${selectionToken}`), "review reads package.json with the stored credential");
  });
});

test("an upgrade that skips a plugin's required earlier release is refused at review and commit; a fresh install is not", async () => {
  const env = environment();
  await withGitHub(async (github) => {
    const base = github.pluginPackage as { lancerlogin: object };
    github.pluginPackage = { ...base, version: "1.2.0", lancerlogin: { ...base.lancerlogin, upgradeRequiresMigrations: ["0002_carpool_move.sql"] } };
    const ledger = (sequence: number, name: string) => env.DB.sqlite.prepare("INSERT INTO platform_module_migrations (module_id, sequence, name, sha256, applied_at) VALUES ('carpool', ?, ?, ?, '2026-10-01T00:00:00.000Z')").run(sequence, name, String(sequence).repeat(64));
    // A fresh install has no ledger rows for the module, so the requirement does not apply.
    const review = await reviewPluginChange(env, add, installed);
    assert.equal(review.metadata?.state, "compatible"); assert.deepEqual(review.metadata?.upgradeRequiresMigrations, ["0002_carpool_move.sql"]);
    // An installation that applied only 0001 must install the release that adds 0002 first, at review and again at commit.
    ledger(1, "0001_carpool.sql");
    const message = /^carpool 1\.2\.0 can't be installed as an upgrade yet\. Install an earlier carpool release first: this installation hasn't applied the carpool migration 0002_carpool_move\.sql \(it has applied up to 0001_carpool\.sql\)\. Update carpool to the release that adds it/;
    await assert.rejects(reviewPluginChange(env, add, installed), { code: "upgrade_path_required", message });
    await assert.rejects(commitPluginChange(env, fresh, { ...add, selectionSha: "0".repeat(40), trustConfirmed: true }, installed), { code: "upgrade_path_required", message });
    assert.equal(github.calls.some((call) => call.method === "PUT"), false);
    // With the prerequisite applied, the upgrade is reviewed and committed.
    ledger(2, "0002_carpool_move.sql");
    assert.equal((await reviewPluginChange(env, add, installed)).metadata?.state, "compatible");
    await commitPluginChange(env, fresh, { ...add, selectionSha: "0".repeat(40), trustConfirmed: true }, installed);
    assert.equal(JSON.parse(github.files.get("lancerlogin.modules.json")!).modules[0].commit, pluginCommit);
    // A malformed declaration makes the plugin incompatible instead of being ignored.
    github.pluginPackage = { ...base, lancerlogin: { ...base.lancerlogin, upgradeRequiresMigrations: "0002_carpool_move.sql" } };
    const malformed = await reviewPluginChange(env, { action: "upgrade", id: "carpool", source: carpoolSource, commit: nextCommit }, installed);
    assert.equal(malformed.metadata?.state, "incompatible"); assert.match(String(malformed.metadata?.reason), /upgradeRequiresMigrations/);
  });
});

test("committing a change stays within its subrequest budget, and a refusal for incompatibility adds none", async () => {
  const env = environment();
  await withGitHub(async (github) => {
    const measure = async (run: () => Promise<unknown>) => { const before = { fetches: github.calls.length, queries: env.DB.subrequests }; await run(); return { fetches: github.calls.length - before.fetches, queries: env.DB.subrequests - before.queries }; };
    const current = () => github.files.has("lancerlogin.modules.json") ? blob(github.files.get("lancerlogin.modules.json")!) : "0".repeat(40);
    // Add: the repository, the selection, the allowlist, package.json, the migration names and the PUT; D1 reads the active
    // update and the module phases, then writes the audit entry and expires prepared updates in one batch.
    assert.deepEqual(await measure(() => commitPluginChange(env, fresh, { ...add, selectionSha: current(), trustConfirmed: true }, installed)), { fetches: 6, queries: 3 });
    // An upgrade that declares a required earlier release also reads the module's migration ledger.
    const base = github.pluginPackage as { lancerlogin: object };
    github.pluginPackage = { ...base, lancerlogin: { ...base.lancerlogin, upgradeRequiresMigrations: ["0001_carpool.sql"] } };
    assert.deepEqual(await measure(() => commitPluginChange(env, fresh, { action: "upgrade", id: "carpool", source: carpoolSource, commit: nextCommit, selectionSha: current(), trustConfirmed: true }, installed)), { fetches: 6, queries: 4 });
    // Removal reads no plugin metadata.
    assert.deepEqual(await measure(() => commitPluginChange(env, fresh, { action: "remove", id: "carpool", selectionSha: current() }, installed)), { fetches: 4, queries: 3 });
  });
});

test("the Worker refuses to commit a commit whose metadata is incompatible, with the review's reason and a stable code", async () => {
  const env = environment();
  await withGitHub(async (github) => {
    const base = github.pluginPackage as { lancerlogin: Record<string, unknown> };
    const field = (changes: Record<string, unknown>) => ({ ...base, lancerlogin: { ...base.lancerlogin, ...changes } });
    const cases: Array<[string, object | string, RegExp]> = [
      ["module_package_invalid", "{ not json", /^The module repository's package\.json is not valid JSON\.$/],
      ["module_metadata_missing", { name: "carpool", version: "1.0.0" }, /^The module repository's package\.json has no lancerlogin field\.$/],
      ["module_id_mismatch", field({ moduleId: "rideshare" }), /^The repository declares module ID "rideshare", not carpool\.$/],
      ["module_upgrade_requirements_invalid", field({ upgradeRequiresMigrations: "0002_carpool_move.sql" }), /^The module's upgradeRequiresMigrations is not a list of its own migration file names\.$/],
      ["module_contract_unsupported", field({ contract: 99 }), /^The module needs module contract 99; this LancerLogin supports 1\.$/],
      ["module_core_unsupported", field({ core: ">=3.0.0" }), /^The module supports LancerLogin >=3\.0\.0; this installation runs 2\.0\.0-beta\.11\.$/],
      ["module_core_range_invalid", field({ core: "^2.0.0" }), /^Core range "\^2\.0\.0" is not supported/],
    ];
    for (const [code, pluginPackage, message] of cases) {
      github.pluginPackage = pluginPackage;
      // Review still answers, so the dialog can show the reason; the same reason and its code refuse the commit.
      const review = await reviewPluginChange(env, add, installed);
      assert.equal(review.metadata?.state, "incompatible", code); assert.equal(review.metadata?.code, code); assert.match(String(review.metadata?.reason), message);
      const before = { fetches: github.calls.length, queries: env.DB.subrequests };
      await assert.rejects(commitPluginChange(env, fresh, { ...add, selectionSha: "0".repeat(40), trustConfirmed: true }, installed), (error: { status?: number; code?: string; message?: string }) => {
        assert.equal(error.status, 409, code); assert.equal(error.code, code); assert.equal(error.message, review.metadata?.reason);
        return true;
      });
      // Refused before the migration names are read or anything is written: fewer subrequests than a commit makes.
      assert.deepEqual({ fetches: github.calls.length - before.fetches, queries: env.DB.subrequests - before.queries }, { fetches: 4, queries: 2 }, code);
    }
    // A repository with several modules keeps its own refusal, at review as well.
    github.pluginPackage = field({ moduleId: ["carpool", "rideshare"] });
    await assert.rejects(commitPluginChange(env, fresh, { ...add, selectionSha: "0".repeat(40), trustConfirmed: true }, installed), { status: 422, code: "multiple_modules" });
    assert.equal(github.calls.some((call) => call.method === "PUT"), false);
    assert.equal(github.files.has("lancerlogin.modules.json"), false);
    assert.equal(env.DB.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'module_selection.changed'").get()?.n, 0);
  });
});

test("an incompatible module can still be kept, moved between tracks at its commit, replaced and removed", async () => {
  const env = environment();
  await withGitHub(async (github) => {
    const base = github.pluginPackage as { lancerlogin: Record<string, unknown> };
    const current = () => blob(github.files.get("lancerlogin.modules.json")!);
    const select = (commit = pluginCommit) => github.files.set("lancerlogin.modules.json", serializeSelection({ modules: [{ id: "carpool", source: carpoolSource, commit }] }));
    const withCarpool: InstalledPlugins = { ...installed, carpool: { source: carpoolSource, commit: pluginCommit, selected: true } };
    select();
    // LancerLogin was updated past the range the installed commit declares.
    github.pluginPackage = { ...base, lancerlogin: { ...base.lancerlogin, core: ">=2.0.0-beta.1 <2.0.0-beta.5" } };
    const trackOnly = { action: "upgrade", id: "carpool", source: carpoolSource, commit: pluginCommit, track: "nightly" };
    assert.equal((await reviewPluginChange(env, trackOnly, withCarpool)).metadata?.code, "module_core_unsupported");
    // Its commit is already pinned, so a release track change is not a new selection.
    await commitPluginChange(env, fresh, { ...trackOnly, selectionSha: current(), trustConfirmed: true }, withCarpool);
    assert.deepEqual(JSON.parse(github.files.get("lancerlogin.modules.json")!).modules, [{ id: "carpool", source: carpoolSource, commit: pluginCommit, track: "nightly" }]);
    // Moving it to another incompatible commit is refused; nothing is written.
    const text = github.files.get("lancerlogin.modules.json");
    await assert.rejects(commitPluginChange(env, fresh, { action: "upgrade", id: "carpool", source: carpoolSource, commit: nextCommit, selectionSha: current(), trustConfirmed: true }, withCarpool), { status: 409, code: "module_core_unsupported" });
    assert.equal(github.files.get("lancerlogin.modules.json"), text);
    // A selection that pins another commit can be returned to the commit this build runs.
    select(nextCommit);
    await commitPluginChange(env, fresh, { action: "upgrade", id: "carpool", source: carpoolSource, commit: pluginCommit, selectionSha: current(), trustConfirmed: true }, withCarpool);
    assert.equal(JSON.parse(github.files.get("lancerlogin.modules.json")!).modules[0].commit, pluginCommit);
    // Removal reads no metadata, so an incompatible module can always be removed.
    select();
    const fetches = github.calls.length;
    await commitPluginChange(env, fresh, { action: "remove", id: "carpool", selectionSha: current() }, withCarpool);
    assert.deepEqual(JSON.parse(github.files.get("lancerlogin.modules.json")!).modules, []);
    assert.equal(github.calls.slice(fetches).some((call) => call.url.includes("/lancerlogin-carpool/")), false);
    // An official module that the selection does not pin can be pinned at the commit it runs, not at another one.
    const official: InstalledPlugins = { "hour-tracking": { source: carpoolSource, commit: "e".repeat(40), official: true } };
    await assert.rejects(commitPluginChange(env, fresh, { action: "upgrade", id: "hour-tracking", source: carpoolSource, commit: nextCommit, selectionSha: current(), trustConfirmed: true }, official), { code: "module_id_mismatch" });
    await commitPluginChange(env, fresh, { action: "upgrade", id: "hour-tracking", source: carpoolSource, commit: "e".repeat(40), track: "nightly", selectionSha: current(), trustConfirmed: true }, official);
    assert.deepEqual(JSON.parse(github.files.get("lancerlogin.modules.json")!).modules, [{ id: "hour-tracking", source: carpoolSource, commit: "e".repeat(40), track: "nightly" }]);
    // A compatible commit replaces an incompatible one.
    select(); github.pluginPackage = base;
    await commitPluginChange(env, fresh, { action: "upgrade", id: "carpool", source: carpoolSource, commit: nextCommit, selectionSha: current(), trustConfirmed: true }, withCarpool);
    assert.equal(JSON.parse(github.files.get("lancerlogin.modules.json")!).modules[0].commit, nextCommit);
  });
});

test("metadata that cannot be read or checked here does not refuse a commit; composition checks it", async () => {
  await withGitHub(async (github) => {
    // GitHub fails, refuses or does not have the file: the state is unknown, as at review, and the change is committed.
    for (const status of [404, 500, 403]) {
      const env = environment(); github.files.delete("lancerlogin.modules.json"); github.pluginPackage = status;
      assert.equal((await reviewPluginChange(env, add, installed)).metadata?.state, "unknown");
      await commitPluginChange(env, fresh, { ...add, selectionSha: "0".repeat(40), trustConfirmed: true }, installed);
      assert.equal(JSON.parse(github.files.get("lancerlogin.modules.json")!).modules[0].commit, pluginCommit, String(status));
    }
    // Another host is never contacted, and an installation that is not on an official release cannot check a Core range.
    github.files.delete("lancerlogin.modules.json");
    await commitPluginChange(environment(), fresh, { ...add, source: "https://git.example.org/example/carpool.git", selectionSha: "0".repeat(40), trustConfirmed: true }, installed);
    github.files.delete("lancerlogin.modules.json"); github.pluginPackage = new GitHub().pluginPackage;
    const development = { ...environment(), RELEASE_VERSION: "development" } as ReturnType<typeof environment>;
    assert.equal((await reviewPluginChange(development, add, installed)).metadata?.state, "unknown");
    await commitPluginChange(development, fresh, { ...add, selectionSha: "0".repeat(40), trustConfirmed: true }, installed);
    assert.equal(JSON.parse(github.files.get("lancerlogin.modules.json")!).modules[0].commit, pluginCommit);
  });
});

test("a beta Core satisfies the ranges the pinned official and known plugins declare, at commit as in composition", async () => {
  // The Core ranges declared at the commits in scripts/official-modules.json and scripts/known-modules.json.
  const declared = { "hour-tracking": ">=2.1.0-beta.7 <3.0.0", carpool: ">=2.0.0-beta.11 <3.0.0" };
  const version = (JSON.parse(readFileSync("package.json", "utf8")) as { version: string }).version;
  await withGitHub(async (github) => {
    const base = github.pluginPackage as { lancerlogin: Record<string, unknown> };
    const commitOn = (core: string, range: string) => {
      github.files.delete("lancerlogin.modules.json"); github.pluginPackage = { ...base, lancerlogin: { ...base.lancerlogin, core: range } };
      return commitPluginChange({ ...environment(), RELEASE_VERSION: core } as ReturnType<typeof environment>, fresh, { ...add, selectionSha: "0".repeat(40), trustConfirmed: true }, installed);
    };
    for (const core of [version, "2.1.0-beta.10", "2.1.0"]) for (const range of Object.values(declared)) {
      await commitOn(core, range);
      assert.equal(JSON.parse(github.files.get("lancerlogin.modules.json")!).modules[0].commit, pluginCommit, `${core} ${range}`);
    }
    // A stable upper bound still excludes that release's betas, and a beta below the lower bound is refused.
    await assert.rejects(commitOn("3.0.0-beta.1", declared.carpool), { code: "module_core_unsupported" });
    await assert.rejects(commitOn("2.1.0-beta.6", declared["hour-tracking"]), { code: "module_core_unsupported" });
  });
});

test("a change commits optimistically, is audited, expires prepared updates and survives a concurrent edit only by review", async () => {
  const env = environment();
  await withGitHub(async (github) => {
    env.DB.sqlite.exec("INSERT INTO web_update_requests (id,installation_id,release_tag,release_sha,release_notes,previous_version,state,created_at,expires_at,updated_at) VALUES ('11111111-1111-4111-8111-111111111111','primary','v2.0.0-beta.12','" + releaseSha + "','n','2.0.0-beta.11','prepared','2026-01-01','2999-01-01','2026-01-01')");
    await assert.rejects(commitPluginChange(env, fresh, { ...add, selectionSha: "0".repeat(40) }, installed), { code: "trust_confirmation_required" });
    const result = await commitPluginChange(env, signedInEarlier, { ...add, selectionSha: "0".repeat(40), trustConfirmed: true }, installed);
    const text = github.files.get("lancerlogin.modules.json")!;
    assert.deepEqual(JSON.parse(text), { format: 1, modules: [{ id: "carpool", source: carpoolSource, commit: pluginCommit }] });
    assert.equal(result.committed.selectionSha, blob(text));
    const audit = env.DB.sqlite.prepare("SELECT actor_user_id AS actor, metadata_json AS metadata FROM audit_log WHERE action = 'module_selection.changed'").all() as Array<{ actor: string; metadata: string }>;
    assert.equal(audit.length, 1); assert.equal(audit[0]!.actor, "admin");
    assert.deepEqual(JSON.parse(audit[0]!.metadata), { action: "add", moduleId: "carpool", source: carpoolSource, commit: pluginCommit, previousCommit: null, track: "stable", previousTrack: null, selectionSha: blob(text), repositoryCommit: "f".repeat(40) });
    assert.equal(env.DB.sqlite.prepare("SELECT state, error_code AS code FROM web_update_requests").get()?.code, "module_selection_changed");
    // Reviewing against a stale blob, or a concurrent repository edit, is refused without writing.
    await assert.rejects(commitPluginChange(env, fresh, { action: "upgrade", id: "carpool", source: carpoolSource, commit: nextCommit, selectionSha: "0".repeat(40), trustConfirmed: true }, installed), { code: "selection_changed" });
    github.conflictNextPut = true;
    await assert.rejects(commitPluginChange(env, fresh, { action: "upgrade", id: "carpool", source: carpoolSource, commit: nextCommit, selectionSha: blob(text), trustConfirmed: true }, installed), { code: "selection_changed" });
    assert.equal(github.files.get("lancerlogin.modules.json"), text);
    await commitPluginChange(env, fresh, { action: "upgrade", id: "carpool", source: carpoolSource, commit: nextCommit, selectionSha: blob(text), trustConfirmed: true }, installed);
    assert.equal(JSON.parse(github.files.get("lancerlogin.modules.json")!).modules[0].commit, nextCommit);
    const puts = github.calls.filter((call) => call.method === "PUT");
    assert.equal(JSON.parse(puts[0]!.body!).sha, undefined, "creating the file sends no blob SHA");
    assert.equal(JSON.parse(puts.at(-1)!.body!).sha, blob(text));
  });
});

test("the source allowlist in the private repository limits additions and an invalid list refuses all", async () => {
  const env = environment();
  await withGitHub(async (github) => {
    github.files.set("lancerlogin.plugin-sources.json", JSON.stringify({ format: 1, allowedSources: ["github.com/trusted"] }));
    await assert.rejects(reviewPluginChange(env, add, installed), { code: "source_not_allowed" });
    await assert.rejects(commitPluginChange(env, fresh, { ...add, selectionSha: "0".repeat(40), trustConfirmed: true }, installed), { code: "source_not_allowed" });
    github.files.set("lancerlogin.plugin-sources.json", "not json");
    await assert.rejects(reviewPluginChange(env, add, installed), { code: "source_not_allowed" });
    github.files.set("lancerlogin.plugin-sources.json", JSON.stringify({ format: 1, allowedSources: ["github.com/example"] }));
    await commitPluginChange(env, fresh, { ...add, selectionSha: "0".repeat(40), trustConfirmed: true }, installed);
    assert.equal(github.calls.some((call) => call.method === "PUT" && call.url.includes("plugin-sources")), false);
  });
});

test("changes are refused while a web update is active, and removal while the module is enabled, retained or deleting", async () => {
  const env = environment();
  await withGitHub(async (github) => {
    github.files.set("lancerlogin.modules.json", serializeSelection({ modules: [{ id: "carpool", source: carpoolSource, commit: pluginCommit }] }));
    const sha = blob(github.files.get("lancerlogin.modules.json")!);
    const withCarpool: InstalledPlugins = { ...installed, carpool: { source: carpoolSource, commit: pluginCommit, selected: true } };
    env.DB.sqlite.exec("INSERT INTO web_update_requests (id,installation_id,release_tag,release_sha,release_notes,previous_version,state,created_at,expires_at,updated_at) VALUES ('22222222-2222-4222-8222-222222222222','primary','v2.0.0-beta.12','" + releaseSha + "','n','2.0.0-beta.11','running','2026-01-01','2999-01-01','2026-01-01')");
    await assert.rejects(commitPluginChange(env, fresh, { action: "remove", id: "carpool", selectionSha: sha }, withCarpool), { code: "update_active" });
    env.DB.sqlite.exec("UPDATE web_update_requests SET state = 'succeeded'");
    for (const [phase, extra] of [["enabled", ""], ["retained", ",disabled_at='2026-01-01T00:00:00.000Z',delete_after='2026-01-08T00:00:00.000Z'"], ["deleting", ",disabled_at='2026-01-01T00:00:00.000Z',delete_after='2026-01-08T00:00:00.000Z'"]] as const) {
      env.DB.sqlite.exec("DELETE FROM platform_modules WHERE module_id = 'carpool'");
      env.DB.sqlite.exec(`INSERT INTO platform_modules (installation_id,module_id,contract_version,generation,phase,setup_version${extra ? ",disabled_at,delete_after" : ""}) VALUES ('primary','carpool',1,1,'${phase}',1${extra ? ",'2026-01-01T00:00:00.000Z','2026-01-08T00:00:00.000Z'" : ""})`);
      await assert.rejects(commitPluginChange(env, fresh, { action: "remove", id: "carpool", selectionSha: sha }, withCarpool), { code: "module_in_use" });
    }
    env.DB.sqlite.exec("UPDATE platform_modules SET phase = 'deleted', disabled_at = NULL, delete_after = NULL WHERE module_id = 'carpool'");
    await commitPluginChange(env, fresh, { action: "remove", id: "carpool", selectionSha: sha }, withCarpool);
    assert.deepEqual(JSON.parse(github.files.get("lancerlogin.modules.json")!).modules, []);
    // An official module's selection pin can be removed while enabled: it returns to LancerLogin's pin.
    github.files.set("lancerlogin.modules.json", serializeSelection({ modules: [{ id: "hour-tracking", source: outreachSource, commit: nextCommit }] }));
    env.DB.sqlite.exec("INSERT INTO platform_modules (installation_id,module_id,contract_version,generation,phase,setup_version) VALUES ('primary','hour-tracking',1,1,'enabled',1)");
    await commitPluginChange(env, fresh, { action: "remove", id: "hour-tracking", selectionSha: blob(github.files.get("lancerlogin.modules.json")!) }, installed);
    await assert.rejects(reviewPluginChange(env, { action: "remove", id: "hour-tracking" }, installed), { code: "not_selected" });
  });
});

test("routes require an active Admin and the exact dashboard Origin, need no re-authentication for module changes, and never expose credentials", async () => {
  const env = environment();
  env.DB.sqlite.prepare("UPDATE users SET password_hash = ? WHERE id = 'admin'").run(await storedPassword("correct horse battery"));
  const codec = createSessionCodec(secret);
  const stale = createSessionCodec(secret, () => Date.now() - 20 * 60_000);
  const admin = `lancerlogin_session=${await stale.issue({ userId: "admin", role: "admin" })}`;
  const operator = `lancerlogin_session=${await codec.issue({ userId: "operator", role: "operator" })}`;
  const call = (path: string, cookie: string, body?: unknown, requestOrigin = origin) => worker.fetch(new Request(`https://api.example.test${path}`, body === undefined ? { headers: { cookie } } : { method: "POST", headers: { cookie, origin: requestOrigin, "content-type": "application/json" }, body: JSON.stringify(body) }), env);
  await withGitHub(async (github) => {
    assert.equal((await call("/admin/plugins", operator)).status, 403);
    const state = await call("/admin/plugins", admin);
    assert.equal(state.status, 200);
    const text = await state.text();
    for (const value of [selectionToken, dispatchToken, secret]) assert.equal(text.includes(value), false);
    const view = JSON.parse(text);
    assert.equal(view.credential.state, "ready"); assert.equal("protection" in view, false); assert.equal("reauthentication" in view, false, "module changes ask for no identity confirmation");
    assert.deepEqual(view.installed.map((item: { id: string }) => item.id), []);
    assert.equal((await call("/admin/plugins/review", admin, add, "https://evil.example")).status, 403);
    assert.equal((await call("/admin/plugins/review", operator, add)).status, 403);
    assert.equal((await call("/admin/plugins/release", admin, { id: "carpool", source: carpoolSource, track: "nightly" }, "https://evil.example")).status, 403);
    assert.equal((await call("/admin/plugins/release", operator, { id: "carpool", source: carpoolSource, track: "nightly" })).status, 403);
    const lookup = await call("/admin/plugins/release", admin, { id: "carpool", source: carpoolSource, track: "nightly" });
    assert.equal(lookup.status, 200); assert.equal((await lookup.json()).release.tag, "v1.1.0-nightly.20261025");
    // Adding by repository URL looks up the release before the module ID is known.
    const byUrl = await call("/admin/plugins/release", admin, { source: carpoolSource, track: "stable" });
    assert.equal(byUrl.status, 200); assert.equal((await byUrl.json()).release.tag, "v1.0.0");
    assert.equal((await call("/admin/plugins/release", admin, { source: "https://github.com/example/carpool", track: "stable" })).status, 400);
    assert.ok(github.calls.some((entry) => entry.url.includes("/lancerlogin-carpool/releases") && entry.authorization === `Bearer ${selectionToken}`), "the route passes the stored selection credential to the release lookup");
    // An older dashboard tab, which sends no review value, is told to reload.
    const unreviewed = await call("/admin/plugins/change", admin, { ...add, selectionSha: "0".repeat(40), trustConfirmed: true });
    assert.equal(unreviewed.status, 409); assert.deepEqual(await unreviewed.json(), { error: "This page is out of date. Reload the page and try again.", code: "reload_required" });
    // The session signed in twenty minutes ago commits a reviewed change: no password prompt. An Operator, or the same
    // Admin's reviewed request from another Origin, is still refused, and nothing is written.
    const reviewed = await (await call("/admin/plugins/review", admin, add)).json();
    assert.equal(typeof reviewed.reviewToken, "string"); assert.equal(reviewed.trustRequired, true); assert.equal(reviewed.label, "Carpool");
    const reviewedRequest = { ...add, selectionSha: reviewed.selectionSha, reviewToken: reviewed.reviewToken, trustConfirmed: true };
    assert.equal((await call("/admin/plugins/change", operator, reviewedRequest)).status, 403);
    assert.equal((await call("/admin/plugins/change", admin, reviewedRequest, "https://evil.example")).status, 403);
    assert.equal((await call("/admin/plugins/change", admin, reviewedRequest, "")).status, 403);
    assert.equal(github.calls.some((entry) => entry.method === "PUT"), false);
    const changed = await call("/admin/plugins/change", admin, reviewedRequest);
    assert.equal(changed.status, 201);
    assert.equal(JSON.stringify(await changed.json()).includes(selectionToken), false);
    assert.equal(env.DB.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'auth.reauthenticated'").get()?.n, 0);
    // Module access grants still confirm identity through these routes. Identity confirmation hashes in the browser too: this Admin's salt, then K.
    const asAdmin = (path: string, body: unknown) => call(path, admin, body);
    assert.equal((await call("/admin/plugins/reauthenticate/params", operator, {})).status, 403);
    assert.equal((await call("/admin/plugins/reauthenticate/params", admin, {}, "https://evil.example")).status, 403);
    const outdated = await call("/admin/plugins/reauthenticate", admin, { password: "correct horse battery" });
    assert.equal(outdated.status, 409); assert.equal((await outdated.json()).code, "reload_required");
    const wrong = await reauthenticate(asAdmin, "wrong");
    assert.equal(wrong.status, 401); assert.equal((await wrong.json()).code, "reauthentication_failed");
    const reauth = await reauthenticate(asAdmin, "correct horse battery", "module_access");
    assert.equal(reauth.status, 200);
    assert.ok(/lancerlogin_session=([^;]+)/.exec(reauth.headers.get("set-cookie") ?? "")?.[1]);
    assert.equal(env.DB.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'auth.reauthenticated'").get()?.n, 1);
    // A legacy scrypt$ row is confirmed with the password once and re-salted to scrypt-c, as at sign-in.
    const legacy = await legacyPassword("correct horse battery");
    env.DB.sqlite.prepare("UPDATE users SET password_hash = ? WHERE id = 'admin'").run(legacy);
    const legacyParams = await (await call("/admin/plugins/reauthenticate/params", admin, {})).json() as { legacy: boolean };
    assert.equal(legacyParams.legacy, true);
    assert.equal((await call("/admin/plugins/reauthenticate", admin, { key: legacy.split("$")[5] })).status, 401, "the old K alone never confirms");
    assert.equal((await reauthenticate(asAdmin, "correct horse battery", "module_access")).status, 200);
    assert.match(String(env.DB.sqlite.prepare("SELECT password_hash AS hash FROM users WHERE id = 'admin'").get()?.hash), /^scrypt-c\$/);
    assert.equal((await reauthenticate(asAdmin, "correct horse battery")).status, 200);
    // The status never reads the production environment's protection rules.
    assert.equal(github.calls.some((entry) => entry.url.includes("/environments/")), false);
  });
});

test("the apply-plugin-changes mode prepares the installed release, pins the selection and dispatches the fixed workflow once", async () => {
  const env = environment();
  const cookie = `lancerlogin_session=${await createSessionCodec(secret).issue({ userId: "admin", role: "admin" })}`;
  const post = (path: string, body: unknown) => worker.fetch(new Request(`https://api.example.test${path}`, { method: "POST", headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify(body) }), env);
  await withGitHub(async (github) => {
    github.files.set("lancerlogin.modules.json", serializeSelection({ modules: [{ id: "carpool", source: carpoolSource, commit: pluginCommit }] }));
    assert.equal((await post("/admin/web-updates/prepare", { mode: "anything" })).status, 400);
    assert.equal((await post("/admin/web-updates/prepare", { mode: "modules", release: "v9.0.0" })).status, 400);
    const prepared = await (await post("/admin/web-updates/prepare", { mode: "modules" })).json();
    assert.equal(prepared.request.mode, "modules"); assert.equal(prepared.request.targetTag, "v2.0.0-beta.11"); assert.equal(prepared.request.targetCommit, releaseSha);
    const row = (await latestUpdate(env))!;
    assert.equal(row.module_selection_sha, blob(github.files.get("lancerlogin.modules.json")!));
    assert.equal(row.previous_version, "2.0.0-beta.11");
    // Changing the selection after preparation expires the prepared request.
    await commitPluginChange(env, fresh, { action: "upgrade", id: "carpool", source: carpoolSource, commit: nextCommit, selectionSha: row.module_selection_sha!, trustConfirmed: true }, installed);
    assert.equal((await latestUpdate(env))!.state, "expired");
    const again = await (await post("/admin/web-updates/prepare", { mode: "modules" })).json();
    await recordUpdateBackup(env, again.request.requestId);
    await startWebUpdate(env, { requestId: again.request.requestId, backupSaved: true }, "admin");
    await startWebUpdate(env, { requestId: again.request.requestId, backupSaved: true }, "admin");
    const dispatches = github.calls.filter((entry) => entry.url.endsWith("/dispatches"));
    assert.equal(dispatches.length, 1);
    assert.equal(dispatches[0]!.authorization, `Bearer ${dispatchToken}`);
    assert.deepEqual(JSON.parse(dispatches[0]!.body!), { ref: "main", inputs: { request_id: again.request.requestId, release_tag: "v2.0.0-beta.11", release_sha: releaseSha } });
    // While that update runs, the selection cannot change.
    await assert.rejects(commitPluginChange(env, fresh, { action: "upgrade", id: "carpool", source: carpoolSource, commit: pluginCommit, selectionSha: blob(github.files.get("lancerlogin.modules.json")!), trustConfirmed: true }, installed), { code: "update_active" });
  });
});

test("plugin changes need the selection credential and an official installed release", async () => {
  const env = environment(); delete (env as Partial<Env>).MODULE_SELECTION_TOKEN;
  const cookie = `lancerlogin_session=${await createSessionCodec(secret).issue({ userId: "admin", role: "admin" })}`;
  const post = (body: unknown, target = env) => worker.fetch(new Request("https://api.example.test/admin/web-updates/prepare", { method: "POST", headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify(body) }), target);
  await withGitHub(async () => {
    assert.equal((await (await post({ mode: "modules" })).json()).code, "selection_credential_required");
    const expired = environment(); expired.MODULE_SELECTION_TOKEN_EXPIRES_AT = "2020-01-01T00:00:00.000Z";
    assert.equal((await (await post({ mode: "modules" }, expired)).json()).code, "selection_credential_expired");
    const development = environment(); development.RELEASE_VERSION = "development";
    assert.equal((await (await post({ mode: "modules" }, development)).json()).code, "release_unavailable");
  });
});

const sqliteQuery = (database: D1) => async (sql: string, params: readonly unknown[] = []) => database.sqlite.prepare(sql).all(...params as []) as Record<string, unknown>[];
const enabledCarpool = "INSERT INTO platform_modules (installation_id,module_id,contract_version,generation,phase,setup_version) VALUES ('primary','carpool',1,1,'enabled',1); INSERT INTO carpool_plans(installation_id,id,title,created_at,updated_at) VALUES('primary','kept-plan','Synthetic kept plan','2026-03-01T00:00:00Z','2026-03-01T00:00:00Z');";
const knownCarpool = () => (JSON.parse(readFileSync("scripts/known-modules.json", "utf8")) as { modules: Array<{ id: string; source: string; commit: string }> }).modules.find((entry) => entry.id === "carpool")!;

test("an extracted module counts as used by the backup definition, and a deliberately disabled one does not", async () => {
  const { extractedModulesInUse } = await import("../apps/api/src/extracted-modules.ts");
  const database = new D1(); const query = sqliteQuery(database);
  const ids = async (composed: string[] = []) => (await extractedModulesInUse(query, new Set(composed))).map((module) => module.id);
  assert.deepEqual(await ids(), []);
  database.sqlite.exec("INSERT INTO platform_modules (installation_id,module_id,contract_version,generation,phase,setup_version) VALUES ('primary','carpool',1,1,'disabled',1)");
  assert.deepEqual(await ids(), [], "disabled and never used passes");
  database.sqlite.exec("UPDATE platform_modules SET phase = 'enabled' WHERE module_id = 'carpool'");
  assert.deepEqual(await ids(), ["carpool"]);
  assert.deepEqual(await ids(["carpool"]), [], "composing the plugin keeps it");
  database.sqlite.exec("UPDATE platform_modules SET phase = 'deleted' WHERE module_id = 'carpool'");
  assert.deepEqual(await ids(), []);
  database.sqlite.exec("INSERT INTO carpool_plans(installation_id,id,title,created_at,updated_at) VALUES('primary','p','Plan','2026-03-01T00:00:00Z','2026-03-01T00:00:00Z')");
  assert.deepEqual(await ids(), ["carpool"], "module rows count as use");
  database.sqlite.exec("DELETE FROM carpool_plans; INSERT INTO platform_modules (installation_id,module_id,contract_version,generation,phase,setup_version) VALUES ('primary','hour-tracking',1,1,'disabled',1); INSERT INTO platform_module_setup_progress(installation_id,module_id,step_id,setup_version,outcome,completed_at) VALUES ('primary','hour-tracking','workspace',1,'completed','2026-03-01T00:00:00.000Z')");
  assert.deepEqual(await ids(), ["hour-tracking"], "setup progress counts as use");
});

test("the known plugin list names only extracted modules and agrees with the official pins", async () => {
  const known = JSON.parse(readFileSync("scripts/known-modules.json", "utf8")) as { modules: Array<{ id: string; source: string; commit: string }> };
  const official = JSON.parse(readFileSync("scripts/official-modules.json", "utf8")) as { modules: Array<{ id: string; source: string; commit: string }> };
  const { extractedModules } = await import("../apps/api/src/extracted-modules.ts");
  parseSelectionFile(JSON.stringify({ format: 1, modules: known.modules.map(({ id, source, commit }) => ({ id, source, commit })) }));
  for (const entry of known.modules) assert.ok(extractedModules.some((module) => module.id === entry.id), entry.id);
  for (const entry of official.modules) {
    const listed = known.modules.find((item) => item.id === entry.id);
    if (!listed) continue;
    assert.equal(listed.commit, entry.commit, `${entry.id} must use the official pin`);
    if (!entry.source.startsWith("file:")) assert.equal(listed.source, entry.source);
  }
});

test("updates are refused before preparation and before claim while a used extracted module would be dropped", async () => {
  const env = environment(); env.DB.sqlite.exec(enabledCarpool);
  const cookie = `lancerlogin_session=${await createSessionCodec(secret).issue({ userId: "admin", role: "admin" })}`;
  const known = knownCarpool();
  await withGitHub(async (github) => {
    const migrations = await (await worker.fetch(new Request("https://api.example.test/admin/plugins/migrations", { headers: { cookie } }), env)).json();
    assert.deepEqual(migrations, { required: [{ id: "carpool", label: "Carpool", plugin: { source: known.source, commit: known.commit } }] });
    const refused = await worker.fetch(new Request("https://api.example.test/admin/web-updates/prepare", { method: "POST", headers: { cookie, origin, "content-type": "application/json" }, body: "{}" }), env);
    assert.equal(refused.status, 409); assert.equal((await refused.json()).code, "module_migration_required");
    assert.equal(github.calls.some((call) => call.url.includes("/actions/workflows/")), false, "nothing is prepared");
    assert.equal(await latestUpdate(env), null);
  });
  // The controller refuses before claim and records a sanitized code, which the Worker keeps when the run fails.
  const { preflightModuleGuard } = await import("../scripts/run-web-upgrade.mjs");
  const id = "44444444-4444-4444-8444-444444444444";
  env.DB.sqlite.exec(`INSERT INTO web_update_requests (id,installation_id,release_tag,release_sha,release_notes,previous_version,state,created_at,expires_at,updated_at,started_at,run_id,backup_exported_at) VALUES ('${id}','primary','v2.0.0-beta.12','${releaseSha}','n','2.0.0-beta.11','queued','2026-01-01','2999-01-01','2026-01-01','2026-01-01','91','2026-01-01')`);
  const record = async (code: string) => { env.DB.sqlite.prepare("UPDATE web_update_requests SET error_code = ? WHERE id = ? AND executor_run_id IS NULL").run(code, id); };
  await assert.rejects(preflightModuleGuard({ query: sqliteQuery(env.DB), composed: ["hour-tracking"], record }), /module_migration_required/);
  await preflightModuleGuard({ query: sqliteQuery(env.DB), composed: ["hour-tracking", "carpool"], record: async () => assert.fail("no diagnostic when composed") });
  assert.equal(env.DB.sqlite.prepare("SELECT executor_run_id AS claimed FROM web_update_requests WHERE id = ?").get(id)?.claimed, null);
  const { webUpdateStatus } = await import("../apps/api/src/web-updates.ts");
  const previous = globalThis.fetch;
  globalThis.fetch = async (input) => {
    assert.match(String(input), /\/actions\/runs\/91$/);
    return Response.json({ status: "completed", conclusion: "failure", path: ".github/workflows/upgrade-web.yml", display_title: `LancerLogin web update ${id}`, event: "workflow_dispatch" });
  };
  try { const view = await webUpdateStatus(env); assert.equal(view.latestCompletedRequest?.state, "failed"); assert.equal(view.latestCompletedRequest?.errorCode, "module_migration_required:carpool"); }
  finally { globalThis.fetch = previous; }
});

test("keeping a used extracted module through the plugin flow lets the update proceed", async () => {
  const env = environment(); env.DB.sqlite.exec(enabledCarpool);
  const known = knownCarpool();
  await withGitHub(async (github) => {
    github.pluginPackage = 404;
    const { requiredModuleMigrations } = await import("../apps/api/src/plugin-selection.ts");
    assert.equal((await requiredModuleMigrations(env, installed)).length, 1);
    await commitPluginChange(env, fresh, { action: "add", id: "carpool", source: known.source, commit: known.commit, selectionSha: "0".repeat(40), trustConfirmed: true }, installed);
    assert.deepEqual(await requiredModuleMigrations(env, installed), []);
    assert.deepEqual(JSON.parse(github.files.get("lancerlogin.modules.json")!).modules, [{ id: "carpool", source: known.source, commit: known.commit }]);
  });
});

test("Google re-authentication must sign in the same Admin and returns to Settings > Modules freshly authenticated", async () => {
  const { encryptIntegration } = await import("../apps/api/src/integration-crypto.ts");
  const env = environment(); (env as unknown as { INTEGRATION_KEY: string }).INTEGRATION_KEY = secret;
  const encrypted = await encryptIntegration({ clientId: "client-id", clientSecret: "client-secret" }, secret);
  env.DB.sqlite.exec("UPDATE installations SET auth_mode = 'google', google_enabled = 1; UPDATE users SET email = 'admin@example.test' WHERE id = 'admin'; UPDATE users SET email = 'operator@example.test' WHERE id = 'operator'");
  env.DB.sqlite.prepare("INSERT INTO encrypted_integrations (id, installation_id, provider, ciphertext, iv, updated_at) VALUES ('google-1','primary','google',?,?,'2026-01-01')").run(encrypted.ciphertext, encrypted.iv);
  const stale = `lancerlogin_session=${await createSessionCodec(secret, () => Date.now() - 20 * 60_000).issue({ userId: "admin", role: "admin" })}`;
  assert.equal((await worker.fetch(new Request("https://api.example.test/auth/google/start?reauth=modules"), env)).status, 401, "re-authentication needs the current Admin session");
  const started = await worker.fetch(new Request("https://api.example.test/auth/google/start?reauth=modules", { headers: { cookie: stale } }), env);
  assert.equal(started.status, 302);
  const cookies = started.headers.getSetCookie();
  const state = new URL(started.headers.get("location")!).searchParams.get("state")!;
  assert.ok(cookies.some((value) => value.startsWith("lancerlogin_oauth_reauth=admin;")));
  const callbackCookie = `lancerlogin_oauth_state=${state}; lancerlogin_oauth_reauth=admin`;
  const previous = globalThis.fetch;
  for (const [email, expected] of [["operator@example.test", 403], ["admin@example.test", 302]] as const) {
    let calls = 0;
    globalThis.fetch = async () => { calls++; return calls === 1 ? Response.json({ id_token: "google-token" }) : Response.json({ aud: "client-id", email, email_verified: "true", iss: "https://accounts.google.com" }); };
    try {
      const callback = await worker.fetch(new Request(`https://api.example.test/auth/google/callback?code=one-time&state=${encodeURIComponent(state)}`, { headers: { cookie: callbackCookie } }), env);
      assert.equal(callback.status, expected);
      if (expected === 302) {
        assert.equal(callback.headers.get("location"), `${origin}/settings/modules?reauthenticated=1`);
        const session = /lancerlogin_session=([^;]+)/.exec(callback.headers.getSetCookie().join("\n"))![1]!;
        const principal = await createSessionCodec(secret).verify(session);
        assert.ok(principal && freshUntil(principal));
        assert.ok(callback.headers.getSetCookie().some((value) => value.startsWith("lancerlogin_oauth_reauth=;")));
      }
    } finally { globalThis.fetch = previous; }
  }
  assert.equal(env.DB.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'auth.reauthenticated'").get()?.n, 1);
});

test("only the change an Admin just reviewed can be committed", async () => {
  const env = environment();
  await withGitHub(async (github) => {
    const review = await reviewPluginChange(env, add, installed, fresh);
    const reviewed = { ...add, selectionSha: review.selectionSha, trustConfirmed: true };
    assert.match(review.reviewToken!, /^\d{13}\.[A-Za-z0-9_-]{43}$/);
    assert.equal((await reviewPluginChange(env, add, installed)).reviewToken, undefined, "only a signed-in Admin's review is confirmable");
    const refused = (input: Record<string, unknown>, principal = fresh) => assert.rejects(commitReviewedChange(env, principal, input, installed), { status: 409, code: "review_required", message: /^Review the change again before confirming it\./ });

    // A hand-made request cannot reuse the review for another commit, source, module, track or action, or as another Admin.
    await refused({ ...reviewed, commit: nextCommit, reviewToken: review.reviewToken });
    await refused({ ...reviewed, source: "https://github.com/example/other.git", reviewToken: review.reviewToken });
    await refused({ ...reviewed, id: "rideshare", reviewToken: review.reviewToken });
    await refused({ ...reviewed, track: "nightly", reviewToken: review.reviewToken });
    await refused({ ...reviewed, action: "upgrade", reviewToken: review.reviewToken });
    await refused({ ...reviewed, reviewToken: review.reviewToken }, { ...fresh, userId: "other-admin" });
    // Nor against a selection other than the one reviewed, with a made-up or altered value, or after the review expired.
    await refused({ ...reviewed, selectionSha: "1".repeat(40), reviewToken: review.reviewToken });
    await refused({ ...reviewed, reviewToken: `${Date.now() + 60_000}.${"A".repeat(43)}` });
    await refused({ ...reviewed, reviewToken: review.reviewToken!.replace(/^\d{13}/, String(Date.now() + 10 * reviewValidityMs)) });
    await refused({ ...reviewed, reviewToken: await pluginReviewToken(env, fresh.userId, add, review.selectionSha, Date.now() - 1) });
    await refused({ ...reviewed, reviewToken: 7 });
    // A dashboard tab opened before this release sends no value: it is told to reload, not shown a confusing error.
    await assert.rejects(commitReviewedChange(env, fresh, reviewed, installed), { status: 409, code: "reload_required", message: "This page is out of date. Reload the page and try again." });
    assert.equal(github.files.has("lancerlogin.modules.json"), false, "nothing was committed");
    assert.equal(github.calls.some((call) => call.method === "PUT"), false);

    // The reviewed request itself commits, and its value does not carry over to the next change.
    await commitReviewedChange(env, fresh, { ...reviewed, reviewToken: review.reviewToken }, installed);
    assert.equal(JSON.parse(github.files.get("lancerlogin.modules.json")!).modules[0].commit, pluginCommit);
    await refused({ action: "remove", id: "carpool", selectionSha: blob(github.files.get("lancerlogin.modules.json")!), reviewToken: review.reviewToken });
    const removal = await reviewPluginChange(env, { action: "remove", id: "carpool" }, installed, fresh);
    await commitReviewedChange(env, fresh, { action: "remove", id: "carpool", selectionSha: removal.selectionSha, reviewToken: removal.reviewToken }, installed);
    assert.deepEqual(JSON.parse(github.files.get("lancerlogin.modules.json")!).modules, []);
  });
});

test("a same-source update commits without the trust acknowledgement or a recent sign-in; an addition or a new source needs it, decided by the Worker", async () => {
  const env = environment();
  const fork = "https://github.com/example/carpool-fork.git";
  await withGitHub(async (github) => {
    github.files.set("lancerlogin.modules.json", serializeSelection({ modules: [{ id: "carpool", source: carpoolSource, commit: pluginCommit }] }));
    const withCarpool: InstalledPlugins = { ...installed, carpool: { source: carpoolSource, commit: pluginCommit, selected: true } };
    const current = () => blob(github.files.get("lancerlogin.modules.json")!);
    // An update from the source the selection records: no trust flag, and a sign-in long before the change.
    const update = { action: "upgrade", id: "carpool", source: carpoolSource, commit: nextCommit };
    const review = await reviewPluginChange(env, update, withCarpool, signedInEarlier);
    assert.equal(review.trustRequired, false);
    await commitReviewedChange(env, signedInEarlier, { ...update, selectionSha: review.selectionSha, reviewToken: review.reviewToken }, withCarpool);
    assert.equal(JSON.parse(github.files.get("lancerlogin.modules.json")!).modules[0].commit, nextCommit);
    // A module included with LancerLogin that the selection does not list is updated from the source this build runs.
    const official = { action: "upgrade", id: "hour-tracking", source: outreachSource, commit: "7".repeat(40) };
    assert.equal((await reviewPluginChange(env, official, withCarpool)).trustRequired, false);
    await commitPluginChange(env, signedInEarlier, { ...official, selectionSha: current() }, withCarpool);
    // A new source is refused without the acknowledgement, however the request describes itself.
    const moved = { action: "upgrade", id: "carpool", source: fork, commit: nextCommit };
    assert.equal((await reviewPluginChange(env, moved, withCarpool)).trustRequired, true);
    await assert.rejects(commitPluginChange(env, signedInEarlier, { ...moved, selectionSha: current() }, withCarpool), { status: 400, code: "trust_confirmation_required" });
    await assert.rejects(commitPluginChange(env, signedInEarlier, { ...moved, selectionSha: current(), sameSource: true }, withCarpool), { status: 400, code: "invalid_request" });
    await assert.rejects(commitPluginChange(env, signedInEarlier, { ...moved, selectionSha: current(), trustConfirmed: "yes" }, withCarpool), { status: 400, code: "invalid_request" });
    const unchanged = current();
    await commitPluginChange(env, signedInEarlier, { ...moved, selectionSha: current(), trustConfirmed: true }, withCarpool);
    assert.notEqual(current(), unchanged);
    // Same source is read from the committed selection, not from what this build runs: the selection now records the
    // fork, so returning to the source this build runs is a change of source again.
    assert.equal((await reviewPluginChange(env, { ...update, commit: pluginCommit }, withCarpool)).trustRequired, true);
    await assert.rejects(commitPluginChange(env, signedInEarlier, { ...update, commit: pluginCommit, selectionSha: current() }, withCarpool), { code: "trust_confirmation_required" });
    assert.equal((await reviewPluginChange(env, { ...moved, commit: "8".repeat(40) }, withCarpool)).trustRequired, false);
  });
  // An addition always needs it.
  const fresh2 = environment();
  await withGitHub(async () => {
    assert.equal((await reviewPluginChange(fresh2, add, installed)).trustRequired, true);
    await assert.rejects(commitPluginChange(fresh2, signedInEarlier, { ...add, selectionSha: "0".repeat(40) }, installed), { status: 400, code: "trust_confirmation_required" });
  });
});

test("Add reads the module ID from the repository and refuses a repository whose module ID is missing or invalid", async () => {
  const env = environment();
  await withGitHub(async (github) => {
    const byUrl = { action: "add", source: carpoolSource, commit: pluginCommit, track: "stable" };
    const review = await reviewPluginChange(env, byUrl, installed, fresh);
    assert.equal(review.id, "carpool"); assert.equal(review.label, "Carpool"); assert.equal(review.trustRequired, true);
    assert.equal(review.metadata?.state, "compatible"); assert.deepEqual(review.metadata?.migrations, ["0001_carpool.sql"]);
    assert.equal(github.calls.filter((call) => call.url.includes("/contents/package.json")).length, 1, "package.json is read once");
    const pkg = github.pluginPackage as { lancerlogin: Record<string, unknown> };
    for (const [moduleId, code] of [["Car Pool", "module_id_invalid"], [undefined, "module_id_invalid"], [7, "module_id_invalid"], ["x".repeat(65), "module_id_invalid"], [["carpool", "rideshare"], "multiple_modules"], ["attendance", "first_party_module"]] as const) {
      github.pluginPackage = { ...pkg, lancerlogin: { ...pkg.lancerlogin, moduleId } };
      await assert.rejects(reviewPluginChange(env, byUrl, installed, fresh), { code }, String(moduleId));
    }
    github.pluginPackage = { name: "carpool" };
    await assert.rejects(reviewPluginChange(env, byUrl, installed, fresh), { status: 422, code: "module_metadata_missing" });
    // A repository that cannot be read here asks for the ID instead.
    github.pluginPackage = 404;
    await assert.rejects(reviewPluginChange(env, byUrl, installed, fresh), { status: 422, code: "module_id_required", message: /Enter the module ID under Details\.$/ });
    await assert.rejects(reviewPluginChange(env, { ...byUrl, source: "https://git.example.org/example/carpool.git" }, installed, fresh), { code: "module_id_required" });
    await assert.rejects(reviewPluginChange(env, { ...byUrl, source: "https://github.com/example/carpool" }, installed, fresh), { status: 400, code: "invalid_request" });
    await assert.rejects(reviewPluginChange(env, { ...byUrl, commit: "abc" }, installed, fresh), { status: 400, code: "invalid_request" });
    github.pluginPackage = pkg;
    // The commit names the ID the review returned; without it the request is refused, and the Worker reads package.json
    // again, so a repository that now declares another ID is refused before anything is written.
    const reviewed = { ...byUrl, selectionSha: review.selectionSha, reviewToken: review.reviewToken, trustConfirmed: true };
    await assert.rejects(commitReviewedChange(env, signedInEarlier, reviewed, installed), { status: 400, code: "invalid_request" });
    github.pluginPackage = { ...pkg, lancerlogin: { ...pkg.lancerlogin, moduleId: "rideshare" } };
    await assert.rejects(commitReviewedChange(env, signedInEarlier, { ...reviewed, id: review.id }, installed), { status: 409, code: "module_id_mismatch" });
    assert.equal(github.calls.some((call) => call.method === "PUT"), false);
    github.pluginPackage = pkg;
    await commitReviewedChange(env, signedInEarlier, { ...reviewed, id: review.id }, installed);
    assert.deepEqual(JSON.parse(github.files.get("lancerlogin.modules.json")!).modules, [{ id: "carpool", source: carpoolSource, commit: pluginCommit }]);
  });
});
