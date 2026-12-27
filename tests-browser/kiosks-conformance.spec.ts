import { expect, test, type Page } from "@playwright/test";
import { dashboardConformanceReferences } from "../apps/dashboard/src/design-conformance";
import { discovered } from "./release-discovery";
import { pairedViews } from "./paired-views";
import { expectResponsiveFit, mockSession, mockSetupStatus } from "./api-fixtures";

type Role = "admin" | "operator";
type KioskState = "healthy" | "degraded" | "offline" | "unpaired";

// Times are relative to each test's start: the dashboard counts a kiosk as offline 90 seconds after it was last seen,
// so a time taken once when the file loads would turn a late test's "just seen" kiosk Offline in a slow run.
let now = Date.now();
test.beforeEach(() => { now = Date.now(); });
const iso = (offsetMinutes: number) => new Date(now + offsetMinutes * 60_000).toISOString();
const longDeviceName = "North entrance attendance station with a deliberately long operations label that must wrap safely";
const retiredKiosk = { id: "retired-1", name: "Retired workshop kiosk with a long preserved history label", active: 0, lastSeenAt: iso(-50_000), releaseVersion: "0.17.2", pairedAt: iso(-90_000) };

function kioskFor(state: KioskState, authenticationMethod = "fingerprint") {
  if (state === "unpaired") return [];
  return [{
    id: "kiosk-1",
    name: longDeviceName,
    active: 1,
    lastSeenAt: state === "offline" ? iso(-10) : iso(0),
    readerOnline: state === "degraded" ? 0 : 1,
    authenticationMethod,
    releaseVersion: "0.18.0",
    uptimeSeconds: 172_860,
    networkType: state === "offline" ? "offline" : "wifi",
    networkSignal: 72,
    lastWifiScanAt: iso(-2),
    pendingEvents: state === "degraded" ? 17 : 0,
    lastSyncAt: iso(-1),
    errorCategory: state === "degraded" ? "offline_queue" : undefined,
    pairedAt: iso(-20_000),
  }];
}

async function useKioskContext(page: Page, { role = "admin", state = "healthy", discordConfigured = true, configuredAuthenticationMethod = "fingerprint", reportedAuthenticationMethod = "fingerprint", debugMode = false }: { role?: Role; state?: KioskState; discordConfigured?: boolean; configuredAuthenticationMethod?: string; reportedAuthenticationMethod?: string; debugMode?: boolean } = {}) {
  await page.route("**/admin/update-channel", route => route.fulfill({ json: { channel: "stable", revision: 0 } }));
  await page.route("**/admin/kiosks/scan-reviews?**", route => route.fulfill({ json: { records: [], hasMore: false } }));
  await page.route("**/admin/kiosks/fingerprint-sync", route => route.fulfill({ json: { enabled: false } }));
  await page.route("**/admin/kiosks/fingerprint-match", route => route.fulfill({ json: { minimumScore: 0, recent: { days: 30, scans: 0, lowest: null, below50: 0, below100: 0, below150: 0, below200: 0 } } }));
  await page.route("**/admin/kiosks/fingerprint-vault", route => route.fulfill({ json: { enabled: false, keyStatus: "ready", storedFingerprints: 0, serverManagedKeys: true } }));
  await page.route("**/admin/kiosks/possible-wrong-matches", route => route.fulfill({ json: { windowSeconds: 30, matches: [] } }));
  await page.route("**/admin/kiosks/reenroll-suggestions", route => route.fulfill({ json: { threshold: 70, scans: 5, members: [] } }));
  await mockSetupStatus(page, { settings: {
    organizationName: "Reference Arts Collective",
    subtitle: "Shared operations",
    logoData: "",
    primaryColor: dashboardConformanceReferences.brand.primary,
    secondaryColor: dashboardConformanceReferences.brand.secondary,
    appearance: "dark",
    logoBackdrop: "auto",
    lateScanMinutes: 30,
  } });
  await mockSession(page, role);
  // Debug mode is a per-device switch that only Admins see; Operators keep it off even when this browser has it on.
  await page.addInitScript((enabled) => localStorage.setItem("lancerlogin-debug-mode", enabled), String(debugMode));
  await page.route("**/admin/setup/progress", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ completedSteps: ["branding", "roster", "pair-kiosk", "fingerprint-test", "confirm-attendance"].map((step) => ({ step })) }) }));
  await page.route("**/integrations/capabilities", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ integrations: { google: { enabled: true, configured: true }, resend: { enabled: false, configured: false }, discord: { enabled: discordConfigured, configured: discordConfigured } } }) }));
  await page.route("**/admin/kiosks", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ kiosks: [...kioskFor(state, reportedAuthenticationMethod).map(kiosk => ({ ...kiosk, configuredAuthenticationMethod })), retiredKiosk], authenticationMethod: configuredAuthenticationMethod }) }));
  await page.route("**/admin/releases/latest", (route) => route.fulfill({ json: discovered({ tag_name: "v0.19.0", html_url: "https://example.test/release" }) }));
}

for (const width of [390, 1280]) test(`Per-kiosk enrollment popup selects a member and follows progress at ${width}`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await useKioskContext(page);
  await page.route("**/admin/members", route => route.fulfill({ json: { members: [{ id: "roster-1", memberId: "SYN-001", firstName: "Synthetic", lastName: "Member", active: true }] } }));
  let session: Record<string, unknown> | null = null, starts = 0, cancellations = 0;
  await page.route("**/admin/kiosks/kiosk-1/enrollment**", async route => {
    const method = route.request().method();
    if (method === "POST") { starts++; session = { id: "session-1", expiresAt: iso(5), state: "waiting_member", progress: "waiting_member" }; }
    if (method === "PATCH") { expect(route.request().postDataJSON()).toEqual({ memberId: "roster-1" }); session = { ...session, state: "ready", progress: "awaiting_confirmation", member: { rosterId: "roster-1", memberId: "SYN-001", firstName: "Synthetic", lastName: "Member" } }; }
    if (method === "DELETE") cancellations++;
    await route.fulfill({ json: { session, cancelled: method === "DELETE" } });
  });
  await page.goto("/kiosks");
  const begin = page.getByRole("group", { name: longDeviceName }).getByRole("button", { name: "Begin enrollment", exact: true });
  await expect(page.getByRole("button", { name: /^Begin enrollment/ })).toHaveCount(1);
  await expect(page.locator(".kiosk-device-switcher").getByRole("button", { name: /^Begin enrollment/ })).toHaveCount(0);
  // One enrollment button for the selected kiosk shares the card's bottom row with Manage kiosk.
  const manage = page.getByRole("link", { name: "Manage kiosk", exact: true });
  const [beginBox, manageBox, summaryBox] = [await begin.boundingBox(), await manage.boundingBox(), await page.locator(".kiosk-summary").boundingBox()];
  expect(beginBox!.y - summaryBox!.y - summaryBox!.height).toBeGreaterThanOrEqual(8);
  expect(await begin.evaluate(element => getComputedStyle(element).backgroundColor)).toBe(await page.locator(".app").evaluate(element => { const probe = document.createElement("span"); probe.style.background = "var(--primary)"; element.append(probe); const color = getComputedStyle(probe).backgroundColor; probe.remove(); return color; }));
  if (width === 1280) { expect(manageBox!.y).toBeCloseTo(beginBox!.y, 0); expect(manageBox!.x).toBeGreaterThan(beginBox!.x); }
  else { const card = (await page.locator(".kiosk-device-card .kiosk-card-actions").boundingBox())!; expect(manageBox!.y).toBeGreaterThan(beginBox!.y + beginBox!.height - 1); for (const box of [beginBox!, manageBox!]) expect(box.width).toBeCloseTo(card.width, 0); }
  await expect(page.locator("#kiosk-enrollment-reason")).toHaveCount(0);
  await begin.click();
  const dialog = page.getByRole("dialog", { name: "Fingerprint enrollment" });
  await expect(dialog).toBeVisible(); await expect(dialog.getByText(longDeviceName, { exact: true })).toBeVisible();
  await dialog.getByRole("searchbox", { name: "Search members" }).fill("SYN-001");
  await dialog.getByRole("button", { name: "Synthetic Member SYN-001" }).click();
  await expect(dialog.getByText("Waiting for name confirmation on the kiosk.")).toBeVisible();
  session = { ...session, progress: "enroll_wait_first" };
  await expect(dialog.getByText("Place a finger on the kiosk reader for the first scan.")).toBeVisible();
  session = { ...session, progress: "enroll_success" };
  await expect(dialog.getByText("Fingerprint enrolled successfully.")).toBeVisible();
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await expect(dialog).toHaveCount(0); expect(cancellations).toBe(0); expect(starts).toBe(1);
  await begin.click(); await dialog.getByRole("button", { name: "Cancel enrollment", exact: true }).click();
  await expect(dialog).toHaveCount(0); expect(cancellations).toBe(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
});

for (const { name, options, kiosk, reason } of [
  { name: "an offline kiosk", options: { state: "offline" }, kiosk: {}, reason: "Kiosk offline" },
  { name: "an offline reader", options: {}, kiosk: { readerOnline: 0 }, reason: "Fingerprint reader offline" },
  { name: "badge sign-in", options: { configuredAuthenticationMethod: "rfid", reportedAuthenticationMethod: "rfid" }, kiosk: {}, reason: "This kiosk uses badge sign-in" },
] as Array<{ name: string; options: NonNullable<Parameters<typeof useKioskContext>[1]>; kiosk: Record<string, unknown>; reason: string }>) test(`Begin enrollment explains why it is unavailable for ${name}`, async ({ page }) => {
  await useKioskContext(page, options);
  const [device] = kioskFor(options.state ?? "healthy", options.reportedAuthenticationMethod);
  await page.route("**/admin/kiosks", route => route.fulfill({ json: { kiosks: [{ ...device, configuredAuthenticationMethod: options.configuredAuthenticationMethod ?? "fingerprint", ...kiosk }, retiredKiosk] } }));
  await page.goto("/kiosks");
  const begin = page.getByRole("group", { name: longDeviceName }).getByRole("button", { name: "Begin enrollment", exact: true });
  await expect(begin).toBeDisabled();
  await expect(page.locator("#kiosk-enrollment-reason")).toHaveText(reason);
  await expect(begin).toHaveAttribute("aria-describedby", "kiosk-enrollment-reason");
});

test("Kiosks has no browser simulator and operators cannot start enrollment", async ({ page }) => {
  await useKioskContext(page);
  await page.goto("/kiosks");
  await expect(page.getByRole("heading", { level: 1, name: "Kiosks" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Browser simulator" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: /simulator/i })).toHaveCount(0);
  await useKioskContext(page, { role: "operator" });
  await page.reload();
  await expect(page.getByRole("button", { name: /^Begin enrollment/ })).toHaveCount(0);
});

test("Add kiosk walks a Raspberry Pi through Pi preparation, a pinned installer, the pairing key, and local pairing", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await useKioskContext(page);
  await page.addInitScript(() => { Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { (window as unknown as { copied: string[] }).copied = [...((window as unknown as { copied?: string[] }).copied ?? []), text]; } } }); });
  await page.route("**/admin/pairing-codes", (route) => route.fulfill({ status: 201, json: { code: "ABCD-1234", expiresAt: new Date(Date.now() + 600_000).toISOString(), workerApiUrl: "https://worker.example.test", kioskName: "Front desk" } }));
  await page.goto("/kiosks");
  await page.getByRole("button", { name: "Add kiosk" }).click();
  const dialog = page.getByRole("dialog", { name: "Add kiosk" });
  for (const name of ["Prepare the Pi", "Install the kiosk software", "Create the one-time pairing key", "Pair from a phone or laptop"]) await expect(dialog.getByRole("heading", { level: 3, name })).toBeVisible();
  await expect(dialog.getByRole("link", { name: /installer/i })).toHaveCount(0);
  await expect(dialog).toContainText("/dev/serial0");
  await expect(dialog).toContainText("/usr/bin/node");
  await expect(dialog).toContainText(".local:8788");
  const commands = dialog.locator(".kiosk-pairing-command");
  await expect(commands).toContainText(/curl -fLO https:\/\/github\.com\/isriah\/LancerLogin\/releases\/download\/v\d+\.\d+\.\d+[^/]*\/install-lancerlogin\.sh/);
  await expect(commands).toContainText("sudo bash install-lancerlogin.sh --dry-run");
  await expect(commands).toContainText("sudo bash install-lancerlogin.sh --install");
  await expect(commands).not.toContainText("--no-fingerprint-reader");
  await dialog.getByRole("radio", { name: /No fingerprint reader/ }).check();
  await expect(commands).toContainText("sudo bash install-lancerlogin.sh --install --no-fingerprint-reader");
  await dialog.getByRole("button", { name: "Copy install commands" }).click();
  await expect(dialog.getByRole("status")).toHaveText("Install commands copied.");
  await dialog.getByRole("textbox", { name: "Kiosk name" }).fill("Front desk");
  await dialog.getByRole("button", { name: "Create one-time pairing key" }).click();
  await dialog.getByRole("button", { name: "Copy pairing key" }).click();
  await expect(dialog.getByRole("status")).toHaveText("Pairing key copied.");
  const copied = await page.evaluate(() => (window as unknown as { copied: string[] }).copied);
  expect(copied[0]).toContain("--no-fingerprint-reader");
  expect(copied[1]).toMatch(/^LL1\./);
  await expect(dialog.getByRole("button", { name: "Refresh kiosk status" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
});

test("Fingerprint sharing cards use one themed spacing interval", async ({ page }) => {
  await useKioskContext(page);
  await page.goto("/settings/fingerprint-sharing");
  for (const title of ["Cloud storage"]) {
    const card = page.getByRole("article", { name: title, exact: true });
    await expect(card).toBeVisible();
    const rhythm = await card.evaluate(element => {
      const children = [...element.children];
      const paragraph = children.findIndex(child => child.tagName === "P");
      const headingBox = children[paragraph - 1]!.getBoundingClientRect();
      const paragraphBox = children[paragraph]!.getBoundingClientRect();
      const style = getComputedStyle(element);
      return { gap: parseFloat(style.rowGap), actual: paragraphBox.top - headingBox.bottom,
        margin: getComputedStyle(children[paragraph]!).marginBlockStart };
    });
    expect(rhythm.actual).toBeCloseTo(rhythm.gap, 0);
    expect(rhythm.margin).toBe("0px");
  }
});

for (const theme of ["light", "dark"]) for (const width of [390, 1280]) {
  test(`Fingerprint cloud storage consent is themed at ${width} in ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(value => localStorage.setItem("lancerlogin-theme", value), theme);
    await useKioskContext(page);
    let enabled = false, writes = 0;
    await page.route("**/admin/kiosks/fingerprint-vault", async route => {
      if (route.request().method() === "PATCH") {
        const body = route.request().postDataJSON(); enabled = body.enabled; writes++;
        expect(body.confirmation).toBe(enabled ? "ENABLE CLOUD FINGERPRINT STORAGE" : "DISABLE CLOUD FINGERPRINT STORAGE");
      }
      await route.fulfill({ json: { enabled, keyStatus: "ready", storedFingerprints: enabled ? 2 : 0, serverManagedKeys: true } });
    });
    await page.goto("/settings/fingerprint-sharing");
    const panel = page.getByRole("article", { name: "Cloud storage", exact: true });
    const toggle = panel.getByRole("button", { name: "Enable cloud storage", exact: true });
    await expect(toggle).toBeEnabled(); await toggle.scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath(`kiosk-sharing-${width}-${theme}.png`), fullPage: false });
    await panel.getByRole("button", { name: "About cloud storage" }).focus();
    await expect(page.getByRole("tooltip")).toContainText("server manages the key");
    await page.keyboard.press("Escape");
    const style = await toggle.evaluate(element => {
      const css = getComputedStyle(element), probe = document.createElement("span");
      probe.style.background = "var(--primary)"; element.append(probe); const primary = getComputedStyle(probe).backgroundColor; probe.remove();
      return { primary, background: css.backgroundColor, height: element.getBoundingClientRect().height, border: css.borderTopStyle, radius: parseFloat(css.borderTopLeftRadius) };
    });
    expect(style.background).toBe(style.primary); expect(style.height).toBeGreaterThanOrEqual(44); expect(style.border).toBe("solid"); expect(style.radius).toBeGreaterThan(0);
    await toggle.focus(); expect(await toggle.evaluate(element => parseFloat(getComputedStyle(element).outlineWidth))).toBeGreaterThan(0);
    page.once("dialog", dialog => dialog.dismiss()); await toggle.click(); expect(writes).toBe(0);
    page.once("dialog", dialog => { expect(dialog.message()).toContain("can decrypt"); void dialog.accept(); }); await toggle.click();
    await expect(panel).toContainText("Cloud storage: On · 2 stored fingerprints");
    page.once("dialog", dialog => dialog.accept()); await panel.getByRole("button", { name: "Disable cloud storage", exact: true }).click();
    await expect(panel).toContainText("cloud templates deleted"); expect(writes).toBe(2);
    await expectResponsiveFit(page, responsiveFit);
  });
  test(`Cloud-only sync has no peer controls at ${width} in ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(value => localStorage.setItem("lancerlogin-theme", value), theme);
    await useKioskContext(page);
    const requests: string[] = [];
    page.on("request", request => { if (new URL(request.url()).pathname.endsWith("/admin/kiosks/fingerprint-sync")) requests.push(request.url()); });
    await page.goto("/settings/fingerprint-sharing");
    await expect(page.getByRole("article", { name: "Cloud storage", exact: true })).toBeVisible();
    await expect(page.getByRole("article", { name: "Peer sync", exact: true })).toHaveCount(0);
    expect(requests).toEqual([]);
    await expectResponsiveFit(page, responsiveFit);
  });
}

test("Missing or changed vault keys fail closed but allow cloud deletion and refresh recovery", async ({ page }) => {
  await useKioskContext(page);
  let enabled = false, keyStatus = "missing", fail = false;
  await page.route("**/admin/kiosks/fingerprint-vault", async route => {
    if (fail) { await route.fulfill({ status: 503, json: { error: "Storage temporarily unavailable" } }); return; }
    if (route.request().method() === "PATCH") enabled = route.request().postDataJSON().enabled;
    await route.fulfill({ json: { enabled, keyStatus, storedFingerprints: enabled ? 1 : 0, serverManagedKeys: true } });
  });
  await page.goto("/settings/fingerprint-sharing"); const panel = page.getByRole("article", { name: "Cloud storage", exact: true });
  await expect(panel.getByRole("button", { name: "Enable cloud storage", exact: true })).toBeDisabled();
  await expect(panel.getByRole("alert")).toContainText("is missing");
  enabled = true; keyStatus = "changed"; await panel.getByRole("button", { name: "Refresh cloud storage" }).click();
  await expect(panel.getByRole("alert")).toContainText("recover the original");
  page.once("dialog", dialog => dialog.accept()); await panel.getByRole("button", { name: "Disable cloud storage", exact: true }).click();
  await expect(panel).toContainText("cloud templates deleted");
  fail = true; await panel.getByRole("button", { name: "Refresh cloud storage" }).click();
  await expect(panel.getByRole("button", { name: "Enable cloud storage", exact: true })).toBeDisabled();
  fail = false; keyStatus = "ready"; await panel.getByRole("button", { name: "Refresh cloud storage" }).click();
  await expect(panel.getByRole("button", { name: "Enable cloud storage", exact: true })).toBeEnabled();
});


const responsiveFit = { controls: "main button, main a[href], main input, main [role='status'], main [role='alert']", scrollers: ".table-scroll" };

for (const viewport of dashboardConformanceReferences.viewports) {
  for (const theme of dashboardConformanceReferences.themes) {
    test(`Kiosks conforms at ${viewport.width}x${viewport.height} in ${theme} mode with reference branding`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await page.addInitScript((savedTheme) => localStorage.setItem("lancerlogin-theme", savedTheme), theme);
      await useKioskContext(page);
      await page.goto("/kiosks");

      await expect(page.locator(".app")).toHaveAttribute("data-theme", theme);
      await expect(page.locator(".app")).toHaveCSS("--primary", dashboardConformanceReferences.brand.primary);
      await expect(page.locator(".app")).toHaveCSS("--secondary", dashboardConformanceReferences.brand.secondary);
      await expect(page.locator("main h1")).toHaveCount(1);
      await expect(page.getByRole("heading", { level: 1, name: "Kiosks" })).toBeVisible();
      const edit = page.getByRole("button", { name: `Rename ${longDeviceName}`, exact: true });
      await edit.focus();
      const iconOffset = await edit.evaluate(button => { const box = button.getBoundingClientRect(), icon = button.querySelector("svg")!.getBoundingClientRect(); return { x: Math.abs(icon.x + icon.width / 2 - box.x - box.width / 2), y: Math.abs(icon.y + icon.height / 2 - box.y - box.height / 2) }; });
      expect(iconOffset.x).toBeLessThan(1); expect(iconOffset.y).toBeLessThan(1);
      const style = await edit.evaluate(element => {
        const css = getComputedStyle(element), probe = document.createElement("span");
        probe.style.cssText = "color:var(--ui-text);background:var(--ui-surface-subtle);border:1px solid var(--ui-border);border-radius:var(--radius-control)";
        element.append(probe); const tokens = getComputedStyle(probe);
        const value = { background: css.backgroundColor, text: css.color, border: css.borderTopColor, radius: css.borderTopLeftRadius, expectedBackground: tokens.backgroundColor, expectedText: tokens.color, expectedBorder: tokens.borderTopColor, expectedRadius: tokens.borderTopLeftRadius, outline: parseFloat(css.outlineWidth), width: element.getBoundingClientRect().width, height: element.getBoundingClientRect().height };
        probe.remove(); return value;
      });
      expect(style.background).toBe(style.expectedBackground); expect(style.text).toBe(style.expectedText); expect(style.border).toBe(style.expectedBorder); expect(style.radius).toBe(style.expectedRadius);
      expect(style.width).toBeGreaterThanOrEqual(44); expect(style.height).toBeGreaterThanOrEqual(44); expect(style.outline).toBeGreaterThan(0);
      await page.keyboard.press("Enter"); await expect(page.getByLabel("Device name", { exact: true })).toBeFocused();
      await page.keyboard.press("Escape"); await expect(edit).toBeFocused();
      await expect(page.getByText("Healthy", { exact: true })).toHaveAttribute("data-tone", "success");
      await expect(page.getByText("Stable track", { exact: true })).toBeVisible();
      await expect(page.getByText("Update available", { exact: true })).toBeVisible();
      // Every diagnostics label stays on one line beside its value.
      for (const label of await page.locator(".kiosk-summary dt").evaluateAll(items => items.map(item => { const range = document.createRange(); range.selectNodeContents(item); return { text: item.textContent, lines: new Set([...range.getClientRects()].map(rect => Math.round(rect.top))).size }; }))) expect(label, label.text ?? "").toEqual({ text: label.text, lines: 1 });
      await expect(page.getByRole("heading", { name: "Device history" })).toHaveCount(0);
      const controls = page.locator(".kiosk-device-card button");
      for (const height of await controls.evaluateAll((items) => items.map((item) => item.getBoundingClientRect().height))) expect(height).toBeGreaterThanOrEqual(44);
      await page.getByRole("link", { name: "Manage kiosk", exact: true }).click();
      await page.getByText("Identification", { exact: true }).click();
      await page.keyboard.press("Tab");
      await page.getByRole("button", { name: "Authentication maintenance" }).focus();
      expect(await page.getByRole("button", { name: "Authentication maintenance" }).evaluate((element) => getComputedStyle(element).outlineStyle)).not.toBe("none");
      await page.goto("/settings/fingerprint-sharing");
      const cloud = page.getByRole("article", { name: "Cloud storage", exact: true });
      await expect(cloud).toBeVisible();
      const actionCenters = await cloud.evaluate(element => [...element.querySelectorAll(".kiosk-actions button")].map(button => { const box = button.getBoundingClientRect(); return box.y + box.height / 2; }));
      expect(actionCenters[0]).toBeCloseTo(actionCenters[1]!, 0);
      await expectResponsiveFit(page, responsiveFit);
      await page.screenshot({ path: test.info().outputPath(`kiosks-${viewport.width}-${theme}.png`), fullPage: true });
    });
  }
}

for (const state of ["degraded", "offline", "unpaired"] as const) {
  test(`Kiosks presents the ${state} physical-device state without changing its operational contract`, async ({ page }) => {
    await useKioskContext(page, { state });
    await page.goto("/kiosks");
    const expected = state === "unpaired" ? "No kiosk paired" : state[0].toUpperCase() + state.slice(1);
    await expect(page.getByText(expected, { exact: true }).first()).toBeVisible();
    if (state === "degraded") {
      await page.getByRole("link", { name: "Manage kiosk", exact: true }).click();
      await page.getByText("Diagnostics", { exact: true }).click();
      await expect(page.getByText("Saved attendance scans are stuck on this kiosk and cannot upload. Check the kiosk's clock and network connection.", { exact: true })).toBeVisible();
      await expect(page.getByText("17", { exact: true })).toBeVisible();
    }
    if (state === "unpaired") await expect(page.getByRole("button", { name: "Add kiosk" })).toBeVisible();
  });
}

test("Kiosks names each reported cause of a degraded kiosk without opening diagnostics", async ({ page }) => {
  await useKioskContext(page, { state: "degraded" });
  const [kiosk] = kioskFor("degraded");
  await page.route("**/admin/kiosks", route => route.fulfill({ json: { kiosks: [{ ...kiosk, readerOnline: 1, pendingEvents: 0, configuredAuthenticationMethod: "fingerprint", scansNeedReview: 4, clockConfirmed: 0, clockPendingScans: 2, reviewSyncFailing: 0 }, retiredKiosk], authenticationMethod: "fingerprint" } }));
  await page.goto("/kiosks");
  await expect(page.getByText("Degraded", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("Needs attention", { exact: true })).toBeVisible();
  await expect(page.getByText("Clock not confirmed.", { exact: false })).toBeVisible();
  await expect(page.getByText("2 scans saved while the clock was unconfirmed. They upload once the clock is confirmed.", { exact: true })).toBeVisible();
  await expect(page.locator(".kiosk-summary")).not.toContainText("rejected");
  await expectResponsiveFit(page, responsiveFit);
});

for (const debugMode of [false, true]) test(`rejected scans never degrade a kiosk and a failed review upload shows only in Debug tools (debug ${debugMode ? "on" : "off"})`, async ({ page }) => {
  await useKioskContext(page, { debugMode });
  const [kiosk] = kioskFor("healthy");
  await page.route("**/admin/kiosks", route => route.fulfill({ json: { kiosks: [{ ...kiosk, configuredAuthenticationMethod: "fingerprint", errorCategory: "offline_queue", scansNeedReview: 4, clockConfirmed: 1, clockPendingScans: 0, reviewSyncFailing: 1 }, retiredKiosk], authenticationMethod: "fingerprint" } }));
  await page.goto("/kiosks");
  await expect(page.locator(".kiosk-device-switcher").getByText("Healthy", { exact: true })).toBeVisible();
  await expect(page.getByText("Needs attention", { exact: true })).toHaveCount(0);
  await expect(page.locator(".kiosk-device-card")).not.toContainText("rejected");
  const failure = page.getByText(`${longDeviceName} could not send its rejected scans for review.`, { exact: false });
  await expect(failure).toHaveCount(debugMode ? 1 : 0);
  if (debugMode) await expect(page.getByRole("region", { name: "Debug tools" }).getByRole("region", { name: "Rejected scans", exact: true })).toContainText("Kiosks retry every minute");
});

test("Debug tools hold rejected scans, fingerprint matching and weak-match diagnostics only in Debug mode", async ({ page }) => {
  for (const debugMode of [false, true]) {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await useKioskContext(page, { debugMode });
    const [kiosk] = kioskFor("healthy");
    await page.route("**/admin/kiosks", route => route.fulfill({ json: { kiosks: [{ ...kiosk, configuredAuthenticationMethod: "fingerprint", weakMatches: 3, clockConfirmed: 1, clockPendingScans: 0, scansNeedReview: 0, reviewSyncFailing: 0 }, retiredKiosk] } }));
    await page.goto("/kiosks");
    await expect(page.getByRole("heading", { level: 1, name: "Kiosks" })).toBeVisible();
    const tools = page.getByRole("region", { name: "Debug tools" });
    await expect(tools).toHaveCount(debugMode ? 1 : 0);
    await expect(page.getByRole("region", { name: "Rejected scans", exact: true })).toHaveCount(debugMode ? 1 : 0);
    await expect(page.getByRole("region", { name: "Fingerprint matching" })).toHaveCount(debugMode ? 1 : 0);
    for (const name of ["Possible wrong matches", "Re-enroll suggested"]) await expect(page.getByRole("region", { name, exact: true })).toHaveCount(debugMode ? 1 : 0);
    if (debugMode) await expect(tools.getByRole("heading", { level: 3 })).toHaveText(["Open web kiosk on this device", "Rejected scans", "Fingerprint matching", "Possible wrong matches", "Re-enroll suggested"]);
    // The unmatched Discord users list lives on Settings > Labels, not here, and Kiosks never asks for it.
    await expect(page.getByText("Discord users not on the roster")).toHaveCount(0);
    if (debugMode) { await expect(tools.getByRole("region", { name: "Rejected scans", exact: true })).toBeVisible(); await expect(tools.getByRole("region", { name: "Fingerprint matching" })).toBeVisible(); await expectResponsiveFit(page, responsiveFit); }
    await page.getByRole("link", { name: "Manage kiosk", exact: true }).click();
    await page.getByText("Diagnostics", { exact: true }).click();
    await expect(page.getByText("Pending scans", { exact: true })).toBeVisible();
    await expect(page.getByText("Weak matches asked to rescan", { exact: true })).toHaveCount(debugMode ? 1 : 0);
    await expect(page.getByRole("region", { name: "Debug tools" })).toHaveCount(0);
  }
});

test("Admins see recent fingerprint match scores and save a minimum score for kiosks", async ({ page }) => {
  await useKioskContext(page, { debugMode: true });
  let saved: unknown;
  const recent = { days: 30, scans: 200, lowest: 38, below50: 2, below100: 9, below150: 40, below200: 120 };
  await page.route("**/admin/kiosks/fingerprint-match", async route => {
    if (route.request().method() === "PUT") saved = route.request().postDataJSON();
    await route.fulfill({ json: { minimumScore: saved ? 80 : 0, recent } });
  });
  await page.goto("/kiosks");
  const card = page.getByRole("region", { name: "Fingerprint matching" });
  await expect(card.getByText("9 (5%)", { exact: true })).toBeVisible();
  await expect(card.getByText("38", { exact: true })).toBeVisible();
  await card.getByLabel("Minimum match score").fill("80");
  await card.getByRole("button", { name: "Save minimum score" }).click();
  await expect(card.getByText("Saved. Kiosks ask for a rescan below 80 within a minute.", { exact: true })).toBeVisible();
  expect(saved).toEqual({ minimumScore: 80 });
  await expectResponsiveFit(page, responsiveFit);
});

test("multiple active kiosks remain independently selectable and manageable", async ({ page }) => {
  await useKioskContext(page);
  const frontDesk = kioskFor("healthy")[0]!;
  const workshop = { ...frontDesk, id: "kiosk-2", name: "Workshop entrance", releaseVersion: "0.17.0", networkType: "ethernet", networkSignal: null };
  await page.route("**/admin/kiosks", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ kiosks: [frontDesk, workshop, retiredKiosk], authenticationMethod: "fingerprint" }) }));
  await page.goto("/kiosks");

  const switcher = page.getByRole("group", { name: "Active kiosks" });
  await expect(switcher.locator(".kiosk-device-select")).toHaveCount(2);
  await expect(page.getByText("2 active devices", { exact: true })).toBeVisible();
  await switcher.getByRole("button", { name: /^Workshop entrance/ }).click();
  await expect(switcher.getByRole("button", { name: /^Workshop entrance/ })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".kiosk-device-card > .kiosk-state")).toHaveCount(0);
  await expect(page.locator(".kiosk-summary")).toContainText("0.17.0");
  await expect(page.getByRole("group", { name: "Workshop entrance" }).getByRole("heading", { level: 3, name: "Workshop entrance" })).toBeVisible();

  await page.getByRole("button", { name: "Add kiosk" }).click();
  const dialog = page.getByRole("dialog", { name: "Add kiosk" });
  await expect(dialog.getByText("without interrupting any existing kiosk", { exact: false })).toBeVisible();
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
});

test("Admin pairing, maintenance, action feedback, and long errors remain focused and contained with reduced motion", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "dark" });
  await page.addInitScript(() => localStorage.setItem("lancerlogin-theme", "dark"));
  await useKioskContext(page);
  const longError = `Pairing service rejected this request: ${"temporary upstream validation failure ".repeat(12)}`;
  await page.route("**/admin/pairing-codes", (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: longError }) }));
  await page.route("**/admin/kiosks/kiosk-1/commands", (route) => route.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
  await page.goto("/kiosks");

  const add = page.getByRole("button", { name: "Add kiosk" });
  await add.click();
  const dialog = page.getByRole("dialog", { name: "Add kiosk" });
  await expect(dialog).toHaveAttribute("aria-describedby", "pair-kiosk-description");
  await expect(dialog.getByRole("button", { name: "Close pairing dialog" })).toBeFocused();
  await dialog.getByRole("button", { name: "Create one-time pairing key" }).click();
  await expect(dialog.getByRole("alert")).toHaveText(longError);
  await expectResponsiveFit(page, responsiveFit);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(add).toBeFocused();

  await page.getByRole("link", { name: "Manage kiosk", exact: true }).click();
  await page.getByText("Identification", { exact: true }).click();
  await page.getByRole("button", { name: "Authentication maintenance" }).click();
  await expect(page.getByText("Open maintenance on the kiosk", { exact: true })).toBeVisible();
  await page.getByText("Device maintenance", { exact: true }).click();
  await page.getByRole("button", { name: "Reload display" }).click();
  const actionStatus = page.getByRole("status").filter({ hasText: "Display reload queued." });
  await expect(actionStatus).toHaveText("Display reload queued. The kiosk normally receives it within five seconds.");
  await expect(actionStatus).toHaveAttribute("data-tone", "success");
});

test("configured authentication stays visibly pending until the physical kiosk reports it applied", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await useKioskContext(page, { configuredAuthenticationMethod: "qr", reportedAuthenticationMethod: "fingerprint" });
  await page.goto("/kiosks");
  const authentication = page.locator(".kiosk-diagnostics > div").filter({ has: page.getByText("Authentication", { exact: true }) });
  await expect(authentication).toContainText("Fingerprint");
  await expect(authentication).toContainText("QR code configured - waiting for kiosk sync");
  await page.getByRole("link", { name: "Manage kiosk", exact: true }).click();
  await page.getByText("Identification", { exact: true }).click();
  const selector = page.getByLabel("Authentication method");
  await expect(selector).toHaveValue("qr");
  await expect(selector).toHaveClass(/ui-native-select/);
  const save = page.getByRole("button", { name: "Save method" });
  await expect(save).toBeDisabled();
  await selector.selectOption("nfc");
  await expect(save).toBeEnabled();
  expect((await selector.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect((await save.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await expect(authentication).toContainText("Fingerprint");
  await expect(authentication).toContainText("QR code configured - waiting for kiosk sync");
});

test("selected-device authentication and inline rename leave other kiosks unchanged", async ({ page }) => {
  await useKioskContext(page);
  const devices = [{ ...kioskFor("healthy")[0]!, name: "Front entrance", configuredAuthenticationMethod: "fingerprint" }, { ...kioskFor("healthy", "rfid")[0]!, id: "kiosk-2", name: "Workshop entrance", configuredAuthenticationMethod: "nfc" }];
  const writes: string[] = [];
  await page.route("**/admin/kiosks", route => route.fulfill({ json: { kiosks: [...devices, retiredKiosk] } }));
  await page.route("**/admin/kiosks/kiosk-2/authentication-method", async route => { writes.push(route.request().url()); devices[1]!.configuredAuthenticationMethod = route.request().postDataJSON().authenticationMethod; await route.fulfill({ json: { kioskId: "kiosk-2", authenticationMethod: devices[1]!.configuredAuthenticationMethod } }); });
  await page.route("**/admin/kiosks/kiosk-2", async route => { devices[1]!.name = route.request().postDataJSON().name; await route.fulfill({ json: { kiosk: devices[1] } }); });
  await page.goto("/kiosks");
  const selector = page.getByLabel("Authentication method for selected kiosk");
  await expect(selector).toHaveCount(0);
  await page.getByRole("button", { name: /^Workshop entrance/ }).click();
  await page.getByRole("link", { name: "Manage kiosk", exact: true }).click();
  await page.getByText("Identification", { exact: true }).click();
  await expect(selector).toHaveValue("nfc");
  await expect(page.locator(".kiosk-summary")).toContainText("NFC badge configured - waiting for kiosk sync");
  await selector.selectOption("qr"); await page.getByRole("button", { name: "Save method", exact: true }).click();
  await expect(page.locator(".kiosk-summary")).toContainText("QR code configured - waiting for kiosk sync");
  expect(writes).toHaveLength(1);
  await page.getByRole("link", { name: "← Kiosks", exact: true }).click();
  await page.getByRole("button", { name: "Rename Workshop entrance", exact: true }).click();
  await page.getByLabel("Device name", { exact: true }).fill("Workshop door"); await page.getByRole("button", { name: "Save name", exact: true }).click();
  await expect(page.getByRole("button", { name: "Rename Workshop door", exact: true })).toBeVisible();
  await page.getByRole("button", { name: /^Front entrance/ }).click();
  await expect(page.locator(".kiosk-summary")).toContainText("Fingerprint");
  expect(devices[0]!.configuredAuthenticationMethod).toBe("fingerprint");
  await expect(page.locator(".kiosk-device-card > .kiosk-state")).toHaveCount(0);
  await expect(page.getByText("Device history", { exact: true })).toHaveCount(0);
});

test("release label stays neutral until the server confirms Beta", async ({ page }) => {
  await useKioskContext(page);
  let confirm!: () => void; const ready = new Promise<void>(resolve => { confirm = resolve; });
  await page.route("**/admin/update-channel", async route => { await ready; await route.fulfill({ json: { channel: "beta", revision: 1 } }); });
  await page.route("**/admin/releases/latest?channel=beta", route => route.fulfill({ json: discovered({ tag_name: "v2.0.0-beta.4", prerelease: true }, Date.now(), "beta") }));
  await page.goto("/kiosks");
  await expect(page.getByText("Latest release", { exact: true })).toBeVisible();
  await expect(page.getByText(/^(Stable|Beta) track$/)).toHaveCount(0);
  confirm(); await expect(page.getByText("Beta track", { exact: true })).toBeVisible();
  await expect(page.getByText("Latest release", { exact: true })).toBeVisible();
});

test("Cloud storage fills the sharing row without an empty peer column", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 }); await useKioskContext(page);
  await page.route("**/admin/kiosks/fingerprint-vault", route => route.fulfill({ json: { enabled: false, keyStatus: "missing", storedFingerprints: 0, serverManagedKeys: true } }));
  await page.goto("/settings/fingerprint-sharing");
  const cloud = page.getByRole("article", { name: "Cloud storage", exact: true });
  await expect(cloud.getByRole("alert")).toBeVisible();
  await expect(page.getByRole("article", { name: "Peer sync", exact: true })).toHaveCount(0);
  const fit = await cloud.evaluate(element => {
    const box = element.getBoundingClientRect(), parent = element.parentElement!.getBoundingClientRect();
    return { width: box.width, available: parent.width };
  });
  expect(fit.width).toBeGreaterThanOrEqual(fit.available - 2);
  await expectResponsiveFit(page, responsiveFit);
});

test("Operator sees health without Admin management or unconfigured Discord controls", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await useKioskContext(page, { role: "operator", state: "degraded", discordConfigured: false });
  await page.goto("/kiosks");

  await expect(page.getByText("Degraded", { exact: true })).toBeVisible();
  await expect(page.getByRole("table", { name: "Retired kiosk history" })).toHaveCount(0);
  await expect(page.getByText("Unavailable until the Discord integration is enabled, saved, and verified.")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Add kiosk|Rename|Reload display|Restart software|Reboot Pi|Reset network PIN|Retire kiosk|Sync Discord status/ })).toHaveCount(0);
  await expectResponsiveFit(page, responsiveFit);
});

for (const { theme, width } of pairedViews) {
  test(`cloud enrollment retirement is explicit and preserves other enrollments ${theme} ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(value => localStorage.setItem("lancerlogin-theme", value), theme);
    await useKioskContext(page);
    await page.route("**/admin/kiosks/fingerprint-vault", route => route.fulfill({ json: { enabled: true, keyStatus: "ready", storedFingerprints: 2, serverManagedKeys: true } }));
    const rows = ["a", "b"].map(letter => ({ fingerprintId: letter.repeat(64), vaultId: "c".repeat(64), rosterId: "member", memberId: "SYN-001", firstName: "Synthetic", lastName: "Member with a long display name", createdAt: Date.now() }));
    let deletes = 0;
    await page.route("**/admin/kiosks/fingerprint-vault/enrollments**", route => {
      if (route.request().method() === "DELETE") {
        deletes++; expect(route.request().postDataJSON()).toEqual({ vaultId: "c".repeat(64), rosterId: "member", confirmation: "RETIRE ENROLLMENT EVERYWHERE" });
        return route.fulfill({ json: { retired: true, readerTemplatesRetained: true } });
      }
      return route.fulfill({ json: { enrollments: rows } });
    });
    await page.goto("/settings/fingerprint-sharing"); const panel = page.getByRole("article", { name: "Cloud storage", exact: true });
    await panel.getByRole("button", { name: "Review cloud enrollments" }).click();
    const retire = panel.getByRole("button", { name: "Retire everywhere" }); await expect(retire).toHaveCount(2);
    await expect(panel).toContainText("Historical imported copies");
    await retire.first().scrollIntoViewIfNeeded();
    expect(await retire.first().evaluate(element => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    page.once("dialog", dialog => dialog.dismiss()); await retire.first().click(); expect(deletes).toBe(0);
    page.once("dialog", dialog => { expect(dialog.message()).toContain("Reader templates remain stored"); return dialog.accept(); });
    await retire.first().click(); await expect(retire).toHaveCount(1); expect(deletes).toBe(1);
    await expect(panel).toContainText("1 stored fingerprint"); await expect(panel).toContainText("Enrollment retired");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await page.screenshot({ path: test.info().outputPath(`enrollment-retirement-${theme}-${width}.png`), fullPage: true });
  });
}

test("unlinked reader fingerprints are shown and erased only after confirmation, and only on kiosks that report them", async ({ page }) => {
  await useKioskContext(page);
  const writes: unknown[] = [];
  let counts: Record<string, number | null> = { readerTemplates: 190, linkedTemplates: 113 };
  await page.route("**/admin/kiosks", route => route.fulfill({ json: { kiosks: kioskFor("healthy").map(kiosk => ({ ...kiosk, ...counts })), authenticationMethod: "fingerprint" } }));
  await page.route("**/admin/kiosks/kiosk-1/commands", route => {
    if (route.request().method() === "POST") writes.push(route.request().postDataJSON());
    return route.fulfill({ status: 202, json: { command: { id: "synthetic-erase" } } });
  });
  await page.goto("/kiosks/kiosk-1/manage");
  await page.getByText("Diagnostics", { exact: true }).click();
  await expect(page.getByText("190 of 200 stored", { exact: false })).toBeVisible();
  await expect(page.getByText("113 linked to members, 77 unlinked", { exact: true })).toBeVisible();
  await page.getByText("Device maintenance", { exact: true }).click();
  const erase = page.getByRole("button", { name: "Erase unlinked fingerprints", exact: true });
  page.once("dialog", dialog => dialog.dismiss()); await erase.click();
  expect(writes).toEqual([]);
  page.once("dialog", dialog => { expect(dialog.message()).toContain("Erase up to 77 fingerprints"); expect(dialog.message()).toContain("cannot be recovered"); return dialog.accept(); });
  await erase.click();
  await expect.poll(() => writes).toEqual([{ command: "erase_unlinked_fingerprints" }]);
  await expectResponsiveFit(page, responsiveFit);
  counts = { readerTemplates: null, linkedTemplates: null };
  await page.reload();
  await page.getByText("Device maintenance", { exact: true }).click();
  await expect(page.getByRole("button", { name: "Reload display", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Erase unlinked fingerprints", exact: true })).toHaveCount(0);
});

// Fingerprint links held for review (N30): the Kiosks list pill and summary, and the Manage kiosk card's Remove link.
const heldLinks = [
  { slot: 14, memberId: "1042", rosterId: "test-a", reason: "id_reassigned", memberName: "Test Student A", ownerName: "Test Student B" },
  { slot: 31, memberId: "1077", rosterId: "test-c", reason: "not_on_roster", memberName: "Test Student C" },
];
for (const role of ["admin", "operator"] as const) test(`held fingerprint links show on the Kiosks list and Manage kiosk, and only an Admin removes one (${role})`, async ({ page }) => {
  await useKioskContext(page, { role });
  const writes: unknown[] = [];
  let links: Array<Record<string, unknown>> = heldLinks;
  await page.route("**/admin/kiosks", route => route.fulfill({ json: { kiosks: kioskFor("healthy").map(kiosk => ({ ...kiosk, fingerprintLinkReview: links })), authenticationMethod: "fingerprint" } }));
  await page.route("**/admin/kiosks/kiosk-1/pin-requests", route => route.fulfill({ json: { requests: [] } }));
  await page.route("**/admin/kiosks/kiosk-1/commands", route => {
    if (route.request().method() === "POST") { writes.push(route.request().postDataJSON()); links = [{ ...heldLinks[0], removal: { state: "pending" } }, heldLinks[1]!]; }
    return route.fulfill({ status: 202, json: { command: { id: "synthetic-remove" } } });
  });
  await page.goto("/kiosks");
  await expect(page.locator(".kiosk-diagnostic-warning")).toContainText("2 fingerprint links are held for review. Those members can't sign in with a fingerprint on this kiosk until the links are removed and they re-enroll.");
  const pill = page.getByRole("link", { name: /2 fingerprint links to review/ });
  await expect(pill).toHaveText("2 fingerprint links to review");
  await expect(pill).toHaveAttribute("href", "/kiosks/kiosk-1/manage#kiosk-fingerprint-links");
  await pill.click();
  await expect(page).toHaveURL(/\/kiosks\/kiosk-1\/manage/);
  const card = page.locator("#kiosk-fingerprint-links");
  await expect(card.getByRole("heading", { name: "Fingerprint links to review" })).toBeVisible();
  await expect(card.locator(".status-pill")).toHaveText("2 held");
  await expect(card.locator("li").nth(0)).toContainText("Slot 14Test Student A (former ID 1042)");
  await expect(card.locator("li").nth(0)).toContainText("Held because Test Student A is no longer on the roster under the same record. Remove the link, then re-enroll. ID 1042 is now Test Student B's.");
  await expect(card.locator("li").nth(1)).toContainText("Test Student C (ID 1077)");
  await expect(card.locator("li").nth(1)).toContainText("Held because Test Student C is no longer on the roster.");
  await expect(card).toContainText("Removing a link erases that slot's fingerprint from the reader the next time the kiosk syncs.");
  if (role === "operator") {
    await expect(card.getByRole("button")).toHaveCount(0);
    await expect(card).toContainText("Only Administrators can remove links.");
    return;
  }
  const remove = card.getByRole("button", { name: "Remove link in slot 14", exact: true });
  page.once("dialog", dialog => dialog.dismiss()); await remove.click();
  expect(writes).toEqual([]);
  page.once("dialog", dialog => { expect(dialog.message()).toContain("slot 14 (Test Student A (former ID 1042))"); expect(dialog.message()).toContain("cannot be recovered"); return dialog.accept(); });
  await remove.click();
  await expect.poll(() => writes).toEqual([{ command: "remove_fingerprint_link", link: { slot: 14, memberId: "1042", rosterId: "test-a" } }]);
  await expect(card.getByRole("button", { name: "Removal of slot 14 is waiting for the kiosk" })).toBeDisabled();
  await expect(card.locator("li").nth(0)).toContainText("Removal waiting for the kiosk.");
  await expect(card.getByRole("button", { name: "Remove link in slot 31", exact: true })).toBeEnabled();
  await expectResponsiveFit(page, responsiveFit);
  links = [];
  await page.reload();
  await expect(page.getByRole("heading", { name: "Manage kiosk" })).toBeVisible();
  await expect(page.locator("#kiosk-fingerprint-links")).toHaveCount(0);
});

test("development kiosk replacement requires confirmation and sends only consent", async ({ page }) => {
  await useKioskContext(page);
  const writes: unknown[] = [];
  await page.route("**/admin/kiosks", route => route.fulfill({ json: { kiosks: kioskFor("healthy").map(kiosk => ({ ...kiosk, releaseVersion: "0.18.0-dev.kiosk-list.fe4c8f2" })), authenticationMethod: "fingerprint" } }));
  await page.route("**/admin/kiosks/kiosk-1/commands", route => {
    if (route.request().method() === "POST") writes.push(route.request().postDataJSON());
    return route.fulfill({ status: 202, json: { command: { id: "synthetic-update" } } });
  });
  await page.goto("/kiosks");
  const update = page.getByRole("button", { name: "Update kiosk", exact: true });
  await expect(update).toBeEnabled();
  page.once("dialog", dialog => dialog.dismiss()); await update.click();
  expect(writes).toEqual([]);
  page.once("dialog", dialog => { expect(dialog.message()).toContain("Development-only changes may be removed"); return dialog.accept(); });
  await update.click();
  await expect.poll(() => writes).toEqual([{ command: "install_latest", replaceDevelopmentBuild: true }]);
});

test("management route uses the selected kiosk and never falls back for a missing device", async ({ page }) => {
  await useKioskContext(page);
  const devices = [kioskFor("healthy")[0]!, { ...kioskFor("healthy")[0]!, id: "kiosk-2", name: "Studio kiosk", releaseVersion: "0.19.0" }];
  const commands: string[] = [];
  await page.route("**/admin/kiosks", route => route.fulfill({ json: { kiosks: [...devices, retiredKiosk] } }));
  await page.route("**/admin/kiosks/*/commands", route => { commands.push(route.request().url()); return route.fulfill({ json: {} }); });
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto("/kiosks");
  await expect(page.getByRole("article", { name: "Cloud storage", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: /^Studio kiosk/ }).click();
  await expect(page.getByText("Up to date", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Update kiosk", exact: true })).toHaveCount(0);
  await page.getByRole("link", { name: "Manage kiosk", exact: true }).click();
  await expect(page).toHaveURL(/\/kiosks\/kiosk-2\/manage$/);
  await expect(page.locator(".page-intro")).toContainText("Studio kiosk");
  for (const title of ["Diagnostics", "Identification", "Device maintenance", "Retire kiosk"]) {
    const summary = page.locator(".kiosk-management-section > summary").filter({ hasText: title });
    await expect(summary).toBeVisible();
    const bounds = await summary.boundingBox();
    expect(bounds!.height).toBeGreaterThanOrEqual(44);
    expect(bounds!.height).toBeLessThanOrEqual(56);
  }
  await page.getByText("Device maintenance", { exact: true }).click();
  await page.getByRole("button", { name: "Reload display", exact: true }).click();
  await expect.poll(() => commands.length).toBe(1);
  expect(commands[0]).toContain("/kiosk-2/commands");
  await expectResponsiveFit(page, responsiveFit);
  for (const id of ["missing", "retired-1"]) {
    await page.goto("/kiosks/" + id + "/manage");
    await expect(page.locator('[data-walkthrough-page="kiosks"]')).toHaveAttribute("data-walkthrough-ready", "true");
    await expect(page.getByText("This kiosk is unavailable or retired.", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: /Reload display|Retire kiosk|Save method/ })).toHaveCount(0);
  }
  expect(commands).toHaveLength(1);
});

// Local state a Pi kiosk repaired. Each row appears only while the kiosk reports it, in the theme's semantic tone.
async function expectStorageRow(page: Page, key: string, expected: { label: string; tone: "warning" | "error"; text: RegExp } | null) {
  const row = page.locator(`[data-diagnostic="${key}"]`);
  if (!expected) { await expect(row).toHaveCount(0); return; }
  await expect(row.locator("dt")).toHaveText(expected.label);
  await expect(row.locator("dd")).toHaveText(expected.text);
  await expect(row).toHaveClass(`kiosk-diagnostic-${expected.tone}`);
  const [color, token] = await row.locator("dd").evaluate((element, tone) => {
    const probe = document.createElement("span"); probe.style.color = `var(--ui-${tone})`; element.append(probe);
    const colors = [getComputedStyle(element).color, getComputedStyle(probe).color]; probe.remove(); return colors;
  }, expected.tone);
  expect(color).toBe(token);
}

test("Manage kiosk > Diagnostics shows a repaired network PIN only while a Pi kiosk reports one", async ({ page }) => {
  const at = "2026-11-20T10:00:00.000Z";
  const restored = { label: "Network settings PIN", tone: "warning" as const, text: /^Restored from the kiosk's backup copy at .+, after the PIN file was found damaged\. The PIN did not change\.$/ };
  const unreadable = { label: "Network settings PIN", tone: "error" as const, text: /^Unreadable since .+\. The PIN file and its backup copy on the kiosk are damaged, so nobody can unlock network settings or maintenance there\. Use Reset network PIN, then someone at the kiosk sets a new PIN\.$/ };
  const cases = [
    { storageDiagnostics: undefined, row: null },
    { storageDiagnostics: null, row: null },
    { storageDiagnostics: { networkPin: { state: "restored", at } }, row: restored },
    { storageDiagnostics: { networkPin: { state: "unreadable", at } }, row: unreadable },
    { kind: "web", storageDiagnostics: { networkPin: { state: "unreadable", at } }, row: null },
  ];
  for (const item of cases) {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await useKioskContext(page);
    const [kiosk] = kioskFor("healthy");
    await page.route("**/admin/kiosks", route => route.fulfill({ json: { kiosks: [{ ...kiosk, ...(item.kind ? { kind: item.kind } : {}), storageDiagnostics: item.storageDiagnostics }, retiredKiosk] } }));
    await page.goto("/kiosks/kiosk-1/manage");
    await page.getByText("Diagnostics", { exact: true }).click();
    await expect(page.getByText("Pending scans", { exact: true })).toBeVisible();
    await expectStorageRow(page, "network-pin", item.row);
    if (item.row?.tone === "error") await expectResponsiveFit(page, responsiveFit);
  }
});

test("Manage kiosk > Diagnostics shows entries set aside per queue only while a Pi kiosk reports some", async ({ page }) => {
  const lastAt = "2026-11-20T09:30:00.000Z";
  const scans = { label: "Scans set aside", tone: "warning" as const, text: /^2 unreadable entries in the waiting queue, most recent .+\. They were kept on the kiosk for recovery\.$/ };
  const reports = { label: "Enrollment reports set aside", tone: "warning" as const, text: /^1 unreadable entry in the enrollment report queue\. It was kept on the kiosk for recovery\.$/ };
  const cases = [
    { storageDiagnostics: undefined, attendance: null, enrollment: null },
    { storageDiagnostics: { setAside: { attendance: { count: 0, lastAt: null } } }, attendance: null, enrollment: null },
    { storageDiagnostics: { setAside: { attendance: { count: 2, lastAt } } }, attendance: scans, enrollment: null },
    { storageDiagnostics: { setAside: { attendance: { count: 2, lastAt }, enrollmentReports: { count: 1, lastAt: null } } }, attendance: scans, enrollment: reports },
    { kind: "web", storageDiagnostics: { setAside: { attendance: { count: 2, lastAt } } }, attendance: null, enrollment: null },
  ];
  for (const item of cases) {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await useKioskContext(page);
    const [kiosk] = kioskFor("healthy");
    await page.route("**/admin/kiosks", route => route.fulfill({ json: { kiosks: [{ ...kiosk, ...(item.kind ? { kind: item.kind } : {}), storageDiagnostics: item.storageDiagnostics }, retiredKiosk] } }));
    await page.goto("/kiosks/kiosk-1/manage");
    await page.getByText("Diagnostics", { exact: true }).click();
    await expect(page.getByText("Pending scans", { exact: true })).toBeVisible();
    await expectStorageRow(page, "set-aside-attendance", item.attendance);
    await expectStorageRow(page, "set-aside-enrollment-reports", item.enrollment);
    // Entries set aside are not waiting scans and never change the kiosk's health.
    await expect(page.locator(".page-intro .status-pill")).toHaveText("Healthy");
    if (item.enrollment) await expectResponsiveFit(page, responsiveFit);
  }
});

test("operator management remains read-only and fingerprint sharing stays Admin-only", async ({ page }) => {
  await useKioskContext(page, { role: "operator" });
  await page.goto("/kiosks/kiosk-1/manage");
  await page.getByText("Diagnostics", { exact: true }).click();
  await expect(page.getByText("Last successful sync", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /Reload display|Retire kiosk|Save method|Update kiosk/ })).toHaveCount(0);
  await page.goto("/settings/fingerprint-sharing");
  await expect(page.getByRole("heading", { name: "Page unavailable" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Enable cloud storage" })).toHaveCount(0);
});

for (const role of ["admin", "operator"] as const) for (const state of ["offline", "degraded"] as const) {
  test("managed kiosk retains " + state + " health for " + role, async ({ page }) => {
    await useKioskContext(page, { role, state });
    await page.goto("/kiosks/kiosk-1/manage");
    await expect(page.locator(".page-intro .status-pill")).toHaveText(state === "offline" ? "Offline" : "Degraded");
  });
}


test("Admin reviews rejected scans from retired kiosks without changing attendance", async ({ page }) => {
  await useKioskContext(page, { state: "unpaired", debugMode: true });
  let reviewed = false, attempts = 0, loadFailed = true;
  const writes: string[] = [];
  const record = { kioskId: "retired-1", kioskName: "Retired entrance kiosk", eventId: "event-1", memberId: "member-record-1", occurredAt: "2020-01-01T07:00:00Z", receivedAt: "2026-10-25T12:00:00Z", reasonCode: "outside_meeting_window", reviewStatus: "open", clock: { verified: false, observedAt: "2020-01-01T06:00:00Z", source: "offline" }, meetingId: "meeting-1" };
  page.on("request", (request) => { if (request.method() === "POST") writes.push(new URL(request.url()).pathname); });
  await page.route("**/admin/kiosks/scan-reviews?**", (route) => {
    if (loadFailed) return route.fulfill({ status: 503, json: { error: "Could not load scan evidence" } });
    const url = new URL(route.request().url()), status = url.searchParams.get("status"), offset = Number(url.searchParams.get("offset"));
    const records = status === "reviewed" ? reviewed ? [{ ...record, reviewStatus: "reviewed", reviewNote: "Presence corrected from event roster", reviewedAt: "2026-10-25T13:00:00Z" }] : [] : reviewed ? [] : offset ? [{ ...record, eventId: "event-2", memberId: "member-record-2" }] : [record];
    return route.fulfill({ json: { records, hasMore: status === "open" && !reviewed && offset === 0 } });
  });
  await page.route("**/admin/kiosks/retired-1/scan-reviews/event-1/review", (route) => {
    expect(route.request().postDataJSON()).toEqual({ note: "Presence corrected from event roster" });
    attempts++;
    if (attempts === 1) return route.fulfill({ status: 503, json: { error: "Review service unavailable. Try again." } });
    reviewed = true; return route.fulfill({ json: { reviewed: true, alreadyReviewed: false } });
  });
  await page.goto("/kiosks");
  const panel = page.getByRole("region", { name: "Rejected scans", exact: true });
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("alert")).toContainText("Could not load scan evidence");
  await expect(panel).not.toContainText("No scans need review");
  loadFailed = false;
  await panel.getByRole("button", { name: "Refresh rejected scans" }).click();
  await expect(page.getByText("No kiosk paired", { exact: true })).toBeVisible();
  await panel.locator("summary").click();
  await expect(panel).toContainText("recorded scan time may be wrong");
  await expect(panel).toContainText("2020-01-01T07:00:00Z");
  await expect(panel.getByRole("link", { name: "Open associated meeting attendance" })).toHaveAttribute("href", "/meetings/meeting-1");
  await panel.getByRole("link", { name: "Open associated meeting attendance" }).click();
  await expect(page).toHaveURL(/\/meetings\/meeting-1$/);
  await page.goBack();
  await panel.locator("summary").click();
  await expect(panel.getByRole("button", { name: "Mark reviewed", exact: true })).toBeDisabled();
  await panel.getByRole("button", { name: "Next rejected scans" }).click();
  await expect(panel).toContainText("member-record-2");
  await panel.getByRole("button", { name: "Previous rejected scans" }).click();
  await panel.locator("summary").click();
  await panel.getByLabel("Review note", { exact: true }).fill("Presence corrected from event roster");
  await panel.getByRole("button", { name: "Mark reviewed", exact: true }).click();
  await expect(panel.getByRole("alert")).toContainText("Review service unavailable");
  await expect(panel.getByLabel("Review note", { exact: true })).toHaveValue("Presence corrected from event roster");
  await panel.getByRole("button", { name: "Mark reviewed", exact: true }).click();
  await expect(panel.getByRole("status").filter({ hasText: "Attendance was not changed" })).toHaveText("Scan marked reviewed. Attendance was not changed.");
  await expect(panel).toContainText("No scans need review");
  await panel.getByRole("combobox", { name: "Review status", exact: true }).selectOption("reviewed");
  await panel.locator("summary").click();
  await expect(panel).toContainText("Presence corrected from event roster");
  await expect(panel.getByRole("button", { name: "Mark reviewed", exact: true })).toHaveCount(0);
  expect(writes).toEqual(["/admin/kiosks/retired-1/scan-reviews/event-1/review", "/admin/kiosks/retired-1/scan-reviews/event-1/review"]);
  for (const theme of ["light", "dark"]) for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await page.locator(".app").evaluate((element, theme) => element.setAttribute("data-theme", theme), theme);
    const refresh = panel.getByRole("button", { name: "Refresh rejected scans" });
    await refresh.scrollIntoViewIfNeeded(); await page.mouse.move(0, 0); await refresh.focus(); await expect(refresh).toBeFocused();
    const styles = await refresh.evaluate((element) => {
      const style = getComputedStyle(element), probe = document.createElement("span"); element.append(probe); probe.style.cssText = "background:var(--ui-surface-subtle);color:var(--ui-text);border:1px solid var(--ui-border);border-radius:var(--radius-control)"; const expected = getComputedStyle(probe);
      const result = { background: style.backgroundColor, expectedBackground: expected.backgroundColor, color: style.color, expectedColor: expected.color, border: style.borderTopColor, expectedBorder: expected.borderTopColor, radius: style.borderRadius, expectedRadius: expected.borderRadius, height: element.getBoundingClientRect().height }; probe.remove(); return result;
    });
    expect(styles.background).toBe(styles.expectedBackground); expect(styles.color).toBe(styles.expectedColor); expect(styles.border).toBe(styles.expectedBorder); expect(styles.radius).toBe(styles.expectedRadius); expect(styles.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  }
});

test("Mark reviewed on a scan another Admin already reviewed says so, keeps the earlier note and refreshes the row", async ({ page }, testInfo) => {
  await useKioskContext(page, { state: "unpaired", debugMode: true });
  let reviewed = false;
  const record = { kioskId: "retired-1", kioskName: "Retired entrance kiosk", eventId: "event-1", memberId: "member-record-1", occurredAt: "2020-01-01T07:00:00Z", receivedAt: "2026-10-25T12:00:00Z", reasonCode: "outside_meeting_window", reviewStatus: "open" };
  await page.route("**/admin/kiosks/scan-reviews?**", (route) => {
    const status = new URL(route.request().url()).searchParams.get("status");
    const records = status === "reviewed" ? reviewed ? [{ ...record, reviewStatus: "reviewed", reviewNote: "Checked by the other Admin first", reviewedAt: "2026-10-25T13:00:00Z" }] : [] : reviewed ? [] : [record];
    return route.fulfill({ json: { records, hasMore: false } });
  });
  // Another Admin reviewed it in another tab after this page loaded: the Worker keeps their note and says so.
  await page.route("**/admin/kiosks/retired-1/scan-reviews/event-1/review", (route) => { reviewed = true; return route.fulfill({ json: { reviewed: true, alreadyReviewed: true } }); });
  await page.goto("/kiosks");
  const panel = page.getByRole("region", { name: "Rejected scans", exact: true });
  await panel.locator("summary").click();
  await panel.getByLabel("Review note", { exact: true }).fill("My note, written at the same time");
  await panel.getByRole("button", { name: "Mark reviewed", exact: true }).click();
  const notice = panel.getByRole("status").filter({ hasText: "Attendance was not changed." });
  await expect(notice).toBeVisible();
  await expect(panel).toContainText("No scans need review");
  await panel.screenshot({ path: testInfo.outputPath("already-reviewed-notice.png") });
  await expect(notice).toHaveText("This scan was already reviewed; its existing note was preserved and your note was not saved. Attendance was not changed.");
  await expect(notice).toHaveAttribute("data-tone", "neutral");
  await expect(panel).not.toContainText("Scan marked reviewed");
  await panel.getByRole("combobox", { name: "Review status", exact: true }).selectOption("reviewed");
  await panel.locator("summary").click();
  await expect(panel.locator(".scan-review-note")).toHaveText("Checked by the other Admin first");
  await expect(panel).not.toContainText("My note, written at the same time");
});

test("Operators cannot open rejected-scan reviews or request their records", async ({ page }) => {
  await useKioskContext(page, { role: "operator", debugMode: true });
  let reads = 0;
  await page.route("**/admin/kiosks/scan-reviews?**", route => { reads++; return route.fulfill({ status: 403, json: { error: "Forbidden" } }); });
  await page.goto("/kiosks");
  await expect(page.getByRole("heading", { level: 1, name: "Kiosks", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Rejected scans", exact: true })).toHaveCount(0);
  expect(reads).toBe(0);
});

for (const { theme, width } of pairedViews) {
  test(`Admin bulk dismissal freezes matching scans and preserves retries at ${width} in ${theme}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(value => localStorage.setItem("lancerlogin-theme", value), theme);
    await useKioskContext(page, { state: "unpaired", debugMode: true });
    const base = { memberId: "synthetic-member", occurredAt: "2020-01-01T07:00:00Z", receivedAt: "2026-10-25T12:00:00Z", reasonCode: "clock_unverified", reviewStatus: "open" };
    const initial = [{ ...base, kioskId: "a:b", kioskName: "Retired North", eventId: "c" }, { ...base, kioskId: "a", kioskName: "Retired South", eventId: "b:c" }, { ...base, kioskId: "a", kioskName: "Retired South", eventId: "third" }];
    let remaining = [...initial], failed = false;
    const bodies: unknown[] = [], offsets: string[] = [];
    const note = "Compared the event roster.\nNo attendance correction needed.";
    await page.route("**/admin/kiosks/scan-reviews?**", route => {
      const url = new URL(route.request().url()), kioskId = url.searchParams.get("kioskId"), reason = url.searchParams.get("reasonCode"), offset = Number(url.searchParams.get("offset"));
      offsets.push(String(offset));
      const matching = remaining.filter(row => (!kioskId || row.kioskId === kioskId) && (!reason || row.reasonCode === reason));
      return route.fulfill({ json: { records: matching.slice(offset, offset + 2), hasMore: matching.length > offset + 2, matchingCount: matching.length, selection: matching.map(({ kioskId, eventId }) => ({ kioskId, eventId })), filters: initial.map(({ kioskId, kioskName, reasonCode }) => ({ kioskId, kioskName, reasonCode })) } });
    });
    await page.route("**/admin/kiosks/scan-reviews/review", route => {
      const body = route.request().postDataJSON(); bodies.push(body);
      expect(body).toEqual({ records: initial.map(({ kioskId, eventId }) => ({ kioskId, eventId })), note });
      if (!failed) { failed = true; return route.fulfill({ status: 503, json: { error: "Dismissal temporarily unavailable. Your selection is safe to retry." } }); }
      remaining = remaining.filter(row => !initial.includes(row));
      return route.fulfill({ json: { reviewedCount: 2, alreadyReviewedCount: 1 } });
    });
    await page.goto("/kiosks");
    const panel = page.getByRole("region", { name: "Rejected scans", exact: true });
    await expect(panel).toContainText("3 matching scans");
    // These two identities used to collide when joined with a colon.
    const north = panel.getByRole("checkbox", { name: "Select scan c from Retired North" }), south = panel.getByRole("checkbox", { name: "Select scan b:c from Retired South" });
    await north.check(); await expect(south).not.toBeChecked();
    await panel.getByRole("combobox", { name: "Kiosk", exact: true }).selectOption("a");
    await expect(panel).toContainText("2 matching scans");
    await expect(panel.getByRole("form", { name: "Dismiss selected rejected scans" })).toHaveCount(0);
    await panel.getByRole("combobox", { name: "Rejection reason" }).selectOption("clock_unverified");
    await panel.getByRole("combobox", { name: "Kiosk", exact: true }).selectOption("");
    await expect(panel).toContainText("3 matching scans");
    await panel.getByRole("button", { name: "Next rejected scans" }).click();
    await expect(panel).toContainText("Select scan third");
    await panel.getByRole("button", { name: "Select all matching (3)", exact: true }).click();
    await expect(panel.getByRole("button", { name: "Dismiss 3 scans", exact: true })).toBeDisabled();
    await panel.getByLabel("Shared review note", { exact: true }).fill(note);
    if (width === 390 && theme === "dark") await panel.screenshot({ path: testInfo.outputPath("bulk-dismissal-selection.png") });
    remaining.push({ ...base, kioskId: "a", kioskName: "Retired South", eventId: "arrived-after-confirmation" });
    await panel.getByRole("button", { name: "Dismiss 3 scans", exact: true }).click();
    await expect(panel.getByRole("alert")).toContainText("Dismissal temporarily unavailable");
    await expect(panel.getByLabel("Shared review note", { exact: true })).toHaveValue(note);
    await panel.getByRole("button", { name: "Dismiss 3 scans", exact: true }).click();
    await expect(panel).toContainText("2 scans dismissed. 1 was already reviewed; existing notes were preserved. Attendance was not changed.");
    await expect(panel).toContainText("Select scan arrived-after-confirmation");
    await expect(panel.getByRole("button", { name: "Previous rejected scans" })).toBeDisabled();
    expect(offsets.at(-1)).toBe("0"); expect(bodies).toHaveLength(2);
    await panel.getByRole("button", { name: "Select this page" }).focus();
    await expect(panel.getByRole("button", { name: "Select this page" })).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  });
}

test("bulk dismissal limits all-matching while allowing a selected page", async ({ page }) => {
  await useKioskContext(page, { debugMode: true });
  const record = { kioskId: "retired-a", kioskName: "Retired kiosk", eventId: "limited-event", memberId: "member-a", reasonCode: "clock_unverified", occurredAt: "2020-01-01T07:00:00Z", receivedAt: "2026-10-25T12:00:00Z", reviewStatus: "open" };
  let reviewed = false;
  await page.route("**/admin/kiosks/scan-reviews?**", route => route.fulfill({ json: { records: reviewed ? [] : [record], hasMore: true, matchingCount: reviewed ? 500 : 501, selection: null, filters: [] } }));
  await page.route("**/admin/kiosks/scan-reviews/review", route => {
    expect(route.request().postDataJSON()).toEqual({ records: [{ kioskId: "retired-a", eventId: "limited-event" }], note: "Reviewed selected page" });
    reviewed = true; return route.fulfill({ json: { reviewedCount: 1, alreadyReviewedCount: 0 } });
  });
  await page.goto("/kiosks");
  const panel = page.getByRole("region", { name: "Rejected scans", exact: true });
  await expect(panel.getByRole("button", { name: "Select all matching (501)", exact: true })).toBeDisabled();
  await expect(panel).toContainText("More than 500 scans match");
  await panel.getByRole("button", { name: "Select this page" }).click();
  await panel.getByLabel("Shared review note").fill("Reviewed selected page");
  await panel.getByRole("button", { name: "Dismiss 1 scan", exact: true }).click();
  await expect(panel).toContainText("1 scan dismissed");
});
