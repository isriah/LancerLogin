import { expect, test, type Page, type Route } from "@playwright/test";
import { dashboardConformanceReferences } from "../apps/dashboard/src/design-conformance";
import { discovered } from "./release-discovery";
import { mockSetupStatus } from "./api-fixtures";

// The update action exists only while a newer release can be installed, and names it.
const updateAction = (page: Page) => page.getByRole("button", { name: /^Back up and update to / });
const pill = (page: Page) => page.locator(".web-update-pill");

test("Updates shows local information while the release feed stalls, then degrades and recovers", async ({ page }) => {
  await page.route("**/admin/update-info", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ releaseVersion: "0.15.0", workflowUrl: "https://github.example.test/actions/workflows/deploy.yml" }) }));
  await page.route("**/__lancerlogin-release", (route) => route.fulfill({ json: { releaseVersion: "0.15.0" } }));
  await page.route("**/admin/kiosks", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ kiosks: [{ id: "kiosk-1", name: "Front desk", active: 1, lastSeenAt: new Date().toISOString(), releaseVersion: "0.14.0" }] }) }));
  await page.route("**/admin/kiosks/kiosk-1/commands", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ commands: [] }) }));

  const stalledReleaseRoutes: Route[] = [];
  let releaseAvailable = false;
  let releaseAttempts = 0;
  let firstReleaseRequested!: () => void;
  const releaseRequested = new Promise<void>((resolve) => { firstReleaseRequested = resolve; });
  await page.route("**/admin/releases/latest", async (route) => {
    releaseAttempts += 1;
    if (!releaseAvailable) { stalledReleaseRoutes.push(route); firstReleaseRequested(); return; }
    await route.fulfill({ json: discovered({ tag_name: "v0.15.0", html_url: "https://github.example.test/releases/v0.15.0" }, await page.evaluate(() => Date.now())) });
  });

  await page.clock.install();
  await page.goto("/settings/updates");
  await releaseRequested;
  await expect(page.getByRole("heading", { name: "Updates" })).toBeVisible();
  await expect(page.getByText("0.15.0", { exact: true }).first()).toBeVisible();
  await expect(page.locator(".dashboard-loading-overlay")).toHaveCount(0);

  await expect(pill(page)).toHaveText("Checking…");
  await expect(updateAction(page)).toHaveCount(0);
  await page.waitForTimeout(100);
  releaseAvailable = true;
  await Promise.all(stalledReleaseRoutes.map((route) => route.fulfill({ status: 503, contentType: "application/json", body: "{}" })));
  await expect(page.getByRole("status").filter({ hasText: "Installed information is available" })).toBeVisible();
  await expect(pill(page)).toHaveText("Not confirmed");
  await expect(updateAction(page)).toHaveCount(0);

  await expect(page.getByRole("button", { name: "Check for updates", exact: true })).toBeDisabled();
  const attemptsBeforeCooldown = releaseAttempts;
  await page.clock.runFor(29_000);
  expect(releaseAttempts).toBe(attemptsBeforeCooldown);
  // Stop advancing once the retry starts so its real network response can settle
  // before another six seconds of simulated time fires the request timeout.
  for (let second = 0; second < 31 && releaseAttempts === attemptsBeforeCooldown; second++) await page.clock.runFor(1_000);
  await expect(pill(page)).toHaveText("Up to date");
  await expect(page.locator(".settings-notice")).toHaveCount(0);
  // The installed release's notes sit under Details.
  await expect(page.getByRole("link", { name: "Read release notes" })).toBeHidden();
  await page.locator(".web-update-details > summary").click();
  await expect(page.getByRole("link", { name: "Read release notes" })).toBeVisible();
  expect(releaseAttempts).toBeGreaterThan(stalledReleaseRoutes.length);
});

test("Updates keeps dashboard versions visible across responsive branded themes", async ({ page }, testInfo) => {
  const cases = [
    { width: 1280, height: 900, theme: "light" },
    { width: 1280, height: 900, theme: "dark" },
    { width: 390, height: 844, theme: "light" },
    { width: 390, height: 844, theme: "dark" },
  ];
  let installed = "0.21.0";
  await page.route("**/admin/update-info", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ releaseVersion: installed, workflowUrl: "https://github.example.test/actions/workflows/deploy.yml" }) }));
  await page.route("**/__lancerlogin-release", (route) => route.fulfill({ json: { releaseVersion: installed } }));
  await mockSetupStatus(page, { settings: { organizationName: "Reference Arts Collective", subtitle: "Shared operations", primaryColor: dashboardConformanceReferences.brand.primary, secondaryColor: dashboardConformanceReferences.brand.secondary, appearance: "dark", logoBackdrop: "auto", lateScanMinutes: 30 } });
  await page.route("**/admin/kiosks", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ kiosks: [{ id: "kiosk-1", name: "Front desk", active: 1, lastSeenAt: new Date().toISOString(), releaseVersion: "0.22.0" }] }) }));
  await page.route("**/admin/kiosks/kiosk-1/commands", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ commands: [{ id: "update-1", type: "install_latest", createdAt: "2026-09-05T12:00:00.000Z", completedAt: "2026-09-05T12:01:00.000Z", success: 1, requestedReleaseVersion: "v0.22.0", releaseVersionBefore: "0.21.0", resolutionStatus: "succeeded", resolvedReleaseVersion: "0.22.0", resolvedAt: "2026-09-05T12:02:00.000Z" }] }) }));
  await page.route("**/admin/releases/latest", (route) => route.fulfill({ json: discovered({ tag_name: "v0.23.0", html_url: "https://github.example.test/releases/v0.23.0" }) }));

  for (const item of cases) {
    await page.setViewportSize({ width: item.width, height: item.height });
    await page.addInitScript(({ theme }) => localStorage.setItem("lancerlogin-theme", theme), item);
    installed = "0.21.0";
    await page.goto("/settings/updates");
    await expect(page.locator(".app")).toHaveAttribute("data-theme", item.theme);
    await expect(page.locator(".app")).toHaveCSS("--primary", dashboardConformanceReferences.brand.primary);
    await expect(page.locator(".app")).toHaveCSS("--secondary", dashboardConformanceReferences.brand.secondary);
    const action = page.getByRole("button", { name: "Back up and update to 0.23.0" });
    await expect(action).toBeEnabled();
    await expect(pill(page)).toHaveText("Update available");
    await expect(page.locator("main h1")).toHaveCount(1);
    expect(await action.evaluate((element) => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    const checkAction = page.getByRole("button", { name: "Check for updates", exact: true });
    expect(await checkAction.evaluate((element) => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    await checkAction.focus();
    expect(await checkAction.evaluate((element) => getComputedStyle(element).outlineStyle)).not.toBe("none");
    await action.focus();
    expect(await action.evaluate((element) => getComputedStyle(element).outlineStyle)).not.toBe("none");
    await expect(page.getByRole("heading", { name: "Physical kiosk", exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    installed = "0.23.0";
    await page.reload();
    await expect(pill(page)).toHaveText("Up to date");
    await expect(action).toHaveCount(0);
    await expect(page.locator(".settings-notice")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    const dismiss = page.getByRole("button", { name: "Dismiss update notice" });
    if (await dismiss.isVisible()) await dismiss.click();
    await page.screenshot({ path: testInfo.outputPath(`current-${item.width}-${item.theme}.png`), fullPage: true });
  }
});

test("Settings Updates reads dashboard status without loading or mutating kiosks", async ({ page }) => {
  let kioskRequests = 0;
  await page.route("**/admin/kiosks**", route => { kioskRequests++; return route.fulfill({ json: { kiosks: [] } }); });
  await page.goto("/settings/updates");
  await expect(page.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Physical kiosk", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Update to latest/ })).toHaveCount(0);
  expect(kioskRequests).toBe(0);
});

for (const scenario of [
  { installed: "0.23.0", latest: "v0.23.0", pill: "Up to date" },
  { installed: "0.24.0", latest: "v0.23.0", pill: "Up to date", sentence: "No newer release on Stable. The newest Stable release, 0.23.0, is older than this installation." },
  { installed: "Unknown", latest: "v0.23.0", pill: "Needs attention", tone: "warning", message: "Deployment verification is incomplete" },
  { installed: "0.22.0", latest: "v0.23.0oops", pill: "Not confirmed", tone: "error", message: "could not be confirmed" },
  { installed: "0.22.0", latest: "v0.23.0-beta.1", pill: "Not confirmed", tone: "error", message: "could not be confirmed" },
]) {
  test(`Updates mutes dashboard action for ${scenario.installed} against ${scenario.latest}`, async ({ page }) => {
    await page.route("**/admin/update-info", (route) => route.fulfill({ json: { releaseVersion: scenario.installed, workflowUrl: "https://github.example.test/actions/workflows/deploy.yml" } }));
    await page.route("**/__lancerlogin-release", (route) => route.fulfill({ json: { releaseVersion: scenario.installed } }));
    await page.route("**/admin/kiosks", (route) => route.fulfill({ json: { kiosks: [] } }));
    await page.route("**/admin/releases/latest", (route) => route.fulfill({ json: discovered({ tag_name: scenario.latest }) }));
    let backups = 0;
    await page.route("**/admin/data/backup?scope=installation", (route) => { backups++; return route.fulfill({ body: "{}" }); });
    await page.goto("/settings/updates");
    await expect(pill(page)).toHaveText(scenario.pill);
    const status = page.locator(".settings-notice");
    // Problems keep a page notice; a healthy installation has none, and no "newer than published" banner.
    if (scenario.message) { await expect(status).toHaveAttribute("data-tone", scenario.tone!); await expect(status).toContainText(scenario.message); }
    else await expect(status).toHaveCount(0);
    if (scenario.sentence) await expect(page.locator(".web-update-relation")).toHaveText(scenario.sentence);
    else await expect(page.locator(".web-update-relation")).toHaveCount(0);
    // Nothing newer to install: no Available box, no release notes and no update action.
    await expect(page.locator(".version-grid")).not.toContainText("Available");
    await expect(page.locator(".web-update-card > .web-update-notes")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Back up/ })).toHaveCount(0);
    expect(backups).toBe(0);
  });
}


test("release checks share15-minute cache across reloads while local status polls, and keyboard manual checks coalesce", async ({ page }) => {
  let installedReads = 0; let releaseReads = 0; let tag = "v0.23.0"; const pending: Route[] = []; let stall = false;
  await page.route("**/admin/update-info", (route) => { installedReads++; return route.fulfill({ json: { releaseVersion: "0.22.0", workflowUrl: "https://github.example.test/deploy" } }); });
  await page.route("**/__lancerlogin-release", (route) => route.fulfill({ json: { releaseVersion: "0.22.0" } }));
  await page.route("**/admin/kiosks", (route) => route.fulfill({ json: { kiosks: [] } }));
  await page.route("**/admin/releases/latest", async (route) => { releaseReads++; if (stall) { pending.push(route); return; } return route.fulfill({ json: discovered({ tag_name: tag }, await page.evaluate(() => Date.now())) }); });
  await page.clock.install(); await page.goto("/settings/updates");
  await expect(pill(page)).toHaveText("Update available"); expect(releaseReads).toBe(1);
  const initialInstalledReads = installedReads;
  await page.clock.runFor(60_000); expect(releaseReads).toBe(1); expect(installedReads).toBeGreaterThan(initialInstalledReads);
  await page.reload(); await expect(pill(page)).toHaveText("Update available"); expect(releaseReads).toBe(1);
  stall = true; tag = "v0.24.0";
  const check = page.getByRole("button", { name: "Check for updates", exact: true }); await check.focus(); await page.keyboard.press("Enter");
  await expect.poll(() => pending.length).toBe(1); await expect(page.getByRole("button", { name: "Checking for updates…", exact: true })).toBeDisabled();
  await page.keyboard.press("Enter"); expect(releaseReads).toBe(2);
  await pending[0].fulfill({ json: discovered({ tag_name: tag }, await page.evaluate(() => Date.now())) }); await expect(page.locator(".version-grid").first()).toContainText("0.24.0");
  await expect(check).toBeEnabled(); await expect(page.locator("#release-check-status")).toContainText("Last successful check");
  await page.clock.runFor(14 * 60_000); expect(releaseReads).toBe(2);
  stall = false; await page.clock.runFor(91_000); await expect.poll(() => releaseReads).toBe(3);
});
test("Check for updates asks the server to read GitHub now and shows when GitHub was read", async ({ page }) => {
  const queries: string[] = [];
  await page.route("**/admin/update-info", (route) => route.fulfill({ json: { releaseVersion: "0.22.0", workflowUrl: "https://github.example.test/deploy" } }));
  await page.route("**/__lancerlogin-release", (route) => route.fulfill({ json: { releaseVersion: "0.22.0" } }));
  await page.route("**/admin/kiosks", (route) => route.fulfill({ json: { kiosks: [] } }));
  await page.route(/\/admin\/releases\/latest(\?.*)?$/, async (route) => {
    const url = new URL(route.request().url()); queries.push(url.search);
    const now = await page.evaluate(() => Date.now());
    // The server answers a forced check within its one-minute floor with the answer it read 20 seconds ago.
    return route.fulfill({ json: { ...discovered({ tag_name: "v0.23.0" }, now), ...(url.search ? { checkedAgeMs: 20_000 } : {}) } });
  });
  await page.goto("/settings/updates");
  await expect(pill(page)).toHaveText("Update available");
  expect(queries).toEqual([""]);
  await page.getByRole("button", { name: "Check for updates", exact: true }).click();
  await expect.poll(() => queries).toEqual(["", "?refresh=now"]);
  const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem("lancerlogin-release-cache-v3:stable") ?? "{}") as { checkedAt?: number; attemptedAt?: number });
  await expect.poll(async () => { const value = await saved(); return (value.attemptedAt ?? 0) - (value.checkedAt ?? 0); }).toBe(20_000);
  const { checkedAt } = await saved();
  const read = await page.evaluate((at) => new Date(at).toLocaleString(), checkedAt!);
  await expect(page.locator("#release-check-status")).toContainText(`Last successful check ${read}.`);
});

test("rate-limit cooldown persists on reload and stale data cannot queue an update", async ({ page }) => {
  let limited = false; let releases = 0; let commands = 0;
  await page.route("**/admin/update-info", (route) => route.fulfill({ json: { releaseVersion: "0.22.0", workflowUrl: "https://github.example.test/deploy" } }));
  await page.route("**/__lancerlogin-release", (route) => route.fulfill({ json: { releaseVersion: "0.22.0" } }));
  await page.route("**/admin/kiosks", (route) => route.fulfill({ json: { kiosks: [{ id: "kiosk-1", active: 1, name: "Front desk", lastSeenAt: new Date().toISOString(), releaseVersion: "0.22.0" }] } }));
  await page.route("**/admin/kiosks/kiosk-1/commands", (route) => { if (route.request().method() === "POST") commands++; return route.fulfill({ json: { commands: [] } }); });
  await page.route("**/admin/releases/latest", (route) => { releases++; return limited ? route.fulfill({ status: 429, json: { fresh: false, code: "rate_limited", retryAt: Date.now() + 3600_000 }, headers: { "retry-after": "3600" } }) : route.fulfill({ json: discovered({ tag_name: "v0.23.0" }) }); });
  await page.goto("/settings/updates"); await expect(page.getByRole("button", { name: "Back up and update to 0.23.0" })).toBeEnabled();
  limited = true; await page.getByRole("button", { name: "Check for updates", exact: true }).click();
  await expect(page.locator("#release-check-status")).toContainText("Previously checked release");
  await expect(page.getByRole("button", { name: "Check for updates", exact: true })).toBeDisabled();
  // Stale data offers nothing to install.
  await expect(updateAction(page)).toHaveCount(0);
  await expect(pill(page)).toHaveText("Not confirmed");
  await expect(page.getByRole("button", { name: /Update to latest/ })).toHaveCount(0);
  expect(releases).toBe(2); await page.reload();
  await expect(page.getByRole("button", { name: "Check for updates", exact: true })).toBeDisabled(); await expect(page.locator("#release-check-status")).toContainText("Next check after"); expect(releases).toBe(2);
  await expect(updateAction(page)).toHaveCount(0); expect(commands).toBe(0);
});

test("browser GitHub blocking and the old saved cooldown do not block API release discovery", async ({ page }) => {
  let githubReads = 0; let discoveries = 0;
  await page.route("https://api.github.com/**", (route) => { githubReads++; return route.abort("blockedbyclient"); });
  await page.addInitScript(() => localStorage.setItem("lancerlogin-release-cache-v1", JSON.stringify({ failures: 1, checkedAt: Date.now() - 60_000, attemptedAt: Date.now() - 30_000, retryAt: Date.now() + 3_600_000, release: { tag_name: "v1.0.3" } })));
  await page.route("**/admin/update-info", (route) => route.fulfill({ json: { releaseVersion: "1.0.3", workflowUrl: "https://github.example.test/private/actions/workflows/upgrade-web.yml" } }));
  await page.route("**/__lancerlogin-release", (route) => route.fulfill({ json: { releaseVersion: "1.0.3" } }));
  await page.route("**/admin/kiosks", (route) => route.fulfill({ json: { kiosks: [] } }));
  await page.route("**/admin/releases/latest", (route) => { discoveries++; return route.fulfill({ json: discovered({ tag_name: "v1.0.4" }) }); });
  await page.goto("/settings/updates");
  await expect(pill(page)).toHaveText("Update available");
  await expect(page.getByRole("button", { name: "Back up and update to 1.0.4" })).toBeEnabled();
  expect(discoveries).toBe(1); expect(githubReads).toBe(0);
});


test("small server clock skew keeps the update available across reloads and respects later cooldowns", async ({ page }) => {
  let discoveries = 0; let limited = false;
  await page.route("**/admin/update-info", (route) => route.fulfill({ json: { releaseVersion: "0.9.0", workflowUrl: "https://github.example.test/deploy" } }));
  await page.route("**/__lancerlogin-release", (route) => route.fulfill({ json: { releaseVersion: "0.9.0" } }));
  await page.route("**/admin/kiosks", (route) => route.fulfill({ json: { kiosks: [] } }));
  await page.route("**/admin/releases/latest", async (route) => {
    discoveries++;
    const now = await page.evaluate(() => Date.now());
    return limited
      ? route.fulfill({ status: 429, json: { fresh: false, code: "rate_limited", attemptedAt: now + 1_000, retryAt: now + 120_000 }, headers: { "retry-after": "120" } })
      : route.fulfill({ json: discovered({ tag_name: "v1.0.8" }, now + 24 * 60 * 60_000) });
  });
  await page.goto("/settings/updates");
  const action = page.getByRole("button", { name: "Back up and update to 1.0.8" });
  await expect(action).toBeEnabled();
  await expect(page.locator(".version-grid").first()).toContainText("1.0.8");
  await page.reload(); await expect(action).toBeEnabled(); expect(discoveries).toBe(1);
  limited = true;
  const check = page.getByRole("button", { name: "Check for updates", exact: true });
  await check.focus(); await page.keyboard.press("Enter");
  await expect(action).toHaveCount(0); await expect(check).toBeDisabled();
  await expect(page.locator("#release-check-status")).toContainText("Next check after");
  await page.reload(); await expect(check).toBeDisabled(); expect(discoveries).toBe(2);
});
