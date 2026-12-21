// quick-check: covers apps/api/migrations/**
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir, mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { validateUpgradeEnvironment, validateOfficialSource, validateMigrationPolicy, executeWebUpgrade, createLiveUpgradeIO, retainedDashboardOrigin, controllerCredentialMinimumValidityMs, pluginCompositionEnvironment, composeUpdateModules, verifyPinnedSelection, gitBlobSha, absentSelectionSha, verifyControllerCredential, retainedWorkerSecrets, upgradeHelp, jsonGetWithRetry, providerReadRetry, retryAfterMs, unclaimedOutcome, unclaimedMessage } from "../scripts/run-web-upgrade.mjs";
import { verifyDispatchCredential, verifyCredentialTarget, verifySelectionCredential, parseTokenExpiration, credentialSecrets, credentialHelp } from "../scripts/refresh-web-update-credential.mjs";
import { errorAnnotation, safeErrorCode } from "../scripts/workflow-annotations.mjs";
import { vaultHelp } from "../scripts/ensure-fingerprint-vault-key.mjs";
import { syntheticUpgradeIO, rehearseSyntheticWebUpgrade } from "../scripts/rehearse-web-upgrade.mjs";
import { buildPagesProxy } from "../scripts/prepare-pages-proxy.mjs";
import { recoverWebUpdate, updateWorkflowRunPath } from "../scripts/recover-web-update.mjs";
import { findGnuDateBash, findShell, requireTool, toolSkip } from "./fixtures/host-tools.mjs";

const env = { REPOSITORY_PRIVATE: "true", UPDATE_REPOSITORY: "example/private-install", REQUEST_ID: "11111111-1111-1111-1111-111111111111", RELEASE_TAG: "v1.0.0", RELEASE_SHA: "b".repeat(40), EXECUTOR_RUN_ID: "123", INSTALLATION_SLUG: "example", DATABASE_ID: "22222222-2222-2222-2222-222222222222", API_URL: "https://example-api.account.workers.dev", CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_API_TOKEN: "cfat_synthetic", WEB_UPDATE_TOKEN_EXPIRES_AT: new Date(Date.now() + 86_400_000).toISOString() };
test("live adapter keeps Worker configuration out of the actual Pages CLI invocation", async () => {
  const source = await mkdtemp(join(tmpdir(), "lancerlogin-upgrade-cli-"));
  try {
    const executable = join(source, "node_modules/wrangler/bin");
    await mkdir(executable, { recursive: true });
    // Exercise the live adapter's real child process, recording only synthetic argv.
    // It also records the Worker variables its --config file holds at that moment, when it has one.
    await writeFile(join(executable, "wrangler.js"), "const fs = require('node:fs'); const args = process.argv.slice(2); fs.appendFileSync('calls.jsonl', JSON.stringify(args) + '\\n'); const at = args.indexOf('--config'); if (at >= 0) fs.appendFileSync('vars.jsonl', JSON.stringify(JSON.parse(fs.readFileSync(args[at + 1], 'utf8')).vars ?? {}) + '\\n');");
    // N53 review 4: the composed plugins this checkout was built with, as composition writes them.
    const composed = { carpool: { source: "https://github.com/example/private-plugin.git", commit: "c".repeat(40), selected: true, floor: "d".repeat(40) } };
    await mkdir(join(source, "apps/api/src/generated"), { recursive: true });
    await writeFile(join(source, "apps/api/src/generated/external-module-data.ts"), `export const externalModuleMigrations = [];\n\nexport const externalModuleSources: Readonly<Record<string, { readonly source: string }>> = ${JSON.stringify(composed, null, 2)};\n`);
    const isolatedEnv = { CI: "true", PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      TEMP: source, TMP: source, HOME: source, USERPROFILE: source, XDG_CONFIG_HOME: source,
      WRANGLER_HOME: source, WRANGLER_SEND_METRICS: "false", WRANGLER_WRITE_LOGS: "false",
      // The banner starts an npm registry update check and waits only 100 ms for it. The commands below then fail fast,
      // so wrangler exited with that request in flight, which crashes Node 24.14 on Windows (0xC0000409, libuv
      // UV_HANDLE_CLOSING assertion; not seen on the pinned 24.21.0). Hiding the banner skips the check, so the CLI
      // makes no network request at all.
      WRANGLER_HIDE_BANNER: "true",
      CLOUDFLARE_API_BASE_URL: "http://127.0.0.1:1" };
    const context = validateUpgradeEnvironment(env);
    const io = await createLiveUpgradeIO(context, isolatedEnv, source);
    const originalFetch = globalThis.fetch, originalWarn = console.warn, patches = [], warnings = [];
    const callCount = async () => (await readFile(join(source, "calls.jsonl"), "utf8")).trim().split("\n").length;
    try {
      console.warn = (message) => warnings.push(message);
      globalThis.fetch = async (url, init) => { patches.push({ url, method: init.method, body: JSON.parse(init.body), callsBefore: await callCount() }); return Response.json({ success: true }); };
      await io.deployApi(); await io.deployPages();
      assert.equal(patches.length, 1);
      assert.match(patches[0].url, /\/pages\/projects\/example-dashboard$/);
      assert.equal(patches[0].method, "PATCH");
      assert.deepEqual(patches[0].body.deployment_configs.production.services.API, { service: "example-api", environment: "production" });
      // Only the Worker deploy has run, so the Pages deployment that follows picks the binding up.
      assert.equal(patches[0].callsBefore, 1);
      assert.equal(await callCount(), 2);
      // A refused binding must not fail an update whose migrations and Worker are already live.
      globalThis.fetch = async () => new Response("no access", { status: 403 });
      await io.deployPages();
      assert.equal(await callCount(), 3);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /pages_api_binding_failed_403/);
      // Preparing the same release again is refused as already current, so the warning must not suggest it.
      assert.doesNotMatch(warnings[0], /run the update again/);
      assert.match(warnings[0], /Cloudflare Pages: Edit\..*added by the next release update, or by Apply changes for a pending module change\./);
    } finally { globalThis.fetch = originalFetch; console.warn = originalWarn; }
    const [workerArgs, pagesArgs] = (await readFile(join(source, "calls.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
    // The Worker was deployed with every composed plugin's commit recorded, verified, in its variables.
    const { pluginCommitVariables } = await import("../scripts/official-module-releases.mjs");
    const deployedVars = JSON.parse((await readFile(join(source, "vars.jsonl"), "utf8")).trim().split("\n")[0]);
    assert.deepEqual(Object.fromEntries(Object.entries(deployedVars).filter(([name]) => name.startsWith("PLUGIN_COMMITS_"))), pluginCommitVariables(composed, { verified: true }));
    assert.match(deployedVars.PLUGIN_COMMITS_1, /"verified":true/);
    assert.deepEqual(workerArgs, ["deploy", "--message", `Web update ${context.requestId}`, "--config", join(source, ".provision/wrangler.json")]);
    assert.deepEqual(pagesArgs, ["pages", "deploy", "apps/dashboard/dist", "--project-name=example-dashboard", "--branch=main", `--commit-hash=${context.sha}`, "--commit-dirty=false"]);
    // The locked real CLI must pass argument validation and stop at missing credentials.
    // Its HOME is empty, no credentials are inherited, and its API origin is loopback only.
    const cli = resolve("node_modules/wrangler/bin/wrangler.js");
    const invoke = args => {
      const result = spawnSync(process.execPath, [cli, ...args], { cwd: source, env: isolatedEnv, encoding: "utf8", timeout: 30_000 });
      assert.ifError(result.error); assert.equal(result.status, 1, result.stdout + result.stderr);
      return result.stdout + result.stderr;
    };
    assert.match(invoke([...pagesArgs, "--config", join(source, ".provision/wrangler.json")]), /Pages does not support custom paths for the Wrangler configuration file/);
    const accepted = invoke(pagesArgs);
    assert.doesNotMatch(accepted, /does not support custom paths|Unknown argument/);
    assert.match(accepted, /CLOUDFLARE_API_TOKEN/);
  } finally { await rm(source, { recursive: true, force: true }); }
});

test("live upgrade prepares a missing vault key over stdin after migrations and refuses lost-key replacement", async () => {
  const source = await mkdtemp(join(tmpdir(), "lancerlogin-vault-upgrade-"));
  const originalFetch = globalThis.fetch;
  try {
    const executable = join(source, "node_modules/wrangler/bin");
    await mkdir(executable, { recursive: true });
    await writeFile(join(executable, "wrangler.js"), [
      "const fs = require('node:fs'); const args = process.argv.slice(2);",
      "if (args[0] === 'secret' && args[1] === 'list') {",
      "fs.appendFileSync('calls.jsonl', JSON.stringify({args})+'\\n');",
      "process.stdout.write(JSON.stringify(fs.existsSync('key-present')?[{name:'FINGERPRINT_VAULT_KEY'}]:[]));",
      "} else if (args[0] === 'secret' && args[1] === 'put') {",
      "let input=''; process.stdin.on('data', chunk => input+=chunk); process.stdin.on('end', () => {",
      "const canonical=/^[A-Za-z0-9_-]{43}\\n$/.test(input);",
      "fs.appendFileSync('calls.jsonl', JSON.stringify({args,canonical})+'\\n');",
      "fs.writeFileSync('key-present','metadata only'); process.stdout.write(input); });",
      "} else fs.appendFileSync('calls.jsonl', JSON.stringify({args})+'\\n');",
    ].join("\n"));
    const context = validateUpgradeEnvironment(env);
    const isolatedEnv = { ...env, CI: "true", PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      TEMP: source, TMP: source, HOME: source, USERPROFILE: source, XDG_CONFIG_HOME: source };
    let enabled = 0; let queries = 0;
    globalThis.fetch = async (url, init) => {
      assert.equal(url, `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/d1/database/${env.DATABASE_ID}/query`);
      assert.equal(init.method, "POST");
      assert.match(JSON.parse(init.body).sql, /kiosk_fingerprint_vault_settings/);
      queries++;
      return Response.json({ success: true, result: [{ success: true, results: [{ enabled, stored: enabled }] }] });
    };
    const io = await createLiveUpgradeIO(context, isolatedEnv, source);
    await io.migrate();
    const calls = (await readFile(join(source, "calls.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
    assert.deepEqual(calls[0].args.slice(0, 5), ["d1", "migrations", "apply", "example-data", "--remote"]);
    assert.deepEqual(calls[2].args.slice(0, 3), ["secret", "put", "FINGERPRINT_VAULT_KEY"]);
    assert.equal(calls[2].canonical, true); assert.equal(queries, 1);
    await io.migrate(); assert.equal(queries, 1, "retained key needs no template-state query");
    await rm(join(source, "key-present"));
    enabled = 1;
    await assert.rejects(io.migrate(), /vault_original_key_recovery_required/);
    const allCalls = (await readFile(join(source, "calls.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
    assert.equal(allCalls.filter((call) => call.args[1] === "put").length, 1);
  } finally { globalThis.fetch = originalFetch; await rm(source, { recursive: true, force: true }); }
});

test("fixed upgrade parameters reject public, malformed and resource substitutions", () => {
  assert.equal(validateUpgradeEnvironment(env).tag, "v1.0.0");
  for (const substitution of [{ REPOSITORY_PRIVATE: "false" }, { UPDATE_REPOSITORY: "isriah/LancerLogin" }, { RELEASE_TAG: "v1.0.0-rc1" }, { RELEASE_SHA: "main" }, { INSTALLATION_SLUG: "example;command" }, { CLOUDFLARE_API_TOKEN: "unscoped" }]) assert.throws(() => validateUpgradeEnvironment({ ...env, ...substitution }));
  assert.throws(() => validateUpgradeEnvironment({ ...env, INSTALLATION_SLUG: "" }), { message: "installation_slug_required" });
  // The hand-entered expiry variable is gone: an expired or missing one changes nothing.
  const withoutExpiry = { ...env }; delete withoutExpiry.WEB_UPDATE_TOKEN_EXPIRES_AT;
  assert.equal(validateUpgradeEnvironment(withoutExpiry).tag, "v1.0.0");
  assert.equal(validateUpgradeEnvironment({ ...env, WEB_UPDATE_TOKEN_EXPIRES_AT: "2020-01-01" }).tag, "v1.0.0");
  // The database ID and Worker URL variables are no longer required: the run finds both from the slug. A value that
  // is still set is kept as declared, to be compared with what is found, and never used when it is malformed.
  const withoutVariables = { ...env }; delete withoutVariables.API_URL; delete withoutVariables.DATABASE_ID;
  for (const credentials of [true, false]) {
    const context = validateUpgradeEnvironment(withoutVariables, { credentials });
    assert.equal(context.databaseId, undefined); assert.equal(context.apiUrl, undefined);
    assert.deepEqual(context.declared, { slug: undefined, databaseId: undefined, apiUrl: undefined });
  }
  const malformed = validateUpgradeEnvironment({ ...env, API_URL: "not a url", DATABASE_ID: "unknown" });
  assert.equal(malformed.apiUrl, undefined); assert.equal(malformed.databaseId, undefined);
  assert.deepEqual(malformed.declared, { slug: undefined, databaseId: "unknown", apiUrl: "not a url" });
  assert.equal(validateUpgradeEnvironment({ ...env, API_URL: "https://another-api.account.workers.dev" }).apiUrl, undefined);
  assert.equal(validateUpgradeEnvironment(env).apiUrl, "https://example-api.account.workers.dev");
});

test("web updates redeploy the Worker with Smart Placement or the validated placement hint", async () => {
  const source = await mkdtemp(join(tmpdir(), "lancerlogin-upgrade-placement-"));
  const prior = process.env.LANCERLOGIN_WORKER_PLACEMENT_REGION;
  // The live adapter writes the Worker configuration it deploys as soon as it is created; nothing else runs here.
  const deployed = async () => {
    await createLiveUpgradeIO(validateUpgradeEnvironment({ ...env, LANCERLOGIN_WORKER_PLACEMENT_REGION: process.env.LANCERLOGIN_WORKER_PLACEMENT_REGION }), {}, source);
    return JSON.parse(await readFile(join(source, ".provision/wrangler.json"), "utf8")).placement;
  };
  try {
    delete process.env.LANCERLOGIN_WORKER_PLACEMENT_REGION;
    assert.deepEqual(await deployed(), { mode: "smart" });
    process.env.LANCERLOGIN_WORKER_PLACEMENT_REGION = "aws:us-east-1";
    assert.deepEqual(await deployed(), { region: "aws:us-east-1" });
  } finally {
    if (prior === undefined) delete process.env.LANCERLOGIN_WORKER_PLACEMENT_REGION;
    else process.env.LANCERLOGIN_WORKER_PLACEMENT_REGION = prior;
    await rm(source, { recursive: true, force: true });
  }
  // A bad hint is refused with a coded annotation before checkout, claim or any Cloudflare call, including in --validate.
  for (const credentials of [true, false]) {
    assert.equal(validateUpgradeEnvironment({ ...env, LANCERLOGIN_WORKER_PLACEMENT_REGION: "gcp:us-east4" }, { credentials }).tag, "v1.0.0");
    assert.equal(validateUpgradeEnvironment({ ...env, LANCERLOGIN_WORKER_PLACEMENT_REGION: "" }, { credentials }).tag, "v1.0.0");
    for (const region of ["us-east-1", "aws:US-EAST-1", "oracle:us-east-1", "smart"]) assert.throws(() => validateUpgradeEnvironment({ ...env, LANCERLOGIN_WORKER_PLACEMENT_REGION: region }, { credentials }), { message: "worker_placement_region_invalid" }, region);
  }
  assert.match(upgradeHelp.worker_placement_region_invalid, /LANCERLOGIN_WORKER_PLACEMENT_REGION[\s\S]*aws:us-east-1/);
  // Installation and web updates read the same optional production variable, so a hint survives every redeploy.
  for (const name of ["provision-template", "upgrade-web"]) assert.match(await readFile(`.github/workflows/${name}.yml`, "utf8"), /^ {6}LANCERLOGIN_WORKER_PLACEMENT_REGION: \$\{\{ vars\.LANCERLOGIN_WORKER_PLACEMENT_REGION \}\}\s/m, name);
});

// Authored text uses " - " instead of an em dash (U+2014).
const emDash = new RegExp(String.fromCharCode(0x2014));
const emDashOrNewline = new RegExp(`${emDash.source}|\\n`);
const githubResponse = (expiry, init = {}) => Response.json({ private: true }, { ...init, headers: expiry ? { "GitHub-Authentication-Token-Expiration": expiry } : {} });
test("the update controller derives the dispatch token's remaining validity from GitHub's expiry header", async () => {
  const format = (ms) => new Date(Date.now() + ms).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
  const credential = { ...env, LANCERLOGIN_WEB_UPDATE_TOKEN: "synthetic-dispatch" };
  const calls = [];
  const result = await verifyControllerCredential(credential, async (url, init) => { calls.push({ url, init }); return githubResponse(format(86_400_000)); });
  assert.equal(result.configured, true); assert.ok(Date.parse(result.expiresAt) > Date.now());
  assert.deepEqual(calls.map((call) => call.url), ["https://api.github.com/repos/example/private-install"]);
  assert.equal(calls[0].init.headers.authorization, "Bearer synthetic-dispatch"); assert.equal(calls[0].init.redirect, "error");
  // A token without an expiry passes; one that expires within the minimum validity, or that GitHub rejects, does not.
  assert.deepEqual(await verifyControllerCredential(credential, async () => githubResponse()), { configured: true, expiresAt: undefined });
  await assert.rejects(verifyControllerCredential(credential, async () => githubResponse(format(controllerCredentialMinimumValidityMs - 60_000))), { message: "dispatch_credential_expiry_required" });
  await assert.rejects(verifyControllerCredential(credential, async () => new Response(null, { status: 401 })), { message: "dispatch_credential_rejected" });
  await assert.rejects(verifyControllerCredential(credential, async () => new Response(null, { status: 404 })), { message: "dispatch_credential_access_denied" });
  // Without the secret (an older workflow, or updates set up elsewhere) nothing is requested or refused.
  assert.deepEqual(await verifyControllerCredential(env, async () => { throw new Error("no request without a token"); }), { configured: false });
});

test("GitHub token expiry headers become ISO-8601 UTC, and a token without one has no expiry", () => {
  assert.equal(parseTokenExpiration("2026-11-05 00:00:00 UTC"), "2026-11-05T00:00:00.000Z");
  assert.equal(parseTokenExpiration("2024-08-01 01:30:00 +0700"), "2024-07-31T18:30:00.000Z");
  assert.equal(parseTokenExpiration("2024-08-01 01:30:00 -05:00"), "2024-08-01T06:30:00.000Z");
  assert.equal(parseTokenExpiration("2026-11-05T00:00:00Z"), "2026-11-05T00:00:00.000Z");
  for (const absent of [null, undefined, "", "  "]) assert.equal(parseTokenExpiration(absent), undefined);
  for (const invalid of ["tomorrow", "2026-13-45 00:00:00 UTC", "2026-11-05"]) assert.throws(() => parseTokenExpiration(invalid), { message: "token_expiration_unreadable" });
});

test("only expiring tokens store an expiry, and a stale expiry is removed for a token without one", () => {
  const tokens = { LANCERLOGIN_WEB_UPDATE_TOKEN: "synthetic-dispatch", LANCERLOGIN_MODULE_SELECTION_TOKEN: "synthetic-selection" };
  assert.deepEqual(credentialSecrets(tokens, { expiresAt: "2026-11-05T00:00:00.000Z" }, false), { secrets: { WEB_UPDATE_TOKEN: "synthetic-dispatch", WEB_UPDATE_TOKEN_EXPIRES_AT: "2026-11-05T00:00:00.000Z" }, staleExpiries: [] });
  assert.deepEqual(credentialSecrets(tokens, {}, false), { secrets: { WEB_UPDATE_TOKEN: "synthetic-dispatch" }, staleExpiries: ["WEB_UPDATE_TOKEN_EXPIRES_AT"] });
  assert.deepEqual(credentialSecrets(tokens, {}, { expiresAt: "2026-12-01T00:00:00.000Z" }), { secrets: { WEB_UPDATE_TOKEN: "synthetic-dispatch", MODULE_SELECTION_TOKEN: "synthetic-selection", MODULE_SELECTION_TOKEN_EXPIRES_AT: "2026-12-01T00:00:00.000Z" }, staleExpiries: ["WEB_UPDATE_TOKEN_EXPIRES_AT"] });
  assert.deepEqual(credentialSecrets(tokens, { expiresAt: "2026-11-05T00:00:00.000Z" }, {}).staleExpiries, ["MODULE_SELECTION_TOKEN_EXPIRES_AT"]);
});

test("updates retain the optional update credentials only when the Worker has them", () => {
  const required = ["SESSION_KEY", "INTEGRATION_KEY", "BOOTSTRAP_CODE_HASH"];
  assert.deepEqual(retainedWorkerSecrets(new Set(required)), required);
  assert.deepEqual(retainedWorkerSecrets(new Set([...required, "WEB_UPDATE_TOKEN", "OTHER"])), [...required, "WEB_UPDATE_TOKEN"]);
  assert.deepEqual(retainedWorkerSecrets(new Set([...required, "WEB_UPDATE_TOKEN", "WEB_UPDATE_TOKEN_EXPIRES_AT", "MODULE_SELECTION_TOKEN"])), [...required, "WEB_UPDATE_TOKEN", "WEB_UPDATE_TOKEN_EXPIRES_AT", "MODULE_SELECTION_TOKEN"]);
  assert.throws(() => retainedWorkerSecrets(new Set(["SESSION_KEY", "INTEGRATION_KEY", "WEB_UPDATE_TOKEN"])), { message: "retained_secrets_required" });
});

test("script failures print one GitHub error annotation with a fixed code and its fix", () => {
  assert.equal(errorAnnotation("dispatch_credential_rejected", "Expired: renew it, then rerun.\n100%"), "::error title=dispatch_credential_rejected::Expired: renew it, then rerun.%0A100%25");
  assert.equal(errorAnnotation("a:b,c", "x"), "::error title=a%3Ab%2Cc::x");
  assert.equal(safeErrorCode(new Error("dispatch_credential_rejected"), "fallback"), "dispatch_credential_rejected");
  // Messages that are not this repository's codes (provider text, parse errors) are never printed.
  assert.equal(safeErrorCode(new Error("Unexpected token < in JSON at position 0"), "fallback"), "fallback");
  assert.equal(safeErrorCode(new TypeError("Invalid URL"), "fallback"), "fallback");
  assert.equal(safeErrorCode("not an error", "fallback"), "fallback");
  assert.equal(credentialHelp({}).dispatch_credential_rejected, "The GitHub token for dashboard updates has expired or been revoked: create a new fine-grained token, replace LANCERLOGIN_WEB_UPDATE_TOKEN, then run Refresh web update credential.");
  assert.match(credentialHelp({ LANCERLOGIN_UPDATE_REPOSITORY: "example/private-install" }).dispatch_credential_required, /https:\/\/github\.com\/example\/private-install\/actions\/workflows\/refresh-web-update-credential\.yml/);
  for (const removed of ["fixed_resources_required", "api_url_required", "fixed_api_origin_required"]) assert.equal(upgradeHelp[removed], undefined, removed);
  for (const code of ["installation_slug_required", "installation_worker_missing", "installation_repository_mismatch", "worker_database_mismatch", "database_identity_mismatch"]) assert.match(upgradeHelp[code], /\S/, code);
  assert.match(upgradeHelp.scoped_account_credential_required, /Manage account > Account API tokens/);
  for (const help of [credentialHelp({}), upgradeHelp, vaultHelp]) for (const [code, text] of Object.entries(help)) {
    assert.match(code, /^[a-z][a-z0-9_]+$/); assert.doesNotMatch(text, emDashOrNewline, code);
  }
});

test("upgrade controller retains only the registered Pages or custom dashboard origin", () => {
  const pages = { subdomain: "example-dashboard.pages.dev", domains: ["login.example.org"] };
  for (const origin of ["https://example-dashboard.pages.dev", "https://login.example.org"]) assert.equal(retainedDashboardOrigin({ bindings: [{ name: "ALLOWED_ORIGIN", type: "plain_text", text: origin }] }, pages), origin);
  for (const origin of ["http://login.example.org", "https://evil.example.org", "https://login.example.org/path"]) assert.throws(() => retainedDashboardOrigin({ bindings: [{ name: "ALLOWED_ORIGIN", type: "plain_text", text: origin }] }, pages));
});
test("official stable source is pinned once and requires all release assets", async () => {
  const context = validateUpgradeEnvironment(env);
  const assets = ["install-lancerlogin.sh", "install-lancerlogin.sh.sha256", ...["arm64", "armv7"].flatMap((arch) => [`lancerlogin-kiosk-1.0.0-linux-${arch}.tar.gz`, `lancerlogin-kiosk-1.0.0-linux-${arch}.tar.gz.sha256`])].map((name) => ({ name }));
  const release = { tag_name: context.tag, draft: false, prerelease: false, assets };
  await validateOfficialSource(context, async (url) => url.includes("/commits/") ? { sha: context.sha } : release);
  await assert.rejects(validateOfficialSource(context, async (url) => url.includes("/commits/") ? { sha: "c".repeat(40) } : release), /release_commit_mismatch/);
  await assert.rejects(validateOfficialSource(context, async () => ({ ...release, prerelease: true })), /official_release_required/);
});
test("the official release check retries transient GitHub failures within a bounded budget", async () => {
  // Scripted responses per call; waits are recorded, never slept.
  const scripted = (...responses) => { const calls = []; const waits = [];
    return { calls, waits, get: (url) => jsonGetWithRetry(url, { request: async (target, init) => { calls.push({ target, init }); const next = responses[calls.length - 1]; if (next instanceof Error) throw next; return next(); }, wait: async (ms) => { waits.push(ms); } }) }; };
  const ok = () => Response.json({ sha: "b".repeat(40) });
  const status = (code, headers) => () => new Response("synthetic", { status: code, headers });
  let run = scripted(status(503), ok);
  assert.deepEqual(await run.get("https://api.github.com/repos/isriah/LancerLogin/commits/v1.0.0"), { sha: "b".repeat(40) });
  assert.equal(run.calls.length, 2); assert.deepEqual(run.waits, [providerReadRetry.delaysMs[0]]);
  assert.equal(run.calls[0].init.redirect, "error"); assert.equal(run.calls[0].init.method, undefined);
  run = scripted(new TypeError("fetch failed"), status(502), ok);
  assert.ok(await run.get("https://api.github.com/x")); assert.equal(run.calls.length, 3);
  // 429 honours Retry-After when it is longer than the backoff and fits the budget.
  run = scripted(status(429, { "retry-after": "7" }), ok);
  assert.ok(await run.get("https://api.github.com/x")); assert.deepEqual(run.waits, [7_000]);
  // A Retry-After beyond the budget gives up at once instead of stalling the run.
  run = scripted(status(429, { "retry-after": "120" }), ok);
  await assert.rejects(run.get("https://api.github.com/x"), { message: "provider_request_failed" }); assert.equal(run.calls.length, 1);
  for (const code of [404, 401, 403, 422]) {
    run = scripted(status(code), ok);
    await assert.rejects(run.get("https://api.github.com/x"), { message: "provider_request_failed" }); assert.equal(run.calls.length, 1, String(code));
  }
  run = scripted(status(503), status(503), status(500), status(503), ok);
  await assert.rejects(run.get("https://api.github.com/x"), { message: "provider_request_failed" });
  assert.equal(run.calls.length, providerReadRetry.delaysMs.length + 1);
  assert.ok(run.waits.reduce((sum, ms) => sum + ms, 0) <= providerReadRetry.budgetMs);
  assert.equal(retryAfterMs("Thu, 01 Jan 2099 00:00:10 GMT", Date.parse("Thu, 01 Jan 2099 00:00:00 GMT")), 10_000);
  assert.equal(retryAfterMs("soon"), undefined);
  // Only the read-only official source checks use it (LancerLogin's release, and the official plugin releases a request
  // recorded); Cloudflare, D1 and claim calls are never retried.
  const source = await readFile("scripts/run-web-upgrade.mjs", "utf8");
  assert.equal(source.match(/validateOfficialSource\(context, officialSourceGet\)/g)?.length, 3);
  assert.equal(source.match(/officialSourceGet/g)?.length, 6); assert.match(source, /officialListForRequest\(\{ pinsJson, source, directory, get = officialSourceGet,/); assert.match(source, /followedListForRequest\(\{ pinsJson, selectionPath, source, directory, get = officialSourceGet,/);
  // Those reads carry the workflow's own token when the job has one, to api.github.com alone, and a failure carries its status.
  const sent = [];
  const remember = async (url, init) => { sent.push([url, init.headers.authorization]); return Response.json({}); };
  await jsonGetWithRetry("https://api.github.com/repos/isriah/LancerLogin/releases", { request: remember, token: "ghs_synthetic0123456789abcdef" });
  await jsonGetWithRetry("https://example-api.account.workers.dev/health", { request: remember, token: "ghs_synthetic0123456789abcdef" });
  assert.deepEqual(sent, [["https://api.github.com/repos/isriah/LancerLogin/releases", "Bearer ghs_synthetic0123456789abcdef"], ["https://example-api.account.workers.dev/health", undefined]]);
  await assert.rejects(jsonGetWithRetry("https://api.github.com/x", { request: async () => new Response(null, { status: 404 }) }), { message: "provider_request_failed", status: 404 }); assert.equal(source.match(/jsonGetWithRetry\(/g)?.length, 2);
});
test("a refused claim says whether the request ended or another attempt already did the work", async () => {
  const { io, installation } = syntheticUpgradeIO();
  const context = { runId: "123", tag: "v1.0.0" };
  // The re-run of a run whose request the Worker already failed: nothing deployed, red with its own code.
  const ended = await executeWebUpgrade(context, { ...io, claim: async () => false, claimStatus: async () => ({ state: "failed", executor_run_id: null }) });
  assert.deepEqual(ended, { notClaimable: true, state: "failed" }); assert.equal(installation.mutations, 0);
  assert.match(unclaimedMessage(ended), /already ended \(state: failed\)[\s\S]*never retries an update[\s\S]*Apply changes/);
  assert.equal(unclaimedOutcome({ state: "expired", executor_run_id: null }, "123").notClaimable, true);
  assert.equal(unclaimedOutcome({ state: "succeeded", executor_run_id: "999" }, "123").notClaimable, true);
  assert.equal(unclaimedOutcome({ state: "recovery_required", executor_run_id: "123" }, "123").notClaimable, true);
  assert.equal(unclaimedOutcome({ state: "failed", executor_run_id: 123 }, "123").notClaimable, true);
  assert.equal(unclaimedOutcome({ state: "queued", executor_run_id: null }, "123").notClaimable, true);
  assert.equal(unclaimedOutcome(undefined, "123").state, "missing");
  assert.match(upgradeHelp.request_not_claimable, /never retries an update/);
  // A genuine duplicate stays green: this run claimed it earlier (D1 may return the ID as a number), or another run is working.
  assert.deepEqual(unclaimedOutcome({ state: "succeeded", executor_run_id: 123 }, "123"), { duplicate: true, claimedBy: "this_run", state: "succeeded" });
  assert.deepEqual(unclaimedOutcome({ state: "running", executor_run_id: "456" }, "123"), { duplicate: true, claimedBy: "another_run", state: "running" });
  assert.match(unclaimedMessage(unclaimedOutcome({ state: "succeeded", executor_run_id: "123" }, "123")), /already claimed the update request on an earlier attempt/);
  // An unreadable request after a refused claim is reported as not claimable, never as a claim or a stage failure.
  assert.deepEqual(await executeWebUpgrade(context, { ...io, claim: async () => false, claimStatus: async () => { throw new Error("database_request_failed"); } }), { notClaimable: true, state: "unknown" });
  // An IO without the status read keeps the old duplicate result.
  assert.equal((await executeWebUpgrade(context, io)).succeeded, true);
  assert.deepEqual(await executeWebUpgrade(context, io), { duplicate: true }); assert.equal(installation.mutations, 3);
  const source = await readFile("scripts/run-web-upgrade.mjs", "utf8");
  assert.match(source, /if \(result\.notClaimable\) \{ console\.error\(unclaimedMessage\(result\)\); throw new Error\("request_not_claimable"\); \}/);
});
test("migration review hashes are portable across LF/CRLF and unknown schemas fail closed", async () => {
  const directory = "apps/api/migrations"; const names = (await readdir(directory)).sort();
  const files = await Promise.all(names.map(async (name) => ({ name, content: await readFile(`${directory}/${name}`, "utf8") })));
  const policy = JSON.parse(await readFile("scripts/web-upgrade-policy.json", "utf8"));
  await validateMigrationPolicy(policy, files, names.slice(0, 28), "0.23.2", "v0.24.0");
  await validateMigrationPolicy(policy, files.map((file) => ({ ...file, content: file.content.replaceAll("\r\n", "\n").replaceAll("\n", "\r\n") })), names, "0.24.0", "v1.0.0");
  await assert.rejects(validateMigrationPolicy(policy, files, [...names, "9999_unknown.sql"], "0.24.0", "v1.0.0"), /migration_path_review_required/);
  await assert.rejects(validateMigrationPolicy(policy, [{ ...files[0], content: "changed" }, ...files.slice(1)], names, "0.24.0", "v1.0.0"), /migration_hash_review_required/);
  await assert.rejects(validateMigrationPolicy(policy, files, names, "0.1.0", "v1.0.0"), /migration_compatibility_review_required/);
  assert.equal(policy.reviewedMigrations.at(-1).sha256, createHash("sha256").update(files.at(-1).content.replaceAll("\r\n", "\n")).digest("hex"));
});
test("synthetic rehearsal covers bridge/V1, partial failures, checkpoints and duplicate execution", async () => {
  const evidence = await rehearseSyntheticWebUpgrade(); assert.equal(evidence.providerAcceptance, false); assert.equal(evidence.cases.length, 13);
  // The last two run the same installation through the launcher's preflight, build and deploy phases.
  assert.deepEqual(evidence.cases.slice(-2).map((entry) => entry.launcher ?? entry.stage), ["preflight, build, deploy", "launcher build"]);
  for (const failure of evidence.cases.filter((entry) => entry.stage)) assert.equal(failure.automaticDatabaseRestore, false);
  const { io, installation } = syntheticUpgradeIO();
  await executeWebUpgrade({ runId: "123", tag: "v1.0.0" }, io);
  await executeWebUpgrade({ runId: "456", tag: "v1.0.0" }, io);
  assert.equal(installation.mutations, 3);
});
test("operator recovery requires completed workflow, schema review and matching healthy releases", async () => {
  const row = { id: "synthetic-request", state: "recovery_required", run_id: "123", previous_version: "0.24.0", release_tag: "v1.0.0" }; let finalized = 0;
  const io = { runCompleted: async () => true, verifiedHealthyVersion: async () => "1.0.0", finalize: async () => { finalized++; } };
  await assert.rejects(recoverWebUpdate(row, io), /explicit_recovery_review_required/);
  const approval = { confirmation: "RECOVER WEB UPDATE synthetic-request", schemaCompatibilityReviewed: true };
  await assert.rejects(recoverWebUpdate(row, { ...io, runCompleted: async () => false }, approval), /workflow_completion_required/);
  await assert.rejects(recoverWebUpdate(row, { ...io, verifiedHealthyVersion: async () => "0.23.2" }, approval), /recovery_release_mismatch/);
  assert.equal(finalized, 0); assert.equal((await recoverWebUpdate(row, io, approval)).state, "succeeded"); assert.equal(finalized, 1);
  // Recovery accepts the completed run of either update workflow, and of no other.
  for (const path of [".github/workflows/lancerlogin.yml", ".github/workflows/lancerlogin.yml@main", ".github/workflows/upgrade-web.yml", ".github/workflows/upgrade-web.yml@main"]) assert.equal(updateWorkflowRunPath(path), true, path);
  for (const path of [".github/workflows/provision-template.yml", ".github/workflows/lancerlogin.yml@other", "lancerlogin.yml", undefined]) assert.equal(updateWorkflowRunPath(path), false, String(path));
  let superseded;
  const result = await recoverWebUpdate(row, { ...io, verifiedHealthyVersion: async () => "1.2.0", finalize: async (...values) => { superseded = values; } }, approval);
  assert.deepEqual(superseded, ["failed", "superseded_by_later_release"]); assert.equal(result.superseded, true); assert.equal(result.maintenance, false);
});
test("credential refresh validates private workflow without exposing/provider-logging token", async () => {
  const calls = []; const credentialEnv = { ...env, LANCERLOGIN_UPDATE_REPOSITORY: "example/private-install", LANCERLOGIN_WEB_UPDATE_TOKEN: "synthetic" };
  await verifyDispatchCredential(credentialEnv, async (url, init) => { calls.push({ url, init }); return Response.json(url.includes("/workflows/") ? { state: "active", path: ".github/workflows/upgrade-web.yml" } : { private: true }); });
  // The repository, then the launcher, then (the launcher not being active here) the earlier update workflow.
  assert.deepEqual(calls.map((call) => call.url.replace("https://api.github.com/repos/example/private-install", "")), ["", "/actions/workflows/lancerlogin.yml", "/actions/workflows/upgrade-web.yml"]);
  // An active launcher is enough by itself, and a repository with neither workflow is refused.
  const launcherOnly = async (url) => /\/workflows\/lancerlogin\.yml$/.test(url) ? Response.json({ state: "active", path: ".github/workflows/lancerlogin.yml" }) : url.includes("/workflows/") ? new Response(null, { status: 404 }) : Response.json({ private: true });
  assert.deepEqual(await verifyDispatchCredential(credentialEnv, launcherOnly), { expiresAt: undefined });
  await assert.rejects(verifyDispatchCredential(credentialEnv, async (url) => url.includes("/workflows/lancerlogin.yml") ? new Response(null, { status: 404 }) : url.includes("/workflows/") ? Response.json({ state: "disabled_manually", path: ".github/workflows/upgrade-web.yml" }) : Response.json({ private: true })), { message: "reviewed_workflow_required" });
  await assert.rejects(verifyDispatchCredential(credentialEnv, async () => Response.json({ private: false })), /private_repository_required/);
  // The expiry comes from GitHub's header on the first response; no hand-entered variable is read.
  const workflow = (expiry) => async (url) => url.includes("/workflows/") ? Response.json({ state: "active", path: ".github/workflows/upgrade-web.yml" }) : githubResponse(expiry);
  assert.deepEqual(await verifyDispatchCredential({ ...credentialEnv, WEB_UPDATE_TOKEN_EXPIRES_AT: "2020-01-01" }, workflow("2099-11-05 00:00:00 UTC")), { expiresAt: "2099-11-05T00:00:00.000Z" });
  assert.deepEqual(await verifyDispatchCredential(credentialEnv, workflow()), { expiresAt: undefined });
  await assert.rejects(verifyDispatchCredential(credentialEnv, workflow("2020-01-01 00:00:00 UTC")), { message: "dispatch_credential_rejected" });
  await assert.rejects(verifyDispatchCredential(credentialEnv, async () => new Response(null, { status: 401 })), { message: "dispatch_credential_rejected" });
  await assert.rejects(verifyDispatchCredential(credentialEnv, async () => new Response(null, { status: 403 })), { message: "dispatch_credential_access_denied" });
  await assert.rejects(verifyDispatchCredential({ ...credentialEnv, LANCERLOGIN_WEB_UPDATE_TOKEN: "" }, workflow()), { message: "dispatch_credential_required" });
});
test("refresh refuses wrong account/missing Worker/wrong D1 before secret mutation", async () => {
  const requests = []; const result = (url) => url.endsWith("/tokens/verify") ? { status: "active" } : url.includes("/d1/") ? { uuid: env.DATABASE_ID, name: "example-data" } : { bindings: [{ name: "DB", type: "d1", id: env.DATABASE_ID }] };
  await verifyCredentialTarget(env, async (url, init) => { requests.push({ url, init }); return Response.json({ success: true, result: result(url) }); });
  assert.equal(requests.length, 3); assert.equal(requests.every((request) => !request.init.method), true);
  await assert.rejects(verifyCredentialTarget(env, async () => new Response(null, { status: 401 })), /credential_target_unavailable/);
  await assert.rejects(verifyCredentialTarget(env, async (url) => url.includes("/settings") ? new Response(null, { status: 404 }) : Response.json({ success: true, result: result(url) })), /credential_target_unavailable/);
  await assert.rejects(verifyCredentialTarget(env, async (url) => Response.json({ success: true, result: url.includes("/settings") ? { bindings: [{ name: "DB", type: "d1", id: "wrong" }] } : result(url) })), /worker_database_mismatch/);
});
test("Pages reports its own exact release and never infers identity from proxy health", async () => {
  const module = await import(`data:text/javascript,${encodeURIComponent(buildPagesProxy("https://api.test", "1.0.0"))}`);
  const response = await module.default.fetch(new Request("https://example.pages.dev/__lancerlogin-release"), {});
  assert.deepEqual(await response.json(), { releaseVersion: "1.0.0" }); assert.equal(response.headers.get("cache-control"), "no-store");
});
test("workflow boundaries and concurrency isolate official publication from private upgrades", async () => {
  for (const name of ["provision-template", "upgrade-web", "refresh-web-update-credential"]) assert.match(await readFile(`.github/workflows/${name}.yml`, "utf8"), /group: lancerlogin-production-installation/);
  for (const name of ["docs", "release"]) assert.match(await readFile(`.github/workflows/${name}.yml`, "utf8"), /github\.repository == 'isriah\/LancerLogin' && github\.event\.repository\.private == false/);
  const workflow = await readFile(".github/workflows/upgrade-web.yml", "utf8");
  assert.match(workflow, /environment: production/); assert.match(workflow, /repository: isriah\/LancerLogin/);
  assert.match(workflow, /node lancerlogin-source\/scripts\/run-web-upgrade\.mjs/);
  assert.doesNotMatch(workflow, /run: node deployment-control\/scripts\/run-web-upgrade\.mjs\s*$/m);
  assert.doesNotMatch(workflow, /inputs\.(?:installation_slug|repository|workflow|command)/);
});

test("renamed controller checks retained database name, UUID, account and Worker binding together", async () => {
  const renamed = { ...env, INSTALLATION_SLUG: "renamed", API_URL: "https://renamed-api.account.workers.dev", DATABASE_NAME: "original-data" };
  assert.equal(validateUpgradeEnvironment(renamed).databaseName, "original-data");
  assert.throws(() => validateUpgradeEnvironment({ ...renamed, DATABASE_NAME: "../unsafe" }), /fixed_database_name_invalid/);
  const result = (url, name = "original-data") => url.endsWith("/tokens/verify") ? { status: "active" } : url.includes("/d1/") ? { uuid: env.DATABASE_ID, name } : { bindings: [{ name: "DB", type: "d1", id: env.DATABASE_ID }] };
  await verifyCredentialTarget(renamed, async (url) => Response.json({ success: true, result: result(url) }));
  await assert.rejects(verifyCredentialTarget(renamed, async (url) => Response.json({ success: true, result: result(url, "renamed-data") })), /database_identity_mismatch/);
  await assert.rejects(verifyCredentialTarget(renamed, async (url) => Response.json({ success: true, result: url.includes("/settings") ? { bindings: [{ name: "DB", type: "d1", id: "wrong" }] } : result(url) })), /worker_database_mismatch/);
});

test("updates compose the release's official modules with or without the controller's plugin selection", async () => {
  const calls = [];
  const compose = async (options) => { calls.push(options); return { composed: true, modules: options.selectionPath ? ["hour-tracking", "carpool"] : ["hour-tracking"] }; };
  const environment = { PATH: "/bin", CLOUDFLARE_API_TOKEN: "cf", WEB_UPDATE_TOKEN: "update", LANCERLOGIN_PLUGIN_TOKEN: "plugin" };
  assert.deepEqual(await composeUpdateModules({ selectionPath: "deployment-control/lancerlogin.modules.json", environment, compose }), ["hour-tracking", "carpool"]);
  assert.deepEqual(await composeUpdateModules({ selectionPath: undefined, environment, compose }), ["hour-tracking"]);
  assert.deepEqual(calls.map(({ selectionPath, officialModules, env }) => ({ selectionPath, officialModules, env })), [
    { selectionPath: "deployment-control/lancerlogin.modules.json", officialModules: true, env: { PATH: "/bin", LANCERLOGIN_PLUGIN_TOKEN: "plugin" } },
    { selectionPath: null, officialModules: true, env: { PATH: "/bin", LANCERLOGIN_PLUGIN_TOKEN: "plugin" } },
  ]);
  // An incompatible plugin stops the update in preflight, before claim or maintenance.
  await assert.rejects(composeUpdateModules({ selectionPath: undefined, environment, compose: async () => { throw new Error("Module hour-tracking needs module contract 2"); } }), /needs module contract 2/);
  const source = await readFile("scripts/run-web-upgrade.mjs", "utf8");
  assert.match(source, /composedModules = await preflightModules\(/);
  assert.match(source, /compose: async \(\) => composeUpdateModules\(\{ selectionPath: existsSync\(selection\) \? selection : undefined, environment,\n\s+officialModulesPath: await officialListForRequest\(\{ pinsJson: request\.official_pins_json, source, directory: dirname\(configPath\), installed: installedPlugins \}\),\n\s+followedModulesPath: await followedListForRequest\(\{ pinsJson: request\.official_pins_json, selectionPath: selection, source, directory: dirname\(configPath\), installed: installedPlugins \}\) \}\),/);
  // The commits the installation runs come from the Worker's settings, or the /health read that already checks its release.
  assert.match(source, /installedPlugins = installedPluginCommits\(settings, health, \{ sameRelease, \.\.\.\(await import\("\.\/official-module-releases\.mjs"\)\) \}\);/);
  // The official list with the plugin releases the request recorded reaches composition; without one, the release's own list is used.
  calls.length = 0;
  await composeUpdateModules({ selectionPath: undefined, environment, compose, officialModulesPath: "official-modules.resolved.json" });
  await composeUpdateModules({ selectionPath: undefined, environment, compose });
  assert.deepEqual(calls.map((options) => options.officialModulesPath), ["official-modules.resolved.json", undefined]);
  // The same for the releases of the selection's followed entries.
  calls.length = 0;
  await composeUpdateModules({ selectionPath: undefined, environment, compose, followedModulesPath: "followed-modules.resolved.json" });
  await composeUpdateModules({ selectionPath: undefined, environment, compose });
  assert.deepEqual(calls.map((options) => options.followedModulesPath), ["followed-modules.resolved.json", undefined]);
});

test("an update composes a followed selection entry's recorded release only after verifying it against the selection", async (t) => {
  const { followedListForRequest, followedListFile } = await import("../scripts/run-web-upgrade.mjs");
  const directory = await mkdtemp(join(tmpdir(), "lancerlogin-followed-")); t.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, "source"); await mkdir(source); await writeFile(join(source, "package.json"), JSON.stringify({ version: "2.1.0" }));
  const repository = "https://github.com/example/lancerlogin-carpool.git";
  const start = "a".repeat(40); const newer = "b".repeat(40);
  const selectionPath = join(directory, "lancerlogin.modules.json");
  const select = (...modules) => writeFile(selectionPath, JSON.stringify({ format: 1, modules }));
  const pkg = (version) => ({ encoding: "base64", content: Buffer.from(JSON.stringify({ version, lancerlogin: { moduleId: "carpool", contract: 1, core: ">=2.0.0-beta.1 <3.0.0" } })).toString("base64") });
  const calls = [];
  const get = async (url) => {
    calls.push(url); const { pathname, searchParams } = new URL(url);
    if (pathname === "/repos/example/lancerlogin-carpool/releases/tags/v1.1.0") return { tag_name: "v1.1.0", draft: false, prerelease: false, immutable: true };
    if (pathname === "/repos/example/lancerlogin-carpool/commits/v1.1.0") return { sha: newer };
    if (pathname === "/repos/example/lancerlogin-carpool/contents/package.json") return pkg(searchParams.get("ref") === newer ? "1.1.0" : "1.0.0");
    throw new Error("provider_request_failed");
  };
  const pinsJson = JSON.stringify([{ id: "carpool", source: repository, commit: newer, tag: "v1.1.0" }]);
  const run = () => followedListForRequest({ pinsJson, selectionPath, source, directory, get, log: () => {} });
  // Followed: the verified release is written for composition.
  await select({ id: "carpool", source: repository, follow: "stable", commit: start });
  const path = await run();
  assert.equal(path, resolve(directory, followedListFile));
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), [{ id: "carpool", source: repository, commit: newer }]);
  // Held, another source, no selection file, or no recorded pins: nothing is written and nothing is read.
  calls.length = 0;
  await select({ id: "carpool", source: repository, commit: start });
  assert.equal(await run(), undefined);
  await select({ id: "carpool", source: "https://github.com/other/fork.git", follow: "stable", commit: start });
  assert.equal(await run(), undefined);
  await rm(selectionPath);
  assert.equal(await run(), undefined);
  await select({ id: "carpool", source: repository, follow: "stable", commit: start });
  assert.equal(await followedListForRequest({ pinsJson: null, selectionPath, source, directory, get }), undefined);
  assert.equal(calls.length, 0);
  // A recorded release that is not the module's published release stops the update, before claim.
  await assert.rejects(followedListForRequest({ pinsJson: JSON.stringify([{ id: "carpool", source: repository, commit: "c".repeat(40), tag: "v1.1.0" }]), selectionPath, source, directory, get, log: () => {} }), { message: "plugin_release_pin_invalid" });
  await assert.rejects(followedListForRequest({ pinsJson: "{", selectionPath, source, directory, get }), { message: "plugin_release_pins_invalid" });

  // With the commits the installation runs: a request that recorded nothing, because its lookup threw, still composes
  // the installed release (once it passes the release checks) rather than the commit the entry starts from. GitHub
  // being gone stops the update before claim: the installed release cannot be checked, and the floor is older.
  const { officialListForRequest } = await import("../scripts/run-web-upgrade.mjs");
  await mkdir(join(source, "scripts")); await writeFile(join(source, "scripts/official-modules.json"), JSON.stringify({ format: 1, status: "active", modules: [{ id: "carpool", source: repository, commit: start }] }));
  const gone = async () => { throw Object.assign(new Error("provider_request_failed"), { status: 404 }); };
  const installedNow = { carpool: { commit: newer, sourceHash: createHash("sha256").update(repository).digest("hex"), floor: start } };
  const kept = await followedListForRequest({ pinsJson: null, selectionPath, source, directory, get, log: () => {}, installed: installedNow });
  assert.deepEqual(JSON.parse(await readFile(kept, "utf8")), [{ id: "carpool", source: repository, commit: newer }]);
  const list = await officialListForRequest({ pinsJson: null, source, directory, get, log: () => {}, installed: installedNow });
  assert.equal(JSON.parse(await readFile(list, "utf8")).modules[0].commit, newer);
  for (const json of [null, pinsJson, JSON.stringify([{ id: "carpool", source: repository, commit: newer, tag: "" }])]) {
    await assert.rejects(followedListForRequest({ pinsJson: json, selectionPath, source, directory, get: gone, log: () => {}, installed: installedNow }), { message: "provider_request_failed" });
    await assert.rejects(officialListForRequest({ pinsJson: json, source, directory, get: gone, log: () => {}, installed: installedNow }), { message: "provider_request_failed" });
  }
  // Without them, a request that recorded nothing composes the release's own list, as before.
  assert.equal(await officialListForRequest({ pinsJson: null, source, directory, get: gone }), undefined);
});

// N53 (d) and (f): where the controller reads the commits the installation runs.
test("the controller reads installed plugin commits from the Worker's settings first, and marks a /health that may be stale", async () => {
  const { installedPluginCommits } = await import("../scripts/run-web-upgrade.mjs");
  const releases = await import("../scripts/official-module-releases.mjs");
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const official = { commit: "a".repeat(40), sourceHash: hash("https://github.com/isriah/lancerlogin-outreach.git") };
  const privatePlugin = { commit: "b".repeat(40), sourceHash: hash("https://github.com/example/private-plugin.git"), floor: "c".repeat(40) };
  const variable = (name, text) => ({ name, type: "plain_text", text });
  const recorded = [variable("PLUGIN_COMMITS_1", JSON.stringify({ "hour-tracking": official, "private-plugin": privatePlugin })), variable("DEPLOYMENT_MARKER", "marker-2")];
  // A Worker deployed by this release whose variables match its build: /health lists only the official plugin and says
  // so; every plugin is read from the settings.
  const health = { ok: true, releaseVersion: "2.1.0", pluginCommits: { "hour-tracking": official }, pluginCommitsRecorded: true, deployment: "marker-1" };
  for (const sameRelease of [false, true]) assert.deepEqual(installedPluginCommits({ bindings: recorded }, health, { sameRelease, ...releases }), { "hour-tracking": official, "private-plugin": privatePlugin }, "never stale: the settings belong to the live deployment");
  // It says so but the settings do not have them: the update stops before claim rather than lose the private plugin.
  assert.throws(() => installedPluginCommits({ bindings: [] }, health, { ...releases }), { message: "plugin_commits_unreadable" });
  // N53 review 1: a Worker without matching variables (provision-template.yml deployed it, or they were left from
  // another build) says pluginCommitsRecorded: false and lists every plugin; /health is read, never the variables.
  const listsAll = { ...health, pluginCommits: { "hour-tracking": official, "private-plugin": privatePlugin }, pluginCommitsRecorded: false, deployment: "marker-2" };
  const leftOver = [variable("PLUGIN_COMMITS_1", JSON.stringify({ "hour-tracking": official })), variable("DEPLOYMENT_MARKER", "marker-2")];
  assert.deepEqual(installedPluginCommits({ bindings: leftOver }, listsAll, { sameRelease: true, ...releases }), listsAll.pluginCommits);
  // A Worker deployed before them lists every plugin on /health. It is current when it names the deployment the settings record.
  const before = { ok: true, releaseVersion: "2.1.0", pluginCommits: { "hour-tracking": official, "private-plugin": privatePlugin }, deployment: "marker-1" };
  const marker = (text) => ({ bindings: [variable("DEPLOYMENT_MARKER", text)] });
  assert.deepEqual(installedPluginCommits(marker("marker-1"), before, { sameRelease: true, ...releases }), before.pluginCommits);
  // Another deployment answered /health: stale, in a module update and a release update alike.
  const stale = { "hour-tracking": { ...official, stale: true }, "private-plugin": { ...privatePlugin, stale: true } };
  for (const sameRelease of [false, true]) assert.deepEqual(installedPluginCommits(marker("marker-2"), before, { sameRelease, ...releases }), stale);
  // No marker to compare (a Worker deployed by the installation workflow): a module update cannot rule a stale /health
  // out, since the release did not change; a release update can, by the release check.
  assert.deepEqual(installedPluginCommits({ bindings: [] }, { ...before, deployment: null }, { sameRelease: true, ...releases }), stale);
  assert.deepEqual(installedPluginCommits({ bindings: [] }, { ...before, deployment: null }, { sameRelease: false, ...releases }), before.pluginCommits);
  assert.equal(installedPluginCommits({ bindings: [] }, { ok: true }, { sameRelease: true, ...releases }), undefined, "nothing known");
});

test("update preflight composition enforces the controller's plugin source allowlist before claim", async (t) => {
  // The real composition, with the selection and allowlist in a stand-in controller checkout: a refused source or an
  // invalid allowlist throws before any plugin is fetched, so the update stops before claim or maintenance.
  const controller = await mkdtemp(join(tmpdir(), "lancerlogin-upgrade-allowlist-"));
  t.after(() => rm(controller, { recursive: true, force: true }));
  const selection = join(controller, "lancerlogin.modules.json");
  const allowlist = join(controller, "lancerlogin.plugin-sources.json");
  const environment = { PATH: process.env.PATH, CLOUDFLARE_API_TOKEN: "cf" };
  await writeFile(selection, JSON.stringify({ format: 1, modules: [{ id: "stranger", source: "https://github.com/stranger/plugin.git", commit: "a".repeat(40) }] }));
  await writeFile(allowlist, JSON.stringify({ format: 1, allowedSources: ["github.com/trusted-org"] }));
  await assert.rejects(composeUpdateModules({ selectionPath: selection, environment }), /Module stranger source https:\/\/github\.com\/stranger\/plugin\.git is not allowed by lancerlogin\.plugin-sources\.json/);
  await writeFile(allowlist, JSON.stringify({ format: 1, allowedSources: ["gitlab.com"] }));
  await assert.rejects(composeUpdateModules({ selectionPath: selection, environment }), /Module stranger source .* is not allowed/);
  await writeFile(allowlist, "not json");
  await assert.rejects(composeUpdateModules({ selectionPath: selection, environment }), /lancerlogin\.plugin-sources\.json is not valid JSON, so no plugin source is allowed/);
});

test("plugin composition during an update never receives deployment or update credentials", () => {
  const environment = pluginCompositionEnvironment({ PATH: "/bin", HOME: "/home/runner", CLOUDFLARE_API_TOKEN: "cf", CLOUDFLARE_ACCOUNT_ID: "account", WEB_UPDATE_TOKEN: "update", GITHUB_TOKEN: "gh", INTEGRATION_KEY: "key", LANCERLOGIN_PLUGIN_TOKEN: "plugin" });
  assert.deepEqual(environment, { PATH: "/bin", HOME: "/home/runner", LANCERLOGIN_PLUGIN_TOKEN: "plugin" });
});
test("plugin-changes requests redeploy only the installed release with exactly the pinned selection", async () => {
  const directory = "apps/api/migrations"; const names = (await readdir(directory)).sort();
  const files = await Promise.all(names.map(async (name) => ({ name, content: await readFile(`${directory}/${name}`, "utf8") })));
  const policy = JSON.parse(await readFile("scripts/web-upgrade-policy.json", "utf8"));
  await validateMigrationPolicy(policy, files, names, "2.0.0-beta.11", "v2.0.0-beta.11", { sameRelease: true });
  await assert.rejects(validateMigrationPolicy(policy, files, names, "2.0.0-beta.11", "v2.0.0-beta.11"), /migration_compatibility_review_required/);
  await assert.rejects(validateMigrationPolicy(policy, files, names, "2.0.0-beta.11", "v2.0.0-beta.12", { sameRelease: true }), /migration_compatibility_review_required/);
  const controller = await mkdtemp(join(tmpdir(), "lancerlogin-selection-pin-"));
  try {
    const path = join(controller, "lancerlogin.modules.json"); const text = "{\n  \"format\": 1,\n  \"modules\": []\n}\n";
    await verifyPinnedSelection(absentSelectionSha, path);
    await verifyPinnedSelection(null, path);
    await writeFile(path, text);
    const git = spawnSync("git", ["hash-object", path], { encoding: "utf8" });
    if (git.status === 0) assert.equal(gitBlobSha(text), git.stdout.trim());
    await verifyPinnedSelection(gitBlobSha(text), path);
    await assert.rejects(verifyPinnedSelection(absentSelectionSha, path), /module_selection_changed/);
    await assert.rejects(verifyPinnedSelection("1".repeat(40), path), /module_selection_changed/);
    await assert.rejects(verifyPinnedSelection("not-a-sha", path), /module_selection_invalid/);
  } finally { await rm(controller, { recursive: true, force: true }); }
});
test("the optional plugin selection credential is verified, distinct from the dispatch token and uploaded only when present", async () => {
  const base = { ...env, LANCERLOGIN_UPDATE_REPOSITORY: "example/private-install", LANCERLOGIN_WEB_UPDATE_TOKEN: "synthetic-dispatch" };
  assert.equal(await verifySelectionCredential(base, async () => { throw new Error("no request without a selection token"); }), false);
  const selection = { ...base, LANCERLOGIN_MODULE_SELECTION_TOKEN: "synthetic-selection" };
  const calls = [];
  assert.deepEqual(await verifySelectionCredential(selection, async (url, init) => { calls.push({ url, init }); return githubResponse(url.includes("/contents/") ? undefined : "2099-01-31 12:00:00 UTC"); }), { expiresAt: "2099-01-31T12:00:00.000Z" });
  assert.deepEqual(await verifySelectionCredential(selection, async () => Response.json({ private: true })), { expiresAt: undefined });
  assert.deepEqual(calls.map((call) => call.url), ["https://api.github.com/repos/example/private-install", "https://api.github.com/repos/example/private-install/contents/?ref=main"]);
  assert.equal(calls.every((call) => call.init.headers.authorization === "Bearer synthetic-selection" && call.init.redirect === "error" && !call.init.method), true);
  await assert.rejects(verifySelectionCredential({ ...selection, LANCERLOGIN_MODULE_SELECTION_TOKEN: "synthetic-dispatch" }, async () => Response.json({ private: true })), /selection_credential_must_be_distinct/);
  await assert.rejects(verifySelectionCredential(selection, async () => githubResponse("2020-01-01 00:00:00 UTC")), { message: "selection_credential_rejected" });
  await assert.rejects(verifySelectionCredential(selection, async () => new Response(null, { status: 401 })), { message: "selection_credential_rejected" });
  await assert.rejects(verifySelectionCredential(selection, async (url) => url.includes("/contents/") ? new Response(null, { status: 403 }) : Response.json({ private: true })), /selection_credential_access_denied/);
  await assert.rejects(verifySelectionCredential(selection, async () => Response.json({ private: false })), /private_repository_required/);
  for (const name of ["provision-template", "refresh-web-update-credential", "upgrade-web"]) {
    const workflow = await readFile(`.github/workflows/${name}.yml`, "utf8");
    if (name !== "upgrade-web") assert.match(workflow, /LANCERLOGIN_MODULE_SELECTION_TOKEN: \$\{\{ secrets\.LANCERLOGIN_MODULE_SELECTION_TOKEN \}\}/);
    // Expiries come from GitHub's response headers; the hand-entered variables are never read.
    assert.doesNotMatch(workflow, /vars\.(?:WEB_UPDATE|MODULE_SELECTION)_TOKEN_EXPIRES_AT/, name);
  }
  for (const name of ["refresh-web-update-credential.mjs", "run-web-upgrade.mjs"]) assert.doesNotMatch(await readFile(`scripts/${name}`, "utf8"), /env\.(?:WEB_UPDATE|MODULE_SELECTION)_TOKEN_EXPIRES_AT/, name);
  assert.doesNotMatch(await readFile(".github/workflows/upgrade-web.yml", "utf8"), /MODULE_SELECTION_TOKEN/, "the upgrade workflow never receives the selection credential");
});

test("the --validate step needs no secrets, while every mutating run requires the scoped credentials", () => {
  const withoutSecrets = { ...env }; delete withoutSecrets.CLOUDFLARE_API_TOKEN; delete withoutSecrets.CLOUDFLARE_ACCOUNT_ID;
  assert.equal(validateUpgradeEnvironment(withoutSecrets, { credentials: false }).tag, "v1.0.0");
  assert.throws(() => validateUpgradeEnvironment(withoutSecrets), /scoped_account_credential_required/);
  assert.equal(validateUpgradeEnvironment({ ...withoutSecrets, API_URL: "https://another-api.account.workers.dev" }, { credentials: false }).apiUrl, undefined);
});

test("post-deployment health requires exactly the composed modules and this run's deployment marker", async () => {
  const { deployedHealthMatches, assertNewPagesDeployment } = await import("../scripts/run-web-upgrade.mjs");
  const marker = "33333333-3333-4333-8333-333333333333";
  const healthy = { api: { ok: true, mode: "ready", releaseVersion: "2.0.0", modules: ["attendance", "hour-tracking"], deployment: marker }, pages: { releaseVersion: "2.0.0" }, proxy: { ok: true, releaseVersion: "2.0.0" }, version: "2.0.0", expectedModules: ["attendance", "hour-tracking"], marker };
  assert.equal(deployedHealthMatches(healthy), true);
  // A plugin removed by a same-release plugin change: the old Worker still reports it.
  assert.equal(deployedHealthMatches({ ...healthy, api: { ...healthy.api, modules: ["attendance", "hour-tracking", "carpool"] } }), false);
  assert.equal(deployedHealthMatches({ ...healthy, api: { ...healthy.api, modules: ["attendance"] } }), false);
  assert.equal(deployedHealthMatches({ ...healthy, api: { ...healthy.api, modules: ["attendance", "attendance"] }, expectedModules: ["attendance", "hour-tracking"] }), false);
  // Same modules and version, but the previous deployment (another marker, or none).
  assert.equal(deployedHealthMatches({ ...healthy, api: { ...healthy.api, deployment: "44444444-4444-4444-8444-444444444444" } }), false);
  assert.equal(deployedHealthMatches({ ...healthy, api: { ...healthy.api, deployment: null }, marker: undefined }), false);
  assert.equal(deployedHealthMatches({ ...healthy, pages: { releaseVersion: "1.9.0" } }), false);
  const project = (id) => ({ canonical_deployment: { id, deployment_trigger: { metadata: { commit_hash: "b".repeat(40) } } } });
  assertNewPagesDeployment(project("new-pages"), { pagesDeploymentId: "old-pages" }, "b".repeat(40));
  assert.throws(() => assertNewPagesDeployment(project("old-pages"), { pagesDeploymentId: "old-pages" }, "b".repeat(40)), /pages_deployment_unchanged/);
  assert.throws(() => assertNewPagesDeployment(project("new-pages"), undefined, "b".repeat(40)), /pages_deployment_unchanged/);
  assert.throws(() => assertNewPagesDeployment(project("new-pages"), { pagesDeploymentId: "old-pages" }, "c".repeat(40)), /pages_commit_mismatch/);
});

// Live beta.24 update, 2026-12-21: Pages made the new deployment canonical five seconds after verification read the
// project, so the single read after the health loop saw the previous deployment and the update needed recovery.
test("post-deployment checks that lag behind a fresh deployment are retried within the health budget", async () => {
  const { verifyDeployedRelease, postDeployHealthRetry } = await import("../scripts/run-web-upgrade.mjs");
  const marker = "33333333-3333-4333-8333-333333333333"; const sha = "b".repeat(40);
  const endpoints = { api: { ok: true, mode: "ready", releaseVersion: "2.0.0", modules: ["attendance"], deployment: marker }, pages: { releaseVersion: "2.0.0" }, proxy: { ok: true, releaseVersion: "2.0.0" } };
  const project = (id, commit = sha) => ({ canonical_deployment: { id, deployment_trigger: { metadata: { commit_hash: commit } } } });
  const previous = project("old-pages", "a".repeat(40));
  const customAnswer = (version) => ({ pages: { releaseVersion: version }, proxy: { ok: true, releaseVersion: version } });
  let waits = [];
  const verify = (options) => verifyDeployedRelease({ readEndpoints: async () => endpoints, version: "2.0.0", expectedModules: ["attendance"], marker,
    checkpoint: { pagesDeploymentId: "old-pages" }, sha, wait: async (ms) => { waits.push(ms); }, ...options });
  // The Pages project answers the previous canonical deployment for the first reads, then this run's.
  let reads = 0;
  assert.deepEqual(await verify({ readPagesProject: async () => (++reads <= 3 ? previous : project("new-pages")) }), { pages: project("new-pages") });
  assert.equal(reads, 4); assert.deepEqual(waits, [postDeployHealthRetry.delayMs, postDeployHealthRetry.delayMs, postDeployHealthRetry.delayMs]);
  // One that never updates fails after the whole budget, naming the check.
  reads = 0; waits = [];
  await assert.rejects(verify({ readPagesProject: async () => { reads++; return previous; } }), { message: "pages_commit_mismatch" });
  assert.equal(reads, postDeployHealthRetry.attempts); assert.equal(waits.length, postDeployHealthRetry.attempts - 1);
  assert.ok(waits.reduce((sum, ms) => sum + ms, 0) <= 180_000, "about three minutes, as before");
  // A plugin-changes deploy keeps the commit: the deployment itself must change.
  await assert.rejects(verify({ readPagesProject: async () => project("old-pages") }), { message: "pages_deployment_unchanged" });
  // A failed Cloudflare read is retried as well, and its fixed code kept; any other error is reported by the check's code.
  reads = 0;
  assert.deepEqual(await verify({ readPagesProject: async () => { if (++reads < 2) throw new Error("cloudflare_request_failed"); return project("new-pages"); } }), { pages: project("new-pages") });
  await assert.rejects(verify({ readPagesProject: async () => { throw new Error("cloudflare_request_failed"); } }), { message: "cloudflare_request_failed" });
  await assert.rejects(verify({ readPagesProject: async () => { throw new TypeError("fetch failed: https://secret.example"); } }), { message: "pages_project_unreadable" });
  // The code kept is from the furthest check reached, and there a mismatch over a failed read: a late timeout or an
  // old Worker answering again does not hide that Pages kept the previous deployment.
  reads = 0;
  await assert.rejects(verify({ readPagesProject: async () => { if (++reads < 30) return previous; throw new Error("cloudflare_request_failed"); } }), { message: "pages_commit_mismatch" });
  let round = 0;
  await assert.rejects(verify({ readEndpoints: async () => { if (++round > 3) throw new Error("provider_request_failed"); return endpoints; }, readPagesProject: async () => previous }), { message: "pages_commit_mismatch" });
  round = 0;
  await assert.rejects(verify({ readEndpoints: async () => (++round > 2 ? { ...endpoints, api: { ...endpoints.api, deployment: "other" } } : endpoints), readPagesProject: async () => project("new-pages"), readCustomDashboard: async () => { throw new Error("provider_request_failed"); } }), { message: "provider_request_failed" });
  round = 0;
  await assert.rejects(verify({ readEndpoints: async () => { if (++round > 3) throw new Error("provider_request_failed"); return endpoints; }, readPagesProject: async () => project("new-pages"), readCustomDashboard: async () => customAnswer("1.9.0") }), { message: "custom_dashboard_health_mismatch" });
  // The window is time as well as rounds: reads that hang until their timeout end it after about three minutes, not 36 rounds.
  let clock = 0; const timeouts = []; let customReads = 0;
  await assert.rejects(verify({ now: () => clock, wait: async (ms) => { clock += ms; }, readPagesProject: async ({ timeoutMs }) => { timeouts.push(timeoutMs); return project("new-pages"); },
    readCustomDashboard: async ({ timeoutMs }) => { customReads++; clock += timeoutMs; throw new Error("The operation was aborted due to timeout"); } }), { message: "custom_dashboard_unreadable" });
  assert.equal(postDeployHealthRetry.budgetMs, 180_000); assert.ok(timeouts.every((ms) => ms === postDeployHealthRetry.requestTimeoutMs) && postDeployHealthRetry.requestTimeoutMs <= 10_000);
  assert.equal(customReads, 13); assert.ok(clock < postDeployHealthRetry.budgetMs + 2 * postDeployHealthRetry.requestTimeoutMs, `stopped at ${clock} ms`);
  // The custom dashboard domain can serve the previous deployment for a while too.
  let custom = 0;
  await verify({ readPagesProject: async () => project("new-pages"), readCustomDashboard: async () => customAnswer(++custom < 3 ? "1.9.0" : "2.0.0") });
  assert.equal(custom, 3);
  await assert.rejects(verify({ readPagesProject: async () => project("new-pages"), readCustomDashboard: async () => customAnswer("1.9.0") }), { message: "custom_dashboard_health_mismatch" });
  // Health endpoints that never report this deployment keep the earlier code; Pages is not read until they do.
  reads = 0;
  await assert.rejects(verify({ readEndpoints: async () => ({ ...endpoints, api: { ...endpoints.api, deployment: "other" } }), readPagesProject: async () => { reads++; return project("new-pages"); } }), { message: "health_mismatch" });
  assert.equal(reads, 0);
  // The live adapter runs its lagging checks through it and keeps the settings and secret checks single-shot after it.
  const source = await readFile("scripts/run-web-upgrade.mjs", "utf8");
  const health = source.slice(source.indexOf("    async health() {"), source.indexOf("    async recordFailure("));
  assert.match(health, /await verifyDeployedRelease\(\{/);
  assert.doesNotMatch(health, /for \(let attempt/);
  assert.ok(health.indexOf("verifyDeployedRelease(") < health.indexOf("/settings`"));
});

test("a stopped update keeps its stage code and records which check stopped it", async () => {
  const { io, installation } = syntheticUpgradeIO();
  const recorded = []; const states = [];
  const failing = { ...io, state: async (...args) => { states.push(args); await io.state(...args); },
    health: async () => { throw new Error("pages_commit_mismatch"); }, recordFailure: async (...args) => { recorded.push(args); } };
  await assert.rejects(executeWebUpgrade({ runId: "123", tag: "v1.0.0" }, failing), { message: "health_failed" });
  // Older dashboards know only the stage code.
  assert.deepEqual(states.at(-1), ["recovery_required", "health", 1, "health_failed"]); assert.equal(installation.state, "recovery_required");
  assert.deepEqual(recorded, [["health", "pages_commit_mismatch"]]);
  // Only fixed codes are recorded, and a failure to record changes nothing else.
  recorded.length = 0;
  const unsafe = syntheticUpgradeIO();
  await assert.rejects(executeWebUpgrade({ runId: "123", tag: "v1.0.0" }, { ...unsafe.io, health: async () => { throw new Error("Bearer cfat_secret leaked"); }, recordFailure: async (...args) => { recorded.push(args); } }), { message: "health_failed" });
  assert.deepEqual(recorded, []);
  const broken = syntheticUpgradeIO();
  await assert.rejects(executeWebUpgrade({ runId: "123", tag: "v1.0.0" }, { ...broken.io, health: async () => { throw new Error("health_mismatch"); }, recordFailure: async () => { throw new Error("database_request_failed"); } }), { message: "health_failed" });
  assert.equal(broken.installation.state, "recovery_required");
});

test("the live adapter logs the failed check and adds it to the request's recovery record", async () => {
  const source = await mkdtemp(join(tmpdir(), "lancerlogin-upgrade-failure-"));
  const originalFetch = globalThis.fetch, originalLog = console.log; const queries = [], logged = [];
  try {
    globalThis.fetch = async (url, init) => { queries.push(JSON.parse(init.body)); return Response.json({ success: true, result: [{ success: true, results: [], meta: { changes: 1 } }] }); };
    console.log = (message) => logged.push(message);
    const io = await createLiveUpgradeIO(validateUpgradeEnvironment(env), { PATH: process.env.PATH }, source);
    // Before a checkpoint there is no recovery record to add to: the run log alone names the check.
    await io.recordFailure("build", "dashboard_build_missing");
    assert.equal(queries.length, 0);
    // A checkpoint the request did not store is never written later by recordFailure.
    const answer = globalThis.fetch;
    globalThis.fetch = async (url, init) => { queries.push(JSON.parse(init.body)); return Response.json({ success: true, result: [{ success: true, results: [], meta: { changes: 0 } }] }); };
    await assert.rejects(io.saveRecovery({ databaseBookmark: "unsaved", workerVersionIds: ["worker"], pagesDeploymentId: "old-pages" }), { message: "checkpoint_save_failed" });
    await io.recordFailure("checkpoint", "checkpoint_save_failed");
    assert.equal(queries.length, 1); queries.length = 0; logged.length = 0;
    globalThis.fetch = answer;
    await io.saveRecovery({ databaseBookmark: "bookmark", workerVersionIds: ["worker"], pagesDeploymentId: "old-pages" });
    await io.recordFailure("health", "pages_commit_mismatch");
    assert.equal(queries.length, 2);
    assert.match(queries[1].sql, /^UPDATE web_update_requests SET recovery_json = \?.* AND state IN \('failed','recovery_required'\)$/);
    assert.deepEqual(JSON.parse(queries[1].params[0]), { databaseBookmark: "bookmark", workerVersionIds: ["worker"], pagesDeploymentId: "old-pages", failure: { stage: "health", code: "pages_commit_mismatch" } });
    assert.equal(logged.length, 1);
    assert.match(logged[0], /^::error title=health_failed::The health stage stopped at the check pages_commit_mismatch\./);
    assert.equal(errorAnnotation("health_failed", "x").startsWith("::error title=health_failed::"), true);
  } finally { globalThis.fetch = originalFetch; console.log = originalLog; await rm(source, { recursive: true, force: true }); }
});

// Steps are split the way GitHub lists them; job-level env is everything before the first step.
const stepsOf = (workflow) => workflow.replace(/\r\n/g, "\n").split(/\n(?= {6}- )/);
test("installation and update workflows give secrets only to the steps that use them", async () => {
  for (const name of ["upgrade-web", "refresh-web-update-credential", "provision-template"]) {
    const [job, ...steps] = stepsOf(await readFile(`.github/workflows/${name}.yml`, "utf8"));
    assert.doesNotMatch(job, /\$\{\{\s*secrets\./, `${name} sets no secret at job level`);
    for (const step of steps) {
      if (/\bnpm ci\b|run-web-upgrade\.mjs --validate|npm --workspace @lancerlogin\/dashboard run build|wrangler deploy --dry-run|compose-modules\.mjs/.test(step)) {
        const secrets = [...step.matchAll(/secrets\.([A-Z_]+)/g)].map((match) => match[1]);
        // Composition receives only the optional read-only plugin token, which it needs to fetch private plugins.
        assert.deepEqual(secrets.filter((secret) => !(secret === "LANCERLOGIN_PLUGIN_TOKEN" && /compose-modules\.mjs/.test(step))), [], `${name}: ${step.split("\n")[0].trim()}`);
      }
    }
  }
  const upgrade = await readFile(".github/workflows/upgrade-web.yml", "utf8");
  const final = stepsOf(upgrade).find((step) => /node lancerlogin-source\/scripts\/run-web-upgrade\.mjs\s*$/m.test(step));
  assert.match(final, /CLOUDFLARE_API_TOKEN: \$\{\{ secrets\.CLOUDFLARE_API_TOKEN \}\}/);
  assert.match(final, /CLOUDFLARE_ACCOUNT_ID: \$\{\{ secrets\.CLOUDFLARE_ACCOUNT_ID \}\}/);
  // The runner reads the dispatch token only for its expiry; the validation step still gets no secret.
  assert.match(final, /LANCERLOGIN_WEB_UPDATE_TOKEN: \$\{\{ secrets\.LANCERLOGIN_WEB_UPDATE_TOKEN \}\}/);
  const runner = await readFile("scripts/run-web-upgrade.mjs", "utf8");
  assert.match(runner, /const \{ LANCERLOGIN_WEB_UPDATE_TOKEN, \.\.\.environment \} = process\.env;/);
  assert.match(runner, /await runClaimedUpgrade\(context, await createLiveUpgradeIO\(context, environment, "lancerlogin-source"\)\);/);
});

const installationSteps = async () => stepsOf(await readFile(".github/workflows/provision-template.yml", "utf8")).slice(1);
const stepNamed = (steps, pattern) => { const index = steps.findIndex((step) => pattern.test(step)); assert.ok(index >= 0, String(pattern)); return index; };
test("installation without the dashboard update token skips its verification and installation and explains the setup", async () => {
  const steps = await installationSteps();
  const check = stepNamed(steps, /name: Check the optional dashboard update credential before any cloud mutation/);
  const install = stepNamed(steps, /name: Install or refresh the private dispatch credential/);
  // Verified before any cloud mutation, installed after the Worker exists, both only when the token is set.
  assert.ok(check < stepNamed(steps, /name: Verify the scoped token/));
  assert.ok(check < stepNamed(steps, /name: Create Pages project/));
  assert.ok(install > stepNamed(steps, /name: Deploy existing Worker API/));
  assert.match(steps[check], /if \[ -z "\$LANCERLOGIN_WEB_UPDATE_TOKEN" \]; then\s+echo "state=missing" >> "\$GITHUB_OUTPUT"[\s\S]*::warning title=dispatch_credential_not_configured::[\s\S]*exit 0\s+fi/);
  assert.match(steps[check], /node scripts\/refresh-web-update-credential\.mjs --verify-only/);
  assert.match(steps[check], /echo "state=configured"/);
  assert.match(steps[install], /if: steps\.update-credential\.outputs\.state == 'configured'/);
  // The expiry comes from GitHub's header; 401 is the fixed rejected code, in a warning that says the token is optional.
  assert.match(steps[check], /grep -i '\^github-authentication-token-expiration:'/);
  assert.match(steps[check], /rejected\) skip_token dispatch_credential_rejected "GitHub rejected LANCERLOGIN_WEB_UPDATE_TOKEN, the token for one-click dashboard updates: it has expired or been revoked\."/);
  assert.match(steps[check], /echo "::warning title=\$1::\$2 The token is optional, so this \$INPUT_OPERATION continues as if it were not set\. \$3"/);
  // Only create stops for an optional token, and no error annotation in this step is fixed to a token code.
  assert.match(steps[check], /if \[ "\$INPUT_OPERATION" = "create" \]; then\s+echo "::error title=\$1::\$2 Create stopped before any change\. The token is optional: \$4"\s+exit 1\s+fi/);
  assert.deepEqual([...steps[check].matchAll(/echo "::error title=([^:]+)::/g)].map((match) => match[1]), ["$1", "$1", "$code"]);
  // A skipped plugin token is never passed to the step that uploads the credentials.
  assert.match(steps[install], /LANCERLOGIN_MODULE_SELECTION_TOKEN: \$\{\{ steps\.update-credential\.outputs\.selection != 'skipped' && secrets\.LANCERLOGIN_MODULE_SELECTION_TOKEN \|\| '' \}\}/);
  assert.match(steps[install], /WEB_UPDATE_TOKEN_EXPIRES_AT: \$\{\{ steps\.update-credential\.outputs\.web_update_expires_at \}\}/);
  const summary = steps[stepNamed(steps, /name: Publish setup links/)];
  assert.match(summary, /UPDATE_CREDENTIAL_STATE: \$\{\{ steps\.update-credential\.outputs\.state \}\}/);
  assert.match(summary, /UPDATE_CREDENTIAL_REASON: \$\{\{ steps\.update-credential\.outputs\.reason \}\}/);
  assert.match(summary, /if \[ "\$UPDATE_CREDENTIAL_STATE" = "skipped" \]; then\s+echo "### Dashboard update token not installed"[\s\S]*The token is optional, so this \$INPUT_OPERATION continued as if it were not set and did not install it\.[\s\S]*delete the secret/);
  assert.match(summary, /if \[ "\$UPDATE_CREDENTIAL_STATE" != "configured" \]; then[\s\S]*### Dashboard updates are not set up yet[\s\S]*Actions: Read and write[\s\S]*LANCERLOGIN_WEB_UPDATE_TOKEN[\s\S]*\[Refresh web update credential\]\(\$REFRESH_CREDENTIAL_WORKFLOW_URL\)/);
  assert.match(await readFile(".github/workflows/provision-template.yml", "utf8"), /REFRESH_CREDENTIAL_WORKFLOW_URL: https:\/\/github\.com\/\$\{\{ github\.repository \}\}\/actions\/workflows\/refresh-web-update-credential\.yml/);
});

test("the installation summary lists the environment variables future updates need, with the real D1 database ID", async () => {
  const workflow = await readFile(".github/workflows/provision-template.yml", "utf8");
  const summary = (await installationSteps()).find((step) => /name: Publish setup links/.test(step));
  assert.match(workflow, /ENVIRONMENTS_URL: https:\/\/github\.com\/\$\{\{ github\.repository \}\}\/settings\/environments/);
  assert.match(summary, /database_id=\$\(node -e 'const c=require\("\.\/\.provision\/wrangler\.json"\); process\.stdout\.write\(c\.d1_databases\?\.find\(\(b\) => b\.binding === "DB"\)\?\.database_id \?\? ""\)'\)\s+test -n "\$database_id"/);
  for (const [variable, value] of [["LANCERLOGIN_INSTALLATION_SLUG", "INSTALLATION_SLUG"], ["LANCERLOGIN_DATABASE_ID", "database_id"], ["LANCERLOGIN_API_URL", "API_URL"]]) {
    assert.ok(summary.includes(`echo "| \\\`${variable}\\\` | \\\`$${value}\\\` |"`), variable);
  }
  assert.match(summary, /\[Settings > Environments\]\(\$ENVIRONMENTS_URL\)/);
  assert.doesNotMatch(workflow, /gh variable set|actions\/variables/, "repository variables are never written");
});

test("installation creates cloud resources only after every build, and names the resource a create collides with", async () => {
  const steps = await installationSteps();
  const lastBuild = stepNamed(steps, /name: Build API before migration or deployment/);
  const pages = stepNamed(steps, /name: Create Pages project/);
  const address = stepNamed(steps, /name: Require the exact Pages address/);
  const database = stepNamed(steps, /name: Create D1 database/);
  const migrations = stepNamed(steps, /name: Apply D1 migrations/);
  assert.ok(lastBuild > stepNamed(steps, /name: Compose official modules/));
  assert.ok(lastBuild < pages && pages < address && address < database && database === migrations - 1);
  assert.ok(address < stepNamed(steps, /name: Deploy new or incomplete Worker API/));
  assert.match(steps[database], /if: steps\.d1\.outputs\.state == 'missing'/);
  // No mutation before the builds: every step up to them only reads.
  for (const step of steps.slice(0, lastBuild + 1)) assert.doesNotMatch(step, /wrangler (?:d1 create|deploy\b(?! --dry-run)|pages (?:project create|deploy)|secret (?:bulk|put|delete))|--request (?:POST|PUT|PATCH|DELETE)|-X (?:POST|PUT|PATCH|DELETE)/, step.split("\n")[0]);
  const collisions = steps[stepNamed(steps, /name: Check for resource collisions/)];
  assert.doesNotMatch(collisions, /^\s+test "\$\{\{ steps/m);
  assert.match(collisions, /::error title=installation_resources_exist::Create stopped before any change because this Cloudflare account already has \$\(join "\$\{existing\[@\]\}"\)\. If an earlier create with the slug \$INSTALLATION_SLUG stopped partway, run this workflow again with the operation resume and the same slug\./);
  for (const resource of ["the D1 database $database", "the Pages project $INSTALLATION_SLUG-dashboard", "the Worker $INSTALLATION_SLUG-api"]) assert.ok(collisions.includes(`existing+=("${resource}")`), resource);
  assert.match(collisions, /::error title=installation_database_missing::/);
  assert.match(collisions, /::error title=installation_not_found::/);
  assert.match(steps[stepNamed(steps, /name: Refuse an upgrade that would drop a module/)], /if: inputs\.operation != 'create' && steps\.d1\.outputs\.state == 'exists'/);
});

const runBlock = (step) => {
  const lines = step.split("\n"); const start = lines.findIndex((line) => /^ {8}run: \|$/.test(line));
  return lines.slice(start + 1).map((line) => line.slice(10)).join("\n");
};
// The shipped run blocks call node, so they need a bash that can start it (on Windows, Git for Windows' bash, not WSL).
const bash = findShell("bash");
test("the collision check runs the shell it ships and names each existing or missing resource", { skip: toolSkip(bash) }, async (t) => {
  requireTool(bash);
  const collisions = runBlock((await installationSteps()).find((step) => /name: Check for resource collisions/.test(step)));
  const root = await mkdtemp(join(tmpdir(), "lancerlogin-collisions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "scripts")); await mkdir(join(root, ".provision"));
  await writeFile(join(root, "scripts/cloudflare-resource-state.mjs"), await readFile("scripts/cloudflare-resource-state.mjs"));
  // Stubs for the provider: curl lists the Pages projects, npx answers whether the Worker exists and lists its secrets.
  const stubs = [
    "curl() { local out; while [ $# -gt 0 ]; do [ \"$1\" = --output ] && out=$2; shift; done; printf '%s' \"$PAGES_LIST\" > \"$out\"; printf 200; }",
    "npx() { case \"$*\" in *'deployments list'*) [ \"$WORKER\" = exists ];; *'secret list'*) printf '%s' '[{\"name\":\"SESSION_KEY\"},{\"name\":\"INTEGRATION_KEY\"},{\"name\":\"BOOTSTRAP_CODE_HASH\"}]';; esac; }",
  ].join("\n");
  await writeFile(join(root, "collisions.sh"), `set -eo pipefail\n${stubs}\n${collisions}\n`);
  const run = (operation, { d1 = "missing", pages = false, worker = "missing" } = {}) => {
    const result = spawnSync(bash.path, ["collisions.sh"], { cwd: root, encoding: "utf8", env: bash.env({ INPUT_OPERATION: operation, INSTALLATION_SLUG: "example", DATABASE_NAME: "", D1_STATE: d1, WORKER: worker,
      GITHUB_OUTPUT: join(root, "output.txt"), PAGES_LIST: JSON.stringify({ success: true, result: pages ? [{ name: "example-dashboard" }] : [] }) }) });
    return { status: result.status, stdout: result.stdout };
  };
  assert.equal(run("create").status, 0);
  const collided = run("create", { d1: "exists", worker: "exists" });
  assert.equal(collided.status, 1);
  assert.match(collided.stdout, /^::error title=installation_resources_exist::Create stopped before any change because this Cloudflare account already has the D1 database example-data, the Worker example-api\. If an earlier create with the slug example stopped partway, run this workflow again with the operation resume and the same slug\./m);
  assert.match(run("create", { pages: true }).stdout, /already has the Pages project example-dashboard\./);
  // Resume finishes a create that stopped after the Pages project, but never gives an existing Worker a new database.
  assert.equal(run("resume", { pages: true }).status, 0);
  assert.equal(run("resume", { d1: "exists", pages: true, worker: "exists" }).status, 0);
  assert.match(run("resume").stdout, /^::error title=installation_not_found::/m);
  assert.match(run("resume", { pages: true, worker: "exists" }).stdout, /^::error title=installation_database_missing::/m);
  assert.equal(run("upgrade", { d1: "exists", pages: true, worker: "exists" }).status, 0);
  assert.match(run("upgrade", { d1: "exists", worker: "exists" }).stdout, /^::error title=installation_incomplete::Upgrade stopped before any change because these were not found in this Cloudflare account: the Pages project example-dashboard\./m);
});

const gnuDate = findGnuDateBash();
// Runs the shipped credential check with stubs. curl answers GitHub with STATUS (SELECTION_STATUS for the plugin token) and
// an optional expiry header, and fails like an unreachable host for 000. node records what the release's script received and
// fails with NODE_ERROR as its error annotation ("silent" fails without one, as scripts before v2.0.0-beta.17 do);
// NODE_ERROR_NEEDS_SELECTION limits that failure to calls that were given the plugin token.
async function credentialCheck(t) {
  const check = runBlock((await installationSteps()).find((step) => /name: Check the optional dashboard update credential/.test(step)));
  const root = await mkdtemp(join(tmpdir(), "lancerlogin-update-credential-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "scripts"));
  const stubs = [
    "curl() { local headers status=$STATUS; while [ $# -gt 0 ]; do [ \"$1\" = --dump-header ] && headers=$2; case \"$1\" in *synthetic-selection*) status=${SELECTION_STATUS:-$STATUS} ;; esac; shift; done; if [ \"$status\" = 000 ]; then printf 000; return 7; fi; printf 'HTTP/2 %s\\r\\n' \"$status\" > \"$headers\"; [ -n \"$EXPIRY\" ] && printf 'github-authentication-token-expiration: %s\\r\\n' \"$EXPIRY\" >> \"$headers\"; printf '%s' \"$status\"; }",
    "node() { printf '%s|%s|%s|%s\\n' \"$*\" \"$WEB_UPDATE_TOKEN_EXPIRES_AT\" \"$MODULE_SELECTION_TOKEN_EXPIRES_AT\" \"$LANCERLOGIN_MODULE_SELECTION_TOKEN\" >> node-calls.txt; if [ -n \"$NODE_ERROR\" ] && { [ -z \"$NODE_ERROR_NEEDS_SELECTION\" ] || [ -n \"$LANCERLOGIN_MODULE_SELECTION_TOKEN\" ]; }; then [ \"$NODE_ERROR\" = silent ] || printf '::error title=%s::Fixed explanation of %s.\\n' \"$NODE_ERROR\" \"$NODE_ERROR\"; echo 'Credential refresh stopped.' >&2; return 1; fi; }",
  ].join("\n");
  await writeFile(join(root, "check.sh"), `set -eo pipefail\n${stubs}\n${check}\n`);
  return async ({ operation = "upgrade", token = "synthetic-dispatch", selection = "", status = "200", selectionStatus = "", expiry = "", legacy = false, nodeError = "", nodeErrorNeedsSelection = false } = {}) => {
    await writeFile(join(root, "scripts/refresh-web-update-credential.mjs"), legacy ? "// earlier release\n" : "// github-authentication-token-expiration\n");
    await rm(join(root, "node-calls.txt"), { force: true }); await writeFile(join(root, "output.txt"), "");
    const result = spawnSync(gnuDate.path, ["check.sh"], { cwd: root, encoding: "utf8", env: gnuDate.env({ INPUT_OPERATION: operation, LANCERLOGIN_WEB_UPDATE_TOKEN: token, LANCERLOGIN_MODULE_SELECTION_TOKEN: selection,
      LANCERLOGIN_UPDATE_REPOSITORY: "example/private-install", RELEASE_TAG: "v1.2.6", RUNNER_TEMP: root, GITHUB_OUTPUT: join(root, "output.txt"), STATUS: status, SELECTION_STATUS: selectionStatus, EXPIRY: expiry,
      NODE_ERROR: nodeError, NODE_ERROR_NEEDS_SELECTION: nodeErrorNeedsSelection ? "1" : "" }) });
    const calls = await readFile(join(root, "node-calls.txt"), "utf8").catch(() => "");
    return { status: result.status, stdout: result.stdout, output: await readFile(join(root, "output.txt"), "utf8"), calls };
  };
}
const verifyCall = (expiry = "", selectionExpiry = "", selection = "") => `scripts/refresh-web-update-credential.mjs --verify-only|${expiry}|${selectionExpiry}|${selection}\n`;
const operations = ["create", "resume", "upgrade"];

test("the installation credential check skips a missing token and passes on GitHub's expiry for a valid one, for every operation", { skip: toolSkip(gnuDate) }, async (t) => {
  requireTool(gnuDate);
  const run = await credentialCheck(t);
  for (const operation of operations) {
    const missing = await run({ operation, token: "" });
    assert.equal(missing.status, 0, operation); assert.equal(missing.output, "state=missing\n"); assert.equal(missing.calls, "");
    assert.match(missing.stdout, /^::warning title=dispatch_credential_not_configured::/m);
    const expiring = await run({ operation, expiry: "2026-11-05 00:00:00 UTC" });
    assert.equal(expiring.status, 0, operation);
    assert.equal(expiring.calls, verifyCall("2026-11-05T00:00:00.000Z"));
    assert.equal(expiring.output, "state=configured\nselection=missing\nweb_update_expires_at=2026-11-05T00:00:00.000Z\nmodule_selection_expires_at=\n");
    assert.doesNotMatch(expiring.stdout, /::(?:warning|error) /);
    // A token without an expiry passes to a release that reads the header itself.
    const unexpiring = await run({ operation });
    assert.equal(unexpiring.status, 0, operation); assert.match(unexpiring.output, /^state=configured\n/);
    assert.equal((await run({ operation, legacy: true, expiry: "2026-11-05 00:00:00 UTC" })).status, 0);
    const selection = await run({ operation, selection: "synthetic-selection", expiry: "2026-11-05 00:00:00 +0700" });
    assert.equal(selection.calls, verifyCall("2026-11-04T17:00:00.000Z", "2026-11-04T17:00:00.000Z", "synthetic-selection"));
    assert.match(selection.output, /^state=configured\nselection=configured\n/);
  }
});

// Every way the optional dashboard update token can be unusable, with the fixed code the annotation carries.
const unusableTokens = [
  { name: "expired or revoked", options: { status: "401" }, code: "dispatch_credential_rejected", problem: /GitHub rejected LANCERLOGIN_WEB_UPDATE_TOKEN, the token for one-click dashboard updates: it has expired or been revoked\./, verified: false },
  { name: "GitHub unreachable", options: { status: "000" }, code: "dispatch_credential_check_unavailable", problem: /GitHub did not answer the check of LANCERLOGIN_WEB_UPDATE_TOKEN \(HTTP 000\)/, verified: false },
  { name: "GitHub server error", options: { status: "503" }, code: "dispatch_credential_check_unavailable", problem: /\(HTTP 503\)/, verified: false },
  { name: "unreadable expiry", options: { expiry: "not a date" }, code: "token_expiration_unreadable", problem: /GitHub reported the expiry of LANCERLOGIN_WEB_UPDATE_TOKEN in an unexpected format\./, verified: false },
  { name: "no expiry for an earlier release", options: { legacy: true }, code: "dispatch_credential_expiry_required", problem: /LancerLogin v1\.2\.6 accepts only GitHub tokens that have an expiration date, and LANCERLOGIN_WEB_UPDATE_TOKEN has none\./, verified: false },
  { name: "past its expiry, by the release's check", options: { nodeError: "dispatch_credential_rejected" }, code: "dispatch_credential_rejected", problem: /Fixed explanation of dispatch_credential_rejected\./, verified: true },
  { name: "without access to the repository", options: { nodeError: "dispatch_credential_access_denied" }, code: "dispatch_credential_access_denied", problem: /Fixed explanation of dispatch_credential_access_denied\./, verified: true },
  { name: "update workflow missing", options: { nodeError: "reviewed_workflow_required" }, code: "reviewed_workflow_required", problem: /Fixed explanation of reviewed_workflow_required\./, verified: true },
  { name: "refused by a release that prints no code", options: { nodeError: "silent" }, code: "dispatch_credential_check_failed", problem: /LancerLogin v1\.2\.6 did not accept LANCERLOGIN_WEB_UPDATE_TOKEN\./, verified: true },
];
test("an unusable dashboard update token never stops resume or upgrade, and is never reported as configured", { skip: toolSkip(gnuDate) }, async (t) => {
  requireTool(gnuDate);
  const run = await credentialCheck(t);
  for (const { name, options, code, problem, verified } of unusableTokens) for (const operation of ["resume", "upgrade"]) {
    const result = await run({ operation, ...options });
    assert.equal(result.status, 0, `${name}, ${operation}`);
    // The run continues as if the token were not set: the step that uploads it runs only for state=configured.
    assert.equal(result.output, `state=skipped\nreason=${code}\n`, `${name}, ${operation}`);
    assert.equal(result.calls, verified ? verifyCall() : "", name);
    assert.doesNotMatch(result.stdout, /::error /, name);
    const warnings = result.stdout.split("\n").filter((line) => line.startsWith("::warning "));
    assert.equal(warnings.length, 1, name);
    assert.ok(warnings[0].startsWith(`::warning title=${code}::`), name);
    assert.match(warnings[0], problem, name);
    assert.match(warnings[0], new RegExp(` The token is optional, so this ${operation} continues as if it were not set\\. `), name);
  }
  // The whole text for the case an adopter meets most: the optional token expired since the last update.
  assert.equal((await run({ status: "401" })).stdout.trim(), "::warning title=dispatch_credential_rejected::GitHub rejected LANCERLOGIN_WEB_UPDATE_TOKEN, the token for one-click dashboard updates: it has expired or been revoked. The token is optional, so this upgrade continues as if it were not set. One-click updates from the dashboard are off until you replace it: create a new fine-grained token, store it as LANCERLOGIN_WEB_UPDATE_TOKEN, then run Refresh web update credential. To keep updating with this workflow instead, delete the secret LANCERLOGIN_WEB_UPDATE_TOKEN, which also stops this warning.");
  // When GitHub could not be asked, nothing is known about the token, so the message does not claim it must be replaced.
  assert.match((await run({ status: "000" })).stdout, /continues as if it were not set\. It was not installed, and the dashboard keeps the token it already has\. Run Refresh web update credential later to install it\.$/m);
});

test("create stops before any change for an unusable optional token and says the token is optional", { skip: toolSkip(gnuDate) }, async (t) => {
  requireTool(gnuDate);
  const run = await credentialCheck(t);
  for (const { name, options, code, problem } of unusableTokens) {
    const result = await run({ operation: "create", ...options });
    assert.equal(result.status, 1, name); assert.equal(result.output, "", name);
    assert.doesNotMatch(result.stdout, /::warning /, name);
    const errors = result.stdout.split("\n").filter((line) => line.startsWith("::error "));
    assert.equal(errors.length, 1, name);
    assert.ok(errors[0].startsWith(`::error title=${code}::`), name);
    assert.match(errors[0], problem, name);
    assert.match(errors[0], / Create stopped before any change\. The token is optional: .*delete the secret(?: LANCERLOGIN_WEB_UPDATE_TOKEN)? (?:first )?to install without one-click updates/, name);
  }
  const selection = await run({ operation: "create", selection: "synthetic-selection", selectionStatus: "401" });
  assert.equal(selection.status, 1); assert.equal(selection.output, ""); assert.equal(selection.calls, "");
  assert.match(selection.stdout, /^::error title=selection_credential_rejected::GitHub rejected LANCERLOGIN_MODULE_SELECTION_TOKEN.* Create stopped before any change\. The token is optional: fix it, or delete the secret LANCERLOGIN_MODULE_SELECTION_TOKEN to install without dashboard plugin management, then run create again\.$/m);
});

test("an unusable plugin management token is left out while the dashboard update token is still installed", { skip: toolSkip(gnuDate) }, async (t) => {
  requireTool(gnuDate);
  const run = await credentialCheck(t);
  const expiry = "2026-11-05 00:00:00 UTC"; const iso = "2026-11-05T00:00:00.000Z";
  for (const operation of ["resume", "upgrade"]) {
    const rejected = await run({ operation, selection: "synthetic-selection", selectionStatus: "401", expiry });
    assert.equal(rejected.status, 0, operation);
    // The release's check and the later upload both run without the plugin token.
    assert.equal(rejected.calls, verifyCall(iso));
    assert.equal(rejected.output, `state=configured\nselection=skipped\nweb_update_expires_at=${iso}\nmodule_selection_expires_at=\n`);
    assert.match(rejected.stdout, new RegExp(`^::warning title=selection_credential_rejected::GitHub rejected LANCERLOGIN_MODULE_SELECTION_TOKEN, the token for dashboard plugin management: it has expired or been revoked\\. The token is optional, so this ${operation} continues as if it were not set, and the dashboard keeps the plugin management token it already has\\.`, "m"));
    assert.doesNotMatch(rejected.stdout, /::error /);
    // The release's own check refuses the plugin token: it is checked again without it.
    const refused = await run({ operation, selection: "synthetic-selection", expiry, nodeError: "selection_credential_access_denied", nodeErrorNeedsSelection: true });
    assert.equal(refused.status, 0, operation);
    assert.equal(refused.calls, verifyCall(iso, iso, "synthetic-selection") + verifyCall(iso));
    assert.match(refused.output, /^state=configured\nselection=skipped\n/);
    assert.match(refused.stdout, /^::warning title=selection_credential_access_denied::Fixed explanation of selection_credential_access_denied\. The token is optional/m);
    const noExpiry = await run({ operation, selection: "synthetic-selection", legacy: true, expiry, selectionStatus: "401" });
    assert.match(noExpiry.output, /^state=configured\nselection=skipped\n/);
  }
  // A dashboard update token that is unusable skips both, whatever the plugin token's state.
  const both = await run({ selection: "synthetic-selection", status: "401" });
  assert.equal(both.status, 0); assert.equal(both.output, "state=skipped\nreason=dispatch_credential_rejected\n");
});

test("conditions that are not about the optional tokens still stop every operation", { skip: toolSkip(gnuDate) }, async (t) => {
  requireTool(gnuDate);
  const run = await credentialCheck(t);
  for (const code of ["private_installation_required", "installation_slug_required", "private_repository_required"]) for (const operation of operations) {
    const result = await run({ operation, nodeError: code });
    assert.equal(result.status, 1, `${code}, ${operation}`); assert.equal(result.output, "");
    assert.match(result.stdout, new RegExp(`^::error title=${code}::Fixed explanation of ${code}\\.$`, "m"));
    assert.doesNotMatch(result.stdout, /::warning /);
  }
});

test("only a verified dashboard update token reaches the Worker", async () => {
  const steps = await installationSteps();
  // The check reads the secret; the upload is the only other step given it, and it runs only for state=configured.
  const withSecret = steps.filter((step) => step.includes("secrets.LANCERLOGIN_WEB_UPDATE_TOKEN"));
  assert.equal(withSecret.length, 2);
  assert.match(withSecret[0], /name: Check the optional dashboard update credential before any cloud mutation/);
  assert.match(withSecret[1], /name: Install or refresh the private dispatch credential[^\n]*\n\s+if: steps\.update-credential\.outputs\.state == 'configured'\n/);
  const check = runBlock(withSecret[0]);
  // state=configured is written once, after every check passed; skip_token ends the step first.
  assert.equal(check.match(/echo "state=configured"/g).length, 1);
  assert.ok(check.lastIndexOf("skip_token ") < check.indexOf('echo "state=configured"'));
  assert.match(check, /echo "state=skipped"\s+echo "reason=\$1"\s+\} >> "\$GITHUB_OUTPUT"\s+exit 0/);
});

test("installation checks the account, token permissions and exact Pages address before it deploys", async () => {
  const steps = await installationSteps();
  const preflight = stepNamed(steps, /name: Check the Cloudflare account and token permissions before any cloud mutation/);
  assert.ok(preflight > stepNamed(steps, /name: Verify the scoped token/) && preflight < stepNamed(steps, /name: Discover D1 resources/));
  for (const [path, permission] of [["/workers/scripts", "Workers Scripts: Edit"], ["/d1/database\\?per_page=1", "D1: Edit"], ["/pages/projects", "Cloudflare Pages: Edit"]]) {
    assert.match(steps[preflight], new RegExp(`require_read "${path}" "[^"]+" "${permission}"`));
  }
  assert.match(steps[preflight], /cf_get \/workers\/subdomain/);
  assert.match(steps[preflight], /::error title=workers_subdomain_required::/);
  assert.match(steps[preflight], /::error title=cloudflare_permission_missing::/);
  assert.doesNotMatch(steps[preflight], /--request|-X /, "only GET requests");
  const address = steps[stepNamed(steps, /name: Require the exact Pages address/)];
  assert.match(address, /pages\/projects\/\$INSTALLATION_SLUG-dashboard"/);
  assert.match(address, /if \[ "\$subdomain" != "\$INSTALLATION_SLUG-dashboard\.pages\.dev" \]; then/);
  assert.match(address, /::error title=pages_address_taken::[\s\S]*different slug/);
  // The exact address the Worker's allowed origin is built from.
  assert.match(await readFile("scripts/prepare-cloudflare-provision.mjs", "utf8"), /ALLOWED_ORIGIN: `https:\/\/\$\{slug\}-dashboard\.pages\.dev`/);
});

test("validation failures print coded error annotations that explain the fix", async () => {
  const steps = await installationSteps();
  const validation = steps[stepNamed(steps, /name: Validate deployment request/)];
  for (const code of ["operation_invalid", "installation_slug_invalid", "cloudflare_token_required", "account_token_required", "cloudflare_account_id_invalid", "setup_code_required"]) assert.match(validation, new RegExp(`::error title=${code}::`), code);
  assert.match(validation, /::error title=account_token_required::[^"]*Account API token[^"]*A user API token[^"]*Manage account > Account API tokens[^"]*"/);
  // The credential check prints the code it was given, or the one the release's script reported.
  for (const step of steps) for (const line of step.split("\n").filter((text) => text.includes('echo "::error'))) assert.match(line, /::error title=(?:[a-z][a-z0-9_]+|\$1|\$code)::/, line.trim());
  const workflows = await Promise.all(["provision-template", "upgrade-web", "refresh-web-update-credential"].map((name) => readFile(`.github/workflows/${name}.yml`, "utf8")));
  for (const text of [...workflows, await readFile("scripts/workflow-annotations.mjs", "utf8")]) assert.doesNotMatch(text, emDash);
});

test("resume re-applies the current setup code while no first Admin exists, and needs it only then", async () => {
  const steps = await installationSteps();
  const validation = steps[stepNamed(steps, /name: Validate deployment request/)];
  // Only create needs the setup code before the installation is inspected.
  assert.match(validation, /if \[ "\$INPUT_OPERATION" = "create" \] && \[ "\$\{#LANCERLOGIN_SETUP_CODE\}" -lt 16 \]; then/);
  assert.doesNotMatch(validation, /"\$INPUT_OPERATION" != "upgrade" \] && \[ "\$\{#LANCERLOGIN_SETUP_CODE\}" -lt 16/);
  const adminIndex = stepNamed(steps, /name: Check whether the first Admin exists/);
  const admin = steps[adminIndex];
  assert.ok(adminIndex > stepNamed(steps, /name: Check for resource collisions/) && adminIndex < stepNamed(steps, /name: Create Pages project/));
  assert.match(admin, /wrangler d1 execute "\$database" --remote --json --config \.provision\/wrangler\.json \\\s+--command "SELECT COUNT\(\*\) AS tables FROM sqlite_master WHERE type = 'table' AND name = 'installations'"/);
  assert.match(admin, /--command "SELECT COUNT\(\*\) AS installations FROM installations"/);
  for (const command of admin.match(/--command "[^"]+"/g)) assert.match(command, /^--command "SELECT /, "read-only queries only");
  assert.match(admin, /elif \[ "\$INPUT_OPERATION" != "upgrade" \] && \[ "\$admin" = "missing" \]; then[\s\S]*rotate=true/);
  assert.match(admin, /if \[ -n "\$reason" \] && \[ "\$\{#LANCERLOGIN_SETUP_CODE\}" -lt 16 \]; then\s+echo "::error title=setup_code_required::/);
  const rotationIndex = stepNamed(steps, /name: Apply the current setup code while no first Admin exists/);
  const rotation = steps[rotationIndex];
  assert.ok(rotationIndex > stepNamed(steps, /name: Deploy existing Worker API/));
  assert.match(rotation, /if: steps\.admin\.outputs\.rotate_setup_code == 'true'/);
  assert.match(rotation, /JSON\.stringify\(\{BOOTSTRAP_CODE_HASH:process\.env\.BOOTSTRAP_CODE_HASH\}\)[\s\S]*wrangler secret bulk --config \.provision\/wrangler\.json/);
  assert.doesNotMatch(rotation, /SESSION_KEY|INTEGRATION_KEY/, "only the setup code hash changes");
  // The same hash as the first upload.
  const hash = /BOOTSTRAP_CODE_HASH=\$\(printf '%s' "\$LANCERLOGIN_SETUP_CODE" \| openssl dgst -sha256 -binary \| openssl base64 -A \| tr '\+\/' '-_' \| tr -d '='\)/;
  assert.match(rotation, hash); assert.match(steps[stepNamed(steps, /name: Generate installation secrets/)], hash);
});

// The repository's own copy of the refresh script never changes after the repository is created, so the workflow runs the
// installed release's copy and falls back to its own only when that release cannot be resolved.
const refreshSteps = async () => stepsOf(await readFile(".github/workflows/refresh-web-update-credential.yml", "utf8")).slice(1);
test("Refresh web update credential runs the installed release's script, checked out from isriah/LancerLogin at its tag", async () => {
  const steps = await refreshSteps();
  const resolveIndex = stepNamed(steps, /name: Find the installed LancerLogin release/);
  const checkoutIndex = stepNamed(steps, /name: Check out the installed release's scripts/);
  const installIndex = stepNamed(steps, /npm ci --no-audit/);
  const runIndex = stepNamed(steps, /node scripts\/refresh-web-update-credential\.mjs\s*$/m);
  assert.ok(resolveIndex < checkoutIndex && checkoutIndex < installIndex && installIndex < runIndex);
  const resolveStep = steps[resolveIndex];
  assert.doesNotMatch(resolveStep, /secrets\./, "the installed release is found without any secret");
  // The release comes from the Worker's public /health at the fixed API origin, and must be a canonical release.
  assert.match(resolveStep, /new URL\(process\.env\.API_URL \?\? ""\)/);
  assert.match(resolveStep, /!url\.hostname\.startsWith\(`\$\{slug\}-api\.`\) \|\| !url\.hostname\.endsWith\("\.workers\.dev"\)/);
  assert.match(resolveStep, /fetch\(new URL\("\/health", url\), \{ redirect: "error"/);
  assert.ok(resolveStep.includes(String.raw`/^\d+\.\d+\.\d+(?:-beta\.\d+)?$/.test(health.releaseVersion)`), "canonical release versions only");
  // The tag must exist in the official repository; the checkout is pinned to its commit.
  assert.match(resolveStep, /git ls-remote --tags https:\/\/github\.com\/isriah\/LancerLogin "refs\/tags\/v\$version" "refs\/tags\/v\$version\^\{\}"/);
  assert.match(resolveStep, /grep -Eq '\^\[0-9a-f\]\{40\}\$'/);
  assert.match(resolveStep, /::warning title=installed_release_unresolved::[^\n]*this repository's own copy of the refresh script/);
  const checkout = steps[checkoutIndex];
  assert.match(checkout, /if: steps\.release\.outputs\.tag != ''/);
  assert.match(checkout, /repository: isriah\/LancerLogin\n\s+ref: \$\{\{ steps\.release\.outputs\.sha \}\}\n\s+path: lancerlogin-release\n\s+persist-credentials: false/);
  for (const index of [installIndex, runIndex]) assert.match(steps[index], /working-directory: \$\{\{ steps\.release\.outputs\.dir \}\}/);
  assert.doesNotMatch(steps[installIndex], /secrets\./);
  assert.deepEqual([...steps[runIndex].matchAll(/secrets\.([A-Z_]+)/g)].map((match) => match[1]), ["LANCERLOGIN_WEB_UPDATE_TOKEN", "LANCERLOGIN_MODULE_SELECTION_TOKEN", "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]);
});

test("without a readable installed release the refresh workflow falls back to the repository copy with a warning", { skip: toolSkip(bash) }, async (t) => {
  const shell = requireTool(bash);
  const script = runBlock((await refreshSteps()).find((step) => /name: Find the installed LancerLogin release/.test(step)));
  const root = await mkdtemp(join(tmpdir(), "lancerlogin-refresh-release-")); t.after(() => rm(root, { recursive: true, force: true }));
  const output = join(root, "output.txt"); await writeFile(output, "");
  // An API URL outside the installation's workers.dev origin is never fetched.
  for (const API_URL of ["", "https://other-api.example.workers.dev/", "http://example-club-api.example.workers.dev/"]) {
    await writeFile(output, "");
    const result = spawnSync(shell, ["-c", script], { env: bash.env({ API_URL, INSTALLATION_SLUG: "example-club", GITHUB_OUTPUT: output }), encoding: "utf8", windowsHide: true, timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /::warning title=installed_release_unresolved::/);
    assert.equal((await readFile(output, "utf8")).replace(/\r/g, ""), "dir=.\ntag=\nsha=\n");
  }
});
