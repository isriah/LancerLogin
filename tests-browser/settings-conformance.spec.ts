import { expect, test, type Page } from "@playwright/test";
import { dashboardConformanceReferences } from "../apps/dashboard/src/design-conformance";
import { expectDashboardTypography } from "./dashboard-typography";
import { discovered } from "./release-discovery";
import { attendanceSnapshot, combinedSnapshot, outreachSnapshot } from "./module-fixtures";
import { carpoolComposed, carpoolSnapshot } from "./carpool-fixtures";
import { requireOutreachPlugin } from "./outreach-fixtures";
import { pairedViews } from "./paired-views";
import { expectResponsiveFit, mockSession, mockSetupStatus } from "./api-fixtures";

const settings = {
  organizationName: "Reference Arts Collective",
  subtitle: "Shared operations with a long adopter subtitle that must wrap without clipping",
  logoData: "",
  primaryColor: dashboardConformanceReferences.brand.primary,
  secondaryColor: dashboardConformanceReferences.brand.secondary,
  appearance: "dark",
  logoBackdrop: "auto",
  lateScanMinutes: 30,
  earlyScanMinutes: 15,
  discordContestWindowHours: 24,
  attendanceReportingStartsOn: null,
  anomalyLateThresholdMinutes: 10,
  anomalyEarlyThresholdMinutes: 10,
};

const routes = [
  ["/settings/organization", "Organization"],
  ["/settings/configuration", "Meeting configuration"],
  ["/settings/access", "Dashboard access"],
  ["/settings/integrations", "Integrations"],
  ["/settings/data", "Data management"],
  ["/settings/guided-setup", "Attendance setup"],
  ["/settings/updates", "Updates"],
] as const;

// The settings toolbar mounts after the asynchronous session and module bootstrap. Checking the toggle before it
// mounts misses the collapsed narrow-width menu (same pattern as setDashboardTheme).
async function openSettingsNavigation(page: Page) { await expect(page.locator(".settings-toolbar")).toBeVisible(); const button = page.locator(".settings-navigation-toggle"); if (await button.isVisible() && await button.getAttribute("aria-expanded") !== "true") await button.click(); }

async function useSettingsContext(page: Page, role: "admin" | "operator" = "admin") {
  await page.route("**/platform/modules", (route) => route.fulfill({ json: attendanceSnapshot() }));
  await mockSetupStatus(page, { settings });
  await mockSession(page, role, { id: `${role}-1`, debugMode: false });
  await page.route("**/admin/setup/progress", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ completedSteps: ["branding", "roster", "pair-kiosk", "fingerprint-test", "confirm-attendance"].map((step) => ({ step })) }) }));
  await page.route("**/integrations/capabilities", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ integrations: { google: { enabled: true, configured: true }, resend: { enabled: true, configured: false }, discord: { enabled: false, configured: false } } }) }));
  await page.route("**/admin/branding", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ settings }) }));
  await page.route("**/admin/members", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ members: [{ id: "member-1", memberId: "A-101", firstName: "Avery", lastName: "Stone", email: "avery@example.org", active: 1 }] }) }));
  await page.route("**/admin/users", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ users: [{ id: "user-1", localUsername: "admin", role: "admin", active: 1, memberId: "member-1", memberExternalId: "A-101", memberFirstName: "Avery", memberLastName: "Stone", createdAt: new Date().toISOString() }] }) }));
  await page.route("**/admin/integrations", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ integrations: [{ provider: "google", enabled: true, saved: true, configured: true, state: "configured" }, { provider: "google_calendar", enabled: false, saved: false, authorized: false, configured: false, state: "disabled", pendingOperations: 0, failedOperations: 0 }, { provider: "resend", enabled: true, saved: true, configured: false, state: "verification_required" }, { provider: "discord", enabled: false, saved: false, configured: false, state: "disabled" }] }) }));
  await page.route("**/admin/integrations/discord/channel-manager", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ enabled: false, contestWindowHours: 24 }) }));
  await page.route("**/admin/integrations/discord/anomaly-reports", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ enabled: false, channelId: "" }) }));
  await page.route("**/admin/privacy", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ telemetryAccepted: false, notice: "Anonymous usage reporting is off. No report will be sent.", installationReference: "installation-reference-without-personal-data" }) }));
  await page.route("**/admin/update-info", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ releaseVersion: "0.18.0", workflowUrl: "https://github.example.test/actions/workflows/deploy.yml" }) }));
  await page.route("**/admin/kiosks", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ kiosks: [{ id: "kiosk-1", name: "North entrance attendance station", active: 1, lastSeenAt: new Date().toISOString(), releaseVersion: "0.18.0" }] }) }));
  await page.route("**/admin/kiosks/kiosk-1/commands", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ commands: [] }) }));
  await page.route("**/admin/meeting-weight-categories", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ categories: [] }) }));
  await page.route("**/admin/releases/latest", (route) => route.fulfill({ json: discovered({ tag_name: "v0.19.0", html_url: "https://example.test/releases/v0.19.0" }) }));
}

for (const viewport of dashboardConformanceReferences.viewports) {
  test(`Discord channel manager stays usable at ${viewport.width}x${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "dark" });
    await page.addInitScript(() => localStorage.setItem("lancerlogin-theme", "dark"));
    await useSettingsContext(page);
    await page.route("**/admin/integrations", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ integrations: [{ provider: "google", enabled: false, saved: false, configured: false, state: "disabled" }, { provider: "google_calendar", enabled: false, saved: false, authorized: false, configured: false, state: "disabled" }, { provider: "resend", enabled: false, saved: false, configured: false, state: "disabled" }, { provider: "discord", enabled: true, saved: true, configured: true, state: "configured" }] }) }));
    await page.route("**/admin/integrations/discord/channel-manager", async (route) => route.fulfill({ status: 200, contentType: "application/json", body: route.request().method() === "PATCH" ? route.request().postData() ?? "{}" : JSON.stringify({ enabled: true, contestWindowHours: 36 }) }));
    let anomalySettings: Record<string, unknown> | undefined;
    await page.route("**/admin/integrations/discord/anomaly-reports", async (route) => {
      if (route.request().method() === "PATCH") anomalySettings = route.request().postDataJSON() as Record<string, unknown>;
      await route.fulfill({ status: 200, contentType: "application/json", body: route.request().method() === "PATCH" ? route.request().postData() ?? "{}" : JSON.stringify({ enabled: true, channelId: "323456789012345678" }) });
    });
    await page.goto("/settings/integrations");
    const card = page.locator(".integration-card").filter({ hasText: "Discord bot" });
    await card.getByText("Manage configuration", { exact: true }).click();
    const manager = card.locator(".discord-channel-manager");
    await expect(manager.getByRole("switch", { name: /^Attendance channel management is/ })).toBeChecked();
    await expect(manager.getByLabel("Contest window (hours)")).toHaveValue("36");
    const blockRecontests = manager.getByRole("checkbox", { name: "Block re-contests after rejection" });
    await expect(blockRecontests).not.toBeChecked();
    await blockRecontests.focus(); await page.keyboard.press("Space");
    const savedManager = page.waitForRequest(request => request.url().endsWith("/admin/integrations/discord/channel-manager") && request.method() === "PATCH");
    await manager.getByRole("button", { name: "Save channel manager" }).click();
    expect((await savedManager).postDataJSON()).toMatchObject({ blockRecontestsAfterRejection: true });
    await expect(blockRecontests).toBeChecked();
    await expect(card.getByText("Discord channel manager settings saved.")).toBeVisible();
    const anomalyReports = card.locator(".discord-anomaly-reports");
    await expect(anomalyReports.getByRole("switch", { name: /^Private attendance reports are/ })).toBeChecked();
    await expect(anomalyReports.getByLabel("Private report channel ID")).toHaveValue("323456789012345678");
    await anomalyReports.getByLabel("Private report channel ID").fill("423456789012345678");
    await anomalyReports.getByRole("button", { name: "Save attendance reports" }).click();
    await expect(card.getByText("Private attendance report settings saved.")).toBeVisible();
    expect(anomalySettings).toEqual({ enabled: true, channelId: "423456789012345678" });
    await expectResponsiveFit(page, responsiveFit);
  });
}

test("the attendance report's label picker applies to the form without saving it", async ({ page }) => {
  await useSettingsContext(page);
    await page.route("**/admin/integrations", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ integrations: [{ provider: "google", enabled: false, saved: false, configured: false, state: "disabled" }, { provider: "google_calendar", enabled: false, saved: false, authorized: false, configured: false, state: "disabled" }, { provider: "resend", enabled: false, saved: false, configured: false, state: "disabled" }, { provider: "discord", enabled: true, saved: true, configured: true, state: "configured" }] }) }));
    await page.route("**/admin/integrations/discord/channel-manager", async (route) => route.fulfill({ status: 200, contentType: "application/json", body: route.request().method() === "PATCH" ? route.request().postData() ?? "{}" : JSON.stringify({ enabled: true, contestWindowHours: 36 }) }));
  const patches: Record<string, unknown>[] = [];
  await page.route("**/admin/integrations/discord/anomaly-reports", async (route) => {
    if (route.request().method() === "PATCH") patches.push(route.request().postDataJSON() as Record<string, unknown>);
    await route.fulfill({ status: 200, contentType: "application/json", body: route.request().method() === "PATCH" ? route.request().postData() ?? "{}" : JSON.stringify({ enabled: true, channelId: "323456789012345678", options: { present: false, absent: false, excused: false, anomalies: true, groupByLabels: false, groupLabelIds: [], showTimes: true, markDiscord: true } }) });
  });
  await page.route("**/labels", (route) => route.fulfill({ json: { labels: [{ id: "build", name: "Test Build Team", active: true }, { id: "code", name: "Test Programming Team", active: true }] } }));
  await page.goto("/settings/integrations");
  const card = page.locator(".integration-card").filter({ hasText: "Discord bot" });
  await card.getByText("Manage configuration", { exact: true }).click();
  const reports = card.locator(".discord-anomaly-reports");
  await reports.getByRole("checkbox", { name: "Group by label" }).check();
  await reports.getByRole("button", { name: "Add labels…" }).click();
  const picker = page.getByRole("dialog", { name: "Labels to group by" });
  await picker.getByRole("checkbox", { name: "Test Build Team" }).check();
  await picker.getByRole("button", { name: "Apply" }).click();
  await expect(picker).toBeHidden();
  await expect(reports.getByRole("list", { name: "Labels to group by" })).toContainText("Test Build Team");
  expect(patches, "Apply changes the form only").toEqual([]);
  await reports.getByRole("button", { name: "Save attendance reports" }).click();
  await expect(card.getByText("Private attendance report settings saved.")).toBeVisible();
  expect(patches).toMatchObject([{ options: { groupByLabels: true, groupLabelIds: ["build"] } }]);
});

test("unsaved Discord settings survive the reloads that run while a Discord verification waits", async ({ page }) => {
  await useSettingsContext(page);
  let statusLoads = 0; let managedElsewhere = false;
  await page.route("**/admin/integrations", (route) => { statusLoads += 1; return route.fulfill({ json: { integrations: [{ provider: "google", enabled: false, saved: false, configured: false, state: "disabled" }, { provider: "google_calendar", enabled: false, saved: false, authorized: false, configured: false, state: "disabled" }, { provider: "resend", enabled: false, saved: false, configured: false, state: "disabled" }, { provider: "discord", enabled: true, saved: true, configured: false, state: "verification_required" }] } }); });
  await page.route("**/admin/integrations/discord/channel-manager", (route) => route.fulfill({ json: { enabled: managedElsewhere, contestWindowHours: 36 } }));
  await page.route("**/admin/integrations/discord/anomaly-reports", (route) => route.fulfill({ json: { enabled: false, channelId: "323456789012345678" } }));
  await page.route("**/admin/integrations/discord/verify/start", (route) => route.fulfill({ json: { ok: true } }));
  await page.goto("/settings/integrations");
  const card = page.locator(".integration-card").filter({ hasText: "Discord bot" });
  const manager = card.locator(".discord-channel-manager"); const anomalyReports = card.locator(".discord-anomaly-reports");
  const managed = manager.getByRole("switch", { name: /^Attendance channel management is/ });
  await expect(manager.getByLabel("Contest window (hours)")).toHaveValue("36");
  await expect(managed).not.toBeChecked();
  await manager.getByLabel("Contest window (hours)").fill("48");
  await manager.getByRole("checkbox", { name: "Block re-contests after rejection" }).check();
  await anomalyReports.getByLabel("Private report channel ID").fill("423456789012345678");
  // Another Admin turns the channel manager on while this one is typing.
  managedElsewhere = true;
  await card.getByRole("button", { name: "Send Discord verification" }).click();
  await expect(card.getByText("The guild commands are ready and a verification message was sent.")).toBeVisible();
  // The wait reloads every 2 seconds. A field nobody touched here follows the server; the edited ones stay as typed.
  const loadsBefore = statusLoads;
  await expect.poll(() => statusLoads).toBeGreaterThan(loadsBefore);
  await expect(managed).toBeChecked();
  // The switch names the saved state; with nothing pending there is no "when you save" note.
  await expect(managed).toHaveAccessibleName("Attendance channel management is on");
  await expect(manager.getByLabel("Contest window (hours)")).toHaveValue("48");
  await expect(manager.getByRole("checkbox", { name: "Block re-contests after rejection" })).toBeChecked();
  await expect(anomalyReports.getByLabel("Private report channel ID")).toHaveValue("423456789012345678");
});

test("one integration finishing a request leaves another integration's controls disabled until its own request ends", async ({ page }) => {
  await useSettingsContext(page);
  let releaseCode = () => {};
  const codeHeld = new Promise<void>((resolve) => { releaseCode = resolve; });
  await page.route("**/admin/integrations/resend/verify/start", async (route) => { await codeHeld; return route.fulfill({ json: { ok: true } }); });
  await page.route("**/admin/integrations/google", (route) => route.fulfill({ json: { ok: true } }));
  await page.goto("/settings/integrations");
  const resend = page.locator(".integration-card").filter({ hasText: "Resend email" });
  const google = page.locator(".integration-card").filter({ hasText: "Google OAuth" });
  const sendCode = resend.getByRole("button", { name: "Send verification code" });
  await resend.getByLabel("Address to receive the test code").fill("admin@example.test");
  await sendCode.click();
  await expect(sendCode).toBeDisabled();
  // Google's own request starts and finishes while Resend's is still in flight.
  await google.getByRole("switch", { name: "Enable Google OAuth" }).click();
  await expect(google.getByText("Google OAuth disabled.")).toBeVisible();
  await expect(google.getByRole("switch", { name: "Enable Google OAuth" })).toBeEnabled();
  await expect(sendCode).toBeDisabled();
  await expect(resend.getByRole("button", { name: "Verify code" })).toBeDisabled();
  await expect(resend.getByRole("switch", { name: "Enable Resend email" })).toBeDisabled();
  releaseCode();
  await expect(resend.getByText("Verification email sent.")).toBeVisible();
  await expect(sendCode).toBeEnabled();
});

test("a reporting start date in the future warns that baseline reports stay empty until then", async ({ page }) => {
  // Regression: an adopter saved 2026-12-31 as the baseline, so new reports opened with an inverted, empty range.
  await page.clock.setFixedTime(new Date("2026-11-03T15:00:00Z"));
  await useSettingsContext(page);
  let saved: Record<string, unknown> | undefined;
  await page.route("**/admin/branding", async (route) => {
    if (route.request().method() === "PATCH") saved = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({ status: 200, contentType: "application/json", body: route.request().method() === "PATCH" ? JSON.stringify({ ok: true }) : JSON.stringify({ settings }) });
  });
  await page.goto("/settings/configuration");
  const start = page.getByLabel("Attendance reporting start date (operational baseline)", { exact: true });
  const warning = page.getByText(/This date is in the future\. Attendance reports that use the operational baseline will show nothing until 2026-12-31\./);
  await start.fill("2026-12-31");
  await expect(warning).toBeVisible();
  await expect(start).toHaveAttribute("aria-describedby", "reporting-start-warning");
  await start.fill("2026-09-01");
  await expect(warning).toHaveCount(0);
  await page.getByRole("button", { name: "Save configuration" }).click();
  await expect(page.getByText("Attendance configuration saved.", { exact: true })).toBeVisible();
  expect(saved?.attendanceReportingStartsOn).toBe("2026-09-01");
});

test("Admin can save independent attendance anomaly limits", async ({ page }) => {
  await useSettingsContext(page);
  let saved: Record<string, unknown> | undefined;
  await page.route("**/admin/branding", async (route) => {
    if (route.request().method() === "PATCH") saved = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({ status: 200, contentType: "application/json", body: route.request().method() === "PATCH" ? JSON.stringify({ ok: true }) : JSON.stringify({ settings }) });
  });
  await page.goto("/settings/configuration");
  await expect(page.getByLabel("Late-arrival limit (minutes)")).toHaveValue("10");
  await expect(page.getByLabel("Early-departure limit (minutes)")).toHaveValue("10");
  await page.getByLabel("Late-arrival limit (minutes)").fill("12");
  await page.getByLabel("Early-departure limit (minutes)").fill("18");
  await page.getByRole("button", { name: "Save configuration" }).click();
  await expect(page.getByText("Attendance configuration saved.", { exact: true })).toBeVisible();
  expect(saved?.anomalyLateThresholdMinutes).toBe(12);
  expect(saved?.anomalyEarlyThresholdMinutes).toBe(18);
});

test("Admin sets the early arrival allowance beside the late scan allowance", async ({ page }) => {
  await useSettingsContext(page);
  const saved: Record<string, unknown>[] = [];
  await page.route("**/admin/branding", async (route) => {
    if (route.request().method() !== "PATCH") return route.fulfill({ json: { settings } });
    const body = route.request().postDataJSON() as Record<string, unknown>; saved.push(body);
    // The Worker refuses an allowance that would make meetings whose attendance has not closed overlap, naming them.
    if (body.earlyScanMinutes === 120) return route.fulfill({ status: 409, json: { error: "Meeting attendance windows cannot overlap. With these allowances, Test Build (2026-11-12T23:00:00.000Z) conflicts with Test Rehearsal (2026-11-13T02:00:00.000Z). Move one of them or choose a shorter allowance." } });
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto("/settings/configuration");
  const early = page.getByLabel("Early arrival allowance (minutes)"); const late = page.getByLabel("Late scan allowance (minutes)");
  await expect(early).toHaveValue("15"); await expect(late).toHaveValue("30");
  await expect(early).toHaveAttribute("min", "0"); await expect(early).toHaveAttribute("max", "180"); await expect(early).toHaveAttribute("step", "1");
  const [earlyBox, lateBox] = await Promise.all([early.boundingBox(), late.boundingBox()]);
  expect(Math.abs(earlyBox!.y - lateBox!.y)).toBeLessThan(2); expect(earlyBox!.x).toBeLessThan(lateBox!.x);
  await early.fill("20");
  await page.getByRole("button", { name: "Save configuration" }).click();
  await expect(page.getByText("Attendance configuration saved.", { exact: true })).toBeVisible();
  expect(saved.at(-1)?.earlyScanMinutes).toBe(20); expect(saved.at(-1)?.lateScanMinutes).toBe(30);
  await early.fill("120");
  await page.getByRole("button", { name: "Save configuration" }).click();
  await expect(page.getByRole("alert")).toContainText("Test Build (2026-11-12T23:00:00.000Z) conflicts with Test Rehearsal");
  await early.fill("");
  await page.getByRole("button", { name: "Save configuration" }).click();
  await expect(page.getByText("Attendance configuration saved.", { exact: true })).toBeVisible();
  expect(saved.at(-1)?.earlyScanMinutes).toBe(0);
});

test("Settings keeps navigation and user controls together and keeps Debug mode on this device", async ({ page }) => {
  await useSettingsContext(page);
  const serverPreferences: string[] = [];
  page.on("request", (request) => { if (/\/(auth|admin)\/preferences/.test(request.url())) serverPreferences.push(request.url()); });
  await page.goto("/settings/configuration");
  await openSettingsNavigation(page);
  const toolbar = page.locator(".settings-toolbar");
  const navigation = toolbar.getByRole("navigation", { name: "Settings categories" });
  await expect(navigation).toBeVisible();
  const containment = await Promise.all([toolbar, navigation].map((element) => element.evaluate((node) => { const style = getComputedStyle(node); return { border: style.borderTopWidth, background: style.backgroundColor }; })));
  expect(containment[0].border).not.toBe("0px");
  expect(containment[1].border).toBe("0px");
  expect(containment[1].background).toBe("rgba(0, 0, 0, 0)");
  const darkMode = toolbar.getByRole("switch", { name: "Light mode" });
  await expect(darkMode).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "Sign out" })).toBeVisible();
  const debug = toolbar.getByRole("switch", { name: "Debug mode" });
  await expect(debug).toHaveAttribute("aria-checked", "false");
  await expect(navigation.getByRole("link", { name: "Background scheduler", exact: true })).toHaveCount(0);
  await debug.focus();
  await page.keyboard.press("Space");
  await expect(debug).toHaveAttribute("aria-checked", "true");
  expect(await page.evaluate(() => localStorage.getItem("lancerlogin-debug-mode"))).toBe("true");
  await expect(navigation.getByRole("link", { name: "Background scheduler", exact: true })).toHaveAttribute("href", "/settings/background-scheduler");
  expect(serverPreferences).toEqual([]);
  await expect(debug).toBeFocused();
  expect(await debug.evaluate((element) => getComputedStyle(element).outlineStyle)).not.toBe("none");
  const toggleAppearance = (toggle: typeof darkMode) => toggle.evaluate((element) => {
    const control = getComputedStyle(element);
    const track = getComputedStyle(element.querySelector<HTMLElement>(".theme-toggle-track")!);
    const thumb = getComputedStyle(element.querySelector<HTMLElement>(".theme-toggle-track > span")!);
    const bounds = element.getBoundingClientRect();
    const trackBounds = element.querySelector<HTMLElement>(".theme-toggle-track")!.getBoundingClientRect();
    return {
      control: [control.backgroundColor, control.color, control.borderColor, control.borderRadius],
      track: [track.backgroundColor, track.borderColor, track.borderRadius],
      thumb: [thumb.backgroundColor, thumb.borderRadius],
      bounds: [bounds.height, trackBounds.width, trackBounds.height],
    };
  });
  await darkMode.click(); await expect(darkMode).toBeChecked();
  await expect.poll(async () => JSON.stringify(await toggleAppearance(debug)) === JSON.stringify(await toggleAppearance(darkMode))).toBe(true);
  const description = page.locator(".info-tip-content").filter({ hasText: "Scans open this many minutes" });
  await expect(description).toBeHidden();
  await page.locator(".configuration-grid label").first().locator(".info-tip-glyph").hover();
  await expect(description).toBeVisible();
});

test("Settings uses one direct link per enabled module", async ({ page }) => {
  requireOutreachPlugin();
  await useSettingsContext(page);
  // Every module in this build is enabled: Attendance, official Outreach and, when its plugin is composed, Carpool.
  const snapshot = combinedSnapshot(attendanceSnapshot(), outreachSnapshot(), ...(carpoolComposed ? [carpoolSnapshot()] : []));
  await page.route("**/platform/modules", route => route.fulfill({ json: snapshot }));
  await page.goto("/settings/organization");
  const modules = page.getByRole("button", { name: "Modules", exact: true }); await openSettingsNavigation(page); await modules.click();
  const menu = page.getByRole("group", { name: "Module settings" });
  const attendance = menu.getByRole("link", { name: "Attendance", exact: true }); await expect(attendance).toHaveAttribute("href", "/settings/attendance");
  await expect(menu.getByRole("button")).toHaveCount(0);
  const outreach = menu.getByRole("link", { name: "Outreach", exact: true }); const carpool = menu.getByRole("link", { name: "Carpool", exact: true });
  await expect(outreach).toHaveAttribute("href", "/settings/outreach-setup"); if (carpoolComposed) await expect(carpool).toHaveAttribute("href", "/settings/carpool"); else await expect(carpool).toHaveCount(0);
  await attendance.focus(); await page.keyboard.press("Enter"); await expect(page).toHaveURL(/\/settings\/attendance$/);
  await expect(page.getByRole("navigation", { name: "Attendance settings sections" }).getByRole("link", { name: "Attendance rules" })).toHaveAttribute("aria-current", "page");
  await openSettingsNavigation(page); await modules.click();
  await expect(menu.getByRole("link")).toHaveCount(carpoolComposed ? 4 : 3); await expect(outreach).toBeVisible(); if (carpoolComposed) await expect(carpool).toBeVisible();
  await page.keyboard.press("Escape"); await expect(modules).toBeFocused();
});

for (const width of [1280, 390]) test(`Modules disclosure dismisses without obscuring settings at ${width}`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await useSettingsContext(page);
  await page.goto("/settings/configuration");
  await openSettingsNavigation(page);
  const modules = page.getByRole("button", { name: "Modules", exact: true });
  const menu = page.getByRole("group", { name: "Module settings" });
  await expect(modules).toHaveAttribute("aria-expanded", "false");
  await openSettingsNavigation(page); await modules.click();
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(modules).toBeFocused();
  await openSettingsNavigation(page); await modules.click();
  await menu.getByRole("link", { name: "Attendance", exact: true }).click();
  await expect(menu).toBeHidden();
  await openSettingsNavigation(page); await modules.click();
  await page.locator(".settings-toolbar").getByRole("switch", { name: "Light mode", exact: true }).click();
  await expect(menu).toBeHidden();
  await openSettingsNavigation(page); await modules.click();
  await menu.getByRole("link", { name: "Attendance", exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/attendance$/);
  await expect(menu).toBeHidden();
});

for (const { theme, width } of pairedViews) test(`Attendance sections preserve deep links and themed keyboard navigation at ${width} in ${theme}`, async ({ page }) => {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
  await page.addInitScript(saved => localStorage.setItem("lancerlogin-theme", saved), theme);
  await useSettingsContext(page);
  await page.route("**/attendance/policy", route => route.fulfill({ json: { labels: [], rules: [], recentDays: 30 } }));
  await page.route("**/admin/integrations/discord/label-roles", route => route.fulfill({ json: { mappings: [], integrationAvailable: false } }));
  await page.goto("/settings/attendance");
  const picker = page.getByRole("combobox", { name: "Attendance section", exact: true });
  const sections = page.getByRole("navigation", { name: "Attendance settings sections" });
  if (width === 390) {
    await expect(sections).toBeHidden(); await picker.focus();
    await picker.selectOption("/settings/configuration"); await expect(picker).toHaveValue("/settings/configuration");
    expect((await picker.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  } else {
    await expect(picker).toBeHidden(); const configuration = sections.getByRole("link", { name: "Meeting configuration", exact: true });
    await configuration.focus(); await page.keyboard.press("Enter"); await expect(configuration).toHaveAttribute("aria-current", "page");
    expect((await configuration.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  await expect(page).toHaveURL(/\/settings\/configuration$/); await page.reload();
  if (width === 390) await picker.selectOption("/settings/fingerprint-recovery");
  else await sections.getByRole("link", { name: "Fingerprint recovery", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Fingerprint recovery" })).toBeVisible();
  await page.goBack(); await expect(page).toHaveURL(/\/settings\/configuration$/);
  await page.goBack(); await expect(page).toHaveURL(/\/settings\/attendance$/);
  await expectResponsiveFit(page, responsiveFit);
});

test("disabled modules and Operator-only sections retain their visibility rules", async ({ page }) => {
  await useSettingsContext(page);
  await page.goto("/settings/organization"); await openSettingsNavigation(page); await page.getByRole("button", { name: "Modules", exact: true }).click();
  const menu = page.getByRole("group", { name: "Module settings" });
  await expect(menu.getByRole("link", { name: "Outreach", exact: true })).toHaveCount(0);
  await expect(menu.getByRole("link", { name: "Carpool", exact: true })).toHaveCount(0);
  await useSettingsContext(page, "operator"); await page.goto("/settings/attendance");
  const sections = page.getByRole("navigation", { name: "Attendance settings sections" });
  await expect(sections.getByRole("link")).toHaveText(["Attendance rules", "Labels"]);
  await expect(page.getByRole("link", { name: "Attendance setup", exact: true })).toHaveCount(0);
  await page.goto("/settings/configuration");
  await expect(page.getByRole("heading", { name: "Page unavailable" })).toBeVisible();
});

test("information tips use hover and keyboard focus on desktop but toggle on touch", async ({ page, browser }) => {
  await useSettingsContext(page);
  await page.goto("/settings/configuration");
  const desktopTrigger = page.locator(".configuration-grid label").first().getByRole("button", { name: "More information" });
  const desktopTooltip = page.locator(".info-tip-content").filter({ hasText: "Scans open this many minutes" });
  await desktopTrigger.locator(".info-tip-glyph").hover();
  await expect(desktopTooltip).toBeVisible();
  await desktopTrigger.click();
  await page.mouse.move(0, 0);
  await expect(desktopTooltip).toBeHidden();
  await expect(desktopTrigger).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("Tab");
  await desktopTrigger.focus();
  await expect(desktopTooltip).toBeVisible();
  await desktopTrigger.press("Enter");
  await expect(desktopTooltip).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(desktopTooltip).toBeHidden();

  const origin = new URL(page.url()).origin;
  const touchContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    const touchPage = await touchContext.newPage();
    await useSettingsContext(touchPage);
    await touchPage.goto(`${origin}/settings/configuration`);
    const touchTrigger = touchPage.locator(".configuration-grid label").first().getByRole("button", { name: "More information" });
    const touchTooltip = touchPage.locator(".info-tip-content").filter({ hasText: "Scans open this many minutes" });
    await touchTrigger.tap();
    await expect(touchTooltip).toBeVisible();
    await expect(touchTrigger).toHaveAttribute("aria-expanded", "true");
    await touchTrigger.tap();
    await expect(touchTooltip).toBeHidden();
    await expect(touchTrigger).toHaveAttribute("aria-expanded", "false");
  } finally {
    await touchContext.close();
  }
});

test("information tips stay circular and inside the mobile viewport", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await useSettingsContext(page);
  await page.goto("/settings/organization");
  const field = page.locator(".field-label-with-info").filter({ hasText: "Logo image" });
  const trigger = field.getByRole("button", { name: "More information" });
  const glyph = trigger.locator(".info-tip-glyph");
  const tooltip = page.getByRole("tooltip").filter({ hasText: "up to 128 KiB" });
  await expect(tooltip).toBeHidden();
  const triggerBounds = await trigger.boundingBox();
  expect(triggerBounds).not.toBeNull();
  await page.mouse.move(triggerBounds!.x + 2, triggerBounds!.y + 2);
  await expect(tooltip).toBeHidden();
  await glyph.hover();
  await expect(tooltip).toBeVisible();
  const geometry = await page.evaluate(() => {
    const tip = document.querySelector<HTMLElement>("[role='tooltip']");
    const icon = document.querySelector<HTMLElement>(".info-tip-glyph");
    const target = document.querySelector<HTMLElement>(".info-tip-button");
    if (!tip || !icon || !target) throw new Error("Information tip did not render");
    const tipBounds = tip.getBoundingClientRect();
    const iconBounds = icon.getBoundingClientRect();
    const targetBounds = target.getBoundingClientRect();
    return {
      tipLeft: tipBounds.left,
      tipRight: tipBounds.right,
      viewportWidth: innerWidth,
      iconWidth: iconBounds.width,
      iconHeight: iconBounds.height,
      targetWidth: targetBounds.width,
      targetHeight: targetBounds.height,
    };
  });
  expect(geometry.tipLeft).toBeGreaterThanOrEqual(15);
  expect(geometry.tipRight).toBeLessThanOrEqual(geometry.viewportWidth - 15);
  expect(Math.abs(geometry.iconWidth - geometry.iconHeight)).toBeLessThan(0.5);
  expect(geometry.targetWidth).toBeGreaterThanOrEqual(44);
  expect(geometry.targetHeight).toBeGreaterThanOrEqual(44);
  await expect(glyph).toHaveCSS("border-radius", "50%");
});

for (const { viewport, theme } of pairedViews) {
test(`Admin can add, edit, reorder, retire, and restore meeting-weight categories at ${viewport.width}x${viewport.height} ${theme}`, async ({ page }) => {
  await page.setViewportSize(viewport);
  await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
  await page.addInitScript((savedTheme) => localStorage.setItem("lancerlogin-theme", savedTheme), theme);
  await useSettingsContext(page);
  await page.addInitScript(() => localStorage.setItem("lancerlogin-update-dismissed:0.19.0", "true"));
  let categories = [
    { id: "standard", name: "Standard", weight: 1, minimumDurationMinutes: 30, position: 0, active: true },
    { id: "extended", name: "Extended", weight: 2, minimumDurationMinutes: 120, position: 1, active: true },
  ];
  const requests: Array<{ path: string; method: string; body?: Record<string, unknown> }> = [];
  await page.route(/\/admin\/meeting-weight-categories(?:\/[^/?]+)?$/, async (route) => {
    const request = route.request(); const path = new URL(request.url()).pathname; const method = request.method();
    if (method === "GET") return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ categories }) });
    const body = request.postDataJSON() as Record<string, unknown>; requests.push({ path, method, body });
    if (method === "POST") categories = [...categories, { id: "major", name: String(body.name), weight: Number(body.weight), minimumDurationMinutes: body.minimumDurationMinutes as number | null, position: categories.filter((item) => item.active).length, active: true }];
    else if (path.endsWith("/order")) { const ids = body.orderedIds as string[]; categories = categories.map((item) => ({ ...item, position: ids.includes(item.id) ? ids.indexOf(item.id) : item.position })); }
    else { const id = decodeURIComponent(path.split("/").at(-1)!); categories = categories.map((item) => item.id === id ? { ...item, ...body } : item); }
    await route.fulfill({ status: method === "POST" ? 201 : 200, contentType: "application/json", body: "{}" });
  });

  await page.goto("/settings/attendance");
  const card = page.locator(".meeting-weight-settings");
  await card.locator(".meeting-weight-disclosure > summary").click();
  const add = card.locator(".meeting-weight-add");
  await add.getByLabel("Name").fill("Major event");
  await add.getByLabel("Weight").fill("3");
  await add.getByLabel(/Minimum duration/).fill("180");
  await add.getByRole("button", { name: "Add category" }).click();
  await expect(card.getByText("Weight category added.")).toBeVisible();

  const standard = card.locator('li:has(input[value="Standard"])');
  await standard.getByLabel("Weight").fill("1.5");
  await standard.getByRole("button", { name: "Save" }).click();
  await expect(card.getByText("Standard saved. Existing meetings keep their saved weight.")).toBeVisible();
  await card.getByRole("button", { name: "Move Extended up" }).focus();
  await page.keyboard.press("Enter");
  await expect(card.getByText("Automatic rule priority updated.")).toBeVisible();
  await card.getByRole("button", { name: "Move Extended down" }).click();
  await expect(card.locator(".meeting-weight-list > li").first().getByLabel("Name")).toHaveValue("Standard");
  await card.getByRole("button", { name: "Move Standard down" }).click();
  await expect(card.locator(".meeting-weight-list > li").first().getByLabel("Name")).toHaveValue("Extended");
  await expect(card.getByRole("button", { name: "Move Extended up", exact: true })).toBeDisabled();
  await expect(card.getByRole("button", { name: "Move Major event down", exact: true })).toBeDisabled();
  await card.locator(".meeting-weight-disclosure > summary").click();
  await expect(card.getByText("Automatic rule priority updated.")).toBeVisible();
  await card.locator(".meeting-weight-disclosure > summary").click();
  await standard.getByRole("button", { name: "Retire" }).click();
  await expect(card.getByText("Standard retired. Existing meetings are unchanged.")).toBeVisible();
  await card.getByText("Retired categories (1)").click();
  await card.getByRole("button", { name: "Restore" }).click();
  await expect(card.getByText("Standard restored. Existing meetings are unchanged.")).toBeVisible();
  await expect(card.locator(".meeting-weight-disclosure > summary")).toContainText("3 active");
  await page.reload();
  await expect(card.locator(".meeting-weight-disclosure")).not.toHaveAttribute("open");
  await card.locator(".meeting-weight-disclosure > summary").click();
  await expect(card.locator(".meeting-weight-list > li").first().getByLabel("Name")).toHaveValue("Extended");
  await expect(card.locator('li:has(input[value="Standard"])').getByLabel("Weight")).toHaveValue("1.5");
  expect(requests).toEqual(expect.arrayContaining([
    expect.objectContaining({ method: "POST", body: { name: "Major event", weight: 3, minimumDurationMinutes: 180 } }),
    expect.objectContaining({ path: "/admin/meeting-weight-categories/order", method: "PATCH", body: { orderedIds: ["extended", "standard", "major"] } }),
    expect.objectContaining({ path: "/admin/meeting-weight-categories/standard", method: "PATCH", body: { active: false } }),
    expect.objectContaining({ path: "/admin/meeting-weight-categories/standard", method: "PATCH", body: { active: true } }),
  ]));
});
  }

const responsiveFit = { controls: "main button, main a[href], main input, main select, main [role='status'], main [role='alert']" };

for (const { viewport, theme } of pairedViews) {
    test(`all Settings routes conform at ${viewport.width}x${viewport.height} in ${theme} mode`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await page.emulateMedia({ reducedMotion: "reduce", colorScheme: theme });
      await page.addInitScript((savedTheme) => localStorage.setItem("lancerlogin-theme", savedTheme), theme);
      await useSettingsContext(page);
      for (const [path, heading] of routes) {
        await page.goto(path);
        await expect(page.locator("main h1")).toHaveCount(1);
        await expect(page.getByRole("heading", { level: 1, name: heading })).toBeVisible();
        await expectDashboardTypography(page);
        if (path === "/settings/organization") {
          const name = page.getByRole("textbox", { name: "Organization name", exact: true });
          await page.getByText("Organization name", { exact: true }).click();
          await expect(name).toBeFocused();
          await page.keyboard.press("Tab");
          await expect(page.getByRole("textbox", { name: "Subtitle (optional)", exact: true })).toBeFocused();
          await expect(page.locator(".settings-form > label").filter({ hasText: "Subtitle" }).locator("span span")).toHaveCSS("font-weight", "500");
          await page.screenshot({ path: test.info().outputPath("organization.png") });
          await test.info().attach("Organization typography", { path: test.info().outputPath("organization.png"), contentType: "image/png" });
        }
        await expect(page.locator(".app")).toHaveAttribute("data-theme", theme);
        await expect(page.locator(".app")).toHaveCSS("--primary", dashboardConformanceReferences.brand.primary);
        await expect(page.locator(".app")).toHaveCSS("--secondary", dashboardConformanceReferences.brand.secondary);
        if (["/settings/configuration", "/settings/guided-setup"].includes(path)) {
          await expect(page.locator(".settings-module-disclosure")).toHaveAttribute("data-active", "true");
          await openSettingsNavigation(page); await page.getByRole("button", { name: "Modules", exact: true }).click();
        }
        await openSettingsNavigation(page);
        await expect(page.getByRole("navigation", { name: "Settings categories" }).getByRole("link", { name: ["/settings/configuration", "/settings/guided-setup"].includes(path) ? "Attendance" : heading === "Dashboard access" ? "Access" : heading === "Data management" ? "Data" : heading })).toHaveAttribute("aria-current", "page");
        if (["/settings/configuration", "/settings/guided-setup"].includes(path)) await openSettingsNavigation(page); await page.getByRole("button", { name: "Modules", exact: true }).click();
        const controls = page.locator("main button:visible, main a.primary-button:visible, main input:not([type='radio']):not([type='checkbox']):visible, main select:visible, main label:has(input[type='radio']:visible), main label:has(input[type='checkbox']:visible)");
        for (const height of await controls.evaluateAll((items) => items.map((item) => item.getBoundingClientRect().height))) expect(height).toBeGreaterThanOrEqual(44);
        await expectResponsiveFit(page, responsiveFit);
      }
    });
  }

for (const viewport of dashboardConformanceReferences.viewports) {
  test(`Google Calendar delivery status stays usable at ${viewport.width}x${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "dark" });
    await useSettingsContext(page);
    await page.route("**/admin/integrations", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ integrations: [{ provider: "google", enabled: false, saved: false, configured: false, state: "disabled" }, { provider: "google_calendar", enabled: true, saved: true, authorized: true, configured: true, state: "configured", calendarName: "Operations calendar", pendingOperations: 2, failedOperations: 1, lastError: "Google Calendar is temporarily unavailable." }, { provider: "resend", enabled: false, saved: false, configured: false, state: "disabled" }, { provider: "discord", enabled: true, saved: true, configured: true, state: "configured", pendingOperations: 1, failedOperations: 0 }] }) }));
    await page.route("**/admin/integrations/google-calendar/retry", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ synced: 0, queued: 3, failed: 0, waiting: 3, scheduler: "alarm", perPass: 5 }) }));
    let discordRetries = 0;
    await page.route("**/admin/integrations/discord/calendar/retry", (route) => { discordRetries += 1; return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ synced: 0, queued: 2, failed: 0, waiting: 2, scheduler: "alarm", perPass: 3 }) }); });
    await page.route("**/admin/integrations/google-calendar/sync-all", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ selected: 4, synced: 4, queued: 0, failed: 0 }) }));
    let discordSyncPage = 0;
    await page.route("**/admin/integrations/discord/calendar/sync-all**", (route) => {
      const pages = [
        { selected: 2, synced: 2, queued: 0, skipped: 0, failed: 0, nextCursor: "page-2", limit: 100 },
        { selected: 2, synced: 1, queued: 1, skipped: 0, failed: 0, nextCursor: "page-3", limit: 100 },
        { selected: 1, synced: 1, queued: 0, skipped: 0, failed: 0, nextCursor: null, limit: 100 },
      ];
      const expectedCursor = discordSyncPage === 0 ? null : `page-${discordSyncPage + 1}`;
      expect(new URL(route.request().url()).searchParams.get("after")).toBe(expectedCursor);
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(pages[discordSyncPage++]) });
    });
    await page.goto("/settings/integrations");
    const card = page.locator(".integration-card").filter({ hasText: "Google Calendar" });
    await card.getByText("Manage configuration", { exact: true }).click();
    await expect(card.getByText("Selected calendar:")).toBeVisible();
    await expect(card.getByText("Operations calendar", { exact: true })).toBeVisible();
    await expect(card.getByText("2 waiting · 1 need another attempt", { exact: true })).toBeVisible();
    const retry = card.getByRole("button", { name: "Retry failed delivery" });
    await retry.focus();
    await expect(retry).toBeFocused();
    await retry.click();
    await expect(card.getByText("3 Calendar events queued again. Queued events are sent in the background, soonest meetings first.")).toBeVisible();
    await card.getByRole("button", { name: "Sync all meetings" }).click();
    await expect(card.getByText(/Google Calendar: 4 updated/)).toBeVisible();
    const discordCard = page.locator(".integration-card").filter({ hasText: "Discord bot" });
    await discordCard.getByText("Manage configuration", { exact: true }).click();
    await expect(discordCard.getByText("1 waiting · 0 need another attempt", { exact: true })).toBeVisible();
    // The Discord card offers the same retry as the Google Calendar card, beside Sync all meetings.
    const discordRetry = discordCard.getByRole("button", { name: "Retry failed delivery" });
    const discordActions = discordCard.locator(".integration-delivery-actions");
    await expect(discordActions.getByRole("button")).toHaveText(["Retry failed delivery", "Sync all meetings"]);
    await discordRetry.focus();
    await expect(discordRetry).toBeFocused();
    await discordRetry.click();
    await expect(discordCard.getByText("2 Calendar events queued again. Queued events are sent in the background, soonest meetings first.")).toBeVisible();
    expect(discordRetries).toBe(1);
    await discordCard.getByRole("button", { name: "Sync all meetings" }).click();
    await expect(discordCard.getByText(/Discord: 4 updated, 1 queued\. 5 current and upcoming meetings checked\. Queued events are sent in the background, soonest meetings first\./)).toBeVisible();
    expect(discordSyncPage).toBe(3);
    await expectResponsiveFit(page, responsiveFit);
  });
}

test("Discord sync-all stops requesting later pages when a provider failure leaves queued work", async ({ page }) => {
  await useSettingsContext(page);
  await page.route("**/admin/integrations", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ integrations: [{ provider: "google", enabled: false, saved: false, configured: false, state: "disabled" }, { provider: "google_calendar", enabled: false, saved: false, configured: false, state: "disabled" }, { provider: "resend", enabled: false, saved: false, configured: false, state: "disabled" }, { provider: "discord", enabled: true, saved: true, configured: true, state: "configured", pendingOperations: 0, failedOperations: 1 }] }) }));
  let requests = 0;
  await page.route("**/admin/integrations/discord/calendar/sync-all**", (route) => {
    requests += 1;
    const body = requests === 1
      ? { selected: 10, synced: 10, queued: 0, skipped: 0, failed: 0, nextCursor: "page-2", limit: 100 }
      : { selected: 10, synced: 1, queued: 8, skipped: 0, failed: 1, nextCursor: "page-3", limit: 100 };
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.goto("/settings/integrations");
  const card = page.locator(".integration-card").filter({ hasText: "Discord bot" });
  await card.getByText("Manage configuration", { exact: true }).click();
  await card.getByRole("button", { name: "Sync all meetings" }).click();
  await expect(card.getByRole("alert")).toContainText("Discord: 11 updated, 8 queued, 1 need attention. 20 current and upcoming meetings checked.");
  expect(requests).toBe(2);
});

test("Settings validation, integration states and data dialogs remain explicit and keyboard focused", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "dark" });
  await page.addInitScript(() => { localStorage.setItem("lancerlogin-theme", "dark"); localStorage.setItem("lancerlogin-update-dismissed:0.19.0", "true"); });
  await useSettingsContext(page);

  await page.goto("/settings/access");
  await page.getByRole("button", { name: "Grant access", exact: true }).click();
  await page.getByLabel("Temporary password", { exact: true }).fill("long-enough-password");
  const confirmation = page.getByLabel("Confirm temporary password", { exact: true });
  await confirmation.fill("different-password");
  await expect(confirmation).toHaveAttribute("aria-invalid", "true");
  await expect(confirmation).toHaveAttribute("aria-describedby", "password-confirmation-error");

  await page.goto("/settings/integrations");
  await expect(page.getByText("Configured", { exact: true })).toHaveAttribute("data-tone", "success");
  await expect(page.getByText("Verification required", { exact: true })).toHaveAttribute("data-tone", "warning");
  await expect(page.getByText("Disabled", { exact: true }).first()).toHaveAttribute("data-tone", "neutral");
  const resend = page.locator(".integration-card").filter({ hasText: "Resend email" });
  const replaceResend = resend.getByRole("button", { name: "Replace credentials", exact: true });
  if (!await replaceResend.isVisible() && !await resend.getByLabel("Sending API key").isVisible()) await resend.locator(".integration-details > summary").click();
  if (await replaceResend.isVisible()) await replaceResend.click();
  await expect(resend.getByLabel("Sending API key")).toBeVisible();

  await page.goto("/settings/privacy");
  await expect(page).toHaveURL(/\/settings\/data$/);
  await expect(page.getByRole("heading", { level: 1, name: "Data management" })).toBeVisible();
  await expect(page.getByRole("checkbox", { name: "Allow anonymous usage reporting" })).toHaveCount(0);

  await page.goto("/settings/data");
  await page.locator(".data-category").last().getByText("Restore or delete data", { exact: true }).click();
  const opener = page.getByRole("button", { name: "Delete installation data", exact: true });
  await opener.click();
  const dialog = page.getByRole("dialog", { name: "Delete Entire installation" });
  await expect(dialog).toHaveAttribute("aria-describedby", "data-action-description");
  await expect(dialog.getByRole("button", { name: "Close data action dialog" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
  await expectResponsiveFit(page, responsiveFit);
});

for (const { viewport, theme } of pairedViews) {
    test(`Google integration guidance fits at ${viewport.width}x${viewport.height} in ${theme} mode`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await page.emulateMedia({ reducedMotion: "reduce", colorScheme: theme });
      await page.addInitScript((savedTheme) => {
        localStorage.setItem("lancerlogin-theme", savedTheme);
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => undefined } });
      }, theme);
      await useSettingsContext(page);
      await page.goto("/settings/integrations");

      await page.getByText("Manage configuration", { exact: true }).click();
      const googleCard = page.locator(".integration-card").filter({ hasText: "Google OAuth" });
      await googleCard.getByRole("button", { name: "Replace credentials", exact: true }).click();
      const guideLink = googleCard.getByRole("link", { name: /Open the complete Google OAuth guide/ });
      await expect(guideLink).toHaveAttribute("href", "https://isriah.github.io/LancerLogin/setup.html#google-oauth");
      await guideLink.focus();
      await expect(guideLink).toBeFocused();
      expect((await guideLink.boundingBox())!.height).toBeGreaterThanOrEqual(44);

      await expect(googleCard.locator(".copy-value code")).toHaveText(/^http:\/\/127\.0\.0\.1:\d+\/auth\/google\/callback$/);
      const copyCallback = googleCard.getByRole("button", { name: "Copy" });
      await copyCallback.focus();
      await expect(copyCallback).toBeFocused();
      expect((await copyCallback.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await copyCallback.click();
      await expect(googleCard.getByRole("button", { name: "Copied" })).toBeVisible();
      await expectResponsiveFit(page, responsiveFit);
    });
  }

for (const { viewport, theme } of pairedViews) {
    test(`managed Discord command setup is keyboard usable at ${viewport.width}x${viewport.height} in ${theme} mode`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await page.emulateMedia({ reducedMotion: "reduce", colorScheme: theme });
      await page.addInitScript((savedTheme) => {
        localStorage.setItem("lancerlogin-theme", savedTheme);
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => undefined } });
      }, theme);
      await useSettingsContext(page);
      await page.route("**/admin/integrations", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ integrations: [{ provider: "google", enabled: false, saved: false, configured: false, state: "disabled" }, { provider: "google_calendar", enabled: false, saved: false, authorized: false, configured: false, state: "disabled" }, { provider: "resend", enabled: false, saved: false, configured: false, state: "disabled" }, { provider: "discord", enabled: true, saved: true, configured: false, state: "verification_required" }] }) }));
      await page.route("**/admin/integrations/discord/verify/start", (route) => route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: "Discord denied command management. Confirm the saved application ID belongs to this bot and install the bot in the selected server before trying verification again." }) }));
      await page.goto("/settings/integrations");

      const card = page.locator(".integration-card").filter({ hasText: "Discord bot" });
      await card.getByRole("button", { name: "Replace credentials", exact: true }).click();
      await expect(card.getByLabel("Application ID")).toBeVisible();
      await expect(card.getByText(/creates or updates only the guild-scoped/)).toBeVisible();
      await expect(card.locator(".copy-value code")).toHaveText(/^http:\/\/127\.0\.0\.1:\d+\/api\/discord\/interactions$/);
      const copyEndpoint = card.getByRole("button", { name: "Copy" });
      await copyEndpoint.focus(); await expect(copyEndpoint).toBeFocused(); expect((await copyEndpoint.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      const verify = card.getByRole("button", { name: "Send Discord verification" });
      await verify.focus(); await expect(verify).toBeFocused(); expect((await verify.boundingBox())!.height).toBeGreaterThanOrEqual(44); await page.keyboard.press("Enter");
      const failure = card.getByRole("alert"); await expect(failure).toContainText("Discord denied command management"); await expect(failure).toBeFocused();
      await expect(page.locator(".app")).toHaveAttribute("data-theme", theme);
      await expect(page.locator(".app")).toHaveCSS("--primary", dashboardConformanceReferences.brand.primary);
      await expect(page.locator(".app")).toHaveCSS("--secondary", dashboardConformanceReferences.brand.secondary);
      await expectResponsiveFit(page, responsiveFit);
    });
  }

test("Discord shows the Interactions Endpoint URL only after credentials are saved", async ({ page }) => {
    await useSettingsContext(page);
    await page.route("**/admin/integrations", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ integrations: [{ provider: "google", enabled: false, saved: false, configured: false, state: "disabled" }, { provider: "google_calendar", enabled: false, saved: false, authorized: false, configured: false, state: "disabled" }, { provider: "resend", enabled: false, saved: false, configured: false, state: "disabled" }, { provider: "discord", enabled: true, saved: false, configured: false, state: "not_configured" }] }) }));
    await page.goto("/settings/integrations");

    const card = page.locator(".integration-card").filter({ hasText: "Discord bot" });
    await expect(card.getByLabel("Bot token")).toBeVisible();
    await expect(card.getByText(/Create Public Threads/)).toBeVisible();
    await expect(card.getByText(/before you add the Interactions Endpoint URL in Discord/)).toBeVisible();
    await expect(card.getByRole("button", { name: "Save credentials" })).toBeVisible();
    await expect(card.locator(".copy-value")).toHaveCount(0);
    await expect(card.getByRole("button", { name: "Send Discord verification" })).toHaveCount(0);
  });

for (const { viewport, theme } of pairedViews) {
    test(`configured Discord command repair is accessible at ${viewport.width}x${viewport.height} in ${theme} mode`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await page.emulateMedia({ reducedMotion: "reduce", colorScheme: theme });
      await page.addInitScript((savedTheme) => localStorage.setItem("lancerlogin-theme", savedTheme), theme);
      await useSettingsContext(page);
      await page.route("**/admin/integrations", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ integrations: [{ provider: "google", enabled: false, saved: false, configured: false, state: "disabled" }, { provider: "google_calendar", enabled: false, saved: false, authorized: false, configured: false, state: "disabled" }, { provider: "resend", enabled: false, saved: false, configured: false, state: "disabled" }, { provider: "discord", enabled: true, saved: true, configured: true, state: "configured", pendingOperations: 0, failedOperations: 0 }] }) }));
      let attempts = 0;
      await page.route("**/admin/integrations/discord/commands/reconcile", (route) => {
        attempts += 1;
        return attempts === 1
          ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ provider: "discord", reconciled: true, commands: ["pair", "attendance-report", "label"] }) })
          : route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: "Discord denied command management. Confirm the bot permissions and try command reconciliation again." }) });
      });
      await page.goto("/settings/integrations");

      const card = page.locator(".integration-card").filter({ hasText: "Discord bot" });
      await card.getByText("Manage configuration", { exact: true }).click();
      await expect(card.getByRole("heading", { level: 3, name: "Discord commands" })).toBeVisible();
      await expect(card.getByText(/without changing verification or saved credentials/)).toBeVisible();
      const reconcile = card.getByRole("button", { name: "Reconcile Discord commands" });
      await reconcile.focus(); await expect(reconcile).toBeFocused(); expect((await reconcile.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await page.keyboard.press("Enter");
      await expect(card.getByRole("status").filter({ hasText: "Discord commands were reconciled" })).toContainText("Core and Outreach commands are ready in the configured server");
      await expect(reconcile).toBeEnabled();
      await reconcile.click();
      const failure = card.getByRole("alert"); await expect(failure).toContainText("Discord denied command management"); await expect(failure).toBeFocused();
      expect(attempts).toBe(2);
      await expect(page.locator(".app")).toHaveAttribute("data-theme", theme);
      await expect(page.locator(".app")).toHaveCSS("--primary", dashboardConformanceReferences.brand.primary);
      await expect(page.locator(".app")).toHaveCSS("--secondary", dashboardConformanceReferences.brand.secondary);
      await expectResponsiveFit(page, responsiveFit);
    });
  }

test("pending Discord commands are checked once when Integrations opens and settle to ready", async ({ page }) => {
  await useSettingsContext(page);
  const integrations = (commandStatus?: "pending" | "ready") => JSON.stringify({ integrations: [{ provider: "google", enabled: false, saved: false, configured: false, state: "disabled" }, { provider: "google_calendar", enabled: false, saved: false, authorized: false, configured: false, state: "disabled" }, { provider: "resend", enabled: false, saved: false, configured: false, state: "disabled" }, { provider: "discord", enabled: true, saved: true, configured: true, state: "configured", pendingOperations: 0, failedOperations: 0, ...(commandStatus ? { commandStatus } : {}) }] });
  await page.route("**/admin/integrations", (route) => route.fulfill({ status: 200, contentType: "application/json", body: integrations("pending") }));
  let checks = 0; let releaseCheck = () => {}; const checkHeld = new Promise<void>((resolve) => { releaseCheck = resolve; });
  await page.route("**/admin/integrations/discord/commands/check", async (route) => { checks += 1; await checkHeld; await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ commandStatus: "ready", commandsUpdatedAt: "2026-10-29T15:00:00Z" }) }); });
  await page.goto("/settings/integrations");
  const card = page.locator(".integration-card").filter({ hasText: "Discord bot" });
  await card.getByText("Manage configuration", { exact: true }).click();
  await expect(card.getByRole("status").filter({ hasText: "Command setup is pending. Checking the Discord commands now." })).toBeVisible();
  releaseCheck();
  await expect(card.getByRole("status").filter({ hasText: /^Commands current as of / })).toBeVisible();
  await expect(card.getByText(/Command setup is pending/)).toHaveCount(0);
  expect(checks).toBe(1);

  // A status that is not pending never triggers the check, so ready commands are not reconciled again on each visit.
  await page.unroute("**/admin/integrations");
  await page.route("**/admin/integrations", (route) => route.fulfill({ status: 200, contentType: "application/json", body: integrations("ready") }));
  await page.reload();
  await expect(page.locator(".integration-card").filter({ hasText: "Discord bot" })).toBeVisible();
  await page.waitForLoadState("networkidle");
  expect(checks).toBe(1);
});

test("Operator role cannot open administrative Settings routes", async ({ page }) => {
  await useSettingsContext(page, "operator");
  // Debug mode is Admin-only, even on a device where an Admin turned it on.
  await page.addInitScript(() => localStorage.setItem("lancerlogin-debug-mode", "true"));
  await page.goto("/settings/session");
  await expect(page.locator(".settings-session-actions").getByRole("switch", { name: "Light mode" })).toBeVisible();
  await expect(page.getByRole("switch", { name: "Debug mode" })).toHaveCount(0);
  await page.goto("/settings/background-scheduler");
  await expect(page.getByRole("heading", { level: 1, name: "Page unavailable" })).toBeVisible();
  for (const [path] of routes) {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1, name: "Page unavailable" })).toBeVisible();
    const settingsNav = page.getByRole("navigation", { name: "Settings categories" });
    await expect(settingsNav.getByRole("link", { name: "Session" })).toBeVisible();
    await expect(settingsNav.getByRole("link", { name: "Attendance" })).toBeVisible();
    await expect(settingsNav.getByRole("link")).toHaveCount(2);
  }
});

test("mobile Settings navigation collapses with keyboard access to every category and session control", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); await useSettingsContext(page);
  await page.goto("/settings/organization");
  const toggle = page.getByRole("button", { name: "Settings · Organization" });
  const nav = page.getByRole("navigation", { name: "Settings categories" });
  await expect(toggle).toHaveAttribute("aria-expanded", "false"); await expect(nav).toBeHidden();
  await toggle.focus(); await page.keyboard.press("Enter"); await expect(nav).toBeVisible();
  for (const name of ["Organization", "Access", "Integrations", "Data", "Updates"]) await expect(nav.getByRole("link", { name, exact: true })).toBeVisible();
  await expect(page.locator(".settings-session-actions").getByRole("switch", { name: "Light mode" })).toBeVisible();
  await expect(page.locator(".settings-session-actions").getByRole("switch", { name: "Debug mode" })).toBeVisible();
  await page.keyboard.press("Escape"); await expect(nav).toBeHidden(); await expect(toggle).toBeFocused();
  await toggle.click(); await nav.getByRole("link", { name: "Access", exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/access$/); await expect(nav).toBeHidden();
  await expectResponsiveFit(page, responsiveFit);
});

test("mobile access edit panel saves once and keeps password validation without writes on open", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); await useSettingsContext(page);
  const writes: unknown[] = [];
  await page.route("**/admin/users/user-1", route => { writes.push(route.request().postDataJSON()); return route.fulfill({ json: {} }); });
  await page.goto("/settings/access");
  const role = page.getByRole("combobox", { name: "Role for admin", exact: true });
  await expect(role).toBeHidden();
  const edit = page.getByRole("button", { name: "Edit Avery Stone access" });
  await expect(edit).toHaveAttribute("aria-expanded", "false");
  await edit.focus(); await page.keyboard.press("Enter"); await expect(role).toBeVisible(); await expect(role).toBeFocused(); expect(writes).toEqual([]);
  const close = page.getByRole("button", { name: "Close Avery Stone access" }); await expect(close).toHaveAttribute("aria-expanded", "true");
  await role.selectOption("operator"); await page.waitForTimeout(100); expect(writes).toEqual([]);
  await page.getByRole("button", { name: "Save", exact: true }).click(); await expect.poll(() => writes).toEqual([{ role: "operator" }]);
  await expect(page.getByRole("status").filter({ hasText: /^Saved$/ })).toBeVisible();
  await close.click(); await expect(role).toBeHidden(); await expect(edit).toBeFocused();
  await page.getByRole("button", { name: "Grant access", exact: true }).click();
  await page.getByLabel("Temporary password", { exact: true }).fill("long-enough-password");
  await page.getByLabel("Confirm temporary password", { exact: true }).fill("different-password");
  await expect(page.locator("#password-confirmation-error")).toContainText("Passwords do not match");
  await expectResponsiveFit(page, responsiveFit);
});

test("Data disclosures retain category-specific destructive confirmation and focus return", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); await useSettingsContext(page);
  let writes = 0;
  await page.route("**/admin/data", route => { writes++; return route.fulfill({ json: {} }); });
  await page.goto("/settings/data");
  const roster = page.locator(".data-category").filter({ has: page.getByRole("heading", { name: "Roster", exact: true }) });
  const remove = roster.getByRole("button", { name: "Delete roster data", exact: true });
  await expect(remove).toBeHidden(); await roster.getByText("Restore or delete data", { exact: true }).click();
  await remove.click(); const dialog = page.getByRole("dialog", { name: "Delete Roster", exact: true });
  const submit = dialog.getByRole("button", { name: "Delete roster", exact: true });
  await expect(submit).toBeDisabled(); await dialog.getByRole("textbox").fill("DELETE ATTENDANCE"); await expect(submit).toBeDisabled();
  await dialog.getByRole("textbox").fill("DELETE ROSTER"); await expect(submit).toBeEnabled(); expect(writes).toBe(0);
  await page.keyboard.press("Escape"); await expect(dialog).toBeHidden(); await expect(remove).toBeFocused();
});

test("module switches retain draft save and disable review", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); await useSettingsContext(page);
  const writes: unknown[] = [];
  await page.route("**/admin/modules", route => { writes.push(route.request().postDataJSON()); return route.fulfill({ json: {} }); });
  await page.goto("/settings/modules");
  const attendance = page.getByRole("switch", { name: /^Attendance/ });
  await expect(attendance).toBeChecked(); await attendance.uncheck(); expect(writes).toEqual([]);
  await page.getByRole("button", { name: "Review module disable", exact: true }).click();
  await expect(page.getByRole("region", { name: "Confirm module disable" })).toBeFocused();
  expect(writes).toEqual([]); await page.getByRole("button", { name: "Cancel", exact: true }).click(); expect(writes).toEqual([]);
});

test("module draft and disable review survive background refreshes until confirmed", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); await useSettingsContext(page);
  let reads = 0; const writes: { enabled: string[]; revision: number; confirmDisable: { moduleId: string }[] }[] = [];
  await page.route("**/platform/modules", route => { reads += 1; return route.fulfill({ json: attendanceSnapshot({ revision: 4 }) }); });
  await page.route("**/admin/modules", route => { writes.push(route.request().postDataJSON()); return route.fulfill({ json: {} }); });
  await page.goto("/settings/modules");
  const attendance = page.getByRole("switch", { name: /^Attendance/ }); const review = page.getByRole("region", { name: "Confirm module disable" });
  await expect(attendance).toBeChecked(); await attendance.uncheck();
  await page.getByRole("button", { name: "Review module disable", exact: true }).click(); await expect(review).toBeFocused();
  for (const _ of [1, 2]) { const before = reads; await page.evaluate(() => window.dispatchEvent(new Event("focus"))); await expect.poll(() => reads).toBeGreaterThan(before); }
  await page.waitForTimeout(250);
  await expect(attendance).not.toBeChecked(); await expect(review).toBeVisible(); expect(writes).toEqual([]);
  await review.getByRole("button", { name: "Confirm disable", exact: true }).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).toMatchObject({ revision: 4, confirmDisable: [{ moduleId: "attendance" }] }); expect(writes[0].enabled).not.toContain("attendance");
});

test("module draft resets with a notice when the server configuration changes", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); await useSettingsContext(page);
  let snapshot = attendanceSnapshot({ revision: 4 }); const writes: unknown[] = [];
  await page.route("**/platform/modules", route => route.fulfill({ json: snapshot }));
  await page.route("**/admin/modules", route => { writes.push(route.request().postDataJSON()); return route.fulfill({ json: {} }); });
  await page.goto("/settings/modules");
  const attendance = page.getByRole("switch", { name: /^Attendance/ });
  await expect(attendance).toBeChecked(); await attendance.uncheck();
  const choice = page.locator(".module-setting-choice").filter({ has: attendance });
  await expect(choice.getByText("Turns off when you save", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Review module disable", exact: true }).click();
  snapshot = attendanceSnapshot({ revision: 5 }); await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByRole("alert").filter({ hasText: "Module settings changed elsewhere." })).toBeVisible();
  await expect(attendance).toBeChecked(); await expect(page.getByRole("region", { name: "Confirm module disable" })).toBeHidden(); expect(writes).toEqual([]);
});

test("module status follows the unsaved switch instead of the saved state", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); await useSettingsContext(page);
  await page.route("**/platform/modules", route => route.fulfill({ json: attendanceSnapshot({ enabled: false }) }));
  await page.goto("/settings/modules");
  const attendance = page.getByRole("switch", { name: /^Attendance/ });
  const choice = page.locator(".module-setting-choice").filter({ has: attendance });
  await expect(attendance).not.toBeChecked(); await expect(choice.getByText("Disabled", { exact: true })).toBeVisible();
  await attendance.check();
  await expect(choice.getByText("Turns on when you save", { exact: true })).toBeVisible();
  await expect(choice.getByText("Disabled", { exact: true })).toHaveCount(0);
});

test("scheduler job disclosures retain complete timestamps and provider-delivery distinction", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); await useSettingsContext(page);
  await page.addInitScript(() => localStorage.setItem("lancerlogin-debug-mode", "true"));
  const jobs = Object.fromEntries(["core.housekeeping", "core.discord-commands", "core.notion-people", "attendance.google-calendar", "attendance.discord-calendar", "attendance.discord-channel", "attendance.discord-notices", "attendance.discord-anomalies", "attendance.discord-check-in", "attendance.discord-label-roles", "hour-tracking.publication", "hour-tracking.check-in-posts"].map(id => [id, { next: 1_797_600_000_000, last: 1_797_599_000_000, outcome: "ok" }]));
  await page.route("**/admin/scheduler", route => route.fulfill({ json: { enabled: true, jobs } }));
  await page.goto("/settings/background-scheduler");
  await expect(page.getByText("Last loaded scheduler state:")).toContainText("Running");
  await expect(page.getByText(/Job outcomes describe one pass, not delivery to a provider/)).toBeVisible();
  const job = page.locator(".scheduler-job").first(); await expect(job.getByText("Last attempt", { exact: true })).toBeHidden();
  await job.locator("summary").click(); await expect(job.getByText("Last attempt", { exact: true })).toBeVisible();
  await expect(job.locator("dd")).toHaveCount(2); await expectResponsiveFit(page, responsiveFit);
});

for (const theme of ["light", "dark"] as const) test(`Settings keeps approved compact pages within 320px in ${theme}`, async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 }); await page.addInitScript(value => localStorage.setItem("lancerlogin-theme", value), theme);
  await useSettingsContext(page);
  await page.route("**/attendance/policy", route => route.fulfill({ json: { labels: [], rules: [], recentDays: 30 } }));
  await page.route("**/admin/integrations/discord/label-roles", route => route.fulfill({ json: { mappings: [], integrationAvailable: false } }));
  await page.route("**/admin/kiosks/fingerprint-reset", route => route.fulfill({ json: { resetCommands: [] } }));
  for (const [path] of [...routes, ["/settings/modules"], ["/settings/attendance"], ["/settings/fingerprint-recovery"]]) {
    await page.goto(path); await expect(page.locator("main h1")).toBeVisible();
    await expectResponsiveFit(page, responsiveFit);
    if (path === "/settings/modules") {
      const row = page.locator(".module-setting-choice").first();
      // Measure both boxes in one layout pass: content above the list can still settle, moving the whole row between
      // two separate boundingBox() round trips while the title and toggle stay aligned with each other.
      const [title, toggle] = await row.evaluate(element => [element.querySelector("strong")!, element.querySelector("[role=switch]")!].map(item => { const { y, height } = item.getBoundingClientRect(); return { y, height }; }));
      expect(Math.abs(title.y + title.height / 2 - toggle.y - toggle.height / 2)).toBeLessThan(2);
    }
    await page.screenshot({ path: test.info().outputPath(`${path.split("/").pop()}-${theme}-320.png`), fullPage: true });
  }
});

const unavailablePlugin = { id: "synthetic-retired", label: "Retired Synthetic Plugin", status: "missing", requiredBackupVersion: 3, installedBackupVersion: null, requiredContractVersion: 1, installedContractVersion: null, source: "https://example.test/plugins/synthetic-retired-with-a-long-repository-name.git", commit: "a".repeat(40), rows: 2 };
const restoreSession = "7a1f0c7e-4c1b-4d5e-9f3a-2b6c8d0e1f2a";
async function openInstallationRestore(page: Page, file: unknown = { product: "LancerLogin", schemaVersion: 42 }) {
  await page.goto("/settings/data");
  const installation = page.locator(".data-category").filter({ has: page.getByRole("heading", { name: "Entire installation", exact: true }) });
  await installation.getByText("Restore or delete data", { exact: true }).click();
  await installation.getByRole("button", { name: "Restore file", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Restore Entire installation" });
  await dialog.locator("input[type='file']").setInputFiles({ name: "installation.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(file)) });
  await dialog.getByRole("textbox").fill("RESTORE INSTALLATION");
  await dialog.getByRole("button", { name: "Validate and restore", exact: true }).click();
  return dialog;
}

for (const { viewport, theme } of pairedViews) {
  test(`installation restore names unavailable plugin modules and requires an explicit discard at ${viewport.width}x${viewport.height} in ${theme} mode`, async ({ page }) => {
    await page.setViewportSize(viewport); await page.emulateMedia({ reducedMotion: "reduce", colorScheme: theme });
    await page.addInitScript((savedTheme) => localStorage.setItem("lancerlogin-theme", savedTheme), theme);
    await useSettingsContext(page);
    const requests: { excludeModules?: string[] }[] = [];
    // The restore starts by sending the backup document; the API refuses it there, before anything is uploaded or replaced.
    await page.route("**/admin/data/restore/sessions", (route) => {
      const body = route.request().postDataJSON() as { excludeModules?: string[]; document: string; parts: unknown[] }; requests.push(body);
      expect(JSON.parse(body.document)).toEqual({ product: "LancerLogin", schemaVersion: 42 }); expect(body.parts).toEqual([]);
      return body.excludeModules
        ? route.fulfill({ status: 201, json: { id: restoreSession, digest: "d".repeat(64), parts: [] } })
        : route.fulfill({ status: 409, json: { error: "This backup contains module data this installation cannot restore. Install the listed modules and retry, or confirm a restore that discards their data.", code: "module-restore-refused", reason: "unavailable-modules", modules: [unavailablePlugin], dependencies: [], optOut: { available: true, excludeModules: [unavailablePlugin.id] }, details: [] } });
    });
    await page.route(`**/admin/data/restore/sessions/${restoreSession}/commit`, (route) => {
      expect(route.request().postDataJSON()).toEqual({ confirmation: "RESTORE INSTALLATION", digest: "d".repeat(64) });
      return route.fulfill({ json: { restored: true, scope: "installation", recovery: { revokedKiosks: 0, invalidatedPairingCodes: 0, pausedProviderOperations: 0 }, excludedModules: [{ id: unavailablePlugin.id, label: unavailablePlugin.label, status: "missing", backupVersion: 3, source: unavailablePlugin.source, commit: unavailablePlugin.commit, rows: 2 }] } });
    });
    const dialog = await openInstallationRestore(page);
    const notice = dialog.getByRole("alert").filter({ hasText: "Retired Synthetic Plugin" });
    await expect(notice).toContainText("not installed"); await expect(notice).toContainText("holds 2 records"); await expect(notice).toContainText(unavailablePlugin.commit);
    await expect(dialog.getByRole("button", { name: "Validate and restore", exact: true })).toBeDisabled();
    const discard = dialog.getByRole("checkbox", { name: "Discard 2 records from this module and restore everything else" });
    await expect(discard).not.toBeChecked();
    const label = await dialog.locator(".module-restore-refusal .checkbox-field").boundingBox(); expect(label!.height).toBeGreaterThanOrEqual(44);
    const unchecked = await discard.evaluate((element) => { const style = getComputedStyle(element); return { appearance: style.appearance, width: style.width, height: style.height, radius: style.borderRadius, background: style.backgroundColor }; });
    expect(unchecked.appearance).toBe("none"); expect(parseFloat(unchecked.width)).toBeGreaterThanOrEqual(20); expect(unchecked.width).toBe(unchecked.height); expect(unchecked.radius).not.toBe("0px"); expect(unchecked.background).not.toBe("rgba(0, 0, 0, 0)");
    await expectResponsiveFit(page, responsiveFit);
    await discard.focus(); await page.keyboard.press("Space"); await expect(discard).toBeChecked();
    const checked = await discard.evaluate((element) => { const probe = document.createElement("span"); probe.style.color = "var(--primary)"; element.parentElement!.append(probe); const primary = getComputedStyle(probe).color; probe.remove(); return { background: getComputedStyle(element).backgroundColor, primary }; });
    expect(checked.background).toBe(checked.primary);
    expect(requests.map((request) => request.excludeModules)).toEqual([undefined]);
    await dialog.getByRole("button", { name: "Restore without these modules", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "Discarded Retired Synthetic Plugin (2 records)." })).toBeVisible();
    expect(requests.map((request) => request.excludeModules)).toEqual([undefined, [unavailablePlugin.id]]);
  });
}

test("installation restore offers no discard while an included module depends on an unavailable one", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); await useSettingsContext(page);
  const requests: unknown[] = [];
  await page.route("**/admin/data/restore/sessions", (route) => { requests.push(route.request().postDataJSON()); return route.fulfill({ status: 409, json: { error: "This backup contains module data that cannot be discarded because restored modules depend on it. Install the listed modules and retry.", code: "module-restore-refused", reason: "excluded-module-dependency", modules: [{ ...unavailablePlugin, status: "newer", installedBackupVersion: 2, source: null, commit: null }], dependencies: [{ moduleId: "synthetic-addon", label: "Synthetic Add-on", dependsOn: unavailablePlugin.id }], optOut: { available: false, excludeModules: [unavailablePlugin.id] }, details: [] } }); });
  const dialog = await openInstallationRestore(page);
  const notice = dialog.getByRole("alert").filter({ hasText: "Retired Synthetic Plugin" });
  await expect(notice).toContainText("installed version is older (module backup version 2)");
  await expect(notice).toContainText("Synthetic Add-on depends on Retired Synthetic Plugin");
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Validate and restore", exact: true })).toBeDisabled();
  await dialog.locator("input[type='file']").setInputFiles({ name: "other.json", mimeType: "application/json", buffer: Buffer.from("{}") });
  await expect(notice).toHaveCount(0); await expect(dialog.getByRole("button", { name: "Validate and restore", exact: true })).toBeEnabled();
  expect(requests).toHaveLength(1);
  await expectResponsiveFit(page, responsiveFit);
});

/** A backup whose scans are large enough to be uploaded in several parts. */
function partedBackup(scans = 900) {
  const events = Array.from({ length: scans }, (_, index) => ({ id: `test-event-${String(index).padStart(24, "0")}`, installation_id: "primary", member_id: "test-member-000000000000000000000001", meeting_id: "test-meeting-00000000000000000000001", source: "kiosk", occurred_at: "2026-01-05T18:00:00.000Z", kiosk_event_id: `test-scan-${String(index).padStart(25, "0")}`, created_by: null, action: "check_in" }));
  return { product: "LancerLogin", schemaVersion: 52, scope: "installation", exportedAt: "2026-01-06T00:00:00.000Z", tables: { members: [{ id: "test-member-000000000000000000000001", first_name: "Test", last_name: "Student A" }], attendance_events: events } };
}
for (const { viewport, theme } of pairedViews) {
  test(`a large restore uploads in parts, shows its progress and replaces the data in one last request at ${viewport.width}x${viewport.height} in ${theme} mode`, async ({ page }) => {
    await page.setViewportSize(viewport); await page.emulateMedia({ reducedMotion: "reduce", colorScheme: theme });
    await page.addInitScript((savedTheme) => localStorage.setItem("lancerlogin-theme", savedTheme), theme);
    await useSettingsContext(page);
    const file = partedBackup(); const calls: string[] = []; const uploaded = new Map<number, unknown[]>(); let declared: { table: string; rows: number; sha256: string }[] = [];
    let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route("**/admin/data/restore/sessions", (route) => {
      const body = route.request().postDataJSON() as { scope: string; confirmation: string; document: string; parts: typeof declared }; calls.push("start"); declared = body.parts;
      expect([body.scope, body.confirmation]).toEqual(["installation", "RESTORE INSTALLATION"]);
      // The document keeps the small tables and none of the scans; each part names its table, its rows and its digest.
      expect(JSON.parse(body.document)).toEqual({ ...file, tables: { ...file.tables, attendance_events: [] } });
      expect(declared.length).toBeGreaterThanOrEqual(3); expect(declared.every((part) => part.table === "attendance_events" && /^[0-9a-f]{64}$/.test(part.sha256))).toBe(true);
      return route.fulfill({ status: 201, json: { id: restoreSession, digest: "d".repeat(64), parts: declared.map((_, index) => index) } });
    });
    await page.route(`**/admin/data/restore/sessions/${restoreSession}/parts/*`, async (route) => {
      const seq = Number(route.request().url().split("/").at(-1)); calls.push("part"); expect(route.request().method()).toBe("PUT");
      const body = route.request().postDataBuffer()!; expect(body.length).toBeLessThanOrEqual(65_536); uploaded.set(seq, JSON.parse(body.toString("utf8")) as unknown[]);
      // The first part is acknowledged at once and the rest wait, so the progress line can be read.
      if (seq !== 0) await held;
      return route.fulfill({ json: { received: seq } });
    });
    await page.route(`**/admin/data/restore/sessions/${restoreSession}/commit`, (route) => { calls.push("commit"); expect(route.request().postDataJSON()).toEqual({ confirmation: "RESTORE INSTALLATION", digest: "d".repeat(64) }); return route.fulfill({ json: { restored: true, scope: "installation", recovery: { revokedKiosks: 2, invalidatedPairingCodes: 2, pausedProviderOperations: 1 } } }); });
    await page.route("**/admin/data/restore", (route) => { calls.push("single request"); return route.fulfill({ status: 500, json: {} }); });
    const dialog = await openInstallationRestore(page, file);
    const progress = dialog.getByRole("status");
    await expect(progress).toHaveText(/^Uploading the backup: 1 of \d+ parts\. Nothing is replaced until every part has arrived\.$/);
    expect(await progress.textContent()).toContain(`1 of ${declared.length} parts`);
    await expect(dialog.getByRole("button", { name: "Restoring…", exact: true })).toBeDisabled(); await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeDisabled();
    expect(calls).not.toContain("commit");
    await expectResponsiveFit(page, responsiveFit);
    const box = await progress.boundingBox(); const frame = await dialog.boundingBox(); expect(box!.x).toBeGreaterThanOrEqual(frame!.x); expect(box!.x + box!.width).toBeLessThanOrEqual(frame!.x + frame!.width + 1);
    await dialog.screenshot({ path: test.info().outputPath(`restore-progress-${viewport.width}-${theme}.png`) });
    release();
    await expect(page.getByRole("status").filter({ hasText: "Entire installation restored successfully. 2 kiosk credentials were retired and must be paired again. 1 provider operation requires explicit review before retry." })).toBeVisible();
    // Every scan went up exactly once, in parts, and the one request that replaces data came last.
    expect([...uploaded.keys()].sort((left, right) => left - right).flatMap((seq) => uploaded.get(seq)!)).toEqual(file.tables.attendance_events);
    expect(calls.filter((call) => call !== "part")).toEqual(["start", "commit"]); expect(calls.at(-1)).toBe("commit"); expect(calls.filter((call) => call === "part")).toHaveLength(declared.length);
  });
}

for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
  test(`a restore that would write most of the Free plan's daily database allowance warns first and lets the Admin continue or cancel at ${viewport.width}x${viewport.height} in dark mode`, async ({ page }) => {
    await page.setViewportSize(viewport); await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "dark" });
    await page.addInitScript(() => localStorage.setItem("lancerlogin-theme", "dark"));
    await useSettingsContext(page);
    // 12,000 scans at 7 written rows each, and one member at 6: 84,006 rows, over the 80,000 the dialog warns at.
    const file = partedBackup(14_000); const calls: string[] = [];
    await page.route("**/admin/data/restore/sessions", (route) => { const body = route.request().postDataJSON() as { parts: unknown[] }; calls.push("start"); return route.fulfill({ status: 201, json: { id: restoreSession, digest: "d".repeat(64), parts: body.parts.map((_, index) => index), estimatedRowsWritten: 84_006 } }); });
    await page.route(`**/admin/data/restore/sessions/${restoreSession}/parts/*`, (route) => { calls.push("part"); return route.fulfill({ json: { received: 0 } }); });
    await page.route(`**/admin/data/restore/sessions/${restoreSession}/commit`, (route) => { calls.push("commit"); return route.fulfill({ json: { restored: true, scope: "installation", recovery: { revokedKiosks: 0, invalidatedPairingCodes: 0, pausedProviderOperations: 0 } } }); });
    await page.route("**/admin/data/restore", (route) => { calls.push("single request"); return route.fulfill({ status: 500, json: {} }); });
    const dialog = await openInstallationRestore(page, file);
    const warning = dialog.getByRole("alert");
    await expect(warning).toHaveText("This restore writes at least about 84,000 database rows. Cloudflare's Free plan allows 100,000 a day across the account, and passing that stops the dashboard and kiosks until 00:00 UTC. Continue if the account's plan allows it or the installation can wait until then.");
    await expect(warning).toHaveCount(1); await expect(warning).toHaveClass(/warning-callout/);
    // Nothing was sent: the Admin has two choices, both enabled.
    expect(calls).toEqual([]);
    const proceed = dialog.getByRole("button", { name: "Restore anyway", exact: true }); await expect(proceed).toBeEnabled(); await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeEnabled();
    await expect(dialog.getByRole("button", { name: "Validate and restore", exact: true })).toHaveCount(0);
    await expectResponsiveFit(page, responsiveFit);
    const box = await warning.boundingBox(); const frame = await dialog.boundingBox(); expect(box!.x).toBeGreaterThanOrEqual(frame!.x); expect(box!.x + box!.width).toBeLessThanOrEqual(frame!.x + frame!.width + 1);
    await dialog.screenshot({ path: test.info().outputPath(`restore-write-warning-${viewport.width}-dark.png`) });
    // Cancel sends nothing; choosing the file again asks again.
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click(); await expect(dialog).toHaveCount(0); expect(calls).toEqual([]);
    const reopened = await openInstallationRestore(page, file); await expect(reopened.getByRole("alert")).toContainText("84,000 database rows"); expect(calls).toEqual([]);
    await reopened.getByRole("button", { name: "Restore anyway", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "Entire installation restored successfully." })).toBeVisible();
    expect(calls[0]).toBe("start"); expect(calls.at(-1)).toBe("commit"); expect(calls).not.toContain("single request");
  });
}

test("the write warning comes before the single request too, and a small restore shows none", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); await useSettingsContext(page);
  const requests: { backup: { tables: { attendance_events: unknown[] } } }[] = [];
  // The preview API has no restore sessions (404), so the dashboard uses the single request, as against an earlier release.
  await page.route("**/admin/data/restore", (route) => { requests.push(route.request().postDataJSON()); return route.fulfill({ json: { restored: true, scope: "installation", recovery: { revokedKiosks: 0, invalidatedPairingCodes: 0, pausedProviderOperations: 0 } } }); });
  const dialog = await openInstallationRestore(page, partedBackup(14_000));
  await expect(dialog.getByRole("alert")).toContainText("This restore writes at least about 84,000 database rows."); expect(requests).toEqual([]);
  // A smaller file chosen instead clears the warning and restores at once.
  await dialog.locator("input[type='file']").setInputFiles({ name: "small.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(partedBackup(40))) });
  await expect(dialog.getByRole("alert")).toHaveCount(0); await expect(dialog.getByRole("button", { name: "Validate and restore", exact: true })).toBeEnabled();
  await dialog.locator("input[type='file']").setInputFiles({ name: "installation.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(partedBackup(14_000))) });
  await dialog.getByRole("button", { name: "Validate and restore", exact: true }).click(); await expect(dialog.getByRole("alert")).toContainText("84,000"); expect(requests).toEqual([]);
  await dialog.getByRole("button", { name: "Restore anyway", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Entire installation restored successfully." })).toBeVisible();
  expect(requests).toHaveLength(1); expect(requests[0]!.backup.tables.attendance_events).toHaveLength(14_000);
});

test("a part the API refuses stops the restore, cancels it and says nothing was changed", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); await useSettingsContext(page);
  const calls: string[] = [];
  await page.route("**/admin/data/restore/sessions", (route) => { const body = route.request().postDataJSON() as { parts: unknown[] }; return route.fulfill({ status: 201, json: { id: restoreSession, digest: "d".repeat(64), parts: body.parts.map((_, index) => index) } }); });
  await page.route(`**/admin/data/restore/sessions/${restoreSession}/parts/*`, (route) => { calls.push("part"); return route.fulfill({ status: 409, json: { error: "A part of the backup did not arrive as it was sent. Nothing was changed.", code: "restore_part_mismatch" } }); });
  await page.route(`**/admin/data/restore/sessions/${restoreSession}`, (route) => { calls.push(route.request().method()); return route.fulfill({ json: { cancelled: true } }); });
  await page.route(`**/admin/data/restore/sessions/${restoreSession}/commit`, (route) => { calls.push("commit"); return route.fulfill({ status: 500, json: {} }); });
  const dialog = await openInstallationRestore(page, partedBackup());
  await expect(dialog.getByRole("alert")).toHaveText("A part of the backup did not arrive as it was sent. Nothing was changed.");
  await expect(dialog.getByRole("status")).toHaveCount(0); await expect(dialog.getByRole("button", { name: "Validate and restore", exact: true })).toBeEnabled();
  expect(calls).toContain("DELETE"); expect(calls).not.toContain("commit");
  await expectResponsiveFit(page, responsiveFit);
});

test("an API without restore in parts takes the whole file in one request", async ({ page }) => {
  await useSettingsContext(page);
  const requests: { scope: string; confirmation: string; backup: unknown }[] = [];
  // The preview API has no restore sessions and answers 404, as a release before restore in parts does.
  await page.route("**/admin/data/restore", (route) => { requests.push(route.request().postDataJSON()); return route.fulfill({ json: { restored: true, scope: "installation", recovery: { revokedKiosks: 0, invalidatedPairingCodes: 0, pausedProviderOperations: 0 } } }); });
  const file = partedBackup(); await openInstallationRestore(page, file);
  await expect(page.getByRole("status").filter({ hasText: "Entire installation restored successfully." })).toBeVisible();
  expect(requests).toEqual([{ scope: "installation", confirmation: "RESTORE INSTALLATION", backup: file }]);
});

test("a large backup downloads in parts with its progress and saves the assembled file", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); await useSettingsContext(page);
  const session = "7a1f0c7e-4c1b-4d5e-9f3a-2b6c8d0e1f2b"; const calls: string[] = [];
  const document = { product: "LancerLogin", format: "lancerlogin-community-modular", formatVersion: 1, schemaVersion: 52, scope: "meetings", exportedAt: "2026-01-06T00:00:00.000Z", tables: { meeting_weight_categories: [], meetings: [], attendance_events: [] } };
  const parts = [{ seq: 1_000_000, rows: 1, table: "meetings" }, { seq: 2_000_000, rows: 2, table: "attendance_events" }, { seq: 2_000_001, rows: 1, table: "attendance_events" }];
  const payloads: Record<number, unknown[][]> = { 1_000_000: [["test-meeting-1", "Test Meeting A", 1.5]], 2_000_000: [["test-event-1", "check_in", null], ["test-event-2", "check_out", null]], 2_000_001: [["test-event-3", "check_in", "admin"]] };
  let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/admin/data/backup/sessions", (route) => { calls.push("start"); expect(route.request().postDataJSON()).toEqual({ scope: "meetings" }); return route.fulfill({ status: 201, json: { id: session, expiresAt: "2099-01-01T00:00:00.000Z", filename: "lancerlogin-meetings-backup-2026-01-06.json", document, columns: { meetings: ["id", "title", "attendance_weight"], attendance_events: ["id", "action", "created_by"] }, parts } }); });
  await page.route(`**/admin/data/backup/sessions/${session}/parts/*`, async (route) => { const seq = Number(route.request().url().split("/").at(-1)); calls.push("part"); if (seq !== 1_000_000) await held; return route.fulfill({ json: payloads[seq] }); });
  await page.route(`**/admin/data/backup/sessions/${session}/complete`, (route) => { calls.push("complete"); return route.fulfill({ json: { completed: true } }); });
  await page.route("**/admin/data/backup?scope=*", (route) => { calls.push("single request"); return route.fulfill({ status: 500, json: {} }); });
  await page.goto("/settings/data");
  const category = page.locator(".data-category").filter({ has: page.getByRole("heading", { name: "Meetings and attendance", exact: true }) });
  const saved = page.waitForEvent("download");
  await category.getByRole("button", { name: "Download backup", exact: true }).click();
  await expect(category.getByRole("button", { name: "Downloading… 33%", exact: true })).toBeDisabled();
  await expectResponsiveFit(page, responsiveFit);
  release();
  const download = await saved; expect(download.suggestedFilename()).toBe("lancerlogin-meetings-backup-2026-01-06.json");
  const stream = await download.createReadStream(); const chunks: Buffer[] = []; for await (const chunk of stream) chunks.push(chunk as Buffer);
  expect(JSON.parse(Buffer.concat(chunks).toString("utf8"))).toEqual({ ...document, tables: { meeting_weight_categories: [], meetings: [{ id: "test-meeting-1", title: "Test Meeting A", attendance_weight: 1.5 }], attendance_events: [{ id: "test-event-1", action: "check_in", created_by: null }, { id: "test-event-2", action: "check_out", created_by: null }, { id: "test-event-3", action: "check_in", created_by: "admin" }] } });
  await expect(page.getByRole("status").filter({ hasText: "Meetings and attendance backup downloaded. Store it securely." })).toBeVisible();
  await expect(category.getByRole("button", { name: "Download backup", exact: true })).toBeEnabled();
  expect(calls).toEqual(["start", "part", "part", "part", "complete"]);
});

test("Admin can add a Google email from Access and sees API errors inline", async ({ page }) => {
  await useSettingsContext(page);
  const writes: unknown[] = []; let fail = false; let savedEmail: string | null = null;
  await page.route("**/admin/users", (route) => route.fulfill({ json: { users: [{ id: "user-1", localUsername: "admin", email: savedEmail, role: "admin", active: 1, memberId: "member-1", memberExternalId: "A-101", memberFirstName: "Avery", memberLastName: "Stone", createdAt: new Date().toISOString() }] } }));
  await page.route("**/admin/users/user-1", route => { const body = route.request().postDataJSON() as { email: string | null }; writes.push(body); if (fail) return route.fulfill({ status: 409, json: { error: "Another account already uses that Google email." } }); savedEmail = body.email; return route.fulfill({ json: {} }); });
  await page.goto("/settings/access");
  const edit = page.getByRole("button", { name: "Edit Avery Stone access" });
  await edit.focus(); await page.keyboard.press("Enter");
  const email = page.getByRole("textbox", { name: "Google email for Avery Stone", exact: true });
  await expect(email).toBeVisible(); await expect(email).toHaveValue(""); expect(writes).toEqual([]);
  await email.fill("test.student.a@example.test"); await email.press("Enter");
  await expect.poll(() => writes).toEqual([{ email: "test.student.a@example.test" }]);
  await expect(page.getByRole("status").filter({ hasText: /^Saved$/ })).toBeVisible();
  fail = true;
  await email.fill("test.student.b@example.test"); await page.getByRole("button", { name: "Save", exact: true }).click();
  const failure = page.locator(".access-edit-panel").getByRole("alert");
  await expect(failure).toHaveText("Another account already uses that Google email."); await expect(failure).toBeFocused();
  await expect(email).toHaveAttribute("aria-invalid", "true");
  await email.fill(""); await email.press("Enter");
  await expect.poll(() => writes.at(-1)).toEqual({ email: null });
  await expectResponsiveFit(page, responsiveFit);
});

const accessUsers = [
  { id: "operator-b", localUsername: "test.operator.b", role: "operator", active: 1, memberId: "member-b", memberExternalId: "T-102", memberFirstName: "Test Student", memberLastName: "B", createdAt: "2026-09-01T00:00:00.000Z" },
  { id: "admin-z", email: "Test.Admin.Z@Example.Test", role: "admin", active: 1, createdAt: "2026-09-02T00:00:00.000Z" },
  { id: "admin-a", localUsername: "test.admin.a", email: "test.student.a@example.test", role: "admin", active: 1, memberId: "member-a", memberExternalId: "T-101", memberFirstName: "Test Student", memberLastName: "A", createdAt: "2026-09-03T00:00:00.000Z" },
  { id: "operator-c", localUsername: "test.operator.c", role: "operator", active: 0, createdAt: "2026-09-04T00:00:00.000Z" },
];
async function useAccessAccounts(page: Page) {
  await useSettingsContext(page);
  const writes: { url: string; method: string; body: unknown }[] = [];
  const grants: Record<string, { userId: string; revision: number; capabilities: string[] }> = { "operator-b": { userId: "operator-b", revision: 2, capabilities: ["attendance.manage"] }, "operator-c": { userId: "operator-c", revision: 0, capabilities: [] }, "admin-a": { userId: "admin-a", revision: 0, capabilities: [] }, "admin-z": { userId: "admin-z", revision: 0, capabilities: [] } };
  await page.route("**/admin/users", (route) => route.fulfill({ json: { users: accessUsers } }));
  await page.route("**/admin/users/*", (route) => { writes.push({ url: route.request().url(), method: route.request().method(), body: route.request().postDataJSON() }); return route.fulfill({ json: { ok: true } }); });
  await page.route("**/admin/modules/assignments/*", (route) => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split("/").at(-1)!);
    if (route.request().method() === "PUT") { const body = route.request().postDataJSON() as { capabilities: string[]; revision: number }; writes.push({ url: route.request().url(), method: "PUT", body }); grants[id] = { userId: id, revision: body.revision + 1, capabilities: body.capabilities }; }
    return route.fulfill({ json: grants[id] });
  });
  return writes;
}

for (const view of [{ width: 1280, height: 900, theme: "light" }, { width: 390, height: 844, theme: "dark" }] as const) test(`Accounts and roles lists sorted accounts with one edit panel at ${view.width} ${view.theme}`, async ({ page }) => {
  await page.setViewportSize(view); await page.addInitScript((theme) => localStorage.setItem("lancerlogin-theme", theme), view.theme);
  const writes = await useAccessAccounts(page);
  await page.goto("/settings/access");
  const card = page.locator(".user-section");
  await expect(card.getByRole("heading", { name: "Accounts and roles" })).toBeVisible();
  await expect(card.getByText("3 active accounts", { exact: true })).toBeVisible();
  await expect(card.getByText("Only Admins can grant dashboard access or change roles.", { exact: true })).toBeHidden();
  const rows = card.locator(".access-table").first().locator("tr.settings-account");
  await expect(rows).toHaveCount(3);
  await expect(rows.locator("td[data-label='Name'] strong")).toHaveText(["Test Student A", "test.admin.z@example.test", "Test Student B"]);
  await expect(rows.nth(0)).toContainText("T-101"); await expect(rows.nth(0)).toContainText("test.admin.a (local)"); await expect(rows.nth(0)).toContainText("test.student.a@example.test");
  await expect(rows.nth(1)).toContainText("Not on roster");
  await expect(rows.locator(".access-role-badge")).toHaveText(["Admin", "Admin", "Operator"]);
  await expect(rows.locator("td[data-label='Modules']")).toHaveText(["All", "All", "Attendance"]);
  const inactive = card.getByText("Inactive accounts (1)", { exact: true });
  const inactiveRow = card.locator(".access-inactive tr.settings-account");
  await expect(inactiveRow).toBeHidden(); await inactive.click(); await expect(inactiveRow).toBeVisible(); await expect(inactiveRow).toContainText("test.operator.c (local)");

  const grant = card.getByRole("button", { name: "Grant access", exact: true });
  await grant.click(); await expect(card.getByRole("button", { name: "Cancel", exact: true }).first()).toHaveAttribute("aria-expanded", "true");
  await expect(card.getByLabel("Temporary password", { exact: true })).toBeVisible();
  await card.locator(".access-header").getByRole("button", { name: "Cancel", exact: true }).click(); await expect(card.getByLabel("Temporary password", { exact: true })).toHaveCount(0); await expect(grant).toBeFocused();

  // Opening a second account closes the first and discards its unsaved change.
  await card.getByRole("button", { name: "Edit Test Student B access" }).click();
  const operatorPanel = card.getByRole("form", { name: "Edit Test Student B" });
  await expect(operatorPanel.getByText("Local username", { exact: true })).toBeVisible(); await expect(operatorPanel.locator("output")).toHaveText("test.operator.b");
  const manage = operatorPanel.getByRole("checkbox", { name: /Manage Attendance/ }); await expect(manage).toBeChecked();
  await manage.uncheck();
  await card.getByRole("button", { name: "Edit Test Student A access" }).click();
  await expect(operatorPanel).toHaveCount(0); await expect(card.locator(".access-edit-panel")).toHaveCount(1);
  await expect(card.getByRole("form", { name: "Edit Test Student A" }).getByText("Admins can use every enabled module.", { exact: true })).toBeVisible();
  await card.getByRole("button", { name: "Edit Test Student B access" }).click();
  await expect(card.getByRole("form", { name: "Edit Test Student B" }).getByRole("checkbox", { name: /Manage Attendance/ })).toBeChecked();
  expect(writes).toEqual([]);

  // One Save sends the account change, then the module assignment change.
  const panel = card.getByRole("form", { name: "Edit Test Student B" });
  await panel.getByRole("textbox", { name: "Google email for Test Student B" }).fill("test.student.b@example.test");
  await panel.getByRole("checkbox", { name: /Manage Attendance/ }).uncheck();
  await panel.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => writes.map(({ method, body }) => ({ method, body }))).toEqual([{ method: "PATCH", body: { email: "test.student.b@example.test" } }, { method: "PUT", body: { capabilities: [], revision: 2 } }]);
  await expect(panel.getByRole("status").filter({ hasText: /^Saved$/ })).toBeVisible();
  await expectResponsiveFit(page, responsiveFit);
  await page.screenshot({ path: test.info().outputPath(`access-edit-${view.width}-${view.theme}.png`), fullPage: true });

  // Deactivation asks inline before it writes.
  await panel.getByRole("button", { name: "Deactivate account", exact: true }).click();
  const confirm = panel.getByRole("button", { name: "Confirm deactivate", exact: true }); await expect(confirm).toBeFocused(); expect(writes).toHaveLength(2);
  await panel.getByRole("button", { name: "Keep as is", exact: true }).click(); await expect(panel.getByRole("button", { name: "Deactivate account", exact: true })).toBeFocused();
  await panel.getByRole("button", { name: "Deactivate account", exact: true }).click(); await confirm.click();
  await expect.poll(() => writes.at(-1)?.body).toEqual({ active: false });
  await expect(card.getByRole("status").filter({ hasText: "Test Student B was deactivated and signed out." })).toBeVisible();
  await expectResponsiveFit(page, responsiveFit);
  await page.screenshot({ path: test.info().outputPath(`access-${view.width}-${view.theme}.png`), fullPage: true });
});

test("Admin resets another account's password from Access", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const writes = await useAccessAccounts(page); let fail = false;
  // The update maintenance pause refuses before anything is written, so its message stands as it is.
  await page.route("**/admin/users/operator-b", (route) => fail ? route.fulfill({ status: 503, json: { error: "Try again shortly.", code: "update_maintenance" } }) : route.fallback());
  await page.goto("/settings/access");
  const card = page.locator(".user-section");
  // A Google-only account has no password to set, and an inactive account cannot sign in.
  await card.getByRole("button", { name: "Edit test.admin.z@example.test access" }).click();
  await expect(card.locator(".access-edit-panel")).toBeVisible(); await expect(card.locator(".access-password-section")).toHaveCount(0);
  await card.getByText("Inactive accounts (1)", { exact: true }).click();
  await card.getByRole("button", { name: "Edit test.operator.c access" }).click();
  await expect(card.locator(".access-edit-panel")).toBeVisible(); await expect(card.locator(".access-password-section")).toHaveCount(0);

  await card.getByRole("button", { name: "Edit Test Student B access" }).click();
  const panel = card.getByRole("form", { name: "Edit Test Student B" });
  const reset = panel.getByRole("button", { name: "Reset password for Test Student B", exact: true });
  await reset.click();
  const password = panel.getByLabel("New password", { exact: true }); const confirmation = panel.getByLabel("Confirm new password", { exact: true });
  await expect(password).toBeFocused(); await expect(panel.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await panel.getByRole("button", { name: "Cancel reset", exact: true }).click(); await expect(reset).toBeFocused(); await reset.click();
  await password.fill("too short"); await password.press("Enter");
  await expect(panel.getByRole("alert")).toHaveText("Enter a password of at least 12 characters."); await expect(password).toBeFocused();
  await password.fill("synthetic horse battery"); await confirmation.fill("synthetic horse"); await confirmation.press("Enter");
  await expect(panel.getByRole("alert")).toHaveText("Passwords do not match."); await expect(confirmation).toBeFocused(); expect(writes).toEqual([]);
  await confirmation.fill("synthetic horse battery"); fail = true;
  await panel.getByRole("button", { name: "Set new password", exact: true }).click();
  await expect(panel.getByRole("alert")).toHaveText("Try again shortly."); await expect(password).toHaveValue("synthetic horse battery");
  await expectResponsiveFit(page, responsiveFit);
  await page.screenshot({ path: test.info().outputPath("access-password-reset-390.png"), fullPage: true });
  fail = false; await panel.getByRole("button", { name: "Set new password", exact: true }).click();
  const done = panel.getByRole("status").filter({ hasText: "Password changed. Test Student B was signed out everywhere." });
  await expect(done).toBeVisible(); await expect(done).toBeFocused(); await expect(password).toHaveCount(0);
  // Only a salt and the derived key leave the browser.
  expect(writes).toEqual([{ url: expect.stringContaining("/admin/users/operator-b"), method: "PATCH", body: { localPasswordKey: { salt: expect.any(String), key: expect.any(String) } } }]);
  expect(JSON.stringify(writes)).not.toContain("synthetic horse battery");
  await expect(panel.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
});

test("Admin who changes their own password is returned to sign-in", async ({ page }) => {
  const writes = await useAccessAccounts(page); await mockSession(page, "admin", { id: "admin-a", debugMode: false });
  let loggedOut = 0; await page.route("**/auth/logout", (route) => { loggedOut += 1; return route.fulfill({ json: { ok: true } }); });
  await page.goto("/settings/access");
  await page.getByRole("button", { name: "Edit Test Student A access" }).click();
  await page.getByRole("button", { name: "Change password", exact: true }).click();
  await expect(page.getByText("You will be signed out everywhere, including here.")).toBeVisible();
  await page.getByLabel("New password", { exact: true }).fill("synthetic horse battery"); await page.getByLabel("Confirm new password", { exact: true }).fill("synthetic horse battery");
  await page.getByRole("button", { name: "Set password and sign out", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Sign in", exact: true })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Password changed. Sign in" })).toBeVisible();
  // The password change already ended the session, so a logout that could arrive after the next sign-in is not sent.
  expect(writes).toHaveLength(1); expect(loggedOut).toBe(0);
});

test("a password reset that fails after its panel was left reports what is known, and a retry clears it", async ({ page }) => {
  await useAccessAccounts(page); let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; }); let drop = true;
  await page.route("**/admin/users/operator-b", async (route) => { if (!drop) return route.fallback(); await held; return route.abort("connectionreset"); });
  await page.goto("/settings/access");
  const card = page.locator(".user-section"); const panel = card.getByRole("form", { name: "Edit Test Student B" });
  const submit = async () => {
    await card.getByRole("button", { name: "Edit Test Student B access" }).click();
    await panel.getByRole("button", { name: "Reset password for Test Student B", exact: true }).click();
    await panel.getByLabel("New password", { exact: true }).fill("synthetic horse battery"); await panel.getByLabel("Confirm new password", { exact: true }).fill("synthetic horse battery");
    await panel.getByRole("button", { name: "Set new password", exact: true }).click();
  };
  const sent = page.waitForRequest("**/admin/users/operator-b"); await submit(); await sent;
  await card.getByRole("button", { name: "Edit Test Student A access" }).click(); release();
  const lost = card.getByText("Test Student B: The connection was lost, so the password may or may not have changed. Set it again to be sure.", { exact: true });
  await expect(lost).toBeVisible(); await expect(card.getByLabel("New password", { exact: true })).toHaveCount(0);
  drop = false; await submit();
  await expect(panel.getByRole("status").filter({ hasText: "Password changed." })).toBeVisible(); await expect(lost).toHaveCount(0);
});

test("a save that finishes after another account was opened leaves that account's panel alone", async ({ page }) => {
  const writes = await useAccessAccounts(page); let release!: () => void; let held = new Promise<void>((resolve) => { release = resolve; }); let fail = false;
  await page.route("**/admin/users/operator-b", async (route) => { await held; return fail ? route.fulfill({ status: 409, json: { error: "That roster member already has access." } }) : route.fallback(); });
  await page.goto("/settings/access");
  const card = page.locator(".user-section"); const other = card.getByRole("form", { name: "Edit Test Student A" });
  const saveThenLeave = async () => {
    await card.getByRole("button", { name: "Edit Test Student B access" }).click();
    const panel = card.getByRole("form", { name: "Edit Test Student B" }); await panel.getByRole("combobox", { name: /role/i }).selectOption("admin");
    const sent = page.waitForRequest("**/admin/users/operator-b"); await panel.getByRole("button", { name: "Save", exact: true }).click(); await sent;
    await card.getByRole("button", { name: "Edit Test Student A access" }).click(); release();
  };
  await saveThenLeave();
  await expect(other.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
  await expect(other.getByRole("textbox", { name: /^Google email/ })).toHaveValue("test.student.a@example.test");
  await expect(card.getByText("Changes to Test Student B were saved.", { exact: true })).toBeVisible();
  await expect(other.getByText("Saved", { exact: true })).toHaveCount(0);
  await other.getByRole("button", { name: "Save", exact: true }).click(); await expect(other.getByText("No changes to save.", { exact: true })).toBeVisible();
  expect(writes.map((write) => write.body)).toEqual([{ role: "admin" }]);
  held = new Promise<void>((resolve) => { release = resolve; }); fail = true; await saveThenLeave();
  await expect(card.getByText("Test Student B: That roster member already has access.", { exact: true })).toBeVisible();
  await expect(other.getByRole("alert")).toHaveCount(0);
});

test("a deactivation that finishes after another account was opened leaves that account's panel open", async ({ page }) => {
  await useAccessAccounts(page); let release!: () => void; let held = new Promise<void>((resolve) => { release = resolve; }); let fail = false;
  await page.route("**/admin/users/operator-b", async (route) => { await held; return fail ? route.fulfill({ status: 503, json: { error: "Try again shortly." } }) : route.fallback(); });
  await page.goto("/settings/access");
  const card = page.locator(".user-section"); const other = card.getByRole("form", { name: "Edit Test Student A" });
  const deactivateThenLeave = async () => {
    await card.getByRole("button", { name: "Edit Test Student B access" }).click();
    const panel = card.getByRole("form", { name: "Edit Test Student B" }); await panel.getByRole("button", { name: "Deactivate account", exact: true }).click();
    const sent = page.waitForRequest("**/admin/users/operator-b"); await panel.getByRole("button", { name: "Confirm deactivate", exact: true }).click(); await sent;
    await card.getByRole("button", { name: "Edit Test Student A access" }).click(); release();
  };
  await deactivateThenLeave();
  await expect(card.getByText(/^Test Student B.* was deactivated and signed out\.$/)).toBeVisible();
  await expect(other).toBeVisible(); await expect(other.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
  held = new Promise<void>((resolve) => { release = resolve; }); fail = true; await deactivateThenLeave();
  await expect(card.getByText("Test Student B: Try again shortly.", { exact: true })).toBeVisible();
  await expect(other).toBeVisible(); await expect(other.getByRole("alert")).toHaveCount(0);
});

test("password copy fits an installation where Google is the only sign-in method", async ({ page }) => {
  await useAccessAccounts(page); await mockSession(page, "admin", { id: "admin-a", debugMode: false });
  await mockSetupStatus(page, { settings, installation: { authMode: "google" } });
  await page.goto("/settings/access");
  await page.getByRole("button", { name: "Edit Test Student A access" }).click(); await page.getByRole("button", { name: "Change password", exact: true }).click();
  await expect(page.getByText("Password sign-in is off, so sign in again with Google.")).toBeVisible();
});

test("on a Google-only installation an Admin without a Google email is not told to sign in with Google", async ({ page }) => {
  await useAccessAccounts(page); await mockSession(page, "admin", { id: "admin-a", debugMode: false });
  await mockSetupStatus(page, { settings, installation: { authMode: "google" } });
  await page.route("**/admin/users", (route) => route.fulfill({ json: { users: accessUsers.map((user) => user.id === "admin-a" ? { ...user, email: null } : user) } }));
  await page.goto("/settings/access");
  await page.getByRole("button", { name: "Edit Test Student A access" }).click(); await page.getByRole("button", { name: "Change password", exact: true }).click();
  await expect(page.getByText("Password sign-in is off and this account has no Google email, so you could not sign in again. Cancel this reset and save a Google email first.")).toBeVisible();
  await expect(page.getByText("sign in again with Google")).toHaveCount(0);
});

test("turning Google sign-in off updates the password copy without a reload", async ({ page }) => {
  await useAccessAccounts(page); await mockSession(page, "admin", { id: "admin-a", debugMode: false });
  let authMode = "google";
  await page.route("**/setup/status", (route) => route.fulfill({ json: { configured: true, installation: { authMode }, settings } }));
  await page.route("**/admin/integrations/google", (route) => { authMode = "local"; return route.fulfill({ json: { provider: "google", enabled: false } }); });
  await page.goto("/settings/integrations");
  const google = page.locator(".integration-card").filter({ hasText: "Google OAuth" });
  await google.getByRole("switch", { name: "Enable Google OAuth" }).click();
  await expect(google.getByText("Google OAuth disabled.")).toBeVisible();
  await openSettingsNavigation(page); await page.getByRole("navigation", { name: "Settings categories" }).getByRole("link", { name: "Access" }).click();
  await page.getByRole("button", { name: "Edit Test Student A access" }).click(); await page.getByRole("button", { name: "Change password", exact: true }).click();
  await expect(page.getByText("You will be signed out everywhere, including here. Sign in again with the new password.")).toBeVisible();
});

test("a password reset the server fails to confirm says the password may have changed", async ({ page }) => {
  const writes = await useAccessAccounts(page);
  // The write is saved, then the read after it fails.
  await page.route("**/admin/users/operator-b", (route) => { writes.push({ url: route.request().url(), method: route.request().method(), body: route.request().postDataJSON() }); return route.fulfill({ status: 500, json: { error: "Internal server error" } }); });
  await page.goto("/settings/access");
  const card = page.locator(".user-section"); const panel = card.getByRole("form", { name: "Edit Test Student B" });
  await card.getByRole("button", { name: "Edit Test Student B access" }).click();
  await panel.getByRole("button", { name: "Reset password for Test Student B", exact: true }).click();
  await panel.getByLabel("New password", { exact: true }).fill("synthetic horse battery"); await panel.getByLabel("Confirm new password", { exact: true }).fill("synthetic horse battery");
  await panel.getByRole("button", { name: "Set new password", exact: true }).click();
  await expect(panel.getByRole("alert")).toHaveText("The server did not confirm the change, so the password may or may not have changed. Set it again to be sure.");
  expect(writes).toHaveLength(1);
});

test("a late answer to your own password change leaves a later sign-in alone", async ({ page }) => {
  await useAccessAccounts(page); await mockSession(page, "admin", { id: "admin-a", debugMode: false });
  await page.route("**/auth/logout", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/auth/local/params", (route) => route.fulfill({ json: { algorithm: "scrypt", N: 32768, r: 8, p: 1, dkLen: 32, salt: "AQEBAQEBAQEBAQEBAQEBAQ", legacy: false } }));
  await page.route("**/auth/local", (route) => route.fulfill({ json: { user: { id: "admin-a", role: "admin" } } }));
  let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/admin/users/admin-a", async (route) => { await held; return route.fulfill({ json: { ok: true } }); });
  await page.goto("/settings/access");
  await page.getByRole("button", { name: "Edit Test Student A access" }).click(); await page.getByRole("button", { name: "Change password", exact: true }).click();
  await page.getByLabel("New password", { exact: true }).fill("synthetic horse battery"); await page.getByLabel("Confirm new password", { exact: true }).fill("synthetic horse battery");
  const sent = page.waitForRequest("**/admin/users/admin-a"); await page.getByRole("button", { name: "Set password and sign out", exact: true }).click(); await sent;
  // The answer stalls; meanwhile the Admin signs out and back in.
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  // The Access page stays up until the sign-out is answered, and a loose "Username" also matches its read-only "Local username".
  await page.getByRole("textbox", { name: "Username", exact: true }).fill("test.admin.a"); await page.getByLabel("Password", { exact: true }).fill("synthetic horse battery");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("button", { name: "Edit Test Student A access" })).toBeVisible();
  const answered = page.waitForResponse("**/admin/users/admin-a"); release(); await (await answered).finished();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(page.getByRole("heading", { name: "Sign in", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Edit Test Student A access" })).toBeVisible();
});

test("module assignments are read only for active Operators; other accounts get a plain explanation", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await useSettingsContext(page);
  const users = accessUsers.map((user) => ({ ...user }));
  await page.route("**/admin/users", (route) => route.fulfill({ json: { users } }));
  await page.route("**/admin/users/*", (route) => { const id = new URL(route.request().url()).pathname.split("/").at(-1)!; Object.assign(users.find((user) => user.id === id)!, route.request().postDataJSON()); return route.fulfill({ json: { ok: true } }); });
  // As the Worker answers: assignments exist only for an active Operator, and anyone else is a 404.
  const read: string[] = [];
  await page.route("**/admin/modules/assignments/*", (route) => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split("/").at(-1)!); read.push(id);
    const user = users.find((item) => item.id === id);
    return user?.role === "operator" && user.active ? route.fulfill({ json: { userId: id, revision: 1, capabilities: ["attendance.manage"] } }) : route.fulfill({ status: 404, json: { error: "Active Operator account is unavailable" } });
  });
  await page.goto("/settings/access");
  const card = page.locator(".user-section");
  await expect(card.locator(".access-table").first().locator("td[data-label='Modules']")).toHaveText(["All", "All", "Attendance"]);

  // An inactive Operator: no "Unavailable", no error, and nothing asked of the server.
  await card.getByText("Inactive accounts (1)", { exact: true }).click();
  await expect(card.locator(".access-inactive td[data-label='Modules']")).toHaveText("None while inactive");
  await card.getByRole("button", { name: "Edit test.operator.c access" }).click();
  const inactivePanel = card.getByRole("form", { name: "Edit test.operator.c" });
  await expect(inactivePanel.getByText("Inactive Operators cannot use modules. Modules can be assigned after the account is reactivated.", { exact: true })).toBeVisible();
  await expect(inactivePanel.getByRole("alert")).toHaveCount(0);

  // An Admin changed to Operator: modules wait for the saved role, then show what the server holds.
  await card.getByRole("button", { name: "Edit test.admin.z@example.test access" }).click();
  const panel = card.getByRole("form", { name: "Edit test.admin.z@example.test" });
  await expect(panel.getByText("Admins can use every enabled module.", { exact: true })).toBeVisible();
  await panel.getByRole("combobox", { name: "Role for test.admin.z@example.test" }).selectOption("operator");
  await expect(panel.getByText("Modules can be assigned after the Operator role is saved.", { exact: true })).toBeVisible();
  await expect(panel.getByRole("alert")).toHaveCount(0);
  expect([...new Set(read)]).toEqual(["operator-b"]);
  await panel.getByRole("button", { name: "Save", exact: true }).click();
  await expect(panel.getByRole("status").filter({ hasText: /^Saved$/ })).toBeVisible();
  await expect(panel.getByRole("checkbox", { name: /Manage Attendance/ })).toBeChecked();
  await expect(panel.getByRole("alert")).toHaveCount(0);
  expect([...new Set(read)].sort()).toEqual(["admin-z", "operator-b"]);
});

test("integration setup uses status URLs and guidance when the API provides them", async ({ page }) => {
  await useSettingsContext(page);
  await page.route("**/admin/integrations", (route) => route.fulfill({ json: { integrations: [{ provider: "google", enabled: true, saved: true, configured: false, state: "verification_required", redirectUri: "https://dev.example.test/api/auth/google/callback" }, { provider: "google_calendar", enabled: true, saved: false, authorized: false, configured: false, state: "not_configured", redirectUri: "https://dev.example.test/api/admin/integrations/google-calendar/callback" }, { provider: "resend", enabled: true, saved: false, configured: false, state: "not_configured" }, { provider: "discord", enabled: true, saved: true, configured: false, state: "verification_required", interactionsUrl: "https://dev.example.test/api/discord/interactions" }] } }));
  await page.goto("/settings/integrations");
  const google = page.locator(".integration-card").filter({ hasText: "Google OAuth" });
  await google.getByRole("button", { name: "Replace credentials", exact: true }).click();
  await expect(google.locator(".copy-value code")).toHaveText("https://dev.example.test/api/auth/google/callback");
  await expect(google.getByText(/add each staff Google account under/)).toBeVisible();
  await expect(google.locator(".verification-panel").getByText(/active Admin whose LancerLogin email matches/)).toBeVisible();
  for (const link of await google.getByRole("link", { name: "Settings > Access" }).all()) await expect(link).toHaveAttribute("href", "/settings/access");
  const calendar = page.locator(".integration-card").filter({ hasText: "Google Calendar" });
  await expect(calendar.locator(".copy-value code")).toHaveText("https://dev.example.test/api/admin/integrations/google-calendar/callback");
  await expect(calendar.getByRole("link", { name: /Google Auth Platform > Clients/ })).toHaveAttribute("href", "https://console.cloud.google.com/auth/clients");
  await expect(calendar.getByText(/Google ends the authorization after 7 days/)).toBeVisible();
  const resend = page.locator(".integration-card").filter({ hasText: "Resend email" });
  await resend.getByText("Setup instructions", { exact: true }).click();
  await expect(resend.getByText(/only delivers to your own Resend account address/)).toBeVisible();
  await expect(resend.locator(".guide-note").filter({ hasText: "with no display name" })).toBeVisible();
  const discord = page.locator(".integration-card").filter({ hasText: "Discord bot" });
  await expect(discord.locator(".copy-value code")).toHaveText("https://dev.example.test/api/discord/interactions");
  await discord.getByRole("button", { name: "Replace credentials", exact: true }).click();
  await expect(discord.getByText(/Create Public Threads, Manage Threads, Create Events, Manage Events, and Manage Roles/)).toBeVisible();
  await expect(discord.getByText("Server Members Intent", { exact: true })).toBeVisible();
  await expect(discord.getByText(/Guild Members/)).toHaveCount(0);
  await expect(discord.getByText(/plus the private anomaly report channel if you use one/)).toBeVisible();
  await expectResponsiveFit(page, responsiveFit);
});

test("integration credential fields opt out of sign-in autofill and password managers", async ({ page }) => {
  await useSettingsContext(page);
  await page.route("**/admin/integrations", (route) => route.fulfill({ json: { integrations: [{ provider: "google", enabled: true, saved: false, configured: false, state: "not_configured" }, { provider: "google_calendar", enabled: true, saved: false, authorized: false, configured: false, state: "not_configured" }, { provider: "resend", enabled: true, saved: true, configured: false, state: "verification_required" }, { provider: "discord", enabled: true, saved: false, configured: false, state: "not_configured" }] } }));
  await page.goto("/settings/integrations");
  const cards = page.locator(".integration-card");
  await cards.filter({ hasText: "Resend email" }).getByRole("button", { name: "Replace credentials", exact: true }).click();
  await expect(cards.getByLabel("Calendar OAuth client ID", { exact: true })).toBeVisible();
  const passwords = cards.locator('input[type="password"]');
  // Four provider secrets, the FIRST card's FRC and FTC tokens, and the Notion card's token.
  await expect(passwords).toHaveCount(7);
  for (const input of await passwords.all()) {
    await expect(input).toHaveAttribute("autocomplete", "new-password");
    await expect(input).toHaveAttribute("data-1p-ignore", "");
    await expect(input).toHaveAttribute("data-lpignore", "true");
    await expect(input).toHaveAttribute("data-bwignore", "");
    await expect(input).toHaveAttribute("data-form-type", "other");
  }
  const fields = await cards.locator('input:not([type="checkbox"])').evaluateAll((inputs) => inputs.map((input) => ({ name: input.getAttribute("name") ?? "", id: input.id, type: input.getAttribute("type") ?? "text" })));
  expect(fields.length).toBeGreaterThan(10);
  for (const field of fields) {
    expect(field.name).toMatch(/^integration-/);
    expect(field.id).toBe(field.name);
    expect(field.name).not.toMatch(/^(username|password|email)$/i);
    expect(field.type).not.toBe("email");
  }
  expect(new Set(fields.map((field) => field.id)).size).toBe(fields.length);
  for (const label of ["OAuth client ID", "Calendar OAuth client ID", "From address", "Application ID", "Application public key", "Server ID", "Attendance channel ID", "Private report channel ID", "Address to receive the test code", "Six-digit code"]) {
    const input = cards.getByLabel(label, { exact: true });
    await expect(input).toHaveAttribute("type", "text");
    await expect(input).toHaveAttribute("autocomplete", "off");
    await expect(input).toHaveAttribute("data-1p-ignore", "");
  }
  for (const form of await cards.locator("form").all()) await expect(form).toHaveAttribute("autocomplete", "off");
  const from = cards.getByLabel("From address", { exact: true });
  await from.fill("Test Sender <attendance@example.test>");
  expect(await from.evaluate((input: HTMLInputElement) => input.checkValidity())).toBe(false);
  await from.fill("attendance@example.test");
  expect(await from.evaluate((input: HTMLInputElement) => input.checkValidity())).toBe(true);
});

for (const provider of ["google", "google_calendar"] as const) test(`integrationError for ${provider} shows its message on the card and leaves the URL`, async ({ page }) => {
  await useSettingsContext(page);
  await page.route("**/admin/integrations", (route) => route.fulfill({ json: { integrations: [{ provider: "google", enabled: true, saved: true, configured: false, state: "verification_required" }, { provider: "google_calendar", enabled: true, saved: true, authorized: false, configured: false, state: "verification_required" }, { provider: "resend", enabled: false, saved: false, configured: false, state: "disabled" }, { provider: "discord", enabled: false, saved: false, configured: false, state: "disabled" }] } }));
  const text = provider === "google" ? "This Google account is not an active Admin." : "Google denied Calendar access.";
  await page.goto(`/settings/integrations?integrationError=${provider}&message=${encodeURIComponent(text)}&keep=1`);
  const card = page.locator(".integration-card").filter({ hasText: provider === "google" ? "Google OAuth" : "Google Calendar" });
  await expect(card.getByRole("alert")).toHaveText(text);
  await expect(page.getByRole("alert").filter({ hasText: text })).toHaveCount(1);
  await expect.poll(() => new URL(page.url()).search).toBe("?keep=1");
});

test("configured Google Calendar offers re-authorization and warns when it is required", async ({ page }) => {
  await useSettingsContext(page);
  let reauthorizationRequired = false;
  await page.route("**/admin/integrations", (route) => route.fulfill({ json: { integrations: [{ provider: "google", enabled: false, saved: false, configured: false, state: "disabled" }, { provider: "google_calendar", enabled: true, saved: true, authorized: true, configured: true, state: "configured", calendarName: "Test calendar", pendingOperations: 0, failedOperations: 0, reauthorizationRequired }, { provider: "resend", enabled: false, saved: false, configured: false, state: "disabled" }, { provider: "discord", enabled: false, saved: false, configured: false, state: "disabled" }] } }));
  await page.goto("/settings/integrations");
  const card = page.locator(".integration-card").filter({ hasText: "Google Calendar" });
  await card.getByText("Manage configuration", { exact: true }).click();
  const reauthorize = card.getByRole("link", { name: "Re-authorize Google Calendar", exact: true });
  await expect(reauthorize).toHaveAttribute("href", /\/admin\/integrations\/google-calendar\/authorize$/);
  expect((await reauthorize.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await expect(card.getByText(/authorization needs renewing/)).toHaveCount(0);
  await expect(card.locator(".integration-state")).toHaveText("Configured"); await expect(card.locator(".integration-state")).toHaveAttribute("data-tone", "success");
  reauthorizationRequired = true; await page.reload();
  // An authorization Google refused, or one past its end, is not shown as Configured.
  await expect(card.locator(".integration-state")).toHaveText("Re-authorization required"); await expect(card.locator(".integration-state")).toHaveAttribute("data-tone", "warning");
  await card.getByText("Manage configuration", { exact: true }).click();
  await expect(card.getByRole("status").filter({ hasText: "Google Calendar authorization needs renewing." })).toHaveAttribute("data-tone", "warning");
  await expect(reauthorize).toHaveClass(/primary-button/);
  await expectResponsiveFit(page, responsiveFit);
});

test("Edit roster member renders the Active roster member checkbox as a checkbox", async ({ page }) => {
  await useSettingsContext(page);
  await page.route("**/labels", (route) => route.fulfill({ json: { labels: [{ id: "label-test", name: "Test label", active: 1, formulaEnabled: 0 }], history: [], periods: [], today: "2026-10-29" } }));
  await page.goto("/roster");
  await page.getByRole("button", { name: "Edit Avery Stone", exact: true }).first().click();
  const dialog = page.getByRole("dialog", { name: "Edit roster member" });
  const active = dialog.getByRole("checkbox", { name: "Active roster member" });
  await expect(active).toBeChecked();
  const box = await active.evaluate((element) => { const style = getComputedStyle(element); const bounds = element.getBoundingClientRect(); return { width: bounds.width, height: bounds.height, appearance: style.appearance, padding: style.paddingTop }; });
  expect(box.width).toBeLessThan(30); expect(box.width).toBeGreaterThanOrEqual(16); expect(Math.abs(box.width - box.height)).toBeLessThan(1); expect(box.padding).toBe("0px");
  const reference = await page.evaluate(() => { const probe = document.createElement("label"); probe.className = "checkbox-field"; const input = document.createElement("input"); input.type = "checkbox"; probe.append(input); document.querySelector(".app")!.append(probe); const style = getComputedStyle(input); const result = { appearance: style.appearance, radius: style.borderRadius }; probe.remove(); return result; });
  expect(box.appearance).toBe(reference.appearance);
  expect(await active.evaluate((element) => getComputedStyle(element).borderRadius)).toBe(reference.radius);
  await active.focus(); await page.keyboard.press("Space"); await expect(active).not.toBeChecked();
});

for (const width of [1280, 390]) test(`Edit roster member centers the Active roster member checkbox on its label text at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
  await useSettingsContext(page);
  await page.route("**/labels", (route) => route.fulfill({ json: { labels: [{ id: "label-test", name: "Test label", active: 1, formulaEnabled: 0 }], history: [], periods: [], today: "2026-10-29" } }));
  await page.goto("/roster");
  await page.getByRole("button", { name: "Edit Avery Stone", exact: true }).first().click();
  const active = page.getByRole("dialog", { name: "Edit roster member" }).getByRole("checkbox", { name: "Active roster member" });
  await expect(active).toBeVisible();
  const centers = await active.evaluate((input) => {
    const label = input.closest("label")!; const range = document.createRange();
    const text = [...label.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE && node.textContent!.trim());
    range.setStartBefore(text[0]!); range.setEndAfter(text[text.length - 1]!);
    const textBox = range.getBoundingClientRect(); const box = input.getBoundingClientRect();
    return { box: box.top + box.height / 2, text: textBox.top + textBox.height / 2 };
  });
  expect(Math.abs(centers.box - centers.text)).toBeLessThanOrEqual(2);
});

test("saved integration credentials show a saved date and open the form only to replace them", async ({ page }) => {
  await useSettingsContext(page);
  const writes: unknown[] = [];
  await page.route("**/admin/integrations", (route) => route.fulfill({ json: { integrations: [{ provider: "google", enabled: false, saved: false, configured: false, state: "disabled" }, { provider: "google_calendar", enabled: false, saved: false, authorized: false, configured: false, state: "disabled" }, { provider: "resend", enabled: true, saved: true, configured: false, state: "verification_required", updatedAt: "2026-10-29T19:47:20.430Z" }, { provider: "discord", enabled: false, saved: false, configured: false, state: "disabled" }] } }));
  await page.route("**/admin/integrations/resend", (route) => { writes.push(route.request().method()); return route.fulfill({ json: { created: false } }); });
  await page.goto("/settings/integrations");
  const resend = page.locator(".integration-card").filter({ hasText: "Resend email" });
  const saved = resend.locator(".saved-credentials");
  await expect(saved.getByRole("status")).toHaveText(/^Credentials saved on .*2026\.$/);
  await expect(resend.getByLabel("Sending API key")).toHaveCount(0);
  await expect(resend.locator("input[type=\"password\"]")).toHaveCount(0);
  const replace = saved.getByRole("button", { name: "Replace credentials", exact: true });
  expect((await replace.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await replace.click();
  await expect(resend.getByText(/replaces all of the saved credentials at once, and this integration must be verified again/)).toBeVisible();
  await resend.getByLabel("Sending API key").fill("re_test_value_for_cancel");
  await resend.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(saved.getByRole("status")).toBeVisible();
  await expect(resend.getByLabel("Sending API key")).toHaveCount(0);
  await replace.click();
  await expect(resend.getByLabel("Sending API key")).toHaveValue("");
  expect(writes).toEqual([]);
  await expectResponsiveFit(page, responsiveFit);
});

test("replacing Discord credentials for another server says how many calendar events stay on the previous one", async ({ page }) => {
  await useSettingsContext(page);
  let reply: Record<string, unknown> = { created: false, serverChanged: true, previousServerEvents: 3 };
  await page.route("**/admin/integrations", (route) => route.fulfill({ json: { integrations: [{ provider: "google", enabled: false, saved: false, configured: false, state: "disabled" }, { provider: "google_calendar", enabled: false, saved: false, authorized: false, configured: false, state: "disabled" }, { provider: "resend", enabled: false, saved: false, configured: false, state: "disabled" }, { provider: "discord", enabled: true, saved: true, configured: false, state: "verification_required", updatedAt: "2026-11-25T18:00:00.000Z", commandStatus: "unavailable", pendingOperations: 3, failedOperations: 0 }] } }));
  await page.route("**/admin/integrations/discord", (route) => route.fulfill({ json: reply }));
  await page.goto("/settings/integrations");
  const card = page.locator(".integration-card").filter({ hasText: "Discord bot" });
  const replace = async () => {
    await card.getByRole("button", { name: "Replace credentials", exact: true }).click();
    for (const [label, value] of [["Bot token", "test-bot-token"], ["Application ID", "323456789012345678"], ["Application public key", "a".repeat(64)], ["Server ID", "523456789012345678"], ["Attendance channel ID", "223456789012345678"]] as const) await card.getByLabel(label, { exact: true }).fill(value);
    await card.getByRole("button", { name: "Replace saved credentials", exact: true }).click();
  };
  await replace();
  const message = card.locator(".integration-message");
  await expect(message).toHaveText("Discord bot credentials replaced. Verification is required again. This is a different Discord server. 3 calendar events LancerLogin created on the previous server are still there. After you verify, LancerLogin removes them if this bot can still reach that server; delete any that remain in Discord yourself.");
  await expect(message).toHaveAttribute("data-tone", "success");
  if (process.env.LANCERLOGIN_SCREENSHOT_DIR) await card.screenshot({ path: `${process.env.LANCERLOGIN_SCREENSHOT_DIR}/discord-card-server-changed.png` });
  await expectResponsiveFit(page, responsiveFit);
  // The same server (a token reset): nothing more to say, the events are kept.
  reply = { created: false }; await replace();
  await expect(message).toHaveText("Discord bot credentials replaced. Verification is required again.");
  reply = { created: false, serverChanged: true, previousServerEvents: 1 }; await replace();
  await expect(message).toContainText("1 calendar event LancerLogin created on the previous server is still there. After you verify, LancerLogin removes it if");
  // Discord removed and set up for a different server: a first save that still leaves events on the server before.
  reply = { created: true, serverChanged: true, previousServerEvents: 2 }; await replace();
  await expect(message).toContainText("Discord bot credentials saved. Complete verification below. This is a different Discord server. 2 calendar events LancerLogin created on the previous server are still there.");
});

test("saved Discord credentials that can't be read say so in the card and can be replaced from it", async ({ page }) => {
  await useSettingsContext(page);
  let saved = false; const writes: string[] = [];
  const discord = () => saved
    ? { provider: "discord", enabled: true, saved: true, configured: false, state: "verification_required", updatedAt: "2026-11-25T18:00:00.000Z", commandStatus: "unavailable", pendingOperations: 3, failedOperations: 0 }
    : { provider: "discord", enabled: true, saved: true, configured: false, state: "unreadable", unreadable: true, updatedAt: "2026-10-29T19:47:20.430Z", verifiedAt: "2026-10-29T19:50:00.000Z", commandStatus: "unavailable", pendingOperations: 3, failedOperations: 0 };
  await page.route("**/admin/integrations", (route) => route.fulfill({ json: { integrations: [{ provider: "google", enabled: false, saved: false, configured: false, state: "disabled" }, { provider: "google_calendar", enabled: false, saved: false, authorized: false, configured: false, state: "disabled" }, { provider: "resend", enabled: false, saved: false, configured: false, state: "disabled" }, discord()] } }));
  await page.route("**/admin/integrations/discord", (route) => { writes.push(route.request().method()); saved = true; return route.fulfill({ json: { created: false } }); });
  await page.goto("/settings/integrations");
  const card = page.locator(".integration-card").filter({ hasText: "Discord bot" });
  const pill = card.locator(".integration-state");
  await expect(pill).toHaveText("Saved, but can't be read"); await expect(pill).toHaveAttribute("data-tone", "warning");
  const status = card.locator(".saved-credentials").getByRole("status");
  await expect(status).toHaveText("The saved Discord bot credentials can't be read, so nothing that uses them works. Enter them again and save.");
  await expect(status).toHaveAttribute("data-tone", "warning");
  // Nothing that needs the credentials is offered until they are saved again.
  await expect(card.getByRole("button", { name: "Reconcile Discord commands" })).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Sync all meetings" })).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Send Discord verification" })).toHaveCount(0);
  if (process.env.LANCERLOGIN_SCREENSHOT_DIR) await card.screenshot({ path: `${process.env.LANCERLOGIN_SCREENSHOT_DIR}/discord-card-unreadable.png` });
  await expectResponsiveFit(page, responsiveFit);
  await card.getByRole("button", { name: "Replace credentials", exact: true }).click();
  for (const [label, value] of [["Bot token", "test-bot-token"], ["Application ID", "323456789012345678"], ["Application public key", "a".repeat(64)], ["Server ID", "123456789012345678"], ["Attendance channel ID", "223456789012345678"]] as const) await card.getByLabel(label, { exact: true }).fill(value);
  await card.getByRole("button", { name: "Replace saved credentials", exact: true }).click();
  await expect(pill).toHaveText("Verification required");
  await expect(card.getByRole("button", { name: "Send Discord verification" })).toBeVisible();
  await expect(card.locator(".saved-credentials").getByRole("status")).toHaveText(/^Credentials saved on .*2026\.$/);
  expect(writes).toEqual(["PUT"]);
});

test("granting local dashboard access sends a salt and K, never the temporary password", async ({ page }) => {
  await useSettingsContext(page);
  const created: Record<string, unknown>[] = [];
  await page.route("**/admin/users", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    created.push(route.request().postDataJSON() as Record<string, unknown>);
    return route.fulfill({ status: 201, json: { user: { id: "user-2", localUsername: "front-desk", role: "operator", active: true, createdAt: new Date().toISOString() } } });
  });
  await page.goto("/settings/access");
  await page.getByRole("button", { name: "Grant access", exact: true }).click();
  await page.locator("#access-new-identifier").fill("front-desk");
  await page.getByLabel("Temporary password", { exact: true }).fill("long-enough-password");
  await page.getByLabel("Confirm temporary password", { exact: true }).fill("long-enough-password");
  await page.getByRole("button", { name: "Create access", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Dashboard access created and audited." })).toBeVisible();
  expect(created).toEqual([{ localUsername: "front-desk", localPasswordKey: { salt: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/), key: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) }, memberId: null, role: "operator" }]);
  expect(JSON.stringify(created)).not.toContain("long-enough-password");
});
