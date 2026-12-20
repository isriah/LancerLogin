// quick-check: covers apps/api/migrations/**
// Which workflow the Worker starts a dashboard update through: the launcher (lancerlogin.yml) when it is active in the
// private repository, otherwise the earlier upgrade-web.yml exactly as before. Synthetic GitHub only.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { type Env } from "../apps/api/src/index.ts";
import { WEB_UPDATE_LAUNCHER, WEB_UPDATE_WORKFLOW, dispatchRequest, fixedWorkflowPath, installationSlug, latestUpdate, prepareWebUpdate, recordUpdateBackup, resetControllerCache, startWebUpdate, updateChannelControllerName, webUpdateStatus } from "../apps/api/src/web-updates.ts";

class D1 {
  sqlite = new DatabaseSync(":memory:");
  constructor() {
    const path = "apps/api/migrations";
    for (const file of readdirSync(path).sort()) this.sqlite.exec(readFileSync(join(path, file), "utf8"));
    this.sqlite.exec("INSERT INTO installations (id,created_at,auth_mode) VALUES ('primary','2026-01-01','local'); INSERT INTO users (id,installation_id,local_username,role,created_at) VALUES ('admin','primary','admin','admin','2026-01-01'); INSERT INTO organization_settings (installation_id,time_zone) VALUES ('primary','UTC');");
  }
  prepare(sql: string) {
    let params: unknown[] = []; const database = this;
    return { sql, bind(...values: unknown[]) { params = values; return this; },
      async first<T>() { return (database.sqlite.prepare(sql).get(...params as []) ?? null) as T | null; },
      async all<T>() { return { results: database.sqlite.prepare(sql).all(...params as []) as T[] }; },
      async run() {
        const before = Number(database.sqlite.prepare("SELECT total_changes() AS n").get()?.n);
        database.sqlite.prepare(sql).run(...params as []);
        return { success: true, meta: { changes: Number(database.sqlite.prepare("SELECT total_changes() AS n").get()?.n) - before } };
      } };
  }
}
const repo = "/repos/example/private-install";
const sha = "b".repeat(40);
function environment(values: Record<string, unknown> = {}): Env {
  return { APP_MODE: "configured", ALLOWED_ORIGIN: "https://example-dashboard.pages.dev", INSTALLATION_SLUG: "example", SESSION_KEY: "A".repeat(43), RELEASE_VERSION: "2.1.0-beta.1",
    UPDATE_REPOSITORY: "example/private-install", WEB_UPDATE_TOKEN: "synthetic-token", WEB_UPDATE_TOKEN_EXPIRES_AT: new Date(Date.now() + 30 * 86_400_000).toISOString(), DB: new D1(), ...values } as unknown as Env;
}
function release(tag: string) { const version = tag.slice(1); return { tag_name: tag, draft: false, prerelease: tag.includes("-beta."), immutable: true, body: "Synthetic release notes",
  assets: ["install-lancerlogin.sh", "install-lancerlogin.sh.sha256", ...["arm64", "armv7"].flatMap((arch) => [`lancerlogin-kiosk-${version}-linux-${arch}.tar.gz`, `lancerlogin-kiosk-${version}-linux-${arch}.tar.gz.sha256`])].map((name) => ({ name })) }; }
/** error: GitHub answers 502; unreadable: 200 with a body that is not a workflow. Neither says the workflow is absent. */
type Workflow = "active" | "disabled" | "missing" | "error" | "unreadable";
type Call = { path: string; method: string; body?: { ref?: string; inputs?: Record<string, string> } };
/** A private repository with either, both or neither update workflow, and the official release feed. */
async function withRepository<T>(options: { launcher: Workflow; legacy: Workflow; legacyName?: string; latest?: string; runs?: unknown; run?: unknown }, body: (calls: Call[]) => Promise<T>): Promise<T> {
  const previous = globalThis.fetch; const calls: Call[] = [];
  const workflow = (state: Workflow, file: string, name: string) => state === "missing" ? new Response(null, { status: 404 }) : state === "error" ? new Response("bad gateway", { status: 502 }) : state === "unreadable" ? new Response("<html>", { status: 200 }) : Response.json({ state: state === "active" ? "active" : "disabled_manually", path: `.github/workflows/${file}`, name });
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url).replace("https://api.github.com", "");
    calls.push({ path, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer synthetic-token");
    if (path === `${repo}/actions/workflows/lancerlogin.yml`) return workflow(options.launcher, "lancerlogin.yml", "LancerLogin");
    if (path === `${repo}/actions/workflows/upgrade-web.yml`) return workflow(options.legacy, "upgrade-web.yml", options.legacyName ?? updateChannelControllerName);
    if (path.endsWith("/dispatches")) return Response.json({ workflow_run_id: 123 });
    if (path.startsWith(`${repo}/actions/runs?`)) return Response.json(options.runs ?? { workflow_runs: [] });
    if (path.startsWith(`${repo}/actions/runs/`)) return Response.json(options.run ?? {});
    if (path === "/repos/isriah/LancerLogin/releases/latest") return Response.json(release(options.latest ?? "v2.1.0"));
    if (path.startsWith("/repos/isriah/LancerLogin/commits/")) return Response.json({ sha });
    if (path === repo) return Response.json({ private: true });
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  try { resetControllerCache(); return await body(calls); } finally { globalThis.fetch = previous; resetControllerCache(); }
}
async function preparedWithBackup(env: Env) { await prepareWebUpdate(env, "admin"); const row = (await latestUpdate(env))!; await recordUpdateBackup(env, row.id); return row; }
const dispatches = (calls: Call[]) => calls.filter((call) => call.method === "POST");

test("with the launcher active, a start dispatches lancerlogin.yml with the tag and this installation's slug, never a commit", async () => {
  const env = environment();
  await withRepository({ launcher: "active", legacy: "active" }, async (calls) => {
    const row = await preparedWithBackup(env);
    assert.equal(row.release_tag, "v2.1.0"); assert.equal(row.release_sha, sha);
    calls.length = 0;
    const started = await startWebUpdate(env, { requestId: row.id, backupSaved: true }, "admin");
    assert.equal(started.request?.state, "queued");
    // The launcher is asked about before the one-way claim, then dispatched once.
    assert.deepEqual(calls.map((call) => `${call.method} ${call.path}`), [`GET ${repo}/actions/workflows/lancerlogin.yml`, `POST ${repo}/actions/workflows/lancerlogin.yml/dispatches`]);
    assert.deepEqual(dispatches(calls)[0]!.body, { ref: "main", inputs: { operation: "update", release: "v2.1.0", installation_slug: "example", request_id: row.id } });
    assert.equal(JSON.stringify(dispatches(calls)[0]!.body).includes(sha), false, "the launcher resolves the commit itself");
    // A replay never dispatches again and makes no further request.
    calls.length = 0;
    await startWebUpdate(env, { requestId: row.id, backupSaved: true }, "admin");
    assert.deepEqual(calls, []);
  });
});

test("without an active launcher, a start dispatches upgrade-web.yml exactly as before", async () => {
  for (const launcher of ["missing", "disabled"] as const) {
    const env = environment();
    await withRepository({ launcher, legacy: "active" }, async (calls) => {
      const row = await preparedWithBackup(env);
      calls.length = 0;
      await startWebUpdate(env, { requestId: row.id, backupSaved: true }, "admin");
      assert.deepEqual(dispatches(calls).map((call) => call.path), [`${repo}/actions/workflows/upgrade-web.yml/dispatches`], launcher);
      assert.deepEqual(dispatches(calls)[0]!.body, { ref: "main", inputs: { request_id: row.id, release_tag: "v2.1.0", release_sha: sha } }, launcher);
    });
  }
});

test("the slug sent to the launcher is the Worker's own, and a Worker that cannot name it uses the earlier workflow", async () => {
  assert.equal(installationSlug(environment()), "example");
  // A Worker deployed before the variable existed: the default dashboard address names the slug.
  assert.equal(installationSlug(environment({ INSTALLATION_SLUG: undefined, ALLOWED_ORIGIN: "https://robotics-club-dashboard.pages.dev" })), "robotics-club");
  // The variable wins over the address, so a custom dashboard domain works once this release is deployed.
  assert.equal(installationSlug(environment({ INSTALLATION_SLUG: "robotics-club", ALLOWED_ORIGIN: "https://attendance.example.org" })), "robotics-club");
  for (const values of [{ INSTALLATION_SLUG: undefined, ALLOWED_ORIGIN: "https://attendance.example.org" }, { INSTALLATION_SLUG: "Example Club" }, { INSTALLATION_SLUG: "../other" }, { INSTALLATION_SLUG: undefined, ALLOWED_ORIGIN: "https://example-dashboard.pages.dev/" }, { INSTALLATION_SLUG: undefined, ALLOWED_ORIGIN: "https://example-dashboard.pages.dev.evil.example" }]) assert.equal(installationSlug(environment(values)), undefined, JSON.stringify(values));
  const unnamed = environment({ INSTALLATION_SLUG: undefined, ALLOWED_ORIGIN: "https://attendance.example.org" });
  await withRepository({ launcher: "active", legacy: "active" }, async (calls) => {
    const request = await dispatchRequest(unnamed, "example/private-install", { id: "11111111-1111-1111-1111-111111111111", release_tag: "v2.1.0", release_sha: sha });
    assert.equal(request.target, "legacy"); assert.equal(request.workflow, WEB_UPDATE_WORKFLOW);
    assert.deepEqual(calls, [], "no launcher question when there is no slug to send");
    const named = await dispatchRequest(environment({ INSTALLATION_SLUG: "robotics-club", ALLOWED_ORIGIN: "https://attendance.example.org" }), "example/private-install", { id: "11111111-1111-1111-1111-111111111111", release_tag: "v2.1.0", release_sha: sha });
    assert.deepEqual([named.target, named.workflow, named.inputs.installation_slug], ["launcher", WEB_UPDATE_LAUNCHER, "robotics-club"]);
  });
});

test("preparation accepts either workflow and needs the earlier one to be current only when it is the one used", async () => {
  // Only the launcher: the earlier workflow is gone, as it will be once repositories drop it.
  await withRepository({ launcher: "active", legacy: "missing" }, async () => {
    const view = await prepareWebUpdate(environment(), "admin");
    assert.equal(view.request?.targetTag, "v2.1.0");
  });
  // Neither: refused as before, with the codes the earlier workflow alone has always given.
  for (const launcher of ["missing", "disabled"] as const) {
    await withRepository({ launcher, legacy: "missing" }, async () => { await assert.rejects(prepareWebUpdate(environment(), "admin"), { code: "credential_required" }); });
    await withRepository({ launcher, legacy: "disabled" }, async () => { await assert.rejects(prepareWebUpdate(environment(), "admin"), { code: "workflow_required" }); });
  }
  // The earlier workflow alone behaves exactly as before, and the launcher is not even asked about for a stable release.
  await withRepository({ launcher: "missing", legacy: "active" }, async (calls) => {
    await prepareWebUpdate(environment(), "admin");
    assert.deepEqual(calls.map((call) => call.path), [repo, `${repo}/actions/workflows/upgrade-web.yml`, "/repos/isriah/LancerLogin/releases/latest", "/repos/isriah/LancerLogin/commits/v2.1.0"]);
  });
  // A beta needs a controller that knows update tracks: an old upgrade-web.yml is refused unless the launcher is there.
  const beta = async (launcher: Workflow) => {
    const env = environment();
    (env.DB as unknown as D1).sqlite.exec("UPDATE installation_update_settings SET update_channel = 'beta' WHERE installation_id = 'primary'");
    return withRepository({ launcher, legacy: "active", legacyName: "Upgrade LancerLogin web" }, async () => {
      const previous = globalThis.fetch;
      globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => String(url).includes("/repos/isriah/LancerLogin/releases?") ? Response.json([release("v2.1.0-beta.2")]) : previous(url, init)) as typeof fetch;
      try { return await prepareWebUpdate(env, "admin"); } finally { globalThis.fetch = previous; }
    });
  };
  await assert.rejects(beta("missing"), { code: "controller_upgrade_required" });
  assert.equal((await beta("active")).request?.targetTag, "v2.1.0-beta.2");
});

test("a failed launcher read leaves the request prepared instead of spending its one dispatch", async () => {
  const env = environment();
  const row = await withRepository({ launcher: "active", legacy: "active" }, async () => preparedWithBackup(env));
  const previous = globalThis.fetch; let posts = 0;
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => { if (init?.method === "POST") posts++; throw new TypeError("network down"); }) as typeof fetch;
  try { await assert.rejects(startWebUpdate(env, { requestId: row.id, backupSaved: true }, "admin"), { code: "provider_unavailable" }); } finally { globalThis.fetch = previous; }
  assert.equal(posts, 0);
  assert.equal((await latestUpdate(env))!.state, "prepared");
  // The same request can still be started once GitHub answers.
  await withRepository({ launcher: "active", legacy: "active" }, async (calls) => {
    await startWebUpdate(env, { requestId: row.id, backupSaved: true }, "admin");
    assert.equal(dispatches(calls).length, 1); assert.equal((await latestUpdate(env))!.state, "queued");
  });
});

test("status finds and verifies the run of either workflow by its request title and fixed path", async () => {
  for (const path of [".github/workflows/lancerlogin.yml", ".github/workflows/upgrade-web.yml", ".github/workflows/lancerlogin.yml@main"]) assert.equal(fixedWorkflowPath(path), true, path);
  for (const path of [".github/workflows/lancerlogin.yml@hostile", ".github/workflows/other.yml", ".github/workflows/lancerlogin.yaml", "lancerlogin.yml", undefined]) assert.equal(fixedWorkflowPath(path), false, String(path));
  for (const file of ["lancerlogin.yml", "upgrade-web.yml"]) {
    const env = environment();
    const row = await withRepository({ launcher: "active", legacy: "active" }, async () => preparedWithBackup(env));
    // An ambiguous dispatch (no run ID came back): the run is found among the repository's dispatched runs.
    (env.DB as unknown as D1).sqlite.prepare("UPDATE web_update_requests SET state = 'dispatching', stage = 'dispatching', started_at = ?, error_code = 'dispatch_ambiguous' WHERE id = ?").run(new Date().toISOString(), row.id);
    const title = `LancerLogin web update ${row.id}`;
    const runs = { workflow_runs: [{ id: 1, display_title: title, path: ".github/workflows/other.yml" }, { id: 2, display_title: "LancerLogin upgrade example", path: `.github/workflows/${file}` }, { id: 456, display_title: title, path: `.github/workflows/${file}` }] };
    await withRepository({ launcher: "active", legacy: "active", runs, run: { path: `.github/workflows/${file}`, display_title: title, event: "workflow_dispatch", status: "waiting" } }, async (calls) => {
      const status = await webUpdateStatus(env);
      assert.equal(status.request?.state, "awaiting_approval", file);
      assert.equal(status.request?.runUrl, "https://github.com/example/private-install/actions/runs/456", file);
      assert.equal(calls.some((call) => call.path.startsWith(`${repo}/actions/runs?event=workflow_dispatch&per_page=100&page=1&created=`)), true);
      assert.equal(dispatches(calls).length, 0, "status never dispatches");
    });
    assert.equal((await latestUpdate(env))!.run_id, "456");
  }
  // A run of another workflow that borrows the title is not this request's run.
  const env = environment();
  const row = await withRepository({ launcher: "active", legacy: "active" }, async () => preparedWithBackup(env));
  (env.DB as unknown as D1).sqlite.prepare("UPDATE web_update_requests SET state = 'queued', stage = 'dispatching', started_at = ?, run_id = '789' WHERE id = ?").run(new Date().toISOString(), row.id);
  await withRepository({ launcher: "active", legacy: "active", run: { path: ".github/workflows/provision-template.yml", display_title: `LancerLogin web update ${row.id}`, event: "workflow_dispatch", status: "in_progress" } }, async () => {
    await assert.rejects(webUpdateStatus(env), { code: "run_mismatch" });
  });
});

test("Setup reports the launcher as a current controller", async () => {
  await withRepository({ launcher: "active", legacy: "active", legacyName: "Upgrade LancerLogin web" }, async () => { assert.equal((await webUpdateStatus(environment())).setup.controller, "current"); });
  await withRepository({ launcher: "missing", legacy: "active", legacyName: "Upgrade LancerLogin web" }, async () => { assert.equal((await webUpdateStatus(environment())).setup.controller, "upgrade_required"); });
  await withRepository({ launcher: "missing", legacy: "missing" }, async () => { assert.equal((await webUpdateStatus(environment())).setup.controller, "missing"); });
});

test("only a 404 means there is no launcher: a failed read stops before the claim and leaves the request prepared", async () => {
  // A launcher-only repository, as every repository will be once the earlier workflows are removed.
  for (const launcher of ["error", "unreadable"] as const) {
    const env = environment();
    const row = await withRepository({ launcher: "active", legacy: "missing" }, async () => preparedWithBackup(env));
    await withRepository({ launcher, legacy: "missing" }, async (calls) => {
      await assert.rejects(startWebUpdate(env, { requestId: row.id, backupSaved: true }, "admin"), { code: "provider_unavailable", status: 503 }, launcher);
      assert.deepEqual(dispatches(calls), [], `${launcher}: the earlier workflow is never dispatched in the launcher's place`);
      const after = (await latestUpdate(env))!;
      assert.deepEqual([after.state, after.error_code ?? null, after.started_at ?? null], ["prepared", null, null], launcher);
    });
    // The same request starts through the launcher once GitHub answers.
    await withRepository({ launcher: "active", legacy: "missing" }, async (calls) => {
      await startWebUpdate(env, { requestId: row.id, backupSaved: true }, "admin");
      assert.deepEqual(dispatches(calls).map((call) => call.path), [`${repo}/actions/workflows/lancerlogin.yml/dispatches`]);
    });
  }
  // A real 404 is the one answer that selects the earlier workflow.
  const env = environment();
  const row = await withRepository({ launcher: "missing", legacy: "active" }, async () => preparedWithBackup(env));
  await withRepository({ launcher: "missing", legacy: "active" }, async (calls) => {
    await startWebUpdate(env, { requestId: row.id, backupSaved: true }, "admin");
    assert.deepEqual(dispatches(calls).map((call) => call.path), [`${repo}/actions/workflows/upgrade-web.yml/dispatches`]);
  });
  // Preparation names GitHub as the problem too, instead of a missing workflow or a credential without access.
  for (const [launcher, legacy] of [["error", "missing"], ["unreadable", "missing"], ["error", "disabled"], ["active", "error"], ["missing", "error"]] as const) {
    const fresh = environment();
    await withRepository({ launcher, legacy }, async () => { await assert.rejects(prepareWebUpdate(fresh, "admin"), { code: "provider_unavailable" }, `${launcher}/${legacy}`); });
    assert.equal(await latestUpdate(fresh), null, "nothing is prepared");
  }
  // Setup status does not fail on it: the controller is simply not known yet.
  await withRepository({ launcher: "error", legacy: "active" }, async () => { assert.equal((await webUpdateStatus(environment())).setup.controller, "unknown"); });
});

test("setup names the workflow the installation runs on, and its links and diagnostics follow it", async () => {
  const launcherUrl = "https://github.com/example/private-install/actions/workflows/lancerlogin.yml";
  const earlierUrl = "https://github.com/example/private-install/actions/workflows/upgrade-web.yml";
  const refreshRuns = `${repo}/actions/workflows/refresh-web-update-credential.yml/runs?per_page=1&exclude_pull_requests=true`;
  // On the launcher: the workflow link points at it, and the refresh workflow, which a launcher-only repository does
  // not have, is neither asked about nor reported.
  await withRepository({ launcher: "active", legacy: "missing" }, async (calls) => {
    const env = environment({ githubCredential: { source: "stored", verifiedAt: null, removed: false, unreadable: false, selection: "stored", savedWithoutContents: false } });
    const status = await webUpdateStatus(env);
    assert.equal(status.setup.workflow, "launcher"); assert.equal(status.setup.controller, "current");
    assert.equal("refreshRun" in status.setup, false);
    assert.equal(calls.some((call) => call.path === refreshRuns), false);
    // The link is read after the check, from what GitHub answered.
    assert.equal((await webUpdateStatus(env)).workflowUrl, launcherUrl);
  });
  // On the launcher with the earlier environment secrets still in use: asked, but "never run" is not worth a row.
  await withRepository({ launcher: "active", legacy: "active" }, async (calls) => {
    const status = await webUpdateStatus(environment());
    assert.equal(status.setup.workflow, "launcher"); assert.equal(status.setup.credential.source, "legacy");
    assert.equal(calls.some((call) => call.path === refreshRuns), true);
    assert.equal("refreshRun" in status.setup, false);
  });
  // Still on the earlier workflow: everything it needs to diagnose itself stays, and the link points at upgrade-web.yml.
  await withRepository({ launcher: "missing", legacy: "active" }, async () => {
    const env = environment();
    const status = await webUpdateStatus(env);
    assert.equal(status.setup.workflow, "legacy"); assert.equal(status.setup.controller, "current");
    assert.deepEqual(status.setup.refreshRun, { state: "none", runUrl: null, finishedAt: null, code: null, reason: null, failedStep: null });
    assert.equal((await webUpdateStatus(env)).workflowUrl, earlierUrl);
  });
  await withRepository({ launcher: "missing", legacy: "active", legacyName: "Upgrade LancerLogin web" }, async () => {
    const setup = (await webUpdateStatus(environment())).setup;
    assert.deepEqual([setup.workflow, setup.controller], ["legacy", "upgrade_required"]); assert.ok(setup.refreshRun);
  });
  // Neither workflow is active: a disabled launcher is not "the launcher", and nothing is dispatched to it.
  for (const [launcher, legacy] of [["disabled", "missing"], ["missing", "missing"], ["disabled", "disabled"]] as const) {
    await withRepository({ launcher, legacy }, async () => {
      const setup = (await webUpdateStatus(environment())).setup;
      assert.deepEqual([setup.workflow, setup.controller], ["none", "missing"], `${launcher}/${legacy}`);
    });
  }
  // Before GitHub has answered, the workflow that deployed this Worker: the launcher records its own page.
  await withRepository({ launcher: "error", legacy: "active" }, async () => {
    const deployedByLauncher = environment({ UPDATE_WORKFLOW_URL: launcherUrl });
    const status = await webUpdateStatus(deployedByLauncher);
    assert.deepEqual([status.setup.workflow, status.setup.controller, status.workflowUrl], ["launcher", "unknown", launcherUrl]);
    // A Worker the earlier workflow deployed says nothing lasting: the transition pull request deletes upgrade-web.yml
    // without a new deployment. Until GitHub answers, the link is the repository's Actions page, never the deleted file.
    const actionsUrl = "https://github.com/example/private-install/actions";
    const deployedEarlier = await webUpdateStatus(environment({ UPDATE_WORKFLOW_URL: earlierUrl }));
    assert.deepEqual([deployedEarlier.setup.workflow, deployedEarlier.workflowUrl], ["unknown", actionsUrl]);
    // Only the two fixed names are ever linked, whatever the variable holds.
    for (const value of ["https://github.com/example/private-install/actions/workflows/other.yml", "https://hostile.example.test/actions/workflows/x.yml", undefined]) assert.equal((await webUpdateStatus(environment({ UPDATE_WORKFLOW_URL: value }))).workflowUrl, actionsUrl);
  });
  // Without a token nothing is asked, and a new installation (deployed by the launcher) is still told it is on the launcher.
  await withRepository({ launcher: "active", legacy: "missing" }, async (calls) => {
    const status = await webUpdateStatus(environment({ WEB_UPDATE_TOKEN: undefined, WEB_UPDATE_TOKEN_EXPIRES_AT: undefined, UPDATE_WORKFLOW_URL: launcherUrl }));
    assert.deepEqual([status.setup.workflow, status.workflowUrl, status.setup.credential.source], ["launcher", launcherUrl, "none"]);
    assert.equal("refreshRun" in status.setup, false); assert.deepEqual(calls, []);
  });
});

test("after the transition pull request merges, a Worker the earlier workflow deployed never links the deleted workflow", async () => {
  const earlierUrl = "https://github.com/example/private-install/actions/workflows/upgrade-web.yml";
  const launcherUrl = "https://github.com/example/private-install/actions/workflows/lancerlogin.yml";
  const actionsUrl = "https://github.com/example/private-install/actions";
  const env = environment({ UPDATE_WORKFLOW_URL: earlierUrl });
  // Before the merge GitHub says upgrade-web.yml is the active one: that file is known to exist and is linked.
  await withRepository({ launcher: "missing", legacy: "active" }, async () => { await webUpdateStatus(env); assert.equal((await webUpdateStatus(env)).workflowUrl, earlierUrl); });
  // Merged: a fresh isolate (the cache is reset between these) links the Actions page until GitHub has answered, then the launcher.
  await withRepository({ launcher: "active", legacy: "missing" }, async () => {
    assert.equal((await webUpdateStatus({ ...env, WEB_UPDATE_TOKEN: undefined } as unknown as Env)).workflowUrl, actionsUrl);
    const first = await webUpdateStatus(env);
    assert.equal(first.setup.workflow, "launcher");
    assert.equal((await webUpdateStatus(env)).workflowUrl, launcherUrl);
  });
  // Neither workflow active (the launcher disabled by hand after the merge): still never the deleted file.
  await withRepository({ launcher: "disabled", legacy: "missing" }, async () => {
    const status = await webUpdateStatus(env); assert.equal(status.setup.workflow, "none");
    assert.equal((await webUpdateStatus(env)).workflowUrl, actionsUrl);
  });
});
