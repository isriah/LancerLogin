import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { dashboardConformanceReferences } from "../apps/dashboard/src/design-conformance";
import { discovered } from "./release-discovery";
import type { UpdateSetup, WebUpdateRequest } from "../apps/dashboard/src/web-update";
import { mockSetupStatus } from "./api-fixtures";

// Match the actual JavaScript bundle at every release, including future majors.
const bundledVersion = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version as string;
const targetTag = `v${Number(bundledVersion.split(".")[0]) + 1}.0.0`;
const releaseUrl = `https://github.com/isriah/LancerLogin/releases/tag/${targetTag}`;
const workflowUrl = "https://github.example.test/private/actions/workflows/upgrade-web.yml";
const pinned = (overrides: Partial<WebUpdateRequest> = {}): WebUpdateRequest => ({ requestId: "11111111-1111-4111-8111-111111111111", targetTag, targetCommit: "a".repeat(40), releaseNotes: "A pinned release.\n<img src=x onerror=alert('unsafe')>", releaseUrl, previousVersion: bundledVersion, state: "prepared", stage: "backup", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(), updatedAt: new Date().toISOString(), backupExported: false, maintenance: false, errorCode: null, runUrl: null, reloadReady: false, ...overrides });
async function setup(page: Page, initial: WebUpdateRequest | null = null) {
  let request = initial; let starts = 0; let prepares = 0; let backups = 0; let backupFailure = false;
  let statusFailure = false; let prepareError = ""; let startError = ""; let readiness: UpdateSetup | undefined;
  let installed = bundledVersion; let served = bundledVersion;
  await page.route("**/admin/update-info", (route) => route.fulfill({ json: { releaseVersion: installed, workflowUrl } }));
  await page.route("**/__lancerlogin-release", (route) => route.fulfill({ json: { releaseVersion: served } }));
  await page.route("**/admin/kiosks", (route) => route.fulfill({ json: { kiosks: [] } }));
  await page.route("**/admin/releases/latest", (route) => route.fulfill({ json: discovered({ tag_name: targetTag }) }));
  const result = () => ({ releaseVersion: bundledVersion, workflowUrl, request, ...(readiness ? { setup: readiness } : {}) });
  await page.route("**/admin/web-updates/status", (route) => statusFailure ? route.fulfill({ status: 503, json: { code: "provider_unavailable" } }) : route.fulfill({ json: result() }));
  await page.route("**/admin/web-updates/prepare", (route) => {
    expect(route.request().postDataJSON()).toEqual({}); prepares++;
    if (prepareError) return route.fulfill({ status: 409, json: { code: prepareError } });
    request = pinned(); return route.fulfill({ json: result() });
  });
  await page.route("**/admin/data/backup?scope=installation&updateRequestId=*", (route) => {
    backups++; expect(new URL(route.request().url()).searchParams.get("updateRequestId")).toBe(request?.requestId);
    if (backupFailure) return route.fulfill({ status: 503, body: "{}" });
    request = { ...request!, backupExported: true }; return route.fulfill({ body: "{}", headers: { "content-disposition": 'attachment; filename="synthetic-update-backup.json"', "access-control-expose-headers": "content-disposition" } });
  });
  await page.route("**/admin/web-updates/start", (route) => {
    expect(route.request().postDataJSON()).toEqual({ requestId: request?.requestId, backupSaved: true }); starts++;
    if (startError) return route.fulfill({ status: 409, json: { code: startError } });
    request = { ...request!, state: "dispatching", stage: "dispatch" }; return route.fulfill({ status: 202, json: result() });
  });
  return { set readiness(value: UpdateSetup | undefined) { readiness = value; }, get request() { return request; }, set request(value) { request = value; }, set installed(value: string) { installed = value; }, set served(value: string) { served = value; }, get starts() { return starts; }, get prepares() { return prepares; }, get backups() { return backups; }, set backupFailure(value: boolean) { backupFailure = value; }, set statusFailure(value: boolean) { statusFailure = value; }, set prepareError(value: string) { prepareError = value; }, set startError(value: string) { startError = value; } };
}
const webStatus = (page: Page) => page.locator(".web-update-status");
const refresh = (page: Page) => page.getByRole("button", { name: "Refresh update status", exact: true });
// Pressing the confirmation is the saved-file confirmation and sends the one start.
const confirmButton = (page: Page) => page.getByRole("button", { name: "I saved the backup: start update", exact: true });
const cancelButton = (page: Page) => page.locator(".web-update-backup").getByRole("button", { name: "Cancel", exact: true });
const downloadAgain = (page: Page) => page.getByRole("button", { name: "Download again", exact: true });
// The update action exists only while a newer release can be installed, and names the version.
const updateLabel = `Update to ${targetTag.slice(1)}`;
const startHint = "Downloads a backup first. Nothing changes until you confirm.";
const pill = (page: Page) => page.locator(".web-update-pill");
const diagnostics = (page: Page) => page.locator(".web-update-diagnostics");
const isOpen = (page: Page) => diagnostics(page).evaluate((element: HTMLDetailsElement) => element.open);
/** Opens Diagnostics and manual recovery unless it already opened by itself. */
async function openDiagnostics(page: Page) { await expect(diagnostics(page)).toBeVisible(); if (!(await isOpen(page))) await diagnostics(page).locator("summary").click(); await expect.poll(() => isOpen(page)).toBe(true); }
async function openDetails(page: Page) { await page.locator(".web-update-details > summary").click(); await expect(page.locator(".web-update-details")).toHaveAttribute("open", ""); }

test("the update's backup downloads in parts and counts as exported only once the download completes", async ({ page }, testInfo) => {
  // The other tests run against an API without backups in parts (the preview API answers 404), which uses one request.
  const state = await setup(page); const session = "7a1f0c7e-4c1b-4d5e-9f3a-2b6c8d0e1f2c"; const calls: string[] = []; let failPart = true;
  let release = () => {}; let held: Promise<void> | undefined;
  await page.route("**/admin/data/backup/sessions", (route) => {
    calls.push("start"); expect(route.request().postDataJSON()).toEqual({ scope: "installation", updateRequestId: state.request?.requestId });
    return route.fulfill({ status: 201, json: { id: session, expiresAt: "2099-01-01T00:00:00.000Z", filename: "synthetic-update-backup.json", document: { product: "LancerLogin", scope: "installation", tables: { installations: [], members: [] } }, columns: { installations: ["id"], members: ["id", "first_name"] }, parts: [{ seq: 0, rows: 1, table: "installations" }, { seq: 1_000_000, rows: 2, table: "members" }] } });
  });
  await page.route(`**/admin/data/backup/sessions/${session}/parts/*`, async (route) => { const seq = Number(route.request().url().split("/").at(-1)); calls.push("part"); if (seq && held) await held; return seq && failPart ? route.fulfill({ status: 404, json: { error: "This backup is no longer being prepared. Download the backup again.", code: "transfer_session_missing" } }) : route.fulfill({ json: seq ? [["test-member-1", "Test Student A"], ["test-member-2", "Test Student B"]] : [["primary"]] }).catch(() => undefined); });
  await page.route(`**/admin/data/backup/sessions/${session}`, (route) => { calls.push(route.request().method()); return route.fulfill({ json: { cancelled: true } }); });
  await page.route(`**/admin/data/backup/sessions/${session}/complete`, (route) => { calls.push("complete"); state.request = { ...state.request!, backupExported: true }; return route.fulfill({ json: { completed: true } }); });
  await page.goto("/settings/updates");
  // One button prepares the update and downloads its backup. A part that fails leaves the update without its backup:
  // nothing was recorded, the download is cancelled and the button resumes the same request.
  await page.getByRole("button", { name: updateLabel }).click();
  await expect(webStatus(page)).toContainText("required pre-update backup could not be created");
  expect(calls).toContain("DELETE"); expect(calls).not.toContain("complete"); expect(state.request?.backupExported).toBeFalsy();
  await expect(confirmButton(page)).toHaveCount(0);
  // While the parts arrive the card shows its progress, and the confirmation stays disabled. Cancel stops the download
  // before it is completed, so the backup is not recorded.
  failPart = false; calls.length = 0; held = new Promise<void>((resolve) => { release = resolve; });
  await page.getByRole("button", { name: updateLabel }).click();
  await expect(pill(page)).toHaveText("Backing up"); await expect(webStatus(page)).toContainText("Backing up. Downloading the entire-installation backup: 50%. Nothing changes until you confirm.");
  await expect(page.locator(".web-update-progress")).toHaveAttribute("value", "1");
  await expect(confirmButton(page)).toBeDisabled(); await expect(webStatus(page)).toBeFocused();
  await page.screenshot({ path: testInfo.outputPath("flow-backing-up.png"), fullPage: true });
  await cancelButton(page).click();
  await expect(page.getByRole("button", { name: updateLabel })).toBeEnabled(); await expect(confirmButton(page)).toHaveCount(0);
  release(); held = undefined;
  await expect.poll(() => calls).toContain("DELETE"); expect(calls).not.toContain("complete"); expect(state.request?.backupExported).toBeFalsy();
  await expect(webStatus(page)).not.toHaveAttribute("data-tone", "error");
  // The next press reuses the prepared request.
  calls.length = 0;
  const saved = page.waitForEvent("download"); await page.getByRole("button", { name: updateLabel }).click();
  const download = await saved; expect(download.suggestedFilename()).toBe("synthetic-update-backup.json");
  const stream = await download.createReadStream(); const chunks: Buffer[] = []; for await (const chunk of stream) chunks.push(chunk as Buffer);
  expect(JSON.parse(Buffer.concat(chunks).toString("utf8"))).toEqual({ product: "LancerLogin", scope: "installation", tables: { installations: [{ id: "primary" }], members: [{ id: "test-member-1", first_name: "Test Student A" }, { id: "test-member-2", first_name: "Test Student B" }] } });
  expect(calls).toEqual(["start", "part", "part", "complete"]); expect(state.backups).toBe(0); expect(state.prepares).toBe(1);
  await expect(webStatus(page)).toBeFocused(); await expect(pill(page)).toHaveText("Ready to update");
  await expect(page.locator("#web-backup-help")).toContainText("The backup was saved as synthetic-update-backup.json. Keep it somewhere safe: an update cannot be rolled back without it. Prepared until");
  expect(state.starts).toBe(0);
});

test("pins release, retries associated backup, confirms only by the start button and tracks verified completion", async ({ page }, testInfo) => {
  const state = await setup(page); await page.goto("/settings/updates");
  const update = page.getByRole("button", { name: updateLabel });
  await expect(update).toHaveAccessibleDescription(startHint); await expect(confirmButton(page)).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("flow-start.png"), fullPage: true });
  state.backupFailure = true; await update.click();
  await expect(webStatus(page)).toContainText("required pre-update backup could not be created");
  await expect(page.getByRole("heading", { name: `Release notes for ${targetTag}` })).toBeVisible();
  await expect(page.locator(".web-update-notes")).toContainText("<img src=x");
  await expect(page.locator(".web-update-notes img")).toHaveCount(0);
  // The start is never offered before the server records the backup export for this request.
  await expect(confirmButton(page)).toHaveCount(0); expect(state.starts).toBe(0);
  state.backupFailure = false;
  const download = page.waitForEvent("download"); await update.click();
  expect((await download).suggestedFilename()).toBe("synthetic-update-backup.json");
  await expect(webStatus(page)).toBeFocused(); await expect(confirmButton(page)).toBeEnabled();
  expect(state.prepares).toBe(1); expect(state.starts).toBe(0);
  await page.screenshot({ path: testInfo.outputPath("flow-ready.png"), fullPage: true });
  // A reload brings back the recorded backup but never confirms it.
  await page.reload(); await expect(pill(page)).toHaveText("Ready to update"); await expect(confirmButton(page)).toBeEnabled();
  await expect(page.locator("#web-backup-help")).toContainText("This update’s backup was downloaded."); expect(state.starts).toBe(0);
  // Pressing it twice sends one start.
  await confirmButton(page).focus(); await page.keyboard.press("Enter"); await page.keyboard.press("Enter");
  await expect(webStatus(page)).toContainText("Dispatch alone does not confirm installation"); expect(state.starts).toBe(1);
  await expect(confirmButton(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Reload updated dashboard" })).toHaveCount(0);
  await page.reload(); await expect(webStatus(page)).toContainText("Submitting"); expect(state.starts).toBe(1); expect(state.prepares).toBe(1);
  for (const item of [{ state: "queued", text: "Update queued" }, { state: "awaiting_approval", text: "Waiting for production approval in GitHub" }, { state: "running", text: "Update running" }, { state: "verifying", text: "Verifying the API" }] as const) {
    state.request = { ...state.request!, state: item.state, stage: "health" }; await refresh(page).click(); await expect(webStatus(page)).toContainText(item.text);
    if (item.state === "awaiting_approval") await expect(page.getByRole("link", { name: "Review approval in GitHub" })).toHaveAttribute("href", workflowUrl);
    await expect(page.getByRole("button", { name: "Reload updated dashboard" })).toHaveCount(0);
  }
  // Verified: the tab reloads by itself once, then keeps the button.
  state.request = { ...state.request!, state: "succeeded", reloadReady: true }; state.installed = targetTag.slice(1); state.served = targetTag.slice(1);
  await page.reload(); const automatic = page.waitForEvent("load"); await expect(webStatus(page)).toHaveText("Update verified. Reloading the dashboard…"); await automatic;
  await expect(webStatus(page)).toContainText("Reload this tab"); await expect(page.getByRole("button", { name: "Reload updated dashboard" })).toBeVisible();
  expect(state.starts).toBe(1); expect(state.backups).toBe(2);
});

test("Cancel returns to the first step without withdrawing the prepared request, and Download again downloads the same backup", async ({ page }) => {
  const state = await setup(page); await page.goto("/settings/updates");
  let release = () => {}; let held: Promise<void> | undefined = new Promise<void>((resolve) => { release = resolve; });
  let reached = 0;
  await page.route("**/admin/data/backup?scope=installation&updateRequestId=*", async (route) => { reached++; if (held) await held; await route.fallback(); });
  await page.getByRole("button", { name: updateLabel }).click();
  await expect(pill(page)).toHaveText("Backing up"); await expect(confirmButton(page)).toBeDisabled(); await expect.poll(() => reached).toBe(1);
  await cancelButton(page).click();
  // Nothing can withdraw the prepared request on the server, so it stays prepared and the button resumes it.
  await expect(pill(page)).toHaveText("Update available"); await expect(confirmButton(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: updateLabel })).toBeVisible();
  // The single-request backup was already sent: it finishes and is saved, but Cancel still holds the card at its first step.
  const late = page.waitForEvent("download"); release(); held = undefined; await late;
  await expect(page.getByRole("button", { name: updateLabel })).toBeEnabled(); await expect(confirmButton(page)).toHaveCount(0);
  expect(state.prepares).toBe(1); expect(state.starts).toBe(0);
  const again = page.waitForEvent("download"); await page.getByRole("button", { name: updateLabel }).click(); await again;
  expect(state.prepares).toBe(1); expect(state.backups).toBe(2);
  await expect(webStatus(page)).toBeFocused();
  const repeat = page.waitForEvent("download"); await downloadAgain(page).click(); await repeat;
  expect(state.backups).toBe(3); expect(state.prepares).toBe(1); await expect(webStatus(page)).toBeFocused();
  // Cancel from Ready to update, then a return visit: the recorded backup comes back, still unconfirmed.
  await page.locator(".web-update-backup").getByRole("button", { name: "Cancel" }).click();
  await expect(confirmButton(page)).toHaveCount(0); await expect(page.getByRole("button", { name: updateLabel })).toBeEnabled();
  await page.reload(); await expect(pill(page)).toHaveText("Ready to update"); await expect(confirmButton(page)).toBeEnabled();
  expect(state.starts).toBe(0); expect(state.prepares).toBe(1);
});

test("keys pressed while the backup downloads never start the update or cancel it", async ({ page }) => {
  const state = await setup(page); await page.goto("/settings/updates");
  let release = () => {}; const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/admin/data/backup?scope=installation&updateRequestId=*", async (route) => { await held; await route.fallback(); });
  await page.getByRole("button", { name: updateLabel }).focus();
  // Enter twice quickly: the first press starts the backup step, and focus moves to the status line, so the second does nothing.
  await page.keyboard.press("Enter"); await page.keyboard.press("Enter");
  await expect(pill(page)).toHaveText("Backing up"); await expect(webStatus(page)).toBeFocused();
  await expect(page.locator(".web-update-backup").getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
  // And once more as the download completes: focus stays on the status line, never on the confirmation.
  const download = page.waitForEvent("download"); release(); await download; await page.keyboard.press("Enter");
  await expect(pill(page)).toHaveText("Ready to update"); await expect(confirmButton(page)).toBeEnabled(); await expect(webStatus(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(pill(page)).toHaveText("Ready to update");
  expect(state.starts).toBe(0); expect(state.prepares).toBe(1); expect(state.backups).toBe(1);
});

test("a verified update does not reload by itself while a field has focus, and keeps the Reload button", async ({ page }) => {
  const state = await setup(page, pinned({ state: "succeeded", stage: "succeeded", reloadReady: true, backupExported: true }));
  state.installed = targetTag.slice(1); state.served = targetTag.slice(1);
  let loads = 0; page.on("load", () => { loads++; });
  // A field outside the card holds the Admin's typing, focused from the start.
  await page.addInitScript(() => document.addEventListener("DOMContentLoaded", () => { const field = document.createElement("input"); field.setAttribute("aria-label", "Synthetic draft"); document.body.append(field); field.focus(); }));
  await page.goto("/settings/updates");
  await page.getByLabel("Synthetic draft").focus();
  const reload = page.getByRole("button", { name: "Reload updated dashboard" });
  await expect(reload).toBeVisible();
  await page.waitForTimeout(2_500); expect(loads).toBe(1); await expect(webStatus(page)).toContainText("Reload this tab");
  // Leaving the field does not bring the automatic reload back: only the button reloads.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur()); await page.waitForTimeout(2_000); expect(loads).toBe(1);
  const manual = page.waitForEvent("load"); await reload.click(); await manual; expect(loads).toBe(2);
});

test("a verified update reloads the dashboard by itself once, never again for the same request and never while hidden", async ({ page }, testInfo) => {
  const state = await setup(page, pinned({ state: "succeeded", stage: "succeeded", reloadReady: true, backupExported: true }));
  state.installed = targetTag.slice(1); state.served = targetTag.slice(1);
  let loads = 0; page.on("load", () => { loads++; });
  // The tab starts hidden until the test shows it.
  await page.addInitScript(() => { if (sessionStorage.getItem("test-tab-shown") !== "1") Object.defineProperty(document, "hidden", { configurable: true, get: () => true }); });
  await page.goto("/settings/updates");
  await expect(page.getByRole("button", { name: "Reload updated dashboard" })).toBeVisible();
  await page.waitForTimeout(2_500); expect(loads).toBe(1); await expect(webStatus(page)).toContainText("Reload this tab");
  const automatic = page.waitForEvent("load");
  await page.evaluate(() => { sessionStorage.setItem("test-tab-shown", "1"); Object.defineProperty(document, "hidden", { configurable: true, get: () => false }); document.dispatchEvent(new Event("visibilitychange")); });
  await expect(webStatus(page)).toHaveText("Update verified. Reloading the dashboard…");
  await expect(page.getByRole("button", { name: "Reload updated dashboard" })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("flow-reloading.png"), fullPage: true });
  await automatic; expect(loads).toBe(2);
  // The same request never reloads the tab again: not after the automatic reload, and not after a manual one.
  await expect(webStatus(page)).toContainText("Reload this tab"); await expect(page.getByRole("button", { name: "Reload updated dashboard" })).toBeVisible();
  await page.waitForTimeout(2_500); expect(loads).toBe(2);
  await page.reload(); await expect(webStatus(page)).toContainText("Reload this tab"); await page.waitForTimeout(2_500); expect(loads).toBe(3);
  expect(state.starts).toBe(0);
});

for (const item of [
  { state: "dispatching", errorCode: "dispatch_ambiguous", text: "response was uncertain" },
  { state: "recovery_required", errorCode: "dispatch_unresolved", text: "No unique workflow run could be matched to this request" },
  { state: "recovery_required", errorCode: null, text: "Recovery required" },
] as const) test(`resumes ${item.state}/${item.errorCode} accurately across reload and tab`, async ({ page, context }) => {
  const state = await setup(page, pinned({ ...item, maintenance: item.state === "recovery_required", stage: "pages_deployment", runUrl: "https://github.example.test/private/actions/runs/1" }));
  await page.goto("/settings/updates"); await expect(webStatus(page)).toContainText(item.text);
  // Recovery is never hidden: the pill says so and Diagnostics opens by itself.
  await expect(pill(page)).toHaveText(item.state === "recovery_required" ? "Needs attention" : "Updating");
  if (item.state === "recovery_required") await expect(diagnostics(page)).toHaveAttribute("open", "");
  await openDiagnostics(page);
  await expect(page.getByRole("link", { name: "Open diagnostic workflow / manual recovery" })).toHaveAttribute("href", "https://github.example.test/private/actions/runs/1");
  if (item.state === "recovery_required") { await expect(webStatus(page)).toContainText("writes are paused"); await expect(page.getByRole("button", { name: /^Update to / })).toHaveCount(0); await expect(confirmButton(page)).toHaveCount(0); }
  await page.reload(); await expect(webStatus(page)).toContainText(item.text); expect(state.starts).toBe(0); expect(state.prepares).toBe(0);
  const second = await context.newPage(); await setup(second, state.request); await second.goto("/settings/updates"); await expect(webStatus(second)).toContainText(item.text); await second.close();
});

for (const code of ["not_configured", "credential_required", "credential_expired", "workflow_required", "not_private", "cooldown"]) test(`prepare safely reports ${code} and can retry after status confirmation`, async ({ page }) => {
  const state = await setup(page); state.prepareError = code; await page.goto("/settings/updates");
  await page.getByRole("button", { name: updateLabel }).click(); await expect(webStatus(page)).toHaveAttribute("data-tone", "error");
  expect(state.starts).toBe(0); expect(state.backups).toBe(0);
  state.prepareError = ""; await refresh(page).click(); await page.getByRole("button", { name: updateLabel }).click();
  await expect(webStatus(page)).toContainText("Update prepared");
});

test("unconfirmed status and a start error cannot unlock blind dispatch", async ({ page }) => {
  const state = await setup(page, pinned({ backupExported: true })); await page.goto("/settings/updates");
  // A return visit with the backup recorded is ready to start, but only the Admin's press confirms it.
  await expect(confirmButton(page)).toBeEnabled(); expect(state.starts).toBe(0);
  state.statusFailure = true; await refresh(page).click(); await expect(webStatus(page)).toContainText("Progress is unconfirmed");
  await expect(confirmButton(page)).toBeDisabled();
  state.statusFailure = false; await refresh(page).click(); state.startError = "provider_unavailable";
  await confirmButton(page).click(); await expect(webStatus(page)).toContainText("never be blindly redispatched");
  await expect(confirmButton(page)).toBeDisabled(); expect(state.starts).toBe(1);
  // The update may be running: Download again cannot clear the error until a status read answers.
  await expect(downloadAgain(page)).toBeDisabled();
  state.statusFailure = true; await refresh(page).click(); await expect(webStatus(page)).toContainText("Progress is unconfirmed"); await expect(downloadAgain(page)).toBeDisabled();
  state.statusFailure = false; await refresh(page).click(); await expect(webStatus(page)).not.toHaveAttribute("data-tone", "error"); await expect(downloadAgain(page)).toBeEnabled();
  expect(state.starts).toBe(1); expect(state.backups).toBe(0);
});

test("terminal success for the bundled version does not offer reload or reload on mount", async ({ page }) => {
  await setup(page, pinned({ state: "succeeded", targetTag: `v${bundledVersion}`, releaseUrl: `https://github.com/isriah/LancerLogin/releases/tag/v${bundledVersion}`, reloadReady: true }));
  await page.goto("/settings/updates"); await expect(pill(page)).toHaveText("Update available");
  await expect(webStatus(page)).toHaveText(""); await expect(webStatus(page)).toBeHidden();
  await expect(page.getByText(`Dashboard ${bundledVersion} is installed.`)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Reload updated dashboard" })).toHaveCount(0);
  // With nothing to follow, Refresh update status sits under Details.
  await expect(refresh(page)).toBeHidden(); await openDetails(page);
  await refresh(page).click(); await expect(webStatus(page)).toHaveText(""); await expect(page.getByRole("button", { name: "Reload updated dashboard" })).toHaveCount(0);
});

test("completed failures stay in history instead of overriding healthy installation status", async ({ page }) => {
  await setup(page, pinned({ state: "failed", targetTag: "v0.0.0", releaseNotes: "Old failed request notes", errorCode: "preflight_failed" }));
  await page.goto("/settings/updates");
  await expect(pill(page)).toHaveText("Update available"); await expect(webStatus(page)).toHaveText("");
  await expect(page.locator(".web-update-notes")).not.toContainText("Old failed request notes");
  await expect(diagnostics(page)).not.toHaveAttribute("open", "");
  await openDiagnostics(page);
  await expect(page.getByRole("heading", { name: "Previous update to v0.0.0", exact: true })).toBeVisible();
  await expect(page.getByText("Old failed request notes", { exact: true })).toBeVisible();
});

test("manual deployment offers reload from served and running versions even when durable history targets an older release", async ({ page }) => {
  await setup(page, pinned({ state: "succeeded", targetTag: "v0.0.0", releaseNotes: "Old completed request notes", reloadReady: true }));
  const installed = targetTag.slice(1);
  await page.route("**/admin/update-info", (route) => route.fulfill({ json: { releaseVersion: installed, workflowUrl } }));
  await page.route("**/__lancerlogin-release", (route) => route.fulfill({ json: { releaseVersion: installed } }));
  await page.goto("/settings/updates");
  await expect(webStatus(page)).toContainText(`Dashboard ${installed} is installed. Reload this tab`);
  await expect(page.getByRole("button", { name: "Reload updated dashboard", exact: true })).toBeVisible();
  await expect(pill(page)).toHaveText("Up to date");
  await openDiagnostics(page);
  await expect(page.getByRole("heading", { name: "Previous update to v0.0.0", exact: true })).toBeVisible();
});

test("missing workflow and stalled backup cannot duplicate or start an update", async ({ page }) => {
  const state = await setup(page);
  await page.route("**/admin/update-info", (route) => route.fulfill({ json: { releaseVersion: bundledVersion, workflowUrl: "" } }));
  await page.goto("/settings/updates");
  await expect(page.locator("#release-check-status")).toContainText("Last successful check");
  await expect(page.getByRole("button", { name: "Check for updates", exact: true })).toBeEnabled();
  await expect(page.getByRole("button", { name: updateLabel })).toBeDisabled();
  expect(state.prepares).toBe(0);
  await page.route("**/admin/update-info", (route) => route.fulfill({ json: { releaseVersion: bundledVersion, workflowUrl } }));
  let finish!: () => void; const held = new Promise<void>((resolve) => { finish = resolve; }); let backups = 0;
  await page.route("**/admin/data/backup?scope=installation&updateRequestId=*", async (route) => { backups++; await held; await route.fulfill({ status: 503, body: "{}" }); });
  await page.reload(); const update = page.getByRole("button", { name: updateLabel }); await update.focus(); await page.keyboard.press("Enter");
  // The dashboard asks for a backup in parts first, and makes the single request only once the API has answered that it has none.
  await expect.poll(() => backups).toBe(1);
  await expect(pill(page)).toHaveText("Backing up"); await expect(confirmButton(page)).toBeDisabled(); await expect(update).toHaveCount(0);
  await confirmButton(page).dispatchEvent("click"); expect(state.starts).toBe(0); expect(state.prepares).toBe(1);
  finish(); await expect(webStatus(page)).toContainText("backup could not be created"); await expect(update).toBeEnabled(); expect(backups).toBe(1);
  await expect(confirmButton(page)).toHaveCount(0); expect(state.starts).toBe(0);
});

test("the ready-to-update step follows native keyboard, branded theme and responsive UI standards", async ({ page }, testInfo) => {
  await setup(page, pinned({ backupExported: true, releaseNotes: "Long pinned release notes.\n".repeat(100) }));
  await mockSetupStatus(page, { settings: { organizationName: "Reference Arts Collective", primaryColor: dashboardConformanceReferences.brand.primary, secondaryColor: dashboardConformanceReferences.brand.secondary, appearance: "dark" } });
  for (const width of [1280, 390]) for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width, height: width === 1280 ? 900 : 844 }); await page.addInitScript((theme) => localStorage.setItem("lancerlogin-theme", theme), theme);
    await page.goto("/settings/updates"); await expect(page.locator(".app")).toHaveAttribute("data-theme", theme);
    await expect(pill(page)).toHaveText("Ready to update");
    const dismiss = page.getByRole("button", { name: "Dismiss update notice" }); if (await dismiss.isVisible()) await dismiss.click();
    await expect(page.locator(".app")).toHaveCSS("--primary", dashboardConformanceReferences.brand.primary); await expect(page.locator(".app")).toHaveCSS("--secondary", dashboardConformanceReferences.brand.secondary);
    // Keyboard order: the confirmation, then Download again, then Cancel.
    const confirm = confirmButton(page); await expect(confirm).toBeEnabled(); await confirm.focus();
    await page.keyboard.press("Tab"); await expect(downloadAgain(page)).toBeFocused();
    await page.keyboard.press("Tab"); await expect(cancelButton(page)).toBeFocused();
    await page.keyboard.press("Shift+Tab"); await page.keyboard.press("Shift+Tab"); await expect(confirm).toBeFocused();
    expect(await confirm.evaluate((element) => getComputedStyle(element).outlineStyle)).not.toBe("none");
    const notesTop = await page.locator(".web-update-notes").evaluate((element) => element.getBoundingClientRect().top);
    for (const control of await page.locator(".web-update-backup, .web-update-card > button").all()) {
      expect(await control.evaluate((element) => element.getBoundingClientRect().bottom)).toBeLessThanOrEqual(notesTop);
      expect(await control.evaluate((element) => Boolean(element.compareDocumentPosition(document.querySelector(".web-update-notes")!) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
    }
    await openDiagnostics(page);
    for (const target of await page.locator(".web-update-card button,.web-update-card a,.web-update-diagnostics summary").all()) expect(await target.evaluate((element) => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    await expect(page.locator("main h1")).toHaveCount(1); expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: testInfo.outputPath(`prepared-${width}-${theme}.png`), fullPage: true });
  }
});

for (const updateState of ["prepared", "expired", "succeeded"] as const) test(`current and available stay independent of a ${updateState} update target`, async ({ page }) => {
  await setup(page, pinned({ state: updateState, reloadReady: updateState === "succeeded" }));
  const newerTag = `v${Number(targetTag.slice(1).split(".")[0]) + 1}.0.0`;
  const newerUrl = `https://github.com/isriah/LancerLogin/releases/tag/${newerTag}`;
  await page.route("**/admin/releases/latest", route => route.fulfill({ json: discovered({ tag_name: newerTag, html_url: newerUrl }) }));
  await page.goto("/settings/updates");
  const card = page.locator(".web-update-card");
  await expect(card.locator(".version-grid")).toContainText("Installed");
  await expect(card.locator(".version-grid")).toContainText("Available");
  await expect(card.locator(".version-grid strong").first()).toHaveText(bundledVersion);
  await expect(card.locator(".version-grid strong").last()).toHaveText(newerTag.slice(1));
  await expect(card.getByRole("link", { name: "Read release notes" })).toHaveAttribute("href", newerUrl);
  if (updateState === "prepared") {
    await expect(webStatus(page)).toContainText(`Update to ${targetTag}.`);
    // A prepared request without its backup resumes from the first button, named after the prepared target.
    await expect(page.getByRole("button", { name: `Update to ${targetTag.slice(1)}`, exact: true })).toBeVisible();
    await expect(card.getByRole("heading", { name: `Release notes for ${targetTag}` })).toBeVisible();
  } else {
    await expect(webStatus(page)).toHaveText("");
    await expect(page.getByRole("button", { name: `Update to ${newerTag.slice(1)}` })).toBeVisible();
    await expect(card.getByRole("heading", { name: `Release notes for ${newerTag}` })).toBeVisible();
  }
  await expect(card.getByText("Pinned release", { exact: true })).toHaveCount(0);
});


test("an older completed update stays in history while current release notes and status survive reload", async ({ page }, testInfo) => {
  await setup(page, pinned({ state: "succeeded", targetTag: "v0.0.0", releaseNotes: "Old completed request notes", reloadReady: true }));
  const channel = bundledVersion.includes("-beta.") ? "beta" : "stable";
  await page.route("**/admin/update-channel", route => route.fulfill({ json: { channel, revision: 1 } }));
  await page.route("**/admin/releases/latest", route => route.fulfill({ json: discovered({ tag_name: `v${bundledVersion}`, prerelease: channel === "beta", html_url: `https://github.com/isriah/LancerLogin/releases/tag/v${bundledVersion}`, body: "Current release notes. <img src=x onerror=alert('unsafe')>" }, Date.now(), channel) }));
  for (const width of [1280, 390]) for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width, height: width === 1280 ? 900 : 844 });
    await page.addInitScript(theme => localStorage.setItem("lancerlogin-theme", theme), theme);
    await page.goto("/settings/updates");
    const card = page.locator(".web-update-card");
    await expect(pill(page)).toHaveText("Up to date"); await expect(webStatus(page)).toHaveText("");
    await expect(page.getByRole("button", { name: "Reload updated dashboard" })).toHaveCount(0);
    // Nothing newer: no Available box and no update action; the installed release's notes sit under Details.
    await expect(card.locator(".version-grid")).not.toContainText("Available");
    await expect(page.getByRole("button", { name: /^Update to / })).toHaveCount(0);
    await expect(card.getByRole("heading", { name: `Release notes for v${bundledVersion}` })).toBeHidden();
    await openDetails(page);
    await expect(card.getByRole("heading", { name: `Release notes for v${bundledVersion}` })).toBeVisible();
    await expect(card.locator(".web-update-notes")).toContainText("Current release notes.");
    await expect(card.locator(".web-update-notes img")).toHaveCount(0);
    await expect(card.getByText("Old completed request notes", { exact: true })).toBeHidden();
    const details = card.locator(".web-update-diagnostics summary");
    await details.focus(); await page.keyboard.press("Enter");
    await expect(card.getByText("Previous update to v0.0.0", { exact: true })).toBeVisible();
    await expect(card.getByText("Old completed request notes", { exact: true })).toBeVisible();
    await page.keyboard.press("Enter");
    await refresh(page).click(); await page.reload();
    await expect(pill(page)).toHaveText("Up to date");
    await expect(page.getByRole("status", { name: "Update available", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Reload updated dashboard" })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`completed-${width}-${theme}.png`), fullPage: true });
  }
});

const repository = "example/private-install";
const readiness = (overrides: Partial<UpdateSetup> = {}): UpdateSetup => ({ repository, dispatchCredential: { state: "ready", expiresAt: null }, selectionCredential: { state: "ready", expiresAt: null }, controller: "current", ...overrides });
const setupPanel = (page: Page) => page.getByRole("region", { name: "Setup", exact: true });
const setupRow = (page: Page, name: string) => setupPanel(page).locator(".update-token-row").filter({ has: page.getByText(name, { exact: true }) });
const updatesRow = "Updates from this page"; const modulesRow = "Module changes from Settings › Modules";
const guide = (page: Page) => setupPanel(page).getByRole("group", { name: "Set up GitHub tokens" });
/** Workflow checks sit under Diagnostics and manual recovery. */
const checksRow = (page: Page, name: string) => page.locator(".update-workflow-checks .update-setup-row").filter({ has: page.getByText(name, { exact: true }) });

test("without the optional dashboard update credential, Updates points to Setup and the workflow instead of an error", async ({ page }) => {
  const state = await setup(page); state.readiness = readiness({ dispatchCredential: { state: "missing", expiresAt: null }, selectionCredential: { state: "missing", expiresAt: null }, controller: "unknown" });
  await page.goto("/settings/updates");
  const card = page.locator(".web-update-card");
  await expect(pill(page)).toHaveText("Update available");
  const pointer = card.locator(".update-not-set-up-pointer");
  await expect(pointer).toHaveText(/To install it from this page, set up the dashboard update token under Setup, or run the "Install or upgrade LancerLogin" workflow with operation "upgrade" in the deployment repository\./);
  await expect(pointer.getByRole("link", { name: "Run Install or upgrade LancerLogin" })).toHaveAttribute("href", `https://github.com/${repository}/actions/workflows/provision-template.yml`);
  // No update action until the credential is set up; nothing is an error.
  await expect(page.getByRole("button", { name: /^Update to / })).toHaveCount(0);
  await expect(webStatus(page)).not.toHaveAttribute("data-tone", "error");
  await expect(page.locator(".settings-notice")).toHaveCount(0);
  await pointer.getByRole("link", { name: "Setup", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Setup", exact: true })).toBeFocused();
  // Setup: one row per token, each with its pill and Set up.
  await expect(setupPanel(page).locator(".update-setup-count")).toHaveText("0 of 2 set up");
  await expect(setupPanel(page)).toContainText('Both are optional. Without them, run the "Install or upgrade LancerLogin" workflow for updates and edit lancerlogin.modules.json for modules.');
  for (const name of [updatesRow, modulesRow]) { await expect(setupRow(page, name).locator(".update-setup-badge")).toHaveText("Not set up"); await expect(setupRow(page, name).getByRole("button", { name: "Set up" })).toBeVisible(); }
  await expect(setupRow(page, updatesRow)).toContainText("Dashboard update token");
  await expect(setupRow(page, modulesRow)).toContainText("Module management token");
  // Set up opens one shared guide: six steps once, and a table of what differs.
  const opener = setupRow(page, updatesRow).getByRole("button", { name: "Set up" });
  await opener.click();
  await expect(guide(page)).toHaveCount(1); await expect(guide(page).getByRole("heading", { name: "Set up GitHub tokens" })).toBeFocused();
  await expect(opener).toHaveAttribute("aria-expanded", "true");
  const steps = guide(page).getByRole("list", { name: "Steps to set up a GitHub token" }).getByRole("listitem");
  await expect(steps).toHaveCount(6);
  await expect(steps.nth(2)).toHaveText("Under Repository permissions, set the permission in the table to Read and write.");
  await expect(steps.nth(4)).toContainText("In the deployment repository's production environment, add it as an environment secret with the name in the table.");
  await expect(steps.nth(5)).toContainText("Run the \"Refresh web update credential\" workflow, then choose Check again here.");
  await expect(guide(page).getByRole("link", { name: "Create a GitHub fine-grained token" })).toHaveAttribute("href", "https://github.com/settings/personal-access-tokens/new");
  await expect(guide(page).getByRole("link", { name: "Open the deployment repository's environments" })).toHaveAttribute("href", `https://github.com/${repository}/settings/environments`);
  await expect(guide(page).getByRole("link", { name: "Run Refresh web update credential" })).toHaveAttribute("href", `https://github.com/${repository}/actions/workflows/refresh-web-update-credential.yml`);
  const table = guide(page).getByRole("table", { name: "How the two tokens differ" });
  await expect(table.getByRole("row", { name: /Updates/ })).toContainText("Actions: Read and write");
  await expect(table.getByRole("row", { name: /Updates/ })).toContainText("LANCERLOGIN_WEB_UPDATE_TOKEN");
  await expect(table.getByRole("row", { name: /Modules/ })).toContainText("Contents: Read and write");
  await expect(table.getByRole("row", { name: /Modules/ })).toContainText("LANCERLOGIN_MODULE_SELECTION_TOKEN");
  await expect(guide(page)).toContainText("Use two separate tokens.");
  // The other row's Set up shows the same guide, not a second one.
  await setupRow(page, modulesRow).getByRole("button", { name: "Set up" }).click(); await expect(guide(page)).toHaveCount(1);
  await setupRow(page, updatesRow).getByRole("button", { name: "Set up" }).click();
  await guide(page).getByRole("button", { name: "Close" }).click();
  await expect(guide(page)).toHaveCount(0); await expect(opener).toBeFocused();
  // Workflow checks moved under Diagnostics, which stays closed while nothing fails.
  await expect(diagnostics(page)).not.toHaveAttribute("open", "");
  await openDiagnostics(page);
  await expect(checksRow(page, "Update controller workflow")).toContainText("Not checked");
  await expect(page.locator(".update-credential-banner")).toHaveCount(0);
  expect(state.prepares).toBe(0);
});

test("Check again in the token guide rereads setup, and a failure is shown in the guide", async ({ page }) => {
  const state = await setup(page); state.readiness = readiness({ dispatchCredential: { state: "missing", expiresAt: null }, selectionCredential: { state: "missing", expiresAt: null } });
  let reply: { status: number; json: object } = { status: 503, json: { code: "provider_unavailable" } }; let posts = 0;
  await page.route("**/admin/web-updates/setup/recheck", (route) => { posts++; if (reply.status === 200) state.readiness = (reply.json as { setup: UpdateSetup }).setup; return route.fulfill(reply); });
  await page.goto("/settings/updates");
  await setupRow(page, updatesRow).getByRole("button", { name: "Set up" }).click();
  await guide(page).getByRole("button", { name: "Check again" }).click();
  await expect(guide(page).getByRole("alert")).toBeVisible(); expect(posts).toBe(1);
  reply = { status: 200, json: { setup: readiness({ selectionCredential: { state: "missing", expiresAt: null } }) } };
  await guide(page).getByRole("button", { name: "Check again" }).click();
  await expect(setupRow(page, updatesRow).locator(".update-setup-badge")).toHaveText("Ready");
  await expect(setupRow(page, updatesRow).getByRole("button", { name: "Set up" })).toHaveCount(0);
  await expect(setupPanel(page).locator(".update-setup-count")).toHaveText("1 of 2 set up");
  await expect(guide(page).getByRole("alert")).toHaveCount(0);
  // Once the updates token is ready, the Dashboard card offers the update instead of pointing to Setup.
  await expect(page.locator(".update-not-set-up-pointer")).toHaveCount(0);
  await expect(page.getByRole("button", { name: updateLabel })).toBeEnabled();
});

test("an expiring credential shows a dismissible warning, a card notice and readiness rows in both themes and widths", async ({ page }, testInfo) => {
  const state = await setup(page);
  const expiresAt = new Date(Date.now() + 5 * 86_400_000).toISOString();
  state.readiness = readiness({ dispatchCredential: { state: "expiring", expiresAt }, selectionCredential: { state: "rejected", expiresAt: null }, controller: "upgrade_required" });
  for (const width of [1280, 390]) for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width, height: width === 1280 ? 900 : 844 }); await page.addInitScript((theme) => localStorage.setItem("lancerlogin-theme", theme), theme);
    await page.goto("/settings/updates"); await expect(page.locator(".app")).toHaveAttribute("data-theme", theme);
    const banner = page.locator(".update-credential-banner");
    await expect(banner).toContainText("replace the production environment secret LANCERLOGIN_WEB_UPDATE_TOKEN");
    await expect(banner).toHaveAttribute("data-tone", "warning");
    await expect(page.locator(".web-update-credential-notice")).toContainText("The dashboard update credential expires");
    await expect(page.getByRole("button", { name: updateLabel })).toBeEnabled();
    await expect(setupRow(page, updatesRow).locator(".update-setup-badge")).toHaveText("Expiring soon");
    await expect(setupRow(page, updatesRow).locator(".update-setup-badge")).toHaveAttribute("data-tone", "warning");
    await expect(setupRow(page, updatesRow).getByRole("button", { name: "Set up" })).toHaveCount(0);
    // A failing workflow check opens Diagnostics by itself.
    await expect(diagnostics(page)).toHaveAttribute("open", "");
    await expect(checksRow(page, "Update controller workflow")).toContainText("Beta updates need the current controller");
    await expect(checksRow(page, "Update controller workflow").getByRole("link", { name: "Open the update controller workflow" })).toHaveAttribute("href", `https://github.com/${repository}/actions/workflows/upgrade-web.yml`);
    await expect(setupRow(page, modulesRow).locator(".update-setup-badge")).toHaveAttribute("data-tone", "error");
    await expect(setupRow(page, modulesRow)).toContainText("GitHub rejected LANCERLOGIN_MODULE_SELECTION_TOKEN");
    await expect(setupRow(page, modulesRow).getByRole("button", { name: "Set up" })).toBeVisible();
    await expect(setupPanel(page).locator(".update-setup-count")).toHaveText("1 of 2 set up");
    await expect(setupPanel(page).locator(".update-setup-count")).toHaveAttribute("data-tone", "error");
    const dismiss = banner.getByRole("button", { name: "Dismiss credential expiry warning" });
    const styles = await dismiss.evaluate((element) => { const style = getComputedStyle(element); const probe = document.createElement("span"); probe.style.borderRadius = "var(--radius-control)"; element.closest(".app")!.append(probe); const expectedRadius = getComputedStyle(probe).borderTopLeftRadius; probe.remove(); return { height: element.getBoundingClientRect().height, radius: style.borderTopLeftRadius, expectedRadius, background: style.backgroundColor }; });
    expect(styles.height).toBeGreaterThanOrEqual(44); expect(styles.radius).toBe(styles.expectedRadius); expect(styles.background).not.toBe("rgba(0, 0, 0, 0)");
    for (const link of await page.locator(".update-fix-links a").all()) expect(await link.evaluate((element) => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    await dismiss.focus(); expect(await dismiss.evaluate((element) => getComputedStyle(element).outlineStyle)).not.toBe("none");
    await expect(page.locator("main h1")).toHaveCount(1); expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`setup-${width}-${theme}.png`), fullPage: true });
  }
  const banner = page.locator(".update-credential-banner");
  await banner.getByRole("button", { name: "Dismiss credential expiry warning" }).focus(); await page.keyboard.press("Enter");
  await expect(banner).toHaveCount(0);
  await page.reload(); await expect(page.locator(".web-update-credential-notice")).toBeVisible(); await expect(banner).toHaveCount(0);
  // A renewed credential with a new expiry warns again.
  state.readiness = readiness({ dispatchCredential: { state: "expiring", expiresAt: new Date(Date.now() + 9 * 86_400_000).toISOString() } });
  await page.reload(); await expect(banner).toBeVisible();
});

test("a rejected credential names the secret and workflow to fix, with links", async ({ page }) => {
  const state = await setup(page); state.readiness = readiness(); state.prepareError = "dispatch_credential_rejected";
  await page.goto("/settings/updates");
  // Both tokens ready: Setup collapses to one line; Manage shows the rows again.
  await expect(setupPanel(page)).toContainText("Updates and module changes from the dashboard are set up.");
  await expect(setupPanel(page).locator(".update-setup-count")).toHaveText("Set up");
  await expect(setupPanel(page).locator(".update-token-row")).toHaveCount(0);
  await setupPanel(page).getByRole("button", { name: "Manage" }).click();
  await expect(setupRow(page, updatesRow)).toContainText("No expiry.");
  await expect(setupPanel(page).getByRole("button", { name: "Set up" })).toHaveCount(0);
  await page.getByRole("button", { name: updateLabel }).click();
  await expect(webStatus(page)).toContainText("GitHub rejected the dashboard update credential (LANCERLOGIN_WEB_UPDATE_TOKEN)");
  await expect(pill(page)).toHaveText("Needs attention");
  const fixes = page.locator(".web-update-card").getByRole("list", { name: "Fix this update problem" });
  await expect(fixes.getByRole("link", { name: "Run Refresh web update credential" })).toHaveAttribute("href", `https://github.com/${repository}/actions/workflows/refresh-web-update-credential.yml`);
  await page.getByRole("button", { name: "Refresh update status", exact: true }).click();
  await expect(fixes).toHaveCount(0);
});

const filesFixture = (overrides: Partial<NonNullable<UpdateSetup["repositoryFiles"]>> = {}): NonNullable<UpdateSetup["repositoryFiles"]> => ({ state: "outdated", release: `v${bundledVersion}`, outdated: [".github/workflows/refresh-web-update-credential.yml", "scripts/refresh-web-update-credential.mjs"], pullRequest: null, ...overrides });
const runFixture = (overrides: Partial<NonNullable<UpdateSetup["refreshRun"]>> = {}): NonNullable<UpdateSetup["refreshRun"]> => ({ state: "succeeded", runUrl: `https://github.com/${repository}/actions/runs/41`, finishedAt: "2026-10-28T10:00:00.000Z", code: null, reason: null, failedStep: null, ...overrides });
const pullRequest = { number: 12, url: `https://github.com/${repository}/pull/12` };

test("the update track sits in the page header and the page is the Dashboard card, then Setup", async ({ page }) => {
  const state = await setup(page); state.readiness = readiness();
  await page.route("**/admin/update-channel", (route) => route.fulfill({ json: { channel: "stable", revision: 1 } }));
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 }); await page.goto("/settings/updates");
    const header = page.locator(".updates-header");
    await expect(header.getByLabel("Track", { exact: true })).toHaveValue("stable");
    await expect(header.getByRole("button", { name: "Check for updates", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Update track", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Save update track" })).toHaveCount(0);
    const order = await page.evaluate(() => [...document.querySelector(".settings-updates")!.children].map((element) => element.matches(".release-comparisons") ? "dashboard" : element.matches(".update-setup-card") ? "setup" : "").filter(Boolean));
    expect(order).toEqual(["dashboard", "setup"]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  }
});

test("the module management credential is set up from the shared guide, with each step linking its page", async ({ page }) => {
  const state = await setup(page); state.readiness = readiness({ selectionCredential: { state: "missing", expiresAt: null } });
  await page.goto("/settings/updates");
  await expect(setupPanel(page).locator(".update-setup-count")).toHaveText("1 of 2 set up");
  await expect(setupRow(page, updatesRow).getByRole("button", { name: "Set up" })).toHaveCount(0);
  await setupRow(page, modulesRow).getByRole("button", { name: "Set up" }).click();
  const steps = guide(page).getByRole("list", { name: "Steps to set up a GitHub token" }).getByRole("listitem");
  await expect(steps).toHaveCount(6);
  await expect(steps.nth(0).getByRole("link", { name: "Create a GitHub fine-grained token" })).toHaveAttribute("href", "https://github.com/settings/personal-access-tokens/new");
  await expect(steps.nth(1)).toHaveText("Set Resource owner to example. Under Repository access, choose Only select repositories and pick private-install.");
  await expect(steps.nth(3)).toHaveText("Generate the token and copy it.");
  await expect(steps.nth(4).getByRole("link", { name: "Open the deployment repository's environments" })).toHaveAttribute("href", `https://github.com/${repository}/settings/environments`);
  await expect(steps.nth(5).getByRole("link", { name: "Run Refresh web update credential" })).toHaveAttribute("href", `https://github.com/${repository}/actions/workflows/refresh-web-update-credential.yml`);
  await expect(guide(page)).toContainText("The module management token must be a different token from the dashboard update token (LANCERLOGIN_WEB_UPDATE_TOKEN).");
  for (const link of await guide(page).locator(".update-setup-steps a").all()) expect(await link.evaluate((element) => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  // Both ready: no guide and no Set up, even after Manage.
  state.readiness = readiness(); await page.reload();
  await expect(guide(page)).toHaveCount(0);
  await setupPanel(page).getByRole("button", { name: "Manage" }).click();
  await expect(setupPanel(page).getByRole("button", { name: "Set up" })).toHaveCount(0);
  await expect(setupRow(page, modulesRow).locator(".update-setup-badge")).toHaveText("Ready");
});

test("outdated repository workflow files open a pull request to review and merge on GitHub", async ({ page }) => {
  const state = await setup(page); state.readiness = readiness({ repositoryFiles: filesFixture() });
  const created = { status: 201, json: { pullRequest, created: true, release: `v${bundledVersion}`, files: filesFixture().outdated } };
  const posts: unknown[] = []; let reply: { status: number; json: object } = created;
  await page.route("**/admin/web-updates/repository-files", (route) => { posts.push({ method: route.request().method(), body: route.request().postDataJSON() }); return route.fulfill(reply); });
  await page.goto("/settings/updates");
  const row = checksRow(page, "Repository workflow files");
  // Outdated files open Diagnostics by itself.
  await expect(diagnostics(page)).toHaveAttribute("open", "");
  await expect(row.locator(".update-setup-badge")).toHaveText("Update available");
  await expect(row).toContainText(`Your repository's workflow files are older than v${bundledVersion}.`);
  await row.getByText("Files to update").click();
  await expect(row.getByRole("listitem").filter({ hasText: "scripts/refresh-web-update-credential.mjs" })).toBeVisible();
  // Missing permission: the refusal names it and lists the steps to add it.
  reply = { status: 403, json: { code: "repository_files_workflows_permission", error: "The dashboard update credential needs Workflows: Read and write." } };
  await row.getByRole("button", { name: "Update repository files" }).click();
  await expect(row.getByRole("alert")).toHaveText("The dashboard update credential needs Workflows: Read and write, because the updated files include workflows.");
  const steps = row.getByRole("list", { name: "Add the missing permission" }).getByRole("listitem");
  await expect(steps.nth(0).getByRole("link", { name: "Open your fine-grained tokens" })).toHaveAttribute("href", "https://github.com/settings/personal-access-tokens");
  await expect(steps.nth(1)).toContainText("set Workflows to Read and write, then save. The token itself does not change");
  reply = created;
  await row.getByRole("button", { name: "Update repository files" }).focus(); await page.keyboard.press("Enter");
  await expect(row.getByRole("link", { name: "Review and merge it on GitHub" })).toHaveAttribute("href", pullRequest.url);
  await expect(row.getByRole("button", { name: "Update repository files" })).toHaveCount(0);
  expect(posts).toEqual([{ method: "POST", body: {} }, { method: "POST", body: {} }]);
  // An open pull request reported by status is linked directly, after a reload too.
  state.readiness = readiness({ repositoryFiles: filesFixture({ pullRequest }) }); await page.reload();
  await expect(checksRow(page, "Repository workflow files").getByRole("link", { name: "Review and merge it on GitHub" })).toBeVisible();
  // Without permission to read the files, the row lists every permission to add.
  state.readiness = readiness({ repositoryFiles: filesFixture({ state: "permission_required", outdated: [] }) }); await page.reload();
  await expect(checksRow(page, "Repository workflow files").locator(".update-setup-badge")).toHaveText("Needs permission"); await openDiagnostics(page);
  await expect(checksRow(page, "Repository workflow files").locator(".update-setup-badge")).toHaveText("Needs permission");
  await expect(checksRow(page, "Repository workflow files")).toContainText("set Contents, Pull requests and Workflows to Read and write");
  state.readiness = readiness({ repositoryFiles: filesFixture({ state: "current", outdated: [] }) }); await page.reload();
  await expect(checksRow(page, "Repository workflow files").locator(".update-setup-badge")).toHaveText("Up to date");
  // Nothing fails: Diagnostics stays folded until opened.
  await expect(diagnostics(page)).not.toHaveAttribute("open", ""); await openDiagnostics(page);
  await expect(checksRow(page, "Repository workflow files").getByRole("button", { name: "Update repository files" })).toHaveCount(0);
  await expect(checksRow(page, "Repository workflow files").getByRole("button")).toHaveText(["Check again"]);
});

test("Check again rereads the repository files and refresh run rows, and returning to the tab checks unsettled rows again", async ({ page }) => {
  const state = await setup(page);
  const unsettled = readiness({ refreshRun: runFixture({ state: "running", finishedAt: null }), repositoryFiles: filesFixture() });
  const settled = readiness({ refreshRun: runFixture(), repositoryFiles: filesFixture({ state: "current", outdated: [] }) });
  state.readiness = unsettled;
  const posts: unknown[] = []; let reply: { status: number; json: object } = { status: 200, json: { setup: settled } };
  // Like the API, a successful recheck refreshes what later status reads report.
  await page.route("**/admin/web-updates/setup/recheck", (route) => { posts.push({ method: route.request().method(), body: route.request().postDataJSON() }); if (reply.status === 200) state.readiness = (reply.json as { setup: UpdateSetup }).setup; return route.fulfill(reply); });
  const tabVisibility = (hidden: boolean) => page.evaluate((value) => { Object.defineProperty(document, "hidden", { configurable: true, get: () => value }); document.dispatchEvent(new Event("visibilitychange")); }, hidden);
  await page.goto("/settings/updates");
  const run = checksRow(page, "Latest credential refresh"); const files = checksRow(page, "Repository workflow files");
  await expect(run.locator(".update-setup-badge")).toHaveText("Running");
  expect(posts).toEqual([]);
  const check = run.getByRole("button", { name: "Check again" });
  await expect(check).toHaveAttribute("aria-describedby", "update-setup-refresh-run");
  expect((await check.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await check.focus(); await page.keyboard.press("Enter");
  await expect(run.locator(".update-setup-badge")).toHaveText("Succeeded");
  await expect(files.locator(".update-setup-badge")).toHaveText("Up to date");
  expect(posts).toEqual([{ method: "POST", body: {} }]);

  // Coming back to the tab while a row is unsettled checks again once, then waits a minute before the next automatic check.
  state.readiness = unsettled; reply = { status: 200, json: { setup: settled } }; await page.reload();
  await expect(run.locator(".update-setup-badge")).toHaveText("Running");
  await tabVisibility(true); await tabVisibility(false);
  await expect(run.locator(".update-setup-badge")).toHaveText("Succeeded");
  expect(posts).toHaveLength(2);
  state.readiness = unsettled; reply = { status: 200, json: { setup: unsettled } };
  await files.getByRole("button", { name: "Check again" }).click();
  await expect(run.locator(".update-setup-badge")).toHaveText("Running");
  expect(posts).toHaveLength(3);
  await tabVisibility(true); await tabVisibility(false);
  await page.waitForTimeout(300);
  expect(posts).toHaveLength(3);
  // Settled rows are not checked again on return.
  state.readiness = settled; await page.reload();
  await expect(run.locator(".update-setup-badge")).toHaveText("Succeeded"); await openDiagnostics(page);
  await tabVisibility(true); await tabVisibility(false);
  await page.waitForTimeout(300);
  expect(posts).toHaveLength(3);

  // A failed Check again says so in its row; the row keeps its last known state.
  reply = { status: 503, json: { code: "provider_unavailable" } };
  await files.getByRole("button", { name: "Check again" }).click();
  await expect(files.getByRole("alert")).toBeVisible();
  await expect(run.getByRole("alert")).toHaveCount(0);
  await expect(files.locator(".update-setup-badge")).toHaveText("Up to date");
  // Without a usable dashboard update credential nothing can be checked, so neither row offers Check again.
  state.readiness = readiness({ dispatchCredential: { state: "missing", expiresAt: null }, refreshRun: runFixture({ state: "unknown", runUrl: null }), repositoryFiles: filesFixture({ state: "unknown", outdated: [] }) }); await page.reload();
  await expect(checksRow(page, "Repository workflow files").locator(".update-setup-badge")).toHaveText("Not checked"); await openDiagnostics(page);
  await expect(page.locator(".update-workflow-checks .update-setup-row")).toHaveCount(3);
  await expect(page.locator(".update-workflow-checks").getByRole("button", { name: "Check again" })).toHaveCount(0);
});

test("a status read answered after a check does not bring back the rows from before the check", async ({ page }) => {
  // Returning to the tab sends a status read and a check together. Here the status read carries the rows from before
  // the check and is answered after it, as one slow read does on a real installation.
  const state = await setup(page);
  const unsettled = readiness({ refreshRun: runFixture({ state: "running", finishedAt: null }), repositoryFiles: filesFixture() });
  const settled = readiness({ refreshRun: runFixture(), repositoryFiles: filesFixture({ state: "current", outdated: [] }) });
  state.readiness = unsettled;
  await page.route("**/admin/web-updates/setup/recheck", (route) => { state.readiness = settled; return route.fulfill({ json: { setup: settled } }); });
  await page.goto("/settings/updates");
  const run = checksRow(page, "Latest credential refresh");
  await expect(run.locator(".update-setup-badge")).toHaveText("Running");
  let answer = () => {}; const held = new Promise<void>((resolve) => { answer = resolve; });
  // The queued request is how the test sees that the page has taken this late answer.
  await page.route("**/admin/web-updates/status", async (route) => { await held; await route.fulfill({ json: { releaseVersion: bundledVersion, workflowUrl, request: pinned({ state: "queued", stage: "health" }), setup: unsettled } }); });
  for (const hidden of [true, false]) await page.evaluate((value) => { Object.defineProperty(document, "hidden", { configurable: true, get: () => value }); document.dispatchEvent(new Event("visibilitychange")); }, hidden);
  await expect(run.locator(".update-setup-badge")).toHaveText("Succeeded");
  answer();
  await expect(webStatus(page)).toContainText("Update queued");
  await expect(run.locator(".update-setup-badge")).toHaveText("Succeeded");
  await expect(checksRow(page, "Repository workflow files").locator(".update-setup-badge")).toHaveText("Up to date");
});

test("the latest credential refresh failure is explained in plain words with a link to the run", async ({ page }, testInfo) => {
  const state = await setup(page);
  state.readiness = readiness({ refreshRun: runFixture({ state: "failed", code: "dispatch_credential_access_denied", reason: "coded" }), repositoryFiles: filesFixture() });
  await page.goto("/settings/updates");
  const row = checksRow(page, "Latest credential refresh");
  await expect(diagnostics(page)).toHaveAttribute("open", "");
  await expect(row.locator(".update-setup-badge")).toHaveText("Failed");
  await expect(row.locator(".update-setup-badge")).toHaveAttribute("data-tone", "error");
  await expect(row).toContainText("LANCERLOGIN_WEB_UPDATE_TOKEN cannot read the deployment repository. Give the token access to this repository with Actions: Read and write, then run the workflow again.");
  await expect(row.getByRole("link", { name: "Open the run on GitHub" })).toHaveAttribute("href", `https://github.com/${repository}/actions/runs/41`);
  await expect(row.getByRole("link", { name: "Run Refresh web update credential" })).toHaveAttribute("href", `https://github.com/${repository}/actions/workflows/refresh-web-update-credential.yml`);
  // An earlier script's generic failure points to Update repository files, which sits right below.
  state.readiness = readiness({ refreshRun: runFixture({ state: "failed", reason: "unexplained" }), repositoryFiles: filesFixture() }); await page.reload();
  await expect(row).toContainText("The run stopped without saying why. This usually means the repository runs an older copy of the refresh workflow. Use Update repository files below");
  const order = await page.locator(".update-workflow-checks .update-setup-row").evaluateAll((rows) => rows.map((element) => element.getAttribute("data-setup")));
  expect(order.indexOf("refresh-run")).toBeLessThan(order.indexOf("repository-files"));
  state.readiness = readiness({ refreshRun: runFixture({ state: "failed", reason: "unreadable", failedStep: "Install the script's dependencies" }) }); await page.reload();
  await expect(row).toContainText("The run failed at the step \"Install the script's dependencies\". To see the reason here, add Checks: Read-only to the dashboard update token");
  state.readiness = readiness({ refreshRun: runFixture() }); await page.reload();
  await expect(row.locator(".update-setup-badge")).toHaveText("Succeeded");
  for (const width of [1280, 390]) for (const theme of ["light", "dark"]) {
    state.readiness = readiness({ refreshRun: runFixture({ state: "failed", reason: "unexplained" }), repositoryFiles: filesFixture(), selectionCredential: { state: "missing", expiresAt: null } });
    await page.setViewportSize({ width, height: 900 }); await page.addInitScript((theme) => localStorage.setItem("lancerlogin-theme", theme), theme);
    await page.goto("/settings/updates"); await expect(page.locator(".app")).toHaveAttribute("data-theme", theme);
    await expect(checksRow(page, "Repository workflow files").getByRole("button", { name: "Update repository files" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`repository-files-${width}-${theme}.png`), fullPage: true });
  }
});

test("release notes render their Markdown, with only safe links and no remote markup or images", async ({ page }) => {
  await setup(page);
  const body = [
    "# LancerLogin " + targetTag, "", "This beta makes **PIN requests** hard to miss.", "",
    "## Bugs fixed", "", "- **Backups work again.** Read [the guide](https://isriah.github.io/LancerLogin/updates.html) or the `latest beta` choice.", "  - A nested point.",
    "- A [compare link](../../compare/v1...v2) and a [bad link](javascript:alert(1)).", "",
    "<script>window.__notesScript = true</script> ![diagram](https://example.test/diagram.png)",
  ].join("\n");
  await page.route("**/admin/releases/latest", route => route.fulfill({ json: discovered({ tag_name: targetTag, html_url: releaseUrl, body }) }));
  await page.goto("/settings/updates");
  const notes = page.locator(".web-update-notes .release-notes");
  await expect(notes.getByRole("heading", { level: 4, name: `LancerLogin ${targetTag}` })).toBeVisible();
  await expect(notes.getByRole("heading", { level: 5, name: "Bugs fixed" })).toBeVisible();
  await expect(notes.locator("strong").first()).toHaveText("PIN requests");
  await expect(notes.locator("ul ul li")).toHaveText("A nested point.");
  await expect(notes.locator("code")).toHaveText("latest beta");
  const guide = notes.getByRole("link", { name: "the guide" });
  await expect(guide).toHaveAttribute("href", "https://isriah.github.io/LancerLogin/updates.html");
  await expect(guide).toHaveAttribute("target", "_blank"); await expect(guide).toHaveAttribute("rel", "noopener noreferrer");
  await expect(notes.getByRole("link", { name: "compare link" })).toHaveAttribute("href", "https://github.com/isriah/LancerLogin/compare/v1...v2");
  await expect(notes.getByRole("link", { name: "bad link" })).toHaveCount(0);
  await expect(notes).toContainText("<script>window.__notesScript = true</script>");
  await expect(notes.locator("script, img")).toHaveCount(0);
  expect(await page.evaluate(() => (window as { __notesScript?: boolean }).__notesScript)).toBeUndefined();
  await expect(notes.getByRole("link", { name: "Image: diagram" })).toHaveAttribute("href", "https://example.test/diagram.png");
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});
