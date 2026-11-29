import test from "node:test";
import assert from "node:assert/strict";
import { createCachedRead, createSingleFlight, createReleaseCache, releaseCacheKey, releaseCacheTtlMs, ReleaseCheckError, fetchLatestRelease, latestReleaseUrl } from "../apps/dashboard/src/update-release.ts";
import { kioskUpdateState, type KioskUpdateCommand } from "../apps/dashboard/src/kiosk-update-status.ts";
import { canReloadWebUpdate, isCompletedWebUpdateHistory, deploymentLinks, diagnosticUrl, tokenCreationUrl, webUpdateError, webUpdateErrorLinks, webUpdateStatus, type WebUpdateRequest } from "../apps/dashboard/src/web-update.ts";
import { readFileSync } from "node:fs";

test("web updates require verified finalization and a newer verified target than the bundled version to reload", () => {
  const request = { state: "succeeded", targetTag: "v1.0.0", reloadReady: true, maintenance: false, errorCode: null } as WebUpdateRequest;
  assert.equal(canReloadWebUpdate(request, "0.24.0"), true);
  assert.equal(canReloadWebUpdate(request, "1.0.0"), false);
  assert.equal(canReloadWebUpdate(request, "1.2.3"), false);
  assert.equal(canReloadWebUpdate(request, "unknown"), false);
  assert.equal(canReloadWebUpdate({ ...request, targetTag: "v1.0.0-rc.1" }, "0.24.0"), false);
  assert.equal(canReloadWebUpdate({ ...request, reloadReady: false }, "0.24.0"), false);
  assert.equal(canReloadWebUpdate({ ...request, state: "verifying" }, "0.24.0"), false);
  assert.match(webUpdateStatus({ ...request, state: "recovery_required", maintenance: true }), /Recovery required.*writes are paused/);
  assert.match(webUpdateError("cooldown"), /GitHub or this installation.*provider limits may take longer/);
  assert.equal(diagnosticUrl("javascript:alert(1)"), undefined);
  assert.equal(diagnosticUrl("https://credential:secret@example.test/"), undefined);
});

test("every update error code has specific copy naming what failed and how to fix it", () => {
  const sources = ["apps/api/src/web-updates.ts", "apps/api/src/update-channel.ts", "apps/api/src/plugin-selection.ts"].map((path) => readFileSync(path, "utf8")).join("\n");
  const thrown = [...readFileSync("apps/api/src/web-updates.ts", "utf8").matchAll(/fail\(\d+, "([a-z_]+)"/g)].map((match) => match[1]!);
  const recorded = [...sources.matchAll(/error_code = '([a-z_]+)'|code = state === "recovery_required" \? "([a-z_]+)" : state === "failed" \? "([a-z_]+)"/g)].flatMap((match) => match.slice(1).filter(Boolean) as string[]);
  // Credential codes from plugin selection that also reach the update flow, and the controller's stage failures.
  const controller = ["preflight", "build", "maintenance", "checkpoint", "migrations", "api_deployment", "pages_deployment", "health"].map((stage) => `${stage}_failed`);
  const codes = new Set([...thrown, ...recorded, ...controller, "dispatch_ambiguous", "selection_credential_required", "selection_credential_expired", "selection_credential_rejected", "selection_credential_permission", "selection_invalid", "selection_unavailable", "superseded_by_later_release"]);
  for (const code of ["preflight_failed", "workflow_incomplete", "workflow_stopped_unchanged", "dispatch_credential_rejected", "dispatch_unresolved", "channel_changed"]) assert.ok(codes.has(code), code);
  const fallback = "fallback";
  for (const code of codes) {
    const message = webUpdateError(code, fallback);
    assert.notEqual(message, fallback, `${code} needs specific copy`);
    assert.doesNotMatch(message, /operator|maintainer|—/, `${code} names the fix instead of a role`);
  }
  for (const code of ["credential_required", "credential_expired", "credential_expiring", "dispatch_credential_rejected"]) {
    assert.match(webUpdateError(code), /LANCERLOGIN_WEB_UPDATE_TOKEN.*"Refresh web update credential"/);
    assert.deepEqual(webUpdateErrorLinks(code, "example/private-install").map((link) => link.href).slice(0, 3), [tokenCreationUrl, "https://github.com/example/private-install/settings/environments", "https://github.com/example/private-install/actions/workflows/refresh-web-update-credential.yml"]);
  }
  assert.match(webUpdateError("credential_required"), /"Install or upgrade LancerLogin" workflow with operation "upgrade"/);
  assert.match(webUpdateError("selection_credential_rejected"), /LANCERLOGIN_MODULE_SELECTION_TOKEN.*Contents: Read and write/);
  // Without a known repository only the token page can be linked; nothing is guessed.
  assert.deepEqual(webUpdateErrorLinks("credential_expired", null), [{ label: "Create a GitHub fine-grained token", href: tokenCreationUrl }]);
  assert.deepEqual(webUpdateErrorLinks("cooldown", "example/private-install"), []);
  assert.equal(deploymentLinks("bad/repo/path").environments, undefined);
  assert.equal(deploymentLinks("example/private-install").install, "https://github.com/example/private-install/actions/workflows/provision-template.yml");
});

test("latest release lookup aborts a stalled public feed within its bound", async () => {
  let requestedUrl = "";
  const stalledFetch = ((url: string | URL | Request, init?: RequestInit) => {
    requestedUrl = String(url);
    return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true }));
  }) as typeof fetch;

  await assert.rejects(fetchLatestRelease(stalledFetch, 10), /Latest release check timed out/);
  assert.equal(requestedUrl, latestReleaseUrl);
});

test("latest release lookup reports unavailable responses and accepts recovery", async () => {
  const unavailable = (async () => new Response("{}", { status: 503 })) as typeof fetch;
  await assert.rejects(fetchLatestRelease(unavailable, 50), /temporarily unavailable/);

  const recovered = (async () => Response.json({ fresh: true, checkedAt: 100_000, attemptedAt: 99_000, release: { tag_name: "v0.15.0", html_url: "https://example.test/release" } })) as typeof fetch;
  assert.deepEqual(await fetchLatestRelease(recovered, 50), { tag_name: "v0.15.0", html_url: "https://example.test/release", checkedAt: 100_000, attemptedAt: 99_000 });
});

test("single-flight refreshes do not overlap and allow a later retry", async () => {
  let calls = 0;
  let finish!: () => void;
  const refresh = createSingleFlight(() => {
    calls += 1;
    return new Promise<void>((resolve) => { finish = resolve; });
  });

  const first = refresh();
  const overlapping = refresh();
  assert.equal(first, overlapping);
  assert.equal(calls, 0);
  await Promise.resolve();
  assert.equal(calls, 1);
  finish();
  await first;

  const retry = refresh();
  await Promise.resolve();
  assert.equal(calls, 2);
  finish();
  await retry;
});

test("cached reads share one request, reuse success briefly, never cache failures and restart after invalidation", async () => {
  let time = 1_000; let calls = 0;
  const pending: Array<{ resolve: (value: number) => void; reject: (error: Error) => void }> = [];
  const read = createCachedRead(() => { calls += 1; return new Promise<number>((resolve, reject) => { pending.push({ resolve, reject }); }); }, 3_000, () => time);
  const first = read(); const overlapping = read();
  assert.equal(first, overlapping);
  await Promise.resolve(); assert.equal(calls, 1);
  pending.shift()!.resolve(1); assert.equal(await first, 1);
  time += 2_999; assert.equal(await read(), 1); assert.equal(calls, 1);
  time += 1; const expired = read(); await Promise.resolve(); assert.equal(calls, 2);
  pending.shift()!.resolve(2); assert.equal(await expired, 2);
  read.invalidate(); const fresh = read(); await Promise.resolve(); assert.equal(calls, 3);
  pending.shift()!.reject(new Error("unavailable")); await assert.rejects(fresh, /unavailable/);
  const retry = read(); await Promise.resolve(); assert.equal(calls, 4, "a failure is not reused");
  // A read started before invalidation cannot answer, or fill the cache for, reads made after it.
  read.invalidate(); const newer = read(); await Promise.resolve(); assert.equal(calls, 5); assert.notEqual(newer, retry);
  pending.shift()!.resolve(4); pending.shift()!.resolve(5);
  assert.equal(await retry, 4); assert.equal(await newer, 5); assert.equal(await read(), 5); assert.equal(calls, 5);
});

test("kiosk update reporting keeps terminal outcomes stable and distinguishes bounded failures", () => {
  const createdAt = "2026-09-05T12:00:00.000Z";
  const completedAt = "2026-09-05T12:01:00.000Z";
  const base: KioskUpdateCommand = { id: "update-1", type: "install_latest", createdAt, completedAt, success: 1, requestedReleaseVersion: "v0.22.0", releaseVersionBefore: "0.21.0" };
  const now = Date.parse("2026-09-05T12:20:00.000Z");

  assert.deepEqual(kioskUpdateState({ ...base, resolutionStatus: "succeeded", resolvedReleaseVersion: "0.22.0", resolvedAt: "2026-09-05T12:02:00.000Z" }, { lastSeenAt: "2026-09-05T12:06:00.000Z", releaseVersion: "0.23.0" }, now), { message: "Installed successfully. This kiosk now reports 0.22.0.", tone: "success" });
  assert.match(kioskUpdateState({ ...base, resolutionStatus: "mismatch", resolvedReleaseVersion: "0.23.0" }, { releaseVersion: "0.23.0" }, now).message, /restarted into 0\.23\.0, not requested 0\.22\.0/);
  assert.match(kioskUpdateState({ ...base, resolutionStatus: "unchanged", resolvedReleaseVersion: "0.21.0" }, { releaseVersion: "0.21.0" }, now).message, /still reports 0\.21\.0 instead of requested 0\.22\.0/);
  assert.match(kioskUpdateState({ ...base, success: 0, resultMessage: "Checksum verification failed" }, undefined, now).message, /Checksum verification failed/);
  assert.match(kioskUpdateState(base, { lastSeenAt: "2026-09-05T12:00:30.000Z", releaseVersion: "0.21.0" }, now).message, /has not returned online/);
  assert.match(kioskUpdateState(base, { lastSeenAt: "2026-09-05T12:06:00.000Z" }, now).message, /installed release is unknown/);
  assert.match(kioskUpdateState({ id: "expired", type: "install_latest", createdAt }, undefined, now).message, /did not receive this update request before it expired/);
});

// incomplete version data must never be classified as current.
test("dashboard release comparison rejects malformed versions and permits a stable catch-up from beta", async () => {
  const { hasComparableStableVersions } = await import("../apps/dashboard/src/update-release.ts");
  for (const installed of ["0.22.0", "v0.23.0", "0.24.0"]) {
    assert.equal(hasComparableStableVersions({ tag_name: "v0.23.0" }, installed), true);
  }
  for (const value of ["", "Unavailable", "0.23", "0.23.0oops", "01.23.0", "9007199254740992.0.0"]) {
    assert.equal(hasComparableStableVersions({ tag_name: value }, "0.22.0"), false);
    assert.equal(hasComparableStableVersions({ tag_name: "v0.23.0" }, value), false);
  }
  assert.equal(hasComparableStableVersions(undefined, "0.22.0"), false);
  assert.equal(hasComparableStableVersions({ tag_name: "v0.23.0-beta.1" }, "0.22.0"), false);
  assert.equal(hasComparableStableVersions({ tag_name: "v0.23.0" }, "0.23.0-beta.1"), true);
  assert.equal(hasComparableStableVersions({ tag_name: "v0.23.0-beta.2", prerelease: true, channel: "beta" }, "0.23.0-beta.1"), true);
  assert.equal(hasComparableStableVersions({ tag_name: "v0.23.0-beta.2", prerelease: false, channel: "beta" }, "0.23.0-beta.1"), false);
  assert.equal(hasComparableStableVersions({ tag_name: "v0.23.0", draft: true }, "0.22.0"), false);
  assert.equal(hasComparableStableVersions({ tag_name: "v0.23.0", prerelease: true }, "0.22.0"), false);
});

function memoryStorage() {
  const values = new Map<string, string>();
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
}
test("release cache coalesces consumers, persists success and forces a fresh check only on demand", async () => {
  let now = 100_000; let calls = 0; let finish!: (release: { tag_name: string }) => void;
  const storage = memoryStorage();
  const load = () => { calls++; return new Promise<{ tag_name: string }>((resolve) => { finish = resolve; }); };
  const cache = createReleaseCache({ load, now: () => now, storage: () => storage });
  const first = cache.check(); assert.equal(cache.check(true), first);
  await Promise.resolve(); assert.equal(calls, 1); finish({ tag_name: "v0.23.0" }); await first;
  now += 14 * 60_000; await cache.check(); assert.equal(calls, 1);
  const reloaded = createReleaseCache({ load, now: () => now, storage: () => storage });
  await reloaded.check(); assert.equal(calls, 1);
  const forced = reloaded.check(true); await Promise.resolve(); assert.equal(calls, 2); finish({ tag_name: "v0.24.0" }); await forced;
  now += releaseCacheTtlMs; const expired = reloaded.check(); await Promise.resolve(); assert.equal(calls, 3); finish({ tag_name: "v0.24.0" }); await expired;
});
test("rate-limit cooldown survives reload, rejects force and keeps stale release unconfirmed", async () => {
  let now = 100_000; let calls = 0; let fail = false; const storage = memoryStorage();
  const load = async () => { calls++; if (fail) throw new ReleaseCheckError("Unavailable", new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "3700", "retry-after": "120" } })); return { tag_name: "v0.23.0" }; };
  const cache = createReleaseCache({ load, now: () => now, storage: () => storage });
  await cache.check(); fail = true; await assert.rejects(cache.check(true));
  assert.equal(cache.snapshot().fresh, false); assert.equal(cache.snapshot().release?.tag_name, "v0.23.0"); assert.equal(cache.snapshot().retryAt, 220_000);
  const reloaded = createReleaseCache({ load, now: () => now, storage: () => storage });
  await assert.rejects(reloaded.check(true)); assert.equal(calls, 2); assert.equal(reloaded.snapshot().fresh, false);
  now = 220_000; fail = false; await reloaded.check(true); assert.equal(calls, 3); assert.equal(reloaded.snapshot().fresh, true);
});
test("relative Retry-After seconds are honored while absolute provider clocks cannot extend browser cooldown", async () => {
  const now = 1_000_000;
  for (const [status, headers, expected] of [
    [429, { "retry-after": "120" }, now + 120_000],
    [429, { "retry-after": new Date(now + 180_000).toUTCString() }, now + 30_000],
    [403, { "x-ratelimit-reset": "9000", "x-ratelimit-remaining": "1" }, now + 30_000],
  ] as const) {
    const cache = createReleaseCache({ now: () => now, storage: () => memoryStorage(), load: async () => { throw new ReleaseCheckError("Unavailable", new Response("{}", { status, headers })); } });
    await assert.rejects(cache.check()); assert.equal(cache.snapshot().retryAt, expected);
  }
});
test("transient failures back off increasingly to a bounded15minutes and success resets the sequence", async () => {
  let now = 100_000; let calls = 0; let failing = true;
  const cache = createReleaseCache({ now: () => now, storage: () => memoryStorage(), load: async () => { calls++; if (failing) throw new Error("Offline"); return { tag_name: "v0.23.0" }; } });
  for (const delay of [30_000, 60_000, 120_000, 240_000, 480_000, 900_000, 900_000]) {
    await assert.rejects(cache.check(true)); assert.equal(cache.snapshot().retryAt, now + delay);
    await assert.rejects(cache.check(true)); now += delay;
  }
  assert.equal(calls, 7); failing = false; await cache.check(); failing = true; await assert.rejects(cache.check(true)); assert.equal(cache.snapshot().retryAt, now + 30_000);
});
test("malformed storage, invalid releases, unsafe notes and storage failures cannot assert current", async () => {
  for (const raw of ["{", JSON.stringify({ failures: 0, checkedAt: 90_000, release: { tag_name: "v0.23.0oops" } })]) {
    const storage = memoryStorage(); storage.setItem(releaseCacheKey, raw);
    const cache = createReleaseCache({ now: () => 100_000, storage: () => storage, load: async () => ({ tag_name: "invalid" }) });
    assert.equal(cache.snapshot().fresh, false); await assert.rejects(cache.check(), /could not be confirmed/); assert.equal(cache.snapshot().fresh, false);
  }
  const shiftedClockStorage = memoryStorage(); shiftedClockStorage.setItem(releaseCacheKey, JSON.stringify({ failures: 0, checkedAt: 900_000, release: { tag_name: "v0.23.0" } }));
  const shiftedClock = createReleaseCache({ now: () => 100_000, storage: () => shiftedClockStorage, load: async () => ({ tag_name: "invalid" }) });
  assert.equal(shiftedClock.snapshot().checkedAt, 100_000); assert.equal(shiftedClock.snapshot().fresh, true);
  const cache = createReleaseCache({ now: () => 100_000, storage: () => { throw new Error("Denied"); }, load: async () => ({ tag_name: "v0.23.0", html_url: "javascript:alert(1)" }) });
  assert.deepEqual(await cache.check(), { tag_name: "v0.23.0" }); assert.equal(cache.snapshot().fresh, true);
});

test("existing cache instances adopt another view's persisted success and cooldown before checking", async () => {
  let now = 100_000; let calls = 0; let failing = false; const storage = memoryStorage();
  const load = async () => { calls++; if (failing) throw new ReleaseCheckError("Unavailable", new Response("{}", { status: 429, headers: { "retry-after": "120" } })); return { tag_name: "v0.23.0" }; };
  const first = createReleaseCache({ now: () => now, storage: () => storage, load });
  const second = createReleaseCache({ now: () => now, storage: () => storage, load });
  await first.check(); await second.check(); assert.equal(calls, 1);
  failing = true; await assert.rejects(first.check(true));
  second.sync(); assert.equal(second.snapshot().fresh, false); await assert.rejects(second.check(true)); assert.equal(calls, 2);
  now += 120_000; failing = false; await second.check(); first.sync(); assert.equal(first.snapshot().fresh, true);
});

test("successful same-origin discovery uses browser receipt time while failed envelopes cannot confirm", async () => {
  const cache = createReleaseCache({ now: () => 1_000_000, storage: () => memoryStorage(), load: async () => ({ tag_name: "v1.0.4", checkedAt: 900_000 }) });
  await cache.check(); assert.equal(cache.snapshot().checkedAt, 1_000_000);
  const stale = createReleaseCache({ now: () => 1_000_000, storage: () => memoryStorage(), load: async () => ({ tag_name: "v1.0.4", checkedAt: 100_000 }) });
  await stale.check(); assert.equal(stale.snapshot().checkedAt, 1_000_000); assert.equal(stale.snapshot().fresh, true);
  await assert.rejects(fetchLatestRelease(async () => Response.json({ fresh: false, checkedAt: 900_000, release: { tag_name: "v1.0.4" } })), /temporarily unavailable/);
});

test("failed discovery keeps stale metadata unconfirmed and schedules cooldown from browser receipt time", async () => {
  let now = 1_000_000; let calls = 0; const storage = memoryStorage();
  const load = async () => {
    calls++;
    return fetchLatestRelease(async () => Response.json({ fresh: false, release: { tag_name: "v1.0.4" }, checkedAt: 100_000, attemptedAt: 900_000, retryAt: 1_120_000, code: "rate_limited" }, { status: 429, headers: { "retry-after": "120" } }));
  };
  const cache = createReleaseCache({ now: () => now, storage: () => storage, load });
  await assert.rejects(cache.check());
  assert.equal(cache.snapshot().checkedAt, undefined); assert.equal(cache.snapshot().attemptedAt, 1_000_000);
  assert.equal(cache.snapshot().retryAt, 1_120_000); assert.equal(cache.snapshot().code, "rate_limited"); assert.equal(cache.snapshot().fresh, false);
  const reloaded = createReleaseCache({ now: () => now, storage: () => storage, load });
  assert.match(reloaded.snapshot().error!, /rate limited/); await assert.rejects(reloaded.check(true)); assert.equal(calls, 1);
  now = 1_120_000;
  await assert.rejects(reloaded.check()); assert.equal(calls, 2);
});

test("only Check for updates asks the server to read GitHub now", async () => {
  const urls: string[] = [];
  const fetcher = (async (url: string | URL | Request) => { urls.push(String(url)); return Response.json({ fresh: true, checkedAt: 1, release: { tag_name: "v1.0.4" } }); }) as typeof fetch;
  await fetchLatestRelease(fetcher, 50); await fetchLatestRelease(fetcher, 50, "stable", true);
  assert.deepEqual(urls, [latestReleaseUrl, `${latestReleaseUrl}?refresh=now`]);
  const refreshes: boolean[] = [];
  const cache = createReleaseCache({ now: () => 100_000, storage: () => memoryStorage(), load: async (refresh) => { refreshes.push(refresh); return { tag_name: "v1.0.4" }; } });
  await cache.check(); await cache.check(true); await cache.check(true, true);
  assert.deepEqual(refreshes, [false, false, true], "automatic and reconciling checks never force the server");
  // The updates page's button is the one caller that refreshes.
  const page = readFileSync("apps/dashboard/src/updates-page.tsx", "utf8");
  assert.equal([...page.matchAll(/release\.check\(true, true\)/g)].length, 1);
  assert.match(page, /onClick=\{\(\) => void release\.check\(true, true\)/);
});

test("Last successful check is when the server last read GitHub, measured as a duration", async () => {
  const now = 1_000_000;
  for (const [checkedAgeMs, expected] of [[40_000, 960_000], [0, now], [-5, now], [Infinity, now], [undefined, now], [10 * releaseCacheTtlMs, now - releaseCacheTtlMs]] as const) {
    const cache = createReleaseCache({ now: () => now, storage: () => memoryStorage(), load: async () => ({ tag_name: "v1.0.4", checkedAt: 5, checkedAgeMs }) });
    await cache.check(); assert.equal(cache.snapshot().checkedAt, expected); assert.equal(cache.snapshot().attemptedAt, now);
  }
  const reported = await fetchLatestRelease(async () => Response.json({ fresh: true, checkedAt: 5, checkedAgeMs: 30_000, release: { tag_name: "v1.0.4" } }), 50);
  assert.equal(reported.checkedAgeMs, 30_000);
  // An answer the server has held for 14 minutes stays fresh here for only the remaining minute.
  let clock = now; let calls = 0;
  const aged = createReleaseCache({ now: () => clock, storage: () => memoryStorage(), load: async () => { calls++; return { tag_name: "v1.0.4", checkedAgeMs: 14 * 60_000 }; } });
  await aged.check(); clock += 60_000 - 1; await aged.check(); assert.equal(calls, 1);
  clock++; await aged.check(); assert.equal(calls, 2);
});

test("during a failure cooldown Check for updates may ask again once the server's refresh time passes", async () => {
  let now = 1_000_000; let calls = 0; let failing = true; const storage = memoryStorage(); const refreshes: boolean[] = [];
  const load = async (refresh: boolean) => {
    calls++; refreshes.push(refresh);
    if (!failing) return { tag_name: "v1.0.5" };
    return fetchLatestRelease(async () => Response.json({ fresh: false, code: "network", refreshAfterMs: 60_000, release: { tag_name: "v1.0.4" } }, { status: 503, headers: { "retry-after": "900" } }));
  };
  const cache = createReleaseCache({ now: () => now, storage: () => storage, load });
  await assert.rejects(cache.check());
  assert.equal(cache.snapshot().retryAt, now + 900_000); assert.equal(cache.snapshot().refreshAt, now + 60_000);
  now += 59_999; await assert.rejects(cache.check(true, true)); await assert.rejects(cache.check(true)); assert.equal(calls, 1);
  now++;
  // The refresh time survives a reload; automatic checks still wait for retryAt.
  const reloaded = createReleaseCache({ now: () => now, storage: () => storage, load });
  assert.equal(reloaded.snapshot().refreshAt, now); await assert.rejects(reloaded.check(true)); assert.equal(calls, 1);
  failing = false; assert.equal((await reloaded.check(true, true)).tag_name, "v1.0.5"); assert.equal(calls, 2);
  assert.deepEqual(refreshes, [false, true]); assert.equal(reloaded.snapshot().refreshAt, undefined); assert.equal(reloaded.snapshot().retryAt, undefined);
  // Without a server refresh time (no web-update credential, or GitHub's own cooldown) the button waits like before.
  failing = true;
  const plain = createReleaseCache({ now: () => now, storage: () => memoryStorage(), load: async () => { throw new ReleaseCheckError("Unavailable", new Response("{}", { status: 429, headers: { "retry-after": "600" } }), { code: "rate_limited" }); } });
  await assert.rejects(plain.check(true, true)); assert.equal(plain.snapshot().refreshAt, undefined);
  now += 300_000; await assert.rejects(plain.check(true, true), /Unavailable|rate limited/);
  // A server refresh time never extends past the automatic retry.
  const capped = createReleaseCache({ now: () => now, storage: () => memoryStorage(), load: async () => { throw new ReleaseCheckError("Unavailable", new Response("{}", { status: 503, headers: { "retry-after": "60" } }), { code: "network", refreshAfterMs: 600_000 }); } });
  await assert.rejects(capped.check()); assert.equal(capped.snapshot().refreshAt, capped.snapshot().retryAt);
});

test("old direct-browser cooldown cannot prevent same-origin discovery", async () => {
  const storage = memoryStorage(); let calls = 0;
  storage.setItem("lancerlogin-release-cache-v1", JSON.stringify({ failures: 1, checkedAt: 90_000, attemptedAt: 95_000, retryAt: 3_700_000, release: { tag_name: "v1.0.3" } }));
  const cache = createReleaseCache({ now: () => 100_000, storage: () => storage, load: async () => { calls++; return { tag_name: "v1.0.4" }; } });
  assert.equal((await cache.check()).tag_name, "v1.0.4"); assert.equal(calls, 1);
});


test("small server clock differences confirm releases without extending freshness", async () => {
  for (const aheadBy of [1, 150, 1_000, 60_000]) {
    let now = 1_000_000; let calls = 0; const storage = memoryStorage();
    const load = async () => { calls++; return { tag_name: "v1.2.2", checkedAt: now + aheadBy, attemptedAt: now + aheadBy }; };
    const cache = createReleaseCache({ now: () => now, storage: () => storage, load });
    await cache.check();
    assert.equal(cache.snapshot().fresh, true);
    assert.equal(cache.snapshot().checkedAt, now);
    assert.equal(cache.snapshot().attemptedAt, now);
    const reloaded = createReleaseCache({ now: () => now, storage: () => storage, load });
    await reloaded.check(); assert.equal(calls, 1);
    now += releaseCacheTtlMs - 1; assert.equal(reloaded.snapshot().fresh, true);
    now++; assert.equal(reloaded.snapshot().fresh, false);
  }
});

test("server clock values never reject an otherwise valid same-origin release", async () => {
  const now = 1_000_000;
  for (const checkedAt of [now + 60_001, now - releaseCacheTtlMs, NaN, Infinity, 0, now + 0.5]) {
    const cache = createReleaseCache({ now: () => now, storage: () => memoryStorage(), load: async () => ({ tag_name: "v1.2.2", checkedAt }) });
    await cache.check();
    assert.equal(cache.snapshot().checkedAt, now); assert.equal(cache.snapshot().fresh, true);
  }
});


test("completed requests cannot override newer installations or conceal active recovery", () => {
  const request = { state: "succeeded", targetTag: "v1.2.1", reloadReady: true, maintenance: false } as WebUpdateRequest;
  assert.equal(isCompletedWebUpdateHistory(request, "1.2.3", "1.2.3"), true);
  assert.equal(isCompletedWebUpdateHistory(request, "1.2.3", "1.2.0"), true);
  assert.equal(canReloadWebUpdate(request, "1.2.0", "1.2.3"), false);
  assert.equal(isCompletedWebUpdateHistory(request, "1.2.1", "1.2.1"), true);
  assert.equal(isCompletedWebUpdateHistory(request, "1.2.1", "1.2.0"), false);
  assert.equal(isCompletedWebUpdateHistory(request, "1.2.0", "1.2.0"), false);
  assert.equal(isCompletedWebUpdateHistory(request, "unknown", "1.2.3"), false);
  for (const state of ["prepared", "running", "verifying", "failed", "recovery_required", "expired"] as const) {
    assert.equal(isCompletedWebUpdateHistory({ ...request, state }, "1.2.3", "1.2.3"), false);
  }
  assert.equal(isCompletedWebUpdateHistory({ ...request, reloadReady: false }, "1.2.3", "1.2.3"), false);
  assert.equal(isCompletedWebUpdateHistory({ ...request, maintenance: true }, "1.2.3", "1.2.3"), false);
});

test("release notes stay attached to their discovered version across cache reload and remain bounded", async () => {
  const storage = memoryStorage();
  const body = "<img src=x onerror=alert('unsafe')>" + "x".repeat(32_000);
  const load = async () => ({ tag_name: "v1.2.3", body });
  const cache = createReleaseCache({ load, now: () => 100_000, storage: () => storage });
  assert.equal((await cache.check()).body, body.slice(0, 32_000));
  const restored = createReleaseCache({ load, now: () => 100_000, storage: () => storage });
  assert.deepEqual(await restored.check(), { tag_name: "v1.2.3", body: body.slice(0, 32_000) });
});

test("credential setup is numbered steps naming the repository, permission, secret and workflow, each with its page", async () => {
  const { credentialSteps, permissionSteps, missingRepositoryPermission, repositoryPermissions } = await import("../apps/dashboard/src/web-update.ts");
  const selection = credentialSteps("selection", "example/private-install");
  assert.equal(selection.length, 6);
  assert.deepEqual(selection.map((step) => step.link?.href), [tokenCreationUrl, undefined, undefined, undefined, "https://github.com/example/private-install/settings/environments", "https://github.com/example/private-install/actions/workflows/refresh-web-update-credential.yml"]);
  assert.match(selection[1]!.text, /Resource owner to example\. .*Only select repositories and pick private-install\./);
  assert.match(selection[2]!.text, /set Contents to Read and write\. Use a different token from the dashboard update token \(LANCERLOGIN_WEB_UPDATE_TOKEN\)/);
  assert.match(selection[4]!.text, /production environment.*environment secret named LANCERLOGIN_MODULE_SELECTION_TOKEN/);
  assert.match(selection[5]!.text, /Refresh web update credential/);
  const dispatch = credentialSteps("dispatch", "example/private-install");
  assert.match(dispatch[2]!.text, /set Actions to Read and write\.$/); assert.match(dispatch[4]!.text, /LANCERLOGIN_WEB_UPDATE_TOKEN/);
  // Without a valid repository the steps still read, without links into it.
  assert.deepEqual(credentialSteps("selection", "not a repository").map((step) => Boolean(step.link)), [true, false, false, false, false, false]);
  assert.match(permissionSteps(repositoryPermissions)[1]!.text, /set Contents, Pull requests and Workflows to Read and write/);
  assert.match(permissionSteps(["workflows"])[1]!.text, /set Workflows to Read and write/);
  assert.equal(missingRepositoryPermission("repository_files_pull_requests_permission"), "pull_requests");
  assert.equal(missingRepositoryPermission("provider_unavailable"), undefined);
});

test("every refresh failure code has a plain explanation; an unexplained failure suggests updating repository files", async () => {
  const { refreshFailureCodes, refreshFailureText } = await import("../apps/dashboard/src/web-update.ts");
  const { credentialHelp } = await import("../scripts/refresh-web-update-credential.mjs");
  for (const code of Object.keys(credentialHelp())) assert.ok(refreshFailureCodes.includes(code), code);
  const run = { state: "failed", runUrl: null, finishedAt: null, failedStep: null } as const;
  assert.match(refreshFailureText({ ...run, code: "dispatch_credential_access_denied", reason: "coded" }), /cannot read the deployment repository/);
  assert.match(refreshFailureText({ ...run, code: "future_code", reason: "coded" }), /failed with the code future_code/);
  assert.match(refreshFailureText({ ...run, code: null, reason: "unexplained" }), /older copy of the refresh workflow\. Use Update repository files/);
  assert.doesNotMatch(refreshFailureText({ ...run, code: null, reason: "unexplained" }, true), /Update repository files/);
  assert.match(refreshFailureText({ ...run, code: null, reason: "unreadable", failedStep: "npm ci" }), /at the step "npm ci"\. To see the reason here, add Checks: Read-only/);
  for (const code of refreshFailureCodes) assert.doesNotMatch(refreshFailureText({ ...run, code, reason: "coded" }), /—/);
});

test("the update card reloads by itself once per verified request, and only when it can remember that across the reload", async () => {
  const { autoReloadKey, claimAutoReload } = await import("../apps/dashboard/src/web-update.ts");
  const stored = new Map<string, string>(); const memory = { read: (key: string) => stored.get(key) ?? null, write: (key: string, value: string) => { stored.set(key, value); } };
  assert.equal(claimAutoReload("request-a", memory), true); assert.equal(stored.get(autoReloadKey), "request-a");
  // The same request never reloads the tab again, however often the card asks.
  assert.equal(claimAutoReload("request-a", memory), false); assert.equal(claimAutoReload("request-a", memory), false);
  // A later verified request reloads once too.
  assert.equal(claimAutoReload("request-b", memory), true); assert.equal(claimAutoReload("request-b", memory), false);
  // Blocked storage cannot remember the reload, so the card keeps its Reload updated dashboard button instead of looping.
  const blocked = { read: () => null, write: () => { /* Storage is unavailable. */ } };
  assert.equal(claimAutoReload("request-c", blocked), false); assert.equal(claimAutoReload("", memory), false);
});

test("a parent's start signal starts the update card once, waits only for the first status read and is otherwise dropped", async () => {
  const { startSignalAction } = await import("../apps/dashboard/src/web-update.ts");
  // The value the card mounts with, and any value not above the last handled one, does nothing.
  assert.equal(startSignalAction(undefined, 0, true, false), "ignore");
  assert.equal(startSignalAction(2, 2, true, false), "ignore");
  assert.equal(startSignalAction(1, 2, true, false), "ignore");
  assert.equal(startSignalAction(3, 2, true, false), "start");
  // The card's first status read has not answered: start once it has and the button is enabled.
  assert.equal(startSignalAction(3, 2, false, true), "wait");
  assert.equal(startSignalAction(3, 2, true, false), "start");
  // The card simulates its signal handling: a dropped signal is handled, so it never starts the flow later.
  const run = (steps: Array<{ startable: boolean; loading?: boolean }>, signal = 3) => {
    let handled = 2; const actions: string[] = [];
    for (const step of steps) { const action = startSignalAction(signal, handled, step.startable, step.loading ?? false); actions.push(action); if (action === "start" || action === "drop") handled = signal; }
    return actions;
  };
  // A signal while the card is Ready to update, then Cancel returns it to its first step: it must not restart.
  assert.deepEqual(run([{ startable: false }, { startable: true }]), ["drop", "ignore"]);
  // A signal while Ready, then the prepared request expires and the first button comes back: it must not prepare.
  assert.deepEqual(run([{ startable: false }, { startable: false }, { startable: true }]), ["drop", "ignore", "ignore"]);
  // A signal while an error (or another request, or a backup in progress) blocks the button is dropped, not kept.
  assert.deepEqual(run([{ startable: false }, { startable: true }]), ["drop", "ignore"]);
  // A signal during the first status read waits only for that read.
  assert.deepEqual(run([{ startable: false, loading: true }, { startable: true }]), ["wait", "start"]);
  assert.deepEqual(run([{ startable: false, loading: true }, { startable: false }, { startable: true }]), ["wait", "drop", "ignore"]);
});

test("the update card never reloads by itself while a dialog is open or a field has focus", async () => {
  const { autoReloadAllowed } = await import("../apps/dashboard/src/web-update.ts");
  const view = (active: { tagName: string; isContentEditable?: boolean } | null, dialog = false) => ({ activeElement: active as Element | null, querySelector: () => (dialog ? {} as Element : null) });
  assert.equal(autoReloadAllowed(view(null)), true);
  assert.equal(autoReloadAllowed(view({ tagName: "BODY" })), true);
  assert.equal(autoReloadAllowed(view({ tagName: "BUTTON" })), true);
  for (const tagName of ["INPUT", "TEXTAREA", "SELECT"]) assert.equal(autoReloadAllowed(view({ tagName })), false, tagName);
  assert.equal(autoReloadAllowed(view({ tagName: "DIV", isContentEditable: true })), false);
  assert.equal(autoReloadAllowed(view({ tagName: "BODY" }, true)), false, "an open dialog");
});

test("a prepared update's status says nothing changes until its backup is saved and confirmed", () => {
  const request = { state: "prepared", targetTag: "v1.0.0", maintenance: false, errorCode: null, mode: "release" } as WebUpdateRequest;
  assert.equal(webUpdateStatus(request), "Update to v1.0.0. Update prepared. Nothing changes until you confirm that you saved its backup.");
  assert.match(webUpdateStatus({ ...request, mode: "modules" }), /^Module changes for v1\.0\.0\. Update prepared\./);
});
