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
import { latestUpdate, prepareWebUpdate, recordUpdateBackup, startWebUpdate } from "../apps/api/src/web-updates.ts";
import { clearPluginReleaseCache, followAvailability, releasePinLookupBudget, resolveReleasePins, commitPluginChange as commitReviewedChange, freshUntil, pluginReviewToken, reviewValidityMs, lookupPluginRelease, newestStableRelease, parseAllowlist, pendingChanges, pluginLookupsPerRequest, pluginManagementState, pluginVersionAt, pluginVersionInfo, readPluginMetadata, releaseIndexTtlMs, reauthenticationWindowMs, reviewPluginChange, selectionCredentialState, sourceAllowed, type InstalledPlugins } from "../apps/api/src/plugin-selection.ts";
import { credentialStatus, resetCredentialObservations } from "../apps/api/src/github-credential.ts";
import { parseSelectionFile, sameRepository, serializeSelection } from "../packages/shared/src/module-selection.ts";
import { applyCoreMigrations } from "./fixtures/d1-database.ts";

class D1 {
  sqlite = new DatabaseSync(":memory:");
  constructor() {
    applyCoreMigrations(this.sqlite);
    this.sqlite.exec("INSERT INTO installations (id,created_at,auth_mode) VALUES ('primary','2026-01-01','local'); INSERT INTO users (id,installation_id,local_username,role,created_at) VALUES ('admin','primary','admin','admin','2026-01-01'), ('operator','primary','operator','operator','2026-01-01'); INSERT INTO organization_settings (installation_id,time_zone) VALUES ('primary','UTC');");
  }
  prepare(sql: string) {
    let params: unknown[] = []; const database = this;
    return { sql, bind(...values: unknown[]) { params = values; return this; },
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
  async batch(statements: Array<{ sql: string; all(): Promise<unknown>; run(): Promise<unknown> }>) {
    this.subrequests++; this.batching = true;
    // As D1 does, a statement with RETURNING gives its rows.
    try { const results = []; for (const statement of statements) results.push(await (/\bRETURNING\b/i.test(statement.sql) ? statement.all() : statement.run())); return results; } finally { this.batching = false; }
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
  /** Which update workflows the private repository has: the earlier upgrade-web.yml, and the launcher. */
  earlierWorkflow = true; launcher = false;
  /** Whether upgrade-web.yml is in .github/workflows on the default branch; by default as earlierWorkflow says. GitHub can keep listing it after it is gone. */
  earlierWorkflowFile?: boolean;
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
      // The repository root on the default branch, which the pasted token's Contents probe reads (ledger N49). The probe
      // names no ref; a read that names one is not answered here.
      if (path === "/repos/example/private-install/contents" && !url.search) {
        assert.equal(headers.get("authorization"), `Bearer ${selectionToken}`);
        return Response.json([{ type: "dir", name: ".github", path: ".github" }, { type: "file", name: "lancerlogin.modules.json", path: "lancerlogin.modules.json" }]);
      }
      const file = /^\/repos\/example\/private-install\/contents\/(.+)$/.exec(path);
      if (file) {
        assert.equal(headers.get("authorization"), `Bearer ${selectionToken}`);
        const name = decodeURIComponent(file[1]!);
        // The switch's contents read of the workflows folder on main.
        if (name === ".github/workflows" && method === "GET" && url.search === "?ref=main") {
          const names = [...(this.launcher ? ["lancerlogin.yml"] : []), ...(this.earlierWorkflowFile ?? this.earlierWorkflow ? ["upgrade-web.yml"] : [])];
          return names.length ? Response.json(names.map((entry) => ({ type: "file", name: entry, path: `.github/workflows/${entry}` }))) : new Response(null, { status: 404 });
        }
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
      if (path === "/repos/example/private-install/actions/workflows/upgrade-web.yml") return this.earlierWorkflow ? Response.json({ state: "active", path: ".github/workflows/upgrade-web.yml", name: "Upgrade LancerLogin web (update channels v2)" }) : new Response(null, { status: 404 });
      if (path === "/repos/example/private-install/actions/workflows/lancerlogin.yml" && this.launcher) return Response.json({ state: "active", path: ".github/workflows/lancerlogin.yml", name: "LancerLogin" });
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

test("a plugin's release track is an optional selection field: stable or absent, a stored nightly reads as stable, and other values are refused", () => {
  const entry = { id: "carpool", source: carpoolSource, commit: pluginCommit };
  const other = { ...entry, id: "other", source: "https://github.com/example/other.git" };
  const parse = (value: unknown) => parseSelectionFile(JSON.stringify(value));
  assert.deepEqual(parse({ format: 1, modules: [entry] }).modules, [entry], "a file written before tracks stays valid");
  assert.deepEqual(parse({ format: 1, modules: [{ ...entry, track: "stable" }] }).modules, [entry], "an explicit stable track is the default");
  // The retired Nightly track: a selection that still records it loads exactly as Stable and is written back without it.
  const stored = parse({ format: 1, modules: [{ ...entry, track: "nightly" }, other] });
  assert.deepEqual(stored.modules, [entry, other]);
  assert.equal(serializeSelection(stored), `${JSON.stringify({ format: 1, modules: [entry, other] }, null, 2)}\n`);
  for (const track of ["beta", "Nightly", "weekly", "", 1, null]) assert.throws(() => parse({ format: 1, modules: [{ ...entry, track }] }), /track .* is not supported; use "stable", or leave it out$/, JSON.stringify(track));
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

test("Upgrade offers the newest published, immutable stable release, read without credentials", async () => {
  await withGitHub(async (github) => {
    assert.deepEqual(await newestStableRelease(carpoolSource), { release: { tag: "v1.0.0", kind: "stable", commit: "1".repeat(40), url: "https://github.com/example/lancerlogin-carpool/releases/tag/v1.0.0" } }, "mutable, draft, beta and nightly releases are never offered");
    assert.deepEqual(await lookupPluginRelease({ id: "carpool", source: carpoolSource }), await lookupPluginRelease({ id: "carpool", source: carpoolSource, track: "stable" }), "the track is optional and can only be Stable");
    github.releases = [{ tag_name: "v1.1.0-nightly.20261025", draft: false, prerelease: true, immutable: true }, { tag_name: "v1.1.0-beta.1", draft: false, prerelease: true, immutable: true }];
    assert.match((await newestStableRelease(carpoolSource)).reason!, /No published, immutable stable release was found/);
    github.releases = 404;
    assert.match((await newestStableRelease(carpoolSource)).reason!, /not found, or its repository is private/);
    assert.match((await newestStableRelease("https://git.example.org/example/carpool.git")).reason!, /only for github.com sources/);
    for (const track of ["nightly", "beta", "Stable", ""]) await assert.rejects(lookupPluginRelease({ id: "carpool", source: carpoolSource, track }), { code: "invalid_request", message: "Only the Stable release track is available." }, track);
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
    assert.equal(calls.length, 3);
    for (const call of calls) {
      assert.equal(new URL(call.url).origin, "https://api.github.com"); assert.equal(call.redirect, "manual");
      assert.equal(call.authorization, `Bearer ${selectionToken}`, "releases, the tag's commit and the release's package.json are read with the credential");
    }
    calls.length = 0;
    const env = environment();
    for (const without of [{ ...env, MODULE_SELECTION_TOKEN: undefined }, { ...env, MODULE_SELECTION_TOKEN_EXPIRES_AT: "2020-01-01T00:00:00.000Z" }, undefined]) {
      assert.equal((await lookupPluginRelease(lookupInput, without)).release?.tag, "v1.0.0");
    }
    assert.equal(calls.length, 8, "releases, the commit and, with an installation to compare against, the release's package.json");
    for (const call of calls) assert.equal(call.authorization, null, "no stored, or an expired, credential reads anonymously");
    calls.length = 0;
    // Another host never receives a request, let alone the credential.
    assert.match((await newestStableRelease("https://git.example.org/example/carpool.git", selectionToken)).reason!, /only for github.com sources/);
    assert.equal(calls.length, 0);
  });
});

test("the release lookup never follows a redirect with the selection credential", async () => {
  await withReleaseStub(() => new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } }), async (calls) => {
    // A real fetch with redirect: "manual" hands back the 3xx; the lookup must stop there.
    assert.match((await newestStableRelease(carpoolSource, selectionToken)).reason!, /could not be reached/);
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
      assert.match((await newestStableRelease(carpoolSource)).reason!, reason, `${status} ${JSON.stringify(headers)}`);
      assert.equal(calls.length, 1);
    });
  }
  // With the credential, a rate limit is reported as it is, without a second, anonymous request.
  await withReleaseStub(() => new Response(null, { status: 429 }), async (calls) => {
    assert.match((await newestStableRelease(carpoolSource, selectionToken)).reason!, cooldown);
    assert.deepEqual(calls.map((call) => call.authorization), [`Bearer ${selectionToken}`]);
  });
});

test("a rejected or refused selection credential falls back to an anonymous lookup", async () => {
  // 401: GitHub rejects the credential. The lookup retries anonymously, stays anonymous, and the status shows the rejection.
  await withReleaseStub((path, authorization) => authorization ? new Response(null, { status: 401 }) : publicAnswer(path), async (calls) => {
    const env = environment();
    assert.equal((await lookupPluginRelease(lookupInput, env)).release?.commit, "1".repeat(40));
    assert.deepEqual(calls.map((call) => call.authorization), [`Bearer ${selectionToken}`, null, null, null]);
    assert.equal(credentialStatus("selection", selectionToken, env.MODULE_SELECTION_TOKEN_EXPIRES_AT).state, "rejected", "Settings > Modules reports the rejected credential");
    calls.length = 0;
    assert.equal((await lookupPluginRelease(lookupInput, env)).release?.tag, "v1.0.0");
    assert.deepEqual(calls.map((call) => call.authorization), [null, null, null], "a credential GitHub rejected is not sent again");
  });
  // A 403 refusal without a rate limit (for example an organization that blocks fine-grained tokens) also falls back.
  await withReleaseStub((path, authorization) => authorization ? new Response(null, { status: 403 }) : publicAnswer(path), async (calls) => {
    assert.equal((await newestStableRelease(carpoolSource, selectionToken)).release?.tag, "v1.0.0");
    assert.deepEqual(calls.map((call) => call.authorization), [`Bearer ${selectionToken}`, null, null]);
  });
  // Rejected credential and anonymous lookup both refused: the anonymous answer is reported, never worse than before.
  await withReleaseStub((_path, authorization) => new Response(null, { status: authorization ? 401 : 403, headers: authorization ? {} : { "x-ratelimit-remaining": "0" } }), async () => {
    assert.match((await newestStableRelease(carpoolSource, selectionToken)).reason!, /cooldown/);
  });
});

const published = (tag_name: string) => ({ tag_name, draft: false, prerelease: !/^v\d+\.\d+\.\d+$/.test(tag_name), immutable: true });
const versionReleases = () => ({
  releases: [published("v1.2.0-nightly.20261027"), published("v1.1.0-beta.1"), published("v1.0.1"), published("v1.0.0"), { ...published("v0.9.0"), draft: true }],
  tags: { "v1.2.0-nightly.20261027": "5".repeat(40), "v1.1.0-beta.1": "4".repeat(40), "v1.0.1": "3".repeat(40), "v1.0.0": "1".repeat(40), "v0.9.0": "9".repeat(40) } as Record<string, string>,
});

test("plugin versions: the release at the pinned commit and the newest stable release, read anonymously and cached", async () => {
  clearPluginReleaseCache();
  const github = new GitHub(); Object.assign(github, versionReleases());
  const realNow = Date.now; let now = realNow();
  Date.now = () => now;
  try {
    await withGitHub(async () => {
      // Only stable releases are offered: never the newer beta or nightly.
      assert.deepEqual(await pluginVersionInfo(carpoolSource, "1".repeat(40)), { version: "v1.0.0", latest: { tag: "v1.0.1", kind: "stable", commit: "3".repeat(40) }, latestUnavailable: false, updateAvailable: true });
      assert.deepEqual(await pluginVersionInfo(carpoolSource, "3".repeat(40)), { version: "v1.0.1", latest: { tag: "v1.0.1", kind: "stable", commit: "3".repeat(40) }, latestUnavailable: false, updateAvailable: false });
      // A commit pinned at a beta (from npm run plugins:resolve -- --track beta) is not offered an older stable release.
      assert.deepEqual(await pluginVersionInfo(carpoolSource, "4".repeat(40)), { version: "v1.1.0-beta.1", latest: { tag: "v1.0.1", kind: "stable", commit: "3".repeat(40) }, latestUnavailable: false, updateAvailable: false });
      // A commit whose only tag is a nightly has no release version.
      assert.equal((await pluginVersionInfo(carpoolSource, "5".repeat(40))).version, null);
      // An unreleased commit, and a draft release's commit, have no version and are never reported as outdated.
      assert.deepEqual(await pluginVersionInfo(carpoolSource, "8".repeat(40)), { version: null, latest: { tag: "v1.0.1", kind: "stable", commit: "3".repeat(40) }, latestUnavailable: false, updateAvailable: false });
      assert.equal((await pluginVersionInfo(carpoolSource, "9".repeat(40))).version, null);
      // Cached for ten minutes per repository: one read of releases and one of tags so far.
      const reads = () => github.calls.filter((call) => /lancerlogin-carpool\/(releases|tags)/.test(call.url)).length;
      assert.equal(reads(), 2);
      github.releases = [published("v2.0.0"), ...versionReleases().releases]; github.tags = { ...versionReleases().tags, "v2.0.0": "6".repeat(40) };
      assert.equal((await pluginVersionInfo(carpoolSource, "1".repeat(40))).latest?.tag, "v1.0.1");
      now += releaseIndexTtlMs + 1;
      assert.equal((await pluginVersionInfo(carpoolSource, "1".repeat(40))).latest?.tag, "v2.0.0");
      assert.equal(reads(), 4);
      // A failure never throws: the latest version is unavailable, and the lookup is retried after a minute.
      now += releaseIndexTtlMs + 1; github.releases = 500;
      assert.deepEqual(await pluginVersionInfo(carpoolSource, "1".repeat(40)), { version: null, latest: null, latestUnavailable: true, updateAvailable: false });
      await new Promise((resolve) => setImmediate(resolve));
      Object.assign(github, versionReleases());
      assert.equal((await pluginVersionInfo(carpoolSource, "1".repeat(40))).latestUnavailable, true, "a failure is cached briefly");
      now += 61_000;
      assert.equal((await pluginVersionInfo(carpoolSource, "1".repeat(40))).latestUnavailable, false);
      // Other hosts are not looked up.
      assert.equal((await pluginVersionInfo("https://git.example.org/example/carpool.git", "1".repeat(40))).latestUnavailable, true);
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
      assert.deepEqual(await pluginVersionInfo(carpoolSource, "1".repeat(40), environment()), { version: "v1.0.0", latest: { tag: "v1.0.0", kind: "stable", commit: "1".repeat(40) }, latestUnavailable: false, updateAvailable: false });
      assert.equal(calls.length, 2);
      for (const call of calls) { assert.equal(new URL(call.url).origin, "https://api.github.com"); assert.equal(call.redirect, "manual"); assert.equal(call.authorization, `Bearer ${selectionToken}`); }
      clearPluginReleaseCache(); calls.length = 0;
      assert.equal(await pluginVersionAt(carpoolSource, "1".repeat(40), { ...environment(), MODULE_SELECTION_TOKEN: undefined }), "v1.0.0");
      assert.deepEqual(calls.map((call) => call.authorization), [null, null], "without a stored credential the index is read anonymously");
      calls.length = 0;
      assert.equal((await pluginVersionInfo("https://git.example.org/example/carpool.git", "1".repeat(40), environment())).latestUnavailable, true);
      assert.equal(calls.length, 0, "another host is never contacted");
    });
    // A rejected credential falls back to anonymous reads; the versions are still shown.
    clearPluginReleaseCache();
    await withReleaseStub((path, authorization) => authorization ? new Response(null, { status: 401 }) : indexAnswer(path), async (calls) => {
      assert.equal((await pluginVersionInfo(carpoolSource, "1".repeat(40), environment())).latestUnavailable, false);
      assert.equal(calls.filter((call) => call.authorization).length >= 1, true);
      assert.equal(calls.filter((call) => !call.authorization).length, 2, "each of releases and tags is read anonymously once");
    });
    // A redirect is never followed: the latest version is unavailable.
    clearPluginReleaseCache();
    await withReleaseStub(() => new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } }), async (calls) => {
      assert.equal((await pluginVersionInfo(carpoolSource, "1".repeat(40), environment())).latestUnavailable, true);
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

/** The status once the dashboard's follow-up loads have looked up every plugin (see pluginLookupsPerRequest). */
async function settledState(...[env, options]: Parameters<typeof pluginManagementState>) {
  let state = await pluginManagementState(env, options);
  for (let loads = 1; state.releasesPending; loads++) { assert.ok(loads < 10, "the follow-up loads finish"); state = await pluginManagementState(env, options); }
  return state;
}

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
      const state = await settledState(env, { installed: plugins });
      const outreach = state.installed.find((item) => item.id === "hour-tracking")!; const carpool = state.installed.find((item) => item.id === "carpool")!;
      assert.deepEqual({ version: outreach.version, latest: outreach.latest?.tag, updateAvailable: outreach.updateAvailable, releasePinVersion: outreach.releasePinVersion }, { version: "v0.2.0", latest: "v0.2.1", updateAvailable: true, releasePinVersion: "v0.2.0" });
      assert.equal("track" in outreach, false, "the release track is always Stable, so it is not reported");
      assert.deepEqual({ version: carpool.version, latest: carpool.latest?.tag, updateAvailable: carpool.updateAvailable }, { version: "v1.0.0", latest: "v1.0.1", updateAvailable: true });
      assert.equal("releasePinVersion" in carpool, false, "only official plugins following LancerLogin's pin report it");
      assert.deepEqual(state.pending, [{ kind: "upgrade", id: "carpool", source: carpoolSource, commit: "3".repeat(40), installedCommit: "1".repeat(40), version: "v1.0.1", installedVersion: "v1.0.0" }]);
      // GitHub failures leave the status intact and mark the latest version unavailable.
      clearPluginReleaseCache(); github.releases = 503; github.outreach = 503;
      const degraded = await settledState(env, { installed: plugins });
      assert.equal(degraded.error, null);
      for (const item of degraded.installed) { assert.equal(item.latestUnavailable, true); assert.equal(item.latest, null); assert.equal(item.version, null); }
      assert.deepEqual(degraded.pending.map((change) => [change.version, change.installedVersion]), [[null, null]]);
    }, github);
  } finally { clearPluginReleaseCache(); }
});

/** Five plugins in their own repositories, each installed at v1.0.0 with v1.0.1 newer, for N54's per-request lookup limit. */
const lookupIds = ["alpha", "bravo", "charlie", "delta", "echo"];
const lookupSource = (id: string) => `https://github.com/example/lancerlogin-${id}.git`;
const lookupPlugins: InstalledPlugins = Object.fromEntries(lookupIds.map((id) => [id, { source: lookupSource(id), commit: "1".repeat(40), selected: true }]));
function lookupAnswer(path: string): Response {
  const match = /^\/repos\/example\/lancerlogin-([a-z]+)\/(releases|tags|contents\/package\.json)$/.exec(path);
  if (!match || !lookupIds.includes(match[1]!)) return new Response(null, { status: 404 });
  if (match[2] === "releases") return Response.json([published("v1.0.1"), published("v1.0.0")]);
  if (match[2] === "tags") return Response.json([{ name: "v1.0.1", commit: { sha: "3".repeat(40) } }, { name: "v1.0.0", commit: { sha: "1".repeat(40) } }]);
  return Response.json({ name: match[1], version: "1.0.1", type: "module", lancerlogin: { moduleId: match[1], contract: 1, core: ">=2.0.0-beta.11 <3.0.0", tablePrefix: `${match[1]}_`, entries: { manifest: "./src/manifest.ts", api: "./src/api.ts" }, migrations: "./migrations" } });
}
/** Settings > Modules with no stored selection credential, so only the public release reads reach GitHub. */
const lookupEnvironment = () => ({ ...environment(), MODULE_SELECTION_TOKEN: undefined, MODULE_SELECTION_TOKEN_EXPIRES_AT: undefined }) as unknown as ReturnType<typeof environment>;
const repositoriesRead = (calls: LookupCall[]) => new Set(calls.map((call) => /lancerlogin-([a-z]+)/.exec(call.url)?.[1]));

test("one Settings > Modules request looks up at most pluginLookupsPerRequest plugins, and follow-up requests complete the page (N54)", async () => {
  clearPluginReleaseCache();
  const env = lookupEnvironment();
  try {
    await withReleaseStub(lookupAnswer, async (calls) => {
      // The complete page, as one request with no limit would build it.
      const complete = await pluginManagementState(env, { installed: lookupPlugins, lookups: Infinity });
      assert.equal(complete.releasesPending, false);
      for (const row of complete.installed) assert.deepEqual([row.version, row.latest?.tag, row.latestUnavailable, row.updateAvailable, "latestPending" in row], ["v1.0.0", "v1.0.1", false, true, false], row.id);
      clearPluginReleaseCache(); calls.length = 0;
      let requests = 0; let state: Awaited<ReturnType<typeof pluginManagementState>>;
      do {
        state = await pluginManagementState(env, { installed: lookupPlugins }); requests++;
        // Each request reads at most pluginLookupsPerRequest repositories: their releases, tags and the newer release's package.json.
        const read = repositoriesRead(calls);
        assert.ok(read.size <= pluginLookupsPerRequest, `request ${requests} read ${[...read].join(", ")}`);
        assert.ok(calls.length <= pluginLookupsPerRequest * 3, `request ${requests} sent ${calls.length} GitHub requests`);
        const waiting = state.installed.filter((row) => row.latestPending);
        // A plugin still being looked up is never offered as an update; the page asks to be loaded again.
        for (const row of waiting) assert.deepEqual([row.latest, row.latestUnavailable, row.updateAvailable], [null, true, false], row.id);
        assert.equal(state.releasesPending, waiting.length > 0);
        if (requests === 1) assert.deepEqual(waiting.map((row) => row.id), lookupIds.slice(pluginLookupsPerRequest));
        calls.length = 0;
      } while (state.releasesPending && requests < 10);
      assert.equal(requests, Math.ceil(lookupIds.length / pluginLookupsPerRequest));
      assert.deepEqual(state.installed, complete.installed, "after the follow-ups the page holds what one unlimited request returns");
      // Everything is cached now: another load sends nothing.
      assert.equal((await pluginManagementState(env, { installed: lookupPlugins })).releasesPending, false);
      assert.equal(calls.length, 0);
    });
  } finally { clearPluginReleaseCache(); resetCredentialObservations(); }
});

test("an isolate's first Settings > Modules request looks up no plugin; its follow-ups do, one slot each (N54)", async () => {
  clearPluginReleaseCache({ newIsolate: true });
  const env = lookupEnvironment();
  try {
    await withReleaseStub(lookupAnswer, async (calls) => {
      const first = await pluginManagementState(env, { installed: lookupPlugins });
      assert.equal(calls.length, 0, "the first request sends nothing to GitHub");
      assert.equal(first.releasesPending, true);
      assert.deepEqual(first.installed.map((row) => row.latestPending), lookupIds.map(() => true));
      let state = first; let requests = 1;
      while (state.releasesPending && requests < 10) { calls.length = 0; state = await pluginManagementState(env, { installed: lookupPlugins }); requests++; assert.ok(repositoriesRead(calls).size <= pluginLookupsPerRequest); }
      assert.equal(requests, 1 + Math.ceil(lookupIds.length / pluginLookupsPerRequest));
      for (const row of state.installed) assert.deepEqual([row.latest?.tag, row.updateAvailable, row.latestPending], ["v1.0.1", true, undefined], row.id);
    });
  } finally { clearPluginReleaseCache(); resetCredentialObservations(); }
});

test("a plugin whose releases are cached but whose newer release's compatibility is not still takes a lookup slot (N54)", async () => {
  clearPluginReleaseCache();
  const env = lookupEnvironment();
  try {
    await withReleaseStub(lookupAnswer, async (calls) => {
      // The release indexes are cached (pluginVersionAt reads no package.json).
      for (const id of lookupIds) assert.equal(await pluginVersionAt(lookupSource(id), "1".repeat(40), env), "v1.0.0");
      calls.length = 0;
      const first = await pluginManagementState(env, { installed: lookupPlugins });
      assert.equal(calls.length, pluginLookupsPerRequest, "one package.json for each admitted plugin, nothing else");
      assert.ok(calls.every((call) => call.url.endsWith("/contents/package.json?ref=" + "3".repeat(40))));
      const waiting = first.installed.filter((row) => row.latestPending);
      assert.deepEqual(waiting.map((row) => row.id), lookupIds.slice(pluginLookupsPerRequest));
      // The installed version is known from the cached index; only the latest waits.
      for (const row of waiting) assert.deepEqual([row.version, row.latest, row.updateAvailable], ["v1.0.0", null, false]);
      let state = first; let requests = 1;
      while (state.releasesPending && requests < 10) { calls.length = 0; state = await pluginManagementState(env, { installed: lookupPlugins }); requests++; assert.ok(calls.length <= pluginLookupsPerRequest); }
      assert.equal(requests, Math.ceil(lookupIds.length / pluginLookupsPerRequest));
      for (const row of state.installed) assert.deepEqual([row.latest?.tag, row.updateAvailable, row.latestPending], ["v1.0.1", true, undefined], row.id);
    });
  } finally { clearPluginReleaseCache(); resetCredentialObservations(); }
});

test("a plugin a selection still records on the retired Nightly track is managed as Stable, and Nightly cannot be chosen", async () => {
  const env = environment();
  await withGitHub(async (github) => {
    const other = { id: "other", source: "https://github.com/example/other.git", commit: "3".repeat(40) };
    github.files.set("lancerlogin.modules.json", `${JSON.stringify({ format: 1, modules: [{ id: "carpool", source: carpoolSource, commit: pluginCommit, track: "nightly" }, { ...other, track: "nightly" }] }, null, 2)}\n`);
    const withCarpool: InstalledPlugins = { ...installed, carpool: { source: carpoolSource, commit: pluginCommit, selected: true }, other: { source: other.source, commit: other.commit, selected: true } };
    const current = () => blob(github.files.get("lancerlogin.modules.json")!);
    // The stored selection loads, with nothing pending and no track reported.
    const state = await pluginManagementState(env, { installed: withCarpool });
    assert.equal(state.error, null);
    assert.deepEqual(state.selection?.modules.map((entry) => ({ ...entry })), [{ id: "carpool", source: carpoolSource, commit: pluginCommit, follow: null, phase: null }, { ...other, follow: null, phase: null }]);
    assert.deepEqual(state.pending, []);
    // Choosing Nightly, or any value but Stable, is refused like any unknown value.
    const upgrade = { action: "upgrade", id: "carpool", source: carpoolSource, commit: nextCommit };
    for (const track of ["nightly", "Nightly", "beta", "weekly", "", null]) {
      await assert.rejects(reviewPluginChange(env, { ...upgrade, track }, withCarpool), { code: "invalid_request", message: "Only the Stable release track is available." }, String(track));
      await assert.rejects(commitPluginChange(env, fresh, { ...upgrade, track, selectionSha: current(), trustConfirmed: true }, withCarpool), { code: "invalid_request" }, String(track));
      await assert.rejects(reviewPluginChange(env, { action: "add", source: "https://github.com/example/third.git", commit: nextCommit, track }, withCarpool), { code: "invalid_request" }, String(track));
    }
    await assert.rejects(reviewPluginChange(env, { action: "remove", id: "carpool", track: "stable" }, withCarpool), { code: "invalid_request" });
    assert.equal(github.calls.filter((call) => call.method === "PUT").length, 0, "nothing was written");
    // Its commit is already pinned, so pinning it again, with or without naming Stable, changes nothing.
    await assert.rejects(reviewPluginChange(env, { ...upgrade, commit: pluginCommit }, withCarpool), { code: "unchanged" });
    await assert.rejects(reviewPluginChange(env, { ...upgrade, commit: pluginCommit, track: "stable" }, withCarpool), { code: "unchanged" });
    // An update reviews and commits as on Stable. The selection is written back without the retired field.
    const review = await reviewPluginChange(env, { ...upgrade, track: "stable" }, withCarpool);
    assert.equal(review.trustRequired, false, "the source is the one the selection records");
    assert.equal("track" in review, false);
    const result = await commitPluginChange(env, signedInEarlier, { ...upgrade, selectionSha: current() }, withCarpool);
    assert.equal("track" in result.committed, false);
    assert.deepEqual(JSON.parse(github.files.get("lancerlogin.modules.json")!).modules, [{ id: "carpool", source: carpoolSource, commit: nextCommit }, other]);
    const put = github.calls.filter((call) => call.method === "PUT").at(-1)!;
    assert.match(JSON.parse(put.body!).message, /^Pin plugin carpool at dddddddddddd\n\nRequested in LancerLogin Settings > Modules by Admin user admin\./);
    const audit = JSON.parse(String(env.DB.sqlite.prepare("SELECT metadata_json AS metadata FROM audit_log WHERE action = 'module_selection.changed' ORDER BY created_at DESC LIMIT 1").get()?.metadata));
    assert.equal(audit.commit, nextCommit); assert.equal("track" in audit, false); assert.equal("previousTrack" in audit, false);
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

test("an incompatible module can still be kept, pinned at the commit this build runs, replaced and removed", async () => {
  const env = environment();
  await withGitHub(async (github) => {
    const base = github.pluginPackage as { lancerlogin: Record<string, unknown> };
    const current = () => blob(github.files.get("lancerlogin.modules.json")!);
    const select = (commit = pluginCommit) => github.files.set("lancerlogin.modules.json", serializeSelection({ modules: [{ id: "carpool", source: carpoolSource, commit }] }));
    const withCarpool: InstalledPlugins = { ...installed, carpool: { source: carpoolSource, commit: pluginCommit, selected: true } };
    select();
    // LancerLogin was updated past the range the installed commit declares.
    github.pluginPackage = { ...base, lancerlogin: { ...base.lancerlogin, core: ">=2.0.0-beta.1 <2.0.0-beta.5" } };
    const move = { action: "upgrade", id: "carpool", source: carpoolSource, commit: nextCommit };
    assert.equal((await reviewPluginChange(env, move, withCarpool)).metadata?.code, "module_core_unsupported");
    // Keeping it needs no change: its commit is already pinned.
    await assert.rejects(reviewPluginChange(env, { ...move, commit: pluginCommit }, withCarpool), { code: "unchanged" });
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
    await commitPluginChange(env, fresh, { action: "upgrade", id: "hour-tracking", source: carpoolSource, commit: "e".repeat(40), selectionSha: current(), trustConfirmed: true }, official);
    assert.deepEqual(JSON.parse(github.files.get("lancerlogin.modules.json")!).modules, [{ id: "hour-tracking", source: carpoolSource, commit: "e".repeat(40) }]);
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
  const declared = { "hour-tracking": ">=2.1.0-beta.7 <3.0.0", carpool: ">=2.1.0-beta.23 <3.0.0" };
  const version = (JSON.parse(readFileSync("package.json", "utf8")) as { version: string }).version;
  await withGitHub(async (github) => {
    const base = github.pluginPackage as { lancerlogin: Record<string, unknown> };
    const commitOn = (core: string, range: string) => {
      github.files.delete("lancerlogin.modules.json"); github.pluginPackage = { ...base, lancerlogin: { ...base.lancerlogin, core: range } };
      return commitPluginChange({ ...environment(), RELEASE_VERSION: core } as ReturnType<typeof environment>, fresh, { ...add, selectionSha: "0".repeat(40), trustConfirmed: true }, installed);
    };
    for (const core of [version, "2.1.0-beta.23", "2.1.0"]) for (const range of Object.values(declared)) {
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
    assert.deepEqual(JSON.parse(audit[0]!.metadata), { action: "add", moduleId: "carpool", source: carpoolSource, commit: pluginCommit, previousCommit: null, follows: false, selectionSha: blob(text), repositoryCommit: "f".repeat(40) });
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
    assert.equal((await call("/admin/plugins/release", admin, { id: "carpool", source: carpoolSource }, "https://evil.example")).status, 403);
    assert.equal((await call("/admin/plugins/release", operator, { id: "carpool", source: carpoolSource })).status, 403);
    const lookup = await call("/admin/plugins/release", admin, { id: "carpool", source: carpoolSource });
    assert.equal(lookup.status, 200); assert.equal((await lookup.json()).release.tag, "v1.0.0", "the newest stable release, never a nightly");
    const nightly = await call("/admin/plugins/release", admin, { id: "carpool", source: carpoolSource, track: "nightly" });
    assert.equal(nightly.status, 400); assert.equal((await nightly.json()).code, "invalid_request");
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
    assert.equal(typeof reviewed.reviewToken, "string"); assert.equal(reviewed.trustRequired, true);
    // The fixture repository declares carpool but is not Carpool's: the route's review says so and names it by its ID.
    assert.equal(reviewed.label, "carpool"); assert.equal(reviewed.knownSource.matches, false);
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

test("Apply changes, Cancel at the backup step, then another module change: the next preparation is not held", async () => {
  const env = environment();
  const cookie = `lancerlogin_session=${await createSessionCodec(secret).issue({ userId: "admin", role: "admin" })}`;
  const post = (path: string, body: unknown) => worker.fetch(new Request(`https://api.example.test${path}`, { method: "POST", headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify(body) }), env);
  await withGitHub(async (github) => {
    github.files.set("lancerlogin.modules.json", serializeSelection({ modules: [{ id: "carpool", source: carpoolSource, commit: pluginCommit }] }));
    const first = await (await post("/admin/web-updates/prepare", { mode: "modules" })).json();
    const cancelled = await (await post("/admin/web-updates/cancel", { requestId: first.request.requestId })).json();
    assert.equal(cancelled.cancelled, true);
    // Preparing the same thing again within two minutes is held, and asks GitHub nothing.
    const calls = github.calls.length;
    const held = await post("/admin/web-updates/prepare", { mode: "modules" });
    assert.equal(held.status, 429); assert.equal((await held.json()).code, "cooldown"); assert.equal(github.calls.length, calls);
    // Another module change commits a new selection: the card's automatic preparation goes through, as it does without Cancel.
    await commitPluginChange(env, fresh, { action: "upgrade", id: "carpool", source: carpoolSource, commit: nextCommit, selectionSha: blob(github.files.get("lancerlogin.modules.json")!), trustConfirmed: true }, installed);
    const second = await post("/admin/web-updates/prepare", { mode: "modules" });
    assert.equal(second.status, 200);
    const view = await second.json();
    assert.equal(view.activeRequest.state, "prepared"); assert.notEqual(view.activeRequest.requestId, first.request.requestId);
    assert.equal((await latestUpdate(env))!.module_selection_sha, blob(github.files.get("lancerlogin.modules.json")!));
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

    // A hand-made request cannot reuse the review for another commit, source, module or action, or as another Admin.
    await refused({ ...reviewed, commit: nextCommit, reviewToken: review.reviewToken });
    await refused({ ...reviewed, source: "https://github.com/example/other.git", reviewToken: review.reviewToken });
    await refused({ ...reviewed, id: "rideshare", reviewToken: review.reviewToken });
    await assert.rejects(commitReviewedChange(env, fresh, { ...reviewed, track: "nightly", reviewToken: review.reviewToken }, installed), { status: 400, code: "invalid_request" });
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

test("repositories compare ignoring case, the protocol and a trailing .git or slash", () => {
  const carpool = "https://github.com/isriah/lancerlogin-carpool.git";
  for (const same of ["https://github.com/isriah/lancerlogin-carpool.git", "https://GitHub.com/Isriah/LancerLogin-Carpool.git", "https://github.com/isriah/lancerlogin-carpool", "http://github.com/isriah/lancerlogin-carpool/", "git://github.com/isriah/lancerlogin-carpool.git", "github.com/isriah/lancerlogin-carpool"]) assert.equal(sameRepository(same, carpool), true, same);
  for (const other of ["https://github.com/example/lancerlogin-carpool.git", "https://github.com/isriah/lancerlogin-carpool-fork.git", "https://gitlab.com/isriah/lancerlogin-carpool.git", "https://github.com/isriah/lancerlogin-carpool.git.git", "https://github.com/isriah/lancerlogin-carpool/extra.git", ""]) assert.equal(sameRepository(other, carpool), false, other);
});

test("a repository that declares a known module's ID but is not that module's repository is flagged by the review, and not named as it", async () => {
  const env = environment();
  const carpoolHome = "https://github.com/isriah/lancerlogin-carpool.git";
  await withGitHub(async () => {
    // Another owner's repository that declares carpool: the Worker says the source is not Carpool's, with Carpool's own.
    const imposter = await reviewPluginChange(env, { action: "add", source: carpoolSource, commit: pluginCommit }, installed, fresh);
    assert.equal(imposter.id, "carpool"); assert.equal(imposter.label, "carpool");
    assert.deepEqual(imposter.knownSource, { label: "Carpool", source: carpoolHome, matches: false });
    assert.equal(imposter.trustRequired, true);
    // Carpool's own repository, however its URL is cased, is Carpool.
    for (const source of [carpoolHome, "https://github.com/Isriah/LancerLogin-Carpool.git"]) {
      const own = await reviewPluginChange(env, { action: "add", id: "carpool", source, commit: pluginCommit }, installed, fresh);
      assert.equal(own.label, "Carpool", source); assert.deepEqual(own.knownSource, { label: "Carpool", source: carpoolHome, matches: true }, source);
    }
    // An official module updated from another source is flagged too; from its own source it is not.
    const outreachFork = await reviewPluginChange(env, { action: "upgrade", id: "hour-tracking", source: "https://github.com/example/lancerlogin-outreach.git", commit: pluginCommit }, installed, fresh);
    assert.equal(outreachFork.label, "hour-tracking");
    assert.deepEqual(outreachFork.knownSource, { label: "Outreach Participation", source: outreachSource, matches: false });
    assert.equal((await reviewPluginChange(env, { action: "upgrade", id: "hour-tracking", source: outreachSource, commit: pluginCommit }, installed, fresh)).knownSource?.matches, true);
    // A module ID LancerLogin does not know has nothing to compare with.
    const unknown = await reviewPluginChange(env, { action: "add", id: "rideshare", source: "https://github.com/example/rideshare.git", commit: pluginCommit }, installed, fresh);
    assert.equal(unknown.label, "rideshare"); assert.equal(unknown.knownSource, undefined);
  });
});

test("Add reads the module ID from the repository and refuses a repository whose module ID is missing or invalid", async () => {
  const env = environment();
  await withGitHub(async (github) => {
    const byUrl = { action: "add", source: carpoolSource, commit: pluginCommit, track: "stable" };
    const review = await reviewPluginChange(env, byUrl, installed, fresh);
    // The fixture's repository is not Carpool's own, so the review names the module by its ID and says so (see below).
    assert.equal(review.id, "carpool"); assert.equal(review.label, "carpool"); assert.equal(review.trustRequired, true);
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

test("Update offers the newest release this installation can run, going by what each release declares, and names the one it passed over", async () => {
  clearPluginReleaseCache();
  const github = new GitHub();
  const stable = (tag: string) => ({ tag_name: tag, draft: false, prerelease: false, immutable: true, html_url: `https://github.com/example/lancerlogin-carpool/releases/tag/${tag}` });
  github.releases = [stable("v1.2.0"), stable("v1.1.0"), stable("v1.0.0")];
  github.tags = { "v1.0.0": "1".repeat(40), "v1.1.0": "2".repeat(40), "v1.2.0": "3".repeat(40) };
  // Each release declares its own Core range: v1.2.0 needs a LancerLogin newer than this installation runs.
  const ranges: Record<string, string> = { ["1".repeat(40)]: ">=2.0.0-beta.1 <3.0.0", ["2".repeat(40)]: ">=2.0.0-beta.11 <3.0.0", ["3".repeat(40)]: ">=2.5.0 <3.0.0" };
  const restore = github.install(); const faked = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/repos/example/lancerlogin-carpool/contents/package.json") return Response.json({ version: "1.0.0", lancerlogin: { moduleId: "carpool", contract: 1, core: ranges[url.searchParams.get("ref")!] } });
    return faked(input, init);
  };
  try {
    const env = environment();
    const lookup = await lookupPluginRelease({ id: "carpool", source: carpoolSource }, env);
    assert.equal(lookup.release?.tag, "v1.1.0"); assert.equal(lookup.release?.commit, "2".repeat(40));
    assert.equal(lookup.skipped?.tag, "v1.2.0"); assert.match(lookup.skipped!.reason, /supports LancerLogin >=2\.5\.0 <3\.0\.0; this installation runs/);
    assert.deepEqual(await pluginVersionInfo(carpoolSource, "1".repeat(40), env, "carpool"), { version: "v1.0.0", latest: { tag: "v1.1.0", kind: "stable", commit: "2".repeat(40) }, latestUnavailable: false, updateAvailable: true, skipped: lookup.skipped });
    // Already on the newest release it can run: nothing is offered, and the newer release is still named.
    const current = await pluginVersionInfo(carpoolSource, "2".repeat(40), env, "carpool");
    assert.deepEqual(current, { version: "v1.1.0", latest: { tag: "v1.1.0", kind: "stable", commit: "2".repeat(40) }, latestUnavailable: false, updateAvailable: false, skipped: lookup.skipped });
    // A definite answer for a commit is kept: the same questions read no package.json again.
    const before = github.calls.length;
    await pluginVersionInfo(carpoolSource, "1".repeat(40), env, "carpool");
    assert.equal(github.calls.length, before);
    // No release it can run: nothing is offered, with the newest release's reason.
    for (const commit of Object.keys(ranges)) ranges[commit] = ">=2.5.0 <3.0.0";
    clearPluginReleaseCache();
    const none = await lookupPluginRelease({ id: "carpool", source: carpoolSource }, env);
    assert.equal(none.release, null); assert.match(none.reason!, /^No release that this installation can run was found\. v1\.2\.0: /);
    // Without an official release to compare with, the newest is offered as before and review reports what it finds.
    assert.equal((await newestStableRelease(carpoolSource)).release?.tag, "v1.2.0");
    assert.equal((await pluginVersionInfo(carpoolSource, "1".repeat(40))).latest?.tag, "v1.2.0");
  } finally { globalThis.fetch = faked; restore(); clearPluginReleaseCache(); }
});

/** The official Outreach repository with three stable releases; v1.7.0 needs a LancerLogin newer than the installed one. */
async function withOutreachReleases(run: (github: GitHub) => Promise<void>) {
  clearPluginReleaseCache();
  const github = new GitHub();
  const stable = (tag: string) => ({ tag_name: tag, draft: false, prerelease: false, immutable: true });
  github.outreach = { releases: [stable("v1.7.0"), stable("v1.6.0"), stable("v1.5.0")], tags: { "v1.5.0": "e".repeat(40), "v1.6.0": "6".repeat(40), "v1.7.0": "7".repeat(40) } };
  const ranges: Record<string, string> = { ["e".repeat(40)]: ">=2.0.0-beta.1 <3.0.0", ["6".repeat(40)]: ">=2.0.0-beta.11 <3.0.0", ["7".repeat(40)]: ">=2.2.0 <3.0.0" };
  const restore = github.install(); const faked = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/repos/isriah/lancerlogin-outreach/contents/package.json") { github.calls.push({ url: url.href, method: "GET", authorization: new Headers(init?.headers).get("authorization") }); return Response.json({ version: "1.0.0", lancerlogin: { moduleId: "hour-tracking", contract: 1, core: ranges[url.searchParams.get("ref")!] } }); }
    return faked(input, init);
  };
  try { await run(github); } finally { globalThis.fetch = faked; restore(); clearPluginReleaseCache(); }
}

test("official plugins follow their own releases: an update records the newest release the target LancerLogin can run", async () => {
  await withOutreachReleases(async (github) => {
    const env = environment();
    const pinned = (commit: string, tag: string) => [{ id: "hour-tracking", source: outreachSource, commit, tag }];
    // The installed release cannot run v1.7.0, so v1.6.0 is recorded; the target of a release update can.
    assert.deepEqual(await resolveReleasePins(env, "2.0.0-beta.11", installed), { pins: pinned("6".repeat(40), "v1.6.0"), changed: true, deferred: [] });
    assert.deepEqual(await resolveReleasePins(env, "2.2.0", installed), { pins: pinned("7".repeat(40), "v1.7.0"), changed: true, deferred: [] });
    // Already on that release: recorded, so the update keeps it, and nothing changes.
    assert.deepEqual(await resolveReleasePins(env, "2.0.0-beta.11", { "hour-tracking": { source: outreachSource, commit: "6".repeat(40), official: true } }), { pins: pinned("6".repeat(40), "v1.6.0"), changed: false, deferred: [] });
    // A commit the installation pinned itself holds the plugin there; an installation that opted out of official
    // modules, or composes the module from another source, has nothing to resolve.
    assert.deepEqual(await resolveReleasePins(env, "2.0.0-beta.11", { "hour-tracking": { source: outreachSource, commit: "e".repeat(40), official: true, selected: true } }), { pins: [], changed: false, deferred: [] });
    assert.deepEqual(await resolveReleasePins(env, "2.0.0-beta.11", {}), { pins: [], changed: false, deferred: [] });
    assert.deepEqual(await resolveReleasePins(env, "2.0.0-beta.11", { "hour-tracking": { source: carpoolSource, commit: "e".repeat(40) } }), { pins: [], changed: false, deferred: [] });
    assert.deepEqual(await resolveReleasePins(env, "development", installed), { pins: [], changed: false, deferred: [] });
    for (const call of github.calls) assert.equal(new URL(call.url).origin, "https://api.github.com");
    // Releases that cannot be read: the installed commit is recorded without a tag, so the update keeps a release the
    // installation already follows; on the commit this LancerLogin shipped with, nothing is recorded.
    clearPluginReleaseCache(); github.outreach = 503;
    assert.deepEqual(await resolveReleasePins(env, "2.0.0-beta.11", installed), { pins: pinned("e".repeat(40), ""), changed: false, deferred: [] });
    const shippedCommit = JSON.parse(readFileSync(new URL("../scripts/official-modules.json", import.meta.url), "utf8")).modules[0].commit as string;
    assert.deepEqual(await resolveReleasePins(env, "2.0.0-beta.11", { "hour-tracking": { source: outreachSource, commit: shippedCommit, official: true } }), { pins: [], changed: false, deferred: [] });
  });
});

test("a newer official plugin release is installed by a module update that needs no selection credential, and the request records it", async () => {
  await withOutreachReleases(async () => {
    const env = environment(); delete (env as Partial<Env>).MODULE_SELECTION_TOKEN;
    const cookie = `lancerlogin_session=${await createSessionCodec(secret).issue({ userId: "admin", role: "admin" })}`;
    // Nothing to install (this test build composes no official plugin): the selection credential is still required.
    assert.equal((await (await worker.fetch(new Request("https://api.example.test/admin/web-updates/prepare", { method: "POST", headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify({ mode: "modules" }) }), env)).json()).code, "selection_credential_required");
    const prepared = await prepareWebUpdate(env, "admin", { mode: "modules", releasePins: (targetVersion) => resolveReleasePins(env, targetVersion, installed) });
    assert.equal(prepared.request!.mode, "modules");
    assert.deepEqual(prepared.request!.moduleReleases, [{ id: "hour-tracking", tag: "v1.6.0" }]);
    const row = (await latestUpdate(env))!;
    assert.deepEqual(JSON.parse(row.official_pins_json!), [{ id: "hour-tracking", source: outreachSource, commit: "6".repeat(40), tag: "v1.6.0" }]);
    assert.equal(row.module_selection_sha, null);
  });
  // A lookup that fails never blocks a release update: nothing is recorded.
  await withGitHub(async () => {
    clearPluginReleaseCache();
    const env = environment();
    const view = await prepareWebUpdate(env, "admin", { mode: "modules", selectionSha: async () => "0".repeat(40), releasePins: async () => { throw new Error("lookup failed"); } });
    assert.deepEqual(view.request?.moduleReleases, []);
    assert.equal((await latestUpdate(env))!.official_pins_json, null);
  });
});

test("one pasted token commits a module selection and starts the update; without Contents write a commit is refused with that reason", async () => {
  const { encryptIntegration } = await import("../apps/api/src/integration-crypto.ts");
  const { withGitHubCredentials } = await import("../apps/api/src/github-credential-store.ts");
  // No Worker secrets at all: the only token is the one an Admin pasted, stored encrypted in D1.
  const env = { ...environment(), INTEGRATION_KEY: secret, INSTALLATION_SLUG: "example", WEB_UPDATE_TOKEN: undefined, WEB_UPDATE_TOKEN_EXPIRES_AT: undefined, MODULE_SELECTION_TOKEN: undefined, MODULE_SELECTION_TOKEN_EXPIRES_AT: undefined } as Env & { DB: D1 };
  const sealed = await encryptIntegration({ token: selectionToken }, secret);
  env.DB.sqlite.prepare("INSERT INTO installation_github_credentials (purpose, ciphertext, iv, expires_at, verified_at, updated_at, updated_by) VALUES ('github', ?, ?, ?, ?, ?, 'admin')").run(sealed.ciphertext, sealed.iv, new Date(Date.now() + 30 * 86_400_000).toISOString(), new Date().toISOString(), new Date().toISOString());
  resetCredentialObservations();
  const cookie = `lancerlogin_session=${await createSessionCodec(secret).issue({ userId: "admin", role: "admin" })}`;
  const call = (path: string, body?: unknown) => worker.fetch(new Request(`https://api.example.test${path}`, { method: body === undefined ? "GET" : "POST", headers: { cookie, origin, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env);
  await withGitHub(async (github) => {
    const resolved = await withGitHubCredentials(env);
    assert.equal(resolved.WEB_UPDATE_TOKEN, selectionToken); assert.equal(resolved.MODULE_SELECTION_TOKEN, selectionToken);
    assert.equal(resolved.githubCredential?.selection, "stored");
    // While the repository still has upgrade-web.yml, which runs the repository's own scripts beside the Cloudflare
    // credential, one token that can commit and start workflows is refused before anything is written.
    await assert.rejects(commitPluginChange(resolved, signedInEarlier, { ...add, selectionSha: "0".repeat(40), trustConfirmed: true }, installed),
      (error: { code?: string; message?: string }) => error.code === "token_contents_with_earlier_workflow" && /Switch to the LancerLogin workflow/.test(error.message ?? "") && /Required reviewers on the production environment/.test(error.message ?? "") && /No change was made/.test(error.message ?? ""));
    assert.equal(github.calls.some((entry) => entry.method === "PUT"), false); assert.equal(github.files.has("lancerlogin.modules.json"), false);
    // With the launcher in place and the earlier workflow gone, the same token commits.
    github.earlierWorkflow = false; github.launcher = true;
    // The commit, through the same token.
    const committed = await commitPluginChange(resolved, signedInEarlier, { ...add, selectionSha: "0".repeat(40), trustConfirmed: true }, installed);
    assert.equal(committed.committed.selectionSha, blob(github.files.get("lancerlogin.modules.json")!));
    // The update that applies it, prepared and started through the routes, which read the token from D1.
    const prepared = await (await call("/admin/web-updates/prepare", { mode: "modules" })).json();
    assert.equal(prepared.request?.mode, "modules", JSON.stringify(prepared));
    await recordUpdateBackup(resolved, prepared.request.requestId);
    assert.equal((await call("/admin/web-updates/start", { requestId: prepared.request.requestId, backupSaved: true })).status, 202);
    const dispatches = github.calls.filter((entry) => entry.url.endsWith("/dispatches"));
    assert.equal(dispatches.length, 1);
    assert.equal(dispatches[0]!.authorization, `Bearer ${selectionToken}`, "the dispatch carries the same token as the commit");
    const commits = github.calls.filter((entry) => entry.method === "PUT");
    assert.equal(commits.length, 1); assert.equal(commits[0]!.authorization, `Bearer ${selectionToken}`);
    // Every authenticated call used that one token.
    assert.deepEqual([...new Set(github.calls.map((entry) => entry.authorization).filter(Boolean))], [`Bearer ${selectionToken}`]);
    env.DB.sqlite.exec("UPDATE web_update_requests SET state = 'succeeded'");
    let setup = (await (await call("/admin/web-updates/status")).json()).setup;
    assert.equal(setup.credential.source, "stored"); assert.equal(setup.credential.moduleChanges, "ready");

    // A token with Actions only: GitHub refuses the commit, and both the error and the Setup status say why.
    github.putStatus = 403;
    const selectionSha = blob(github.files.get("lancerlogin.modules.json")!);
    await assert.rejects(commitPluginChange(resolved, signedInEarlier, { action: "upgrade", id: "carpool", source: carpoolSource, commit: nextCommit, selectionSha, trustConfirmed: true }, installed),
      (error: { code?: string; message?: string }) => error.code === "selection_credential_permission" && /Module changes need Contents: Read and write on the GitHub token/.test(error.message ?? ""));
    setup = (await (await call("/admin/web-updates/status")).json()).setup;
    assert.equal(setup.credential.state, "ready", "updates still work"); assert.equal(setup.credential.moduleChanges, "contents_refused");
    // Once the permission is added the same token commits again, and the row clears.
    github.putStatus = undefined;
    await commitPluginChange(resolved, signedInEarlier, { action: "upgrade", id: "carpool", source: carpoolSource, commit: nextCommit, selectionSha, trustConfirmed: true }, installed);
    setup = (await (await call("/admin/web-updates/status")).json()).setup;
    assert.equal(setup.credential.moduleChanges, "ready");
  });
  resetCredentialObservations();
});

test("before an expired earlier module token fails a module request, the pasted token is asked again and used once it has Contents", async () => {
  const { encryptIntegration } = await import("../apps/api/src/integration-crypto.ts");
  const { withGitHubCredentials, resetContentsProbe } = await import("../apps/api/src/github-credential-store.ts");
  // An Actions-only token was pasted beside an earlier module token, which has since expired. The owner then added
  // Contents to the pasted token on GitHub, without pasting it again.
  const env = { ...environment(), INTEGRATION_KEY: secret, INSTALLATION_SLUG: "example", WEB_UPDATE_TOKEN: undefined, WEB_UPDATE_TOKEN_EXPIRES_AT: undefined,
    MODULE_SELECTION_TOKEN: "synthetic-expired-module-token", MODULE_SELECTION_TOKEN_EXPIRES_AT: new Date(Date.now() - 86_400_000).toISOString() } as Env & { DB: D1 };
  const sealed = await encryptIntegration({ token: selectionToken, contents: "refused" }, secret);
  env.DB.sqlite.prepare("INSERT INTO installation_github_credentials (purpose, ciphertext, iv, expires_at, verified_at, updated_at, updated_by) VALUES ('github', ?, ?, ?, ?, ?, 'admin')").run(sealed.ciphertext, sealed.iv, new Date(Date.now() + 30 * 86_400_000).toISOString(), new Date().toISOString(), new Date().toISOString());
  resetCredentialObservations(); resetContentsProbe();
  const cookie = `lancerlogin_session=${await createSessionCodec(secret).issue({ userId: "admin", role: "admin" })}`;
  const state = async () => await (await worker.fetch(new Request("https://api.example.test/admin/plugins", { headers: { cookie, origin } }), env)).json() as { credential: { state: string }; selection: unknown; error: unknown };
  await withGitHub(async (github) => {
    github.files.set("lancerlogin.modules.json", serializeSelection({ modules: [{ id: "carpool", source: carpoolSource, commit: pluginCommit }] }));
    // While upgrade-web.yml is in the repository the guard keeps the pasted token away from module changes.
    const blocked = await state();
    assert.equal(blocked.credential.state, "expired"); assert.equal(blocked.selection, null);
    assert.equal((await withGitHubCredentials(env, { fresh: true })).githubCredential?.selection, "legacy");
    assert.equal(github.calls.some((entry) => entry.authorization === "Bearer synthetic-expired-module-token"), false, "the expired token is never sent");
    // With the launcher only, the same request finds that the pasted token can now read contents, records it and uses it.
    github.earlierWorkflow = false; github.launcher = true; resetContentsProbe();
    const served = await state();
    assert.equal(served.credential.state, "ready"); assert.notEqual(served.selection, null); assert.equal(served.error, null);
    const resolved = await withGitHubCredentials(env, { fresh: true });
    assert.equal(resolved.MODULE_SELECTION_TOKEN, selectionToken);
    assert.deepEqual(resolved.githubCredential && [resolved.githubCredential.selection, resolved.githubCredential.savedWithoutContents], ["stored", false]);
    // Nothing was pasted again and no save was audited; the re-seal is recorded once, for the Admin whose request asked.
    assert.equal(env.DB.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE target_type = 'github_credential' AND action != 'web_update.credential_contents_recorded'").get()?.n, 1);
    assert.deepEqual(env.DB.sqlite.prepare("SELECT actor_user_id AS actor FROM audit_log WHERE action = 'web_update.credential_contents_recorded'").all().map((row) => ({ ...row })), [{ actor: "admin" }]);
  });
  resetCredentialObservations(); resetContentsProbe();
});

test("a token saved pending the switch never commits module changes, and commits them once the switch is merged", async () => {
  const { encryptIntegration } = await import("../apps/api/src/integration-crypto.ts");
  const { withGitHubCredentials, resetContentsProbe } = await import("../apps/api/src/github-credential-store.ts");
  // One token with Contents, saved while upgrade-web.yml was in the repository, and no earlier module token.
  const env = { ...environment(), INTEGRATION_KEY: secret, INSTALLATION_SLUG: "example", WEB_UPDATE_TOKEN: undefined, WEB_UPDATE_TOKEN_EXPIRES_AT: undefined, MODULE_SELECTION_TOKEN: undefined, MODULE_SELECTION_TOKEN_EXPIRES_AT: undefined } as Env & { DB: D1 };
  const sealed = await encryptIntegration({ token: selectionToken, contents: "switch" }, secret);
  env.DB.sqlite.prepare("INSERT INTO installation_github_credentials (purpose, ciphertext, iv, expires_at, verified_at, updated_at, updated_by) VALUES ('github', ?, ?, ?, ?, ?, 'admin')").run(sealed.ciphertext, sealed.iv, new Date(Date.now() + 30 * 86_400_000).toISOString(), new Date().toISOString(), new Date().toISOString());
  resetCredentialObservations(); resetContentsProbe();
  const cookie = `lancerlogin_session=${await createSessionCodec(secret).issue({ userId: "admin", role: "admin" })}`;
  const call = (path: string, body?: unknown) => worker.fetch(new Request(`https://api.example.test${path}`, { method: body === undefined ? "GET" : "POST", headers: { cookie, origin, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env);
  await withGitHub(async (github) => {
    const pending = await withGitHubCredentials(env, { fresh: true });
    // Updates use it; module changes do not, and say why.
    assert.equal(pending.WEB_UPDATE_TOKEN, selectionToken); assert.equal(pending.MODULE_SELECTION_TOKEN, undefined);
    assert.deepEqual(pending.githubCredential && [pending.githubCredential.selection, pending.githubCredential.switchPending], ["none", true]);
    await assert.rejects(commitPluginChange(pending, signedInEarlier, { ...add, selectionSha: "0".repeat(40), trustConfirmed: true }, installed),
      (error: { code?: string; message?: string }) => error.code === "selection_switch_pending" && /Switch to the LancerLogin workflow/.test(error.message ?? ""));
    // Without a slug the card has no switch button, so the message does not name one.
    await assert.rejects(commitPluginChange({ ...pending, INSTALLATION_SLUG: undefined, ALLOWED_ORIGIN: "https://attendance.example.test" }, signedInEarlier, { ...add, selectionSha: "0".repeat(40), trustConfirmed: true }, installed),
      (error: { code?: string; message?: string }) => error.code === "selection_switch_unavailable" && !/Settings > Updates/.test(error.message ?? ""));
    const review = await call("/admin/plugins/review", add);
    assert.equal(review.status, 409); assert.equal((await review.json()).code, "selection_switch_pending");
    assert.equal(github.calls.some((entry) => entry.method === "PUT"), false, "nothing was committed");
    // Merged: the launcher is in place and upgrade-web.yml left the default branch, though GitHub still lists it.
    github.launcher = true; github.earlierWorkflowFile = false; resetContentsProbe();
    assert.equal((await call("/admin/plugins")).status, 200);
    const switched = await withGitHubCredentials(env, { fresh: true });
    assert.equal(switched.MODULE_SELECTION_TOKEN, selectionToken);
    assert.deepEqual(switched.githubCredential && [switched.githubCredential.selection, switched.githubCredential.switchPending], ["stored", undefined]);
    const committed = await commitPluginChange(switched, signedInEarlier, { ...add, selectionSha: "0".repeat(40), trustConfirmed: true }, installed);
    assert.equal(committed.committed.selectionSha, blob(github.files.get("lancerlogin.modules.json")!));
    assert.deepEqual(env.DB.sqlite.prepare("SELECT actor_user_id AS actor, metadata_json AS metadata FROM audit_log WHERE action = 'web_update.credential_contents_recorded'").all().map((row) => ({ ...row })), [{ actor: "admin", metadata: JSON.stringify({ contents: "readable", switch: "merged" }) }]);
  });
  resetCredentialObservations(); resetContentsProbe();
});

// Optional plugins follow their releases: the selection file, the dashboard's change, and what an update records.
const followed = (commit = pluginCommit) => ({ id: "carpool", source: carpoolSource, follow: "stable" as const, commit });
const selectionWith = (...modules: object[]) => `${JSON.stringify({ format: 1, modules }, null, 2)}\n`;

test("a selection entry is held at its commit or follows its releases from it, and nothing else is accepted", () => {
  const held = { id: "carpool", source: carpoolSource, commit: pluginCommit };
  const document = parseSelectionFile(selectionWith(held, { id: "other", source: "https://github.com/example/other.git", follow: "stable", commit: nextCommit }));
  assert.deepEqual(document.modules, [held, { id: "other", source: "https://github.com/example/other.git", commit: nextCommit, follow: "stable" }]);
  assert.equal("follow" in document.modules[0]!, false, "a held entry carries no follow field");
  // Round trip: what the Worker writes is what it read, a held entry exactly as before followed entries existed.
  const written = serializeSelection(document);
  assert.equal(written, selectionWith(held, { id: "other", source: "https://github.com/example/other.git", follow: "stable", commit: nextCommit }));
  assert.deepEqual(parseSelectionFile(written), document);
  assert.equal(serializeSelection({ modules: [held] }), selectionWith(held), "a selection without followed entries is byte for byte the earlier format");
  // The retired track field is still read beside follow, and dropped.
  assert.deepEqual(parseSelectionFile(selectionWith({ ...followed(), track: "nightly" })).modules, [{ id: "carpool", source: carpoolSource, commit: pluginCommit, follow: "stable" }]);
  // Hostile and mistaken values: only the exact string "stable" follows, and a followed entry still needs its commit.
  for (const follow of ["beta", "nightly", "Stable", "stable ", "", true, false, 1, null, ["stable"], { track: "stable" }, "x".repeat(5_000)]) {
    assert.throws(() => parseSelectionFile(selectionWith({ ...followed(), follow })), /follow .* is not supported/, `follow ${JSON.stringify(follow).slice(0, 30)}`);
  }
  assert.throws(() => parseSelectionFile(selectionWith({ id: "carpool", source: carpoolSource, follow: "stable" })), /is missing: commit/);
  assert.throws(() => parseSelectionFile(selectionWith({ ...followed(), commit: "main" })), /full 40-character/);
  assert.throws(() => parseSelectionFile(selectionWith({ ...followed(), follows: "stable" })), /unknown keys: follows/);
  // The refusal never echoes an oversized value back.
  try { parseSelectionFile(selectionWith({ ...followed(), follow: "x".repeat(5_000) })); assert.fail("accepted"); } catch (error) { assert.ok((error as Error).message.length < 300); }
  // LancerLogin's own official list always follows and never says so.
  assert.throws(() => parseSelectionFile(JSON.stringify({ format: 1, modules: [followed()] }), { name: "official-modules.json", official: true }), /unknown keys: follow/);
});

test("a followed entry is pending only until the build composes it from its starting commit", () => {
  const build = (value: Partial<InstalledPlugins[string]>): InstalledPlugins => ({ carpool: { source: carpoolSource, commit: pluginCommit, selected: true, ...value } });
  const pending = (entry: object, installedNow: InstalledPlugins) => pendingChanges(parseSelectionFile(selectionWith(entry)), installedNow).map((change) => change.kind);
  // Choosing to follow, or to hold, at the commit the build runs changes nothing to deploy.
  assert.deepEqual(pending(followed(), build({})), []);
  assert.deepEqual(pending({ id: "carpool", source: carpoolSource, commit: nextCommit }, build({ commit: nextCommit, floor: pluginCommit })), []);
  // A build that followed from this starting commit runs a newer release: not a pending change.
  assert.deepEqual(pending(followed(), build({ commit: nextCommit, floor: pluginCommit })), []);
  // Another starting commit, another source, a held entry at another commit and a new module still are.
  assert.deepEqual(pending(followed("9".repeat(40)), build({ commit: nextCommit, floor: pluginCommit })), ["upgrade"]);
  assert.deepEqual(pending({ ...followed(), source: "https://github.com/example/fork.git" }, build({ floor: pluginCommit })), ["upgrade"]);
  assert.deepEqual(pending({ id: "carpool", source: carpoolSource, commit: pluginCommit }, build({ commit: nextCommit, floor: pluginCommit })), ["upgrade"]);
  assert.deepEqual(pending({ id: "carpool", source: carpoolSource, commit: nextCommit }, build({})), ["upgrade"], "a held entry is unchanged: any other commit is pending");
  assert.deepEqual(pending(followed(), {}), ["add"]);
});

/** Carpool's repository with three stable releases; v1.2.0 needs a LancerLogin newer than the installed one. */
async function withCarpoolReleases(run: (github: GitHub) => Promise<void>) {
  clearPluginReleaseCache();
  const github = new GitHub();
  const stable = (tag: string) => ({ tag_name: tag, draft: false, prerelease: false, immutable: true });
  github.releases = [stable("v1.2.0"), stable("v1.1.0"), stable("v1.0.0")];
  github.tags = { "v1.0.0": "1".repeat(40), "v1.1.0": "2".repeat(40), "v1.2.0": "3".repeat(40) };
  const packages: Record<string, { version: string; core: string }> = { ["1".repeat(40)]: { version: "1.0.0", core: ">=2.0.0-beta.1 <3.0.0" }, ["2".repeat(40)]: { version: "1.1.0", core: ">=2.0.0-beta.11 <3.0.0" }, ["3".repeat(40)]: { version: "1.2.0", core: ">=2.2.0 <3.0.0" }, [pluginCommit]: { version: "1.0.0", core: ">=2.0.0-beta.1 <3.0.0" } };
  const restore = github.install(); const faked = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/repos/example/lancerlogin-carpool/contents/package.json" && packages[url.searchParams.get("ref")!]) {
      github.calls.push({ url: url.href, method: "GET", authorization: new Headers(init?.headers).get("authorization") });
      const { version, core } = packages[url.searchParams.get("ref")!]!;
      return Response.json({ version, lancerlogin: { moduleId: "carpool", contract: 1, core, tablePrefix: "carpool_" } });
    }
    return faked(input, init);
  };
  try { await run(github); } finally { globalThis.fetch = faked; restore(); clearPluginReleaseCache(); }
}
const document = (...modules: object[]) => parseSelectionFile(selectionWith(...modules));

test("optional plugins follow their releases: an update records the newest release the target LancerLogin can run, for followed entries only", async () => {
  await withCarpoolReleases(async (github) => {
    const env = environment();
    const running = (commit: string, floor?: string): InstalledPlugins => ({ carpool: { source: carpoolSource, commit, selected: true, ...(floor ? { floor } : {}) } });
    const pin = (commit: string, tag: string) => [{ id: "carpool", source: carpoolSource, commit, tag }];
    const follow = document(followed("1".repeat(40)));
    // The installed release cannot run v1.2.0, so v1.1.0 is recorded; the target of a release update can run v1.2.0.
    assert.deepEqual(await resolveReleasePins(env, "2.0.0-beta.11", running("1".repeat(40)), follow), { pins: pin("2".repeat(40), "v1.1.0"), changed: true, deferred: [] });
    assert.deepEqual(await resolveReleasePins(env, "2.2.0", running("1".repeat(40)), follow), { pins: pin("3".repeat(40), "v1.2.0"), changed: true, deferred: [] });
    // Already on that release: recorded, so the update keeps it, and nothing changes.
    assert.deepEqual(await resolveReleasePins(env, "2.0.0-beta.11", running("2".repeat(40), "1".repeat(40)), follow), { pins: pin("2".repeat(40), "v1.1.0"), changed: false, deferred: [] });
    // A held entry is never resolved, whatever is published and whatever the build was composed from.
    const held = document({ id: "carpool", source: carpoolSource, commit: "1".repeat(40) });
    const before = github.calls.length;
    assert.deepEqual(await resolveReleasePins(env, "2.2.0", running("1".repeat(40)), held), { pins: [], changed: false, deferred: [] });
    assert.deepEqual(await resolveReleasePins(env, "2.2.0", running("2".repeat(40), "1".repeat(40)), held), { pins: [], changed: false, deferred: [] });
    assert.equal(github.calls.length, before, "nothing is read for a held entry");
    // Without a readable selection (no credential), the entries this build followed are resolved, and no others.
    assert.deepEqual(await resolveReleasePins(env, "2.0.0-beta.11", running("1".repeat(40), "1".repeat(40)), null), { pins: pin("2".repeat(40), "v1.1.0"), changed: true, deferred: [] });
    assert.deepEqual(await resolveReleasePins(env, "2.0.0-beta.11", running("1".repeat(40)), null), { pins: [], changed: false, deferred: [] });
    // A release older than the commit the entry starts from is never recorded: the entry starts at v1.2.0's commit,
    // and this LancerLogin can only run v1.1.0.
    assert.deepEqual(await resolveReleasePins(env, "2.0.0-beta.11", running("3".repeat(40)), document(followed("3".repeat(40)))), { pins: [], changed: false, deferred: [] });
    // A module the build does not run yet gets its release; an official module is resolved beside it, once.
    assert.deepEqual((await resolveReleasePins(env, "2.0.0-beta.11", {}, follow)).pins, pin("2".repeat(40), "v1.1.0"));
    // A followed source on another host is never contacted.
    const elsewhere = document({ id: "carpool", source: "https://git.example.org/example/carpool.git", follow: "stable", commit: "1".repeat(40) });
    assert.deepEqual(await resolveReleasePins(env, "2.0.0-beta.11", { carpool: { source: "https://git.example.org/example/carpool.git", commit: "1".repeat(40), selected: true } }, elsewhere), { pins: [], changed: false, deferred: [] });
    for (const call of github.calls) assert.equal(new URL(call.url).origin, "https://api.github.com");
  });
});

test("a failed GitHub read never blocks an update and never takes a followed plugin backwards", async () => {
  await withCarpoolReleases(async (github) => {
    const env = environment();
    const follow = document(followed("1".repeat(40)));
    clearPluginReleaseCache(); github.releases = 503;
    // The build already runs v1.1.0: its commit is recorded without a tag, so the update keeps it rather than composing
    // the commit the entry starts from. On the starting commit there is nothing to keep.
    assert.deepEqual(await resolveReleasePins(env, "2.0.0-beta.11", { carpool: { source: carpoolSource, commit: "2".repeat(40), selected: true, floor: "1".repeat(40) } }, follow), { pins: [{ id: "carpool", source: carpoolSource, commit: "2".repeat(40), tag: "" }], changed: false, deferred: [] });
    assert.deepEqual(await resolveReleasePins(env, "2.0.0-beta.11", { carpool: { source: carpoolSource, commit: "1".repeat(40), selected: true } }, follow), { pins: [], changed: false, deferred: [] });
    // Preparation itself: a lookup that throws records nothing and the update is still prepared.
    const view = await prepareWebUpdate(env, "admin", { mode: "modules", selectionSha: async () => "0".repeat(40), releasePins: async () => { throw new Error("lookup failed"); } });
    assert.equal(view.request?.state, "prepared");
    assert.equal((await latestUpdate(env))!.official_pins_json, null);
  });
});

/** Followed plugins whose repositories hold `count` releases and tags each, none of which this LancerLogin can run. */
async function withLargeRepositories(count: number, run: (context: { calls: string[]; ids: string[]; selection: ReturnType<typeof document>; installedNow: InstalledPlugins; source: (id: string) => string }) => Promise<void>) {
  clearPluginReleaseCache();
  const calls: string[] = []; const previous = globalThis.fetch;
  const ids = ["a", "b", "c", "d", "e", "f"].map((letter) => `plugin-${letter}`);
  const all = Array.from({ length: count }, (_, index) => ({ tag: `v1.${index}.0`, sha: index.toString(16).padStart(40, "0") }));
  globalThis.fetch = async (input) => {
    const url = new URL(String(input)); calls.push(`${url.pathname}${url.search}`);
    const match = /^\/repos\/example\/(plugin-[a-f])\/(releases|tags|contents\/package\.json)$/.exec(url.pathname);
    if (!match) return new Response(null, { status: 404 });
    const page = Number(url.searchParams.get("page") ?? 1); const slice = all.slice((page - 1) * 100, page * 100);
    if (match[2] === "releases") return Response.json(slice.map(({ tag }) => ({ tag_name: tag, draft: false, prerelease: false, immutable: true })));
    if (match[2] === "tags") return Response.json(slice.map(({ tag, sha }) => ({ name: tag, commit: { sha } })));
    return Response.json({ version: "1.0.0", lancerlogin: { moduleId: match[1], contract: 1, core: ">=9.0.0" } });
  };
  const source = (id: string) => `https://github.com/example/${id}.git`;
  const start = "0".repeat(39) + "a";
  try {
    await run({ calls, ids, source, selection: document(...ids.map((id) => ({ id, source: source(id), follow: "stable", commit: start }))),
      // Every plugin already runs a release other than its starting commit, so a plugin that is not looked up must be kept.
      installedNow: Object.fromEntries(ids.map((id) => [id, { source: source(id), commit: "9".repeat(40), selected: true, floor: start }])) });
  } finally { globalThis.fetch = previous; clearPluginReleaseCache(); }
}

test("release lookups for one update stay inside the Workers Free subrequest budget, counting every page of releases and tags", async () => {
  // Three uncached plugins, each with two pages of releases and two of tags and five releases to check: the worst
  // case that preparation still looks up. Every request that leaves is counted here, not estimated.
  await withLargeRepositories(150, async ({ calls, ids, source, selection, installedNow }) => {
    const env = environment();
    const three = document(...selection.modules.slice(0, 3));
    const result = await resolveReleasePins(env, "2.0.0-beta.11", installedNow, three);
    assert.deepEqual(result.deferred, [], "three plugins are looked up from nothing");
    assert.equal(calls.filter((path) => /\/(releases|tags)\?/.test(path)).length, 12, "two pages each of releases and tags, for three plugins");
    assert.ok(calls.length <= releasePinLookupBudget, `${calls.length} GitHub requests for three plugins`);
    // The rest of preparation makes at most 11 requests; together they stay under the limit of 50.
    assert.ok(calls.length + 11 <= 50, `${calls.length} + 11 subrequests`);
    // With six, the ones the budget no longer covers wait, and the total is still inside it.
    clearPluginReleaseCache(); calls.length = 0;
    const six = await resolveReleasePins(env, "2.0.0-beta.11", installedNow, selection);
    assert.ok(calls.length <= releasePinLookupBudget, `${calls.length} GitHub requests for six plugins`);
    assert.deepEqual(six.deferred, ["plugin-d", "plugin-e", "plugin-f"]);
    // Looked up or not, no plugin is taken backwards: each keeps the commit it runs.
    assert.deepEqual(six.pins, ids.map((id) => ({ id, source: source(id), commit: "9".repeat(40), tag: "" })));
    assert.equal(six.changed, false);
    // Answers are cached for the isolate, so the next preparation reaches the plugins that waited.
    calls.length = 0;
    const again = await resolveReleasePins(env, "2.0.0-beta.11", installedNow, selection);
    assert.deepEqual(again.deferred, []);
    assert.ok(calls.length <= releasePinLookupBudget);
  });
});

test("a plugin with long release and tag lists is looked up when it is the one that needs it, and deferred, still inside the budget, when several do", async () => {
  await withLargeRepositories(450, async ({ calls, ids, source, selection, installedNow }) => {
    const env = environment();
    // Its own Update: the only plugin that needs a lookup gets what is left of the budget, so five pages each of
    // releases and tags are read and it is resolved, not deferred on every preparation.
    const one = await resolveReleasePins(env, "2.0.0-beta.11", installedNow, document(selection.modules[0]!));
    assert.deepEqual(one.deferred, [], "the one plugin is looked up");
    assert.ok(calls.some((path) => path.includes("/releases?") && path.includes("page=5")) && calls.some((path) => path.includes("/tags?") && path.includes("page=5")));
    assert.ok(calls.length <= releasePinLookupBudget, `${calls.length} GitHub requests for one large plugin`);
    // Three of them cannot all be read: the budget still bounds the total, and each keeps the commit it runs.
    clearPluginReleaseCache(); calls.length = 0;
    const three = await resolveReleasePins(env, "2.0.0-beta.11", installedNow, document(...selection.modules.slice(0, 3)));
    assert.ok(calls.length <= releasePinLookupBudget, `${calls.length} GitHub requests for three large plugins`);
    assert.ok(calls.length + 11 <= 50);
    assert.ok(three.deferred.length >= 2 && three.deferred.every((id) => ids.slice(0, 3).includes(id)), JSON.stringify(three.deferred));
    assert.deepEqual([...three.pins].sort((x, y) => x.id.localeCompare(y.id)), ids.slice(0, 3).map((id) => ({ id, source: source(id), commit: "9".repeat(40), tag: "" })));
    // A truncated list is never cached as if it were the whole one: the module list still reads it in full.
    clearPluginReleaseCache(); calls.length = 0;
    await resolveReleasePins(env, "2.0.0-beta.11", installedNow, document(...selection.modules.slice(3, 6)));
    calls.length = 0;
    const info = await pluginVersionInfo(source("plugin-f"), "9".repeat(40), env, "plugin-f");
    assert.equal(info.latestUnavailable, false);
    assert.ok(calls.some((path) => path.includes("page=5")), "the full index is read outside preparation");
  });
  // A list longer than even the whole budget can read (ten pages of each) is deferred rather than read without end.
  await withLargeRepositories(1_500, async ({ calls, selection, installedNow }) => {
    const result = await resolveReleasePins(environment(), "2.0.0-beta.11", installedNow, document(selection.modules[0]!));
    assert.deepEqual(result.deferred, ["plugin-a"]);
    assert.ok(calls.length <= releasePinLookupBudget, `${calls.length} GitHub requests`);
  });
});

test("preparation names the modules it did not look up, once, in its own answer", async () => {
  await withGitHub(async () => {
    const env = environment();
    const prepared = await prepareWebUpdate(env, "admin", { mode: "modules", selectionSha: async () => "0".repeat(40), releasePins: async () => ({ pins: [], changed: false, deferred: ["carpool"] }) });
    assert.deepEqual((prepared as { deferredModules?: unknown }).deferredModules, [{ id: "carpool" }]);
    // The same request read again is no longer the answer to that preparation.
    const again = await prepareWebUpdate(env, "admin", { mode: "modules", selectionSha: async () => "0".repeat(40), releasePins: async () => ({ pins: [], changed: false, deferred: ["carpool"] }) });
    assert.equal("deferredModules" in again, false);
  });
});

test("a selection read that fails once in preparation is read again, not remembered", async () => {
  await withCarpoolReleases(async (github) => {
    const env = environment();
    github.files.set("lancerlogin.modules.json", selectionWith(followed("1".repeat(40))));
    const faked = globalThis.fetch; let failures = 1;
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      // The first read of the private repository with the module token (the guard's) fails; the next one answers.
      if (url.pathname === "/repos/example/private-install" && new Headers(init?.headers).get("authorization") === `Bearer ${selectionToken}` && failures-- > 0) return new Response(null, { status: 503 });
      return faked(input, init);
    };
    try {
      const cookie = `lancerlogin_session=${await createSessionCodec(secret).issue({ userId: "admin", role: "admin" })}`;
      const response = await worker.fetch(new Request("https://api.example.test/admin/web-updates/prepare", { method: "POST", headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify({ mode: "modules" }) }), env);
      const body = await response.json() as { request?: { state: string }; code?: string };
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(body.request?.state, "prepared");
      assert.equal((await latestUpdate(env))!.module_selection_sha, blob(github.files.get("lancerlogin.modules.json")!));
    } finally { globalThis.fetch = faked; }
  });
});

test("adding a module follows its releases when asked, and the Worker writes the entry composition reads", async () => {
  await withCarpoolReleases(async (github) => {
    const env = environment();
    const review = await reviewPluginChange(env, { ...add, follow: "stable" }, {}, { userId: "admin" });
    assert.equal(review.following, true);
    assert.deepEqual(review.follow, { available: true });
    assert.match(review.followStatement!, /without a review of that commit/);
    assert.equal(review.trustRequired, true, "following never skips the trust acknowledgement for the source");
    // The review covers the follow choice: a commit that says otherwise is not the change that was reviewed.
    await assert.rejects(commitReviewedChange(env, fresh, { ...add, follow: "hold", selectionSha: review.selectionSha, reviewToken: review.reviewToken, trustConfirmed: true }, {}), { code: "review_required" });
    await assert.rejects(commitReviewedChange(env, fresh, { ...add, selectionSha: review.selectionSha, reviewToken: review.reviewToken, trustConfirmed: true }, {}), { code: "review_required" });
    await assert.rejects(commitReviewedChange(env, fresh, { ...add, follow: "stable", selectionSha: review.selectionSha, reviewToken: review.reviewToken }, {}), { code: "trust_confirmation_required" });
    const result = await commitReviewedChange(env, fresh, { ...add, follow: "stable", selectionSha: review.selectionSha, reviewToken: review.reviewToken, trustConfirmed: true }, {});
    assert.equal(result.committed.follows, true);
    assert.equal(github.files.get("lancerlogin.modules.json"), selectionWith(followed()));
    assert.match(JSON.parse(github.calls.find((call) => call.method === "PUT")!.body!).message, /^Add plugin carpool at c{12}, following its releases/);
    const state = await pluginManagementState(env, { installed: {} });
    assert.deepEqual(state.selection!.modules.map(({ id, follow }) => ({ id, follow })), [{ id: "carpool", follow: "stable" }]);
    // Without a choice an addition is held, exactly as before; only "stable" and "hold" are choices.
    await assert.rejects(reviewPluginChange(env, { ...add, id: "other", source: "https://github.com/example/other.git", follow: "beta" }, {}), { code: "invalid_request" });
    await assert.rejects(reviewPluginChange(env, { action: "remove", id: "carpool", follow: "hold" }, {}), { code: "invalid_request" });
  });
  await withCarpoolReleases(async (github) => {
    const env = environment();
    await commitPluginChange(env, fresh, { ...add, selectionSha: "0".repeat(40), trustConfirmed: true }, {});
    assert.equal(github.files.get("lancerlogin.modules.json"), selectionWith({ id: "carpool", source: carpoolSource, commit: pluginCommit }), "an addition without a follow choice is held");
  });
});

test("a module is switched between following and held by a commit to the selection, with nothing to deploy", async () => {
  await withCarpoolReleases(async (github) => {
    const env = environment();
    const held = { id: "carpool", source: carpoolSource, commit: "1".repeat(40) };
    github.files.set("lancerlogin.modules.json", selectionWith(held));
    const current = () => blob(github.files.get("lancerlogin.modules.json")!);
    const running: InstalledPlugins = { carpool: { source: carpoolSource, commit: "1".repeat(40), selected: true } };
    const change = { action: "upgrade", id: "carpool", source: carpoolSource, commit: "1".repeat(40) };
    // Held stays held: an update without a choice, at the same commit, is no change at all.
    await assert.rejects(commitPluginChange(env, fresh, { ...change, selectionSha: current() }, running), { code: "unchanged" });
    await assert.rejects(commitPluginChange(env, fresh, { ...change, follow: "hold", selectionSha: current() }, running), { code: "unchanged" });
    // Follow releases: the same source, but trust widens from one commit to every later release, so the Worker asks
    // for the acknowledgement and refuses without it. The entry's commit becomes where it starts.
    const review = await reviewPluginChange(env, { ...change, follow: "stable" }, running);
    assert.equal(review.trustRequired, true); assert.equal(review.following, true);
    await assert.rejects(commitPluginChange(env, fresh, { ...change, follow: "stable", selectionSha: current() }, running), (error: { code?: string; message: string }) => error.code === "trust_confirmation_required" && /without a review of each commit/.test(error.message));
    assert.equal(github.files.get("lancerlogin.modules.json"), selectionWith(held), "nothing was written without the acknowledgement");
    await commitPluginChange(env, fresh, { ...change, follow: "stable", selectionSha: current(), trustConfirmed: true }, running);
    assert.equal(github.files.get("lancerlogin.modules.json"), selectionWith(followed("1".repeat(40))));
    assert.match(JSON.parse(github.calls.filter((call) => call.method === "PUT").at(-1)!.body!).message, /^Follow releases of plugin carpool from 1{12}/);
    let state = await pluginManagementState(env, { installed: running });
    assert.deepEqual(state.pending, [], "choosing to follow changes nothing to deploy");
    assert.equal(state.installed[0]!.follows, true);
    await assert.rejects(commitPluginChange(env, fresh, { ...change, follow: "stable", selectionSha: current() }, running), { code: "unchanged" });
    // An entry that already follows is not asked again, whether the request names the choice or not.
    assert.equal((await reviewPluginChange(env, { ...change, commit: "2".repeat(40), follow: "stable" }, running)).trustRequired, false);
    // An update that names no choice keeps the entry following (a dashboard tab from before the choice existed).
    await commitPluginChange(env, fresh, { ...change, commit: "2".repeat(40), selectionSha: current() }, running);
    assert.equal(github.files.get("lancerlogin.modules.json"), selectionWith(followed("2".repeat(40))));
    // Hold at this version: the commit the build runs, with no follow field left behind.
    const ahead: InstalledPlugins = { carpool: { source: carpoolSource, commit: "2".repeat(40), selected: true, floor: "1".repeat(40) } };
    await commitPluginChange(env, fresh, { ...change, commit: "2".repeat(40), follow: "hold", selectionSha: current() }, ahead);
    assert.equal(github.files.get("lancerlogin.modules.json"), selectionWith({ ...held, commit: "2".repeat(40) }));
    assert.match(JSON.parse(github.calls.filter((call) => call.method === "PUT").at(-1)!.body!).message, /^Hold plugin carpool at 2{12}/);
    state = await pluginManagementState(env, { installed: ahead });
    assert.deepEqual(state.pending, []);
    assert.equal(state.installed[0]!.follows, false);
    // Following again after holding asks again.
    assert.equal((await reviewPluginChange(env, { ...change, commit: "2".repeat(40), follow: "stable" }, ahead)).trustRequired, true);
    // Hold at this version while the selection points the module at another source that is not deployed: the commit the
    // build runs belongs to the old repository, so holding it under the new source is refused.
    const fork = "https://github.com/example/fork.git";
    github.files.set("lancerlogin.modules.json", selectionWith({ ...followed("1".repeat(40)), source: fork }));
    await assert.rejects(commitPluginChange(env, fresh, { action: "upgrade", id: "carpool", source: fork, commit: "2".repeat(40), follow: "hold", selectionSha: current() }, ahead), { code: "source_change_pending" });
    assert.equal(github.files.get("lancerlogin.modules.json"), selectionWith({ ...followed("1".repeat(40)), source: fork }));
    github.files.set("lancerlogin.modules.json", selectionWith({ ...held, commit: "2".repeat(40) }));
    const audit = env.DB.sqlite.prepare("SELECT metadata_json FROM audit_log WHERE action = 'module_selection.changed' ORDER BY rowid").all().map((row) => JSON.parse(String(row.metadata_json)).follows);
    assert.deepEqual(audit, [true, true, false]);
  });
});

test("releases that cannot be read cannot be followed: the review says why and commit refuses", async () => {
  await withCarpoolReleases(async (github) => {
    const env = environment();
    // Another host is never contacted.
    const elsewhere = "https://git.example.org/example/carpool.git";
    const before = github.calls.length;
    assert.deepEqual(await followAvailability(elsewhere, env), { available: false, reason: "Releases can be followed only for modules on github.com. This module is held at the exact commit instead." });
    assert.equal(github.calls.length, before);
    const other = await reviewPluginChange(env, { action: "add", id: "carpool", source: elsewhere, commit: pluginCommit, follow: "stable" }, {}, { userId: "admin" });
    assert.equal(other.follow!.available, false);
    await assert.rejects(commitReviewedChange(env, fresh, { action: "add", id: "carpool", source: elsewhere, commit: pluginCommit, follow: "stable", selectionSha: other.selectionSha, reviewToken: other.reviewToken, trustConfirmed: true }, {}), { code: "follow_unavailable" });
    // A private repository, or GitHub not answering: the releases cannot be read.
    for (const status of [404, 503]) {
      clearPluginReleaseCache(); github.releases = status;
      const review = await reviewPluginChange(env, { ...add, follow: "stable" }, {}, { userId: "admin" });
      assert.equal(review.follow!.available, false);
      assert.match(review.follow!.reason!, /could not be read/);
      await assert.rejects(commitReviewedChange(env, fresh, { ...add, follow: "stable", selectionSha: review.selectionSha, reviewToken: review.reviewToken, trustConfirmed: true }, {}), { code: "follow_unavailable" });
      // The exact commit can still be held.
      assert.equal((await reviewPluginChange(env, { ...add, follow: "hold" }, {})).following, false);
    }
    assert.equal(github.files.has("lancerlogin.modules.json"), false, "nothing was written");
    // An entry that already follows this source is not refused because GitHub is unavailable now.
    github.files.set("lancerlogin.modules.json", selectionWith(followed("1".repeat(40))));
    const running: InstalledPlugins = { carpool: { source: carpoolSource, commit: "1".repeat(40), selected: true } };
    await commitPluginChange(env, fresh, { action: "upgrade", id: "carpool", source: carpoolSource, commit: "2".repeat(40), follow: "stable", selectionSha: blob(github.files.get("lancerlogin.modules.json")!) }, running);
    assert.equal(github.files.get("lancerlogin.modules.json"), selectionWith(followed("2".repeat(40))));
  });
});

test("a followed plugin's newer release is installed by a module update without the module token, and the request names it", async () => {
  await withCarpoolReleases(async () => {
    const env = environment(); delete (env as Partial<Env>).MODULE_SELECTION_TOKEN;
    const running: InstalledPlugins = { carpool: { source: carpoolSource, commit: "1".repeat(40), selected: true, floor: "1".repeat(40) } };
    const prepared = await prepareWebUpdate(env, "admin", { mode: "modules", releasePins: (targetVersion) => resolveReleasePins(env, targetVersion, running, null) });
    assert.equal(prepared.request!.mode, "modules");
    assert.deepEqual(prepared.request!.moduleReleases, [{ id: "carpool", tag: "v1.1.0" }]);
    assert.deepEqual(JSON.parse((await latestUpdate(env))!.official_pins_json!), [{ id: "carpool", source: carpoolSource, commit: "2".repeat(40), tag: "v1.1.0" }]);
  });
  // A held plugin with a newer release changes nothing: the module token is still needed for a module update.
  await withCarpoolReleases(async () => {
    const env = environment(); delete (env as Partial<Env>).MODULE_SELECTION_TOKEN;
    const running: InstalledPlugins = { carpool: { source: carpoolSource, commit: "1".repeat(40), selected: true } };
    await assert.rejects(prepareWebUpdate(env, "admin", { mode: "modules", releasePins: (targetVersion) => resolveReleasePins(env, targetVersion, running, null) }), { code: "selection_credential_required" });
  });
});

test("a lookup that breaks part-way for one plugin keeps that plugin where it is", async () => {
  await withCarpoolReleases(async () => {
    const env = environment(); const faked = globalThis.fetch;
    // GitHub answers 200 for package.json and then the body fails to arrive.
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/repos/example/lancerlogin-carpool/contents/package.json") return new Response(new ReadableStream({ start(controller) { controller.error(new Error("connection reset")); } }));
      return faked(input, init);
    };
    try {
      const running: InstalledPlugins = { carpool: { source: carpoolSource, commit: "2".repeat(40), selected: true, floor: "1".repeat(40) } };
      assert.deepEqual(await resolveReleasePins(env, "2.0.0-beta.11", running, document(followed("1".repeat(40)))), { pins: [{ id: "carpool", source: carpoolSource, commit: "2".repeat(40), tag: "" }], changed: false, deferred: [] });
    } finally { globalThis.fetch = faked; }
  });
});

test("/health reports each official plugin's commit beside the module IDs it already lists, and nothing else about it", async () => {
  const { externalModuleSources } = await import("../apps/api/src/generated/external-module-data.ts");
  const { healthPluginCommits } = await import("../apps/api/src/plugin-commits.ts");
  const response = await worker.fetch(new Request("https://api.example.test/health"), environment());
  const text = await response.text(); const health = JSON.parse(text) as { modules: string[]; pluginCommits: Record<string, { commit: string; sourceHash: string; floor?: string }>; pluginCommitsRecorded: boolean };
  // The commit, the SHA-256 of the source it was composed from (so a change of source can be told), and the floor it
  // was composed above when it follows its releases.
  assert.deepEqual({ pluginCommits: health.pluginCommits, pluginCommitsRecorded: health.pluginCommitsRecorded }, await healthPluginCommits(externalModuleSources as InstalledPlugins, environment() as unknown as Record<string, unknown>));
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const official = "https://github.com/isriah/lancerlogin-outreach.git"; const fork = "https://github.com/example/outreach-fork.git"; const third = "https://github.com/example/private-plugin.git";
  const sources = {
    "hour-tracking": { source: official, commit: "a".repeat(40), official: true, floor: "b".repeat(40) },
    carpool: { source: fork, commit: "c".repeat(40), official: true, selected: true },
    "private-plugin": { source: third, commit: "d".repeat(40), selected: true, floor: "e".repeat(40) },
    "old-build-plugin": { source: third, commit: "f".repeat(40) },
  };
  const all = { "hour-tracking": { commit: "a".repeat(40), sourceHash: hash(official), floor: "b".repeat(40) }, carpool: { commit: "c".repeat(40), sourceHash: hash(fork) }, "private-plugin": { commit: "d".repeat(40), sourceHash: hash(third), floor: "e".repeat(40) }, "old-build-plugin": { commit: "f".repeat(40), sourceHash: hash(third) } };
  // N53 (f): when the Worker's PLUGIN_COMMITS_* variables record exactly this build, the update reads every plugin from
  // them, and /health lists only the official plugin: a third-party or followed plugin, or an official module taken
  // from a fork, is never listed, so an unsalted hash of a guessed private repository address cannot confirm it.
  const recordedVars = { PLUGIN_COMMITS_1: JSON.stringify(Object.fromEntries(Object.entries(all).slice(0, 2).map(([id, plugin]) => [id, { ...plugin, verified: true }]))), PLUGIN_COMMITS_2: JSON.stringify(Object.fromEntries(Object.entries(all).slice(2))), PLUGIN_COMMITS_3: "{}" };
  assert.deepEqual(await healthPluginCommits(sources, recordedVars), { pluginCommits: { "hour-tracking": all["hour-tracking"] }, pluginCommitsRecorded: true });
  // N53 review 1 and 4: a Worker of this release deployed without the variables (provision-template.yml), or whose
  // variables disagree with what it was built with (left from another build, a plugin missing or extra, another
  // commit, source or floor, or unreadable): /health lists every plugin, as before, so no reader loses one.
  const disagreeing: Record<string, unknown>[] = [
    {},
    { PLUGIN_COMMITS_2: recordedVars.PLUGIN_COMMITS_2 },
    { ...recordedVars, PLUGIN_COMMITS_2: JSON.stringify({ "private-plugin": all["private-plugin"] }) },
    { ...recordedVars, PLUGIN_COMMITS_3: JSON.stringify({ stale: all.carpool }) },
    { ...recordedVars, PLUGIN_COMMITS_2: JSON.stringify({ ...JSON.parse(recordedVars.PLUGIN_COMMITS_2), "private-plugin": { ...all["private-plugin"], commit: "9".repeat(40) } }) },
    { ...recordedVars, PLUGIN_COMMITS_2: JSON.stringify({ ...JSON.parse(recordedVars.PLUGIN_COMMITS_2), "private-plugin": { ...all["private-plugin"], floor: "9".repeat(40) } }) },
    { ...recordedVars, PLUGIN_COMMITS_2: JSON.stringify({ ...JSON.parse(recordedVars.PLUGIN_COMMITS_2), "private-plugin": { ...all["private-plugin"], sourceHash: hash(fork) } }) },
    { ...recordedVars, PLUGIN_COMMITS_2: "{" },
  ];
  for (const env of disagreeing) assert.deepEqual(await healthPluginCommits(sources, env), { pluginCommits: all, pluginCommitsRecorded: false }, JSON.stringify(env));
  for (const [id, plugin] of Object.entries(health.pluginCommits)) { assert.ok(health.modules.includes(id)); assert.match(plugin.commit, /^[0-9a-f]{40}$/); assert.match(plugin.sourceHash, /^[0-9a-f]{64}$/); assert.deepEqual(Object.keys(plugin).filter((key) => !["commit", "sourceHash", "floor"].includes(key)), []); }
  // No source, floor or credential: only what an update needs to keep a plugin from going backwards.
  assert.deepEqual(Object.keys(health).sort(), ["deployment", "mode", "modules", "ok", "pluginCommits", "pluginCommitsRecorded", "releaseVersion", "service"]);
  assert.doesNotMatch(text, /https?:\/\/|\.git\b|token/i);
});
