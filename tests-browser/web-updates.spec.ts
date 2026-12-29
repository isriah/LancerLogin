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
  let cancels = 0; let cancelFailure = false;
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
    // As the Worker does: a cancelled request holds the same preparation until two minutes after it was prepared.
    if (request?.errorCode === "cancelled" && Date.now() - Date.parse(request.createdAt) < 120_000) return route.fulfill({ status: 429, json: { code: "cooldown" } });
    request = pinned(); return route.fulfill({ json: result() });
  });
  await page.route("**/admin/data/backup?scope=installation&updateRequestId=*", (route) => {
    backups++; expect(new URL(route.request().url()).searchParams.get("updateRequestId")).toBe(request?.requestId);
    if (backupFailure) return route.fulfill({ status: 503, body: "{}" });
    request = { ...request!, backupExported: true }; return route.fulfill({ body: "{}", headers: { "content-disposition": 'attachment; filename="synthetic-update-backup.json"', "access-control-expose-headers": "content-disposition" } });
  });
  await page.route("**/admin/web-updates/cancel", (route) => {
    expect(route.request().postDataJSON()).toEqual({ requestId: request?.requestId }); cancels++;
    if (cancelFailure) return route.fulfill({ status: 500, json: { error: "Synthetic cancel failure." } });
    // As the Worker does: only a request still prepared is withdrawn, recorded as expired with the code cancelled.
    const cancelled = request?.state === "prepared";
    if (cancelled) request = { ...request!, state: "expired", errorCode: "cancelled" };
    return route.fulfill({ json: { ...result(), cancelled } });
  });
  await page.route("**/admin/web-updates/start", (route) => {
    expect(route.request().postDataJSON()).toEqual({ requestId: request?.requestId, backupSaved: true }); starts++;
    if (startError) return route.fulfill({ status: 409, json: { code: startError } });
    request = { ...request!, state: "dispatching", stage: "dispatch" }; return route.fulfill({ status: 202, json: result() });
  });
  return { set readiness(value: UpdateSetup | undefined) { readiness = value; }, get request() { return request; }, set request(value) { request = value; }, set installed(value: string) { installed = value; }, set served(value: string) { served = value; }, get starts() { return starts; }, get prepares() { return prepares; }, get cancels() { return cancels; }, set cancelFailure(value: boolean) { cancelFailure = value; }, get backups() { return backups; }, set backupFailure(value: boolean) { backupFailure = value; }, set statusFailure(value: boolean) { statusFailure = value; }, set prepareError(value: string) { prepareError = value; }, set startError(value: string) { startError = value; } };
}
const webStatus = (page: Page) => page.locator(".web-update-status");
/** Two minutes pass since the cancelled request was prepared, so the Worker prepares the same update again. */
const outlastCancel = (state: { request: WebUpdateRequest | null }) => { state.request = { ...state.request!, createdAt: new Date(Date.now() - 121_000).toISOString() }; };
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
  // Cancel withdrew the prepared request on the server, so the next press, two minutes after it was prepared, prepares a fresh one.
  expect(state.cancels).toBe(1); expect(state.request?.state).toBe("expired");
  outlastCancel(state); calls.length = 0;
  const saved = page.waitForEvent("download"); await page.getByRole("button", { name: updateLabel }).click();
  const download = await saved; expect(download.suggestedFilename()).toBe("synthetic-update-backup.json");
  const stream = await download.createReadStream(); const chunks: Buffer[] = []; for await (const chunk of stream) chunks.push(chunk as Buffer);
  expect(JSON.parse(Buffer.concat(chunks).toString("utf8"))).toEqual({ product: "LancerLogin", scope: "installation", tables: { installations: [{ id: "primary" }], members: [{ id: "test-member-1", first_name: "Test Student A" }, { id: "test-member-2", first_name: "Test Student B" }] } });
  expect(calls).toEqual(["start", "part", "part", "complete"]); expect(state.backups).toBe(0); expect(state.prepares).toBe(2);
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

test("Cancel withdraws the prepared request on the server, and the next press prepares a fresh one", async ({ page }) => {
  const state = await setup(page); await page.goto("/settings/updates");
  let release = () => {}; let held: Promise<void> | undefined = new Promise<void>((resolve) => { release = resolve; });
  let reached = 0;
  await page.route("**/admin/data/backup?scope=installation&updateRequestId=*", async (route) => { reached++; if (held) await held; await route.fallback(); });
  await page.getByRole("button", { name: updateLabel }).click();
  await expect(pill(page)).toHaveText("Backing up"); await expect(confirmButton(page)).toBeDisabled(); await expect.poll(() => reached).toBe(1);
  await cancelButton(page).click();
  // The card leaves the backup step at once.
  await expect(confirmButton(page)).toHaveCount(0); await expect(page.getByRole("button", { name: updateLabel })).toBeVisible();
  // The single-request backup was already sent: it finishes and is saved, then Cancel withdraws the request on the server.
  const late = page.waitForEvent("download"); release(); held = undefined; await late;
  await expect.poll(() => state.cancels).toBe(1); expect(state.request?.state).toBe("expired");
  await expect(page.getByRole("button", { name: updateLabel })).toBeEnabled(); await expect(confirmButton(page)).toHaveCount(0);
  await expect(pill(page)).toHaveText("Update available"); await expect(webStatus(page)).not.toHaveAttribute("data-tone", "error");
  expect(state.prepares).toBe(1); expect(state.starts).toBe(0);
  // Preparing the same update again at once is held by the Worker for two minutes from the cancelled preparation.
  await page.getByRole("button", { name: updateLabel }).click();
  await expect(webStatus(page)).toContainText("after a Cancel, two minutes from when the cancelled update was prepared");
  expect(state.prepares).toBe(2); expect(state.backups).toBe(1);
  // After that, the next press prepares a fresh request and downloads its backup; Download again downloads the same one.
  outlastCancel(state); await refresh(page).click(); await expect(webStatus(page)).not.toHaveAttribute("data-tone", "error");
  const again = page.waitForEvent("download"); await page.getByRole("button", { name: updateLabel }).click(); await again;
  expect(state.prepares).toBe(3); expect(state.backups).toBe(2);
  await expect(webStatus(page)).toBeFocused();
  const repeat = page.waitForEvent("download"); await downloadAgain(page).click(); await repeat;
  expect(state.backups).toBe(3); expect(state.prepares).toBe(3); await expect(webStatus(page)).toBeFocused();
  // Cancel from Ready to update withdraws it too, so a return visit finds nothing prepared.
  await cancelButton(page).click();
  await expect(confirmButton(page)).toHaveCount(0); await expect(page.getByRole("button", { name: updateLabel })).toBeEnabled();
  expect(state.cancels).toBe(2);
  await page.reload(); await expect(pill(page)).toHaveText("Update available"); await expect(confirmButton(page)).toHaveCount(0);
  expect(state.starts).toBe(0); expect(state.prepares).toBe(3);
});

test("a Cancel pressed while preparing withdraws the request the Worker prepares after the tab gave up", async ({ page }) => {
  const state = await setup(page); await page.goto("/settings/updates");
  let release = () => {}; const held = new Promise<void>((resolve) => { release = resolve; }); let landed = false;
  // The Worker answers this preparation late: the tab has aborted it, but the request is still created.
  await page.route("**/admin/web-updates/prepare", async (route) => { await held; state.request = pinned(); landed = true; await route.abort().catch(() => undefined); });
  await page.getByRole("button", { name: updateLabel }).click();
  await expect(pill(page)).toHaveText("Backing up"); await expect(webStatus(page)).toContainText("Preparing the update.");
  await cancelButton(page).click();
  // Status shows nothing prepared yet, so there is nothing to withdraw at once.
  await expect(page.getByRole("button", { name: updateLabel })).toBeEnabled(); expect(state.cancels).toBe(0);
  release(); await expect.poll(() => landed).toBe(true);
  // The next status read shows the late request, and the card withdraws it without another press.
  await openDetails(page); await refresh(page).click();
  await expect.poll(() => state.cancels).toBe(1); expect(state.request?.state).toBe("expired");
  await expect(confirmButton(page)).toHaveCount(0); await expect(page.getByRole("button", { name: updateLabel })).toBeVisible();
  expect(state.starts).toBe(0); expect(state.backups).toBe(0);
});

test("a Cancel that fails keeps the prepared update and says so", async ({ page }) => {
  const state = await setup(page, pinned({ backupExported: true })); await page.goto("/settings/updates");
  await expect(pill(page)).toHaveText("Ready to update");
  state.cancelFailure = true; await cancelButton(page).click();
  await expect(webStatus(page)).toContainText("Cancel failed, so this update is still prepared. Synthetic cancel failure.");
  await expect(webStatus(page)).toHaveAttribute("data-tone", "error");
  await expect(confirmButton(page)).toBeVisible(); expect(state.request?.state).toBe("prepared");
  // Cancel again once the server answers: the request is withdrawn and the card returns to its first step.
  state.cancelFailure = false; await cancelButton(page).click();
  await expect(confirmButton(page)).toHaveCount(0); await expect(page.getByRole("button", { name: updateLabel })).toBeEnabled();
  await expect(webStatus(page)).not.toHaveAttribute("data-tone", "error");
  expect(state.cancels).toBe(2); expect(state.starts).toBe(0); expect(state.request?.state).toBe("expired");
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
  // The failure is said on the card itself, without opening Diagnostics, and leaves the pill alone (N21).
  await expect(page.locator(".web-update-last-result")).toHaveText(/^Last update: Update to v0\.0\.0\. Update failed\..*The update stopped during its preflight checks, before anything changed\./);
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
type SetupToken = NonNullable<UpdateSetup["credential"]>;
/** The one GitHub token as the Worker reports it: pasted, ready and without an expiry unless a test says otherwise. */
const tokenState = (overrides: Partial<SetupToken> = {}): SetupToken => ({ state: "ready", expiresAt: null, source: "stored", verifiedAt: "2026-12-18T10:00:00.000Z", removed: false, unreadable: false, moduleChanges: "ready", ...overrides });
const noToken = tokenState({ state: "missing", source: "none", verifiedAt: null, moduleChanges: "not_set_up" });
const missing = { state: "missing" as const, expiresAt: null };
const readiness = (overrides: Partial<UpdateSetup> = {}): UpdateSetup => ({ repository, credential: tokenState(), dispatchCredential: { state: "ready", expiresAt: null }, selectionCredential: { state: "ready", expiresAt: null }, controller: "current", ...overrides });
const notSetUp = (overrides: Partial<UpdateSetup> = {}) => readiness({ credential: noToken, dispatchCredential: missing, selectionCredential: missing, ...overrides });
const setupPanel = (page: Page) => page.getByRole("region", { name: "Setup", exact: true });
const tokenRow = (page: Page) => setupPanel(page).locator(".update-token-row");
const tokenBadge = (page: Page) => tokenRow(page).locator(".update-setup-badge");
const setupPill = (page: Page) => setupPanel(page).locator(".update-setup-count");
const tokenField = (page: Page) => setupPanel(page).locator("#update-token-field");
const tokenLabel = (page: Page) => setupPanel(page).locator("label[for='update-token-field']");
const tokenSteps = (page: Page) => setupPanel(page).getByRole("list", { name: "Steps to create the token" }).getByRole("listitem");
const saveButton = (page: Page) => setupPanel(page).getByRole("button", { name: "Save", exact: true });
const removeButton = (page: Page) => setupPanel(page).getByRole("button", { name: "Remove", exact: true });
/** Workflow checks sit under Diagnostics and manual recovery. */
const checksRow = (page: Page, name: string) => page.locator(".update-workflow-checks .update-setup-row").filter({ has: page.getByText(name, { exact: true }) });
// Synthetic: shaped like a GitHub token, never a real one.
const syntheticToken = "github_pat_SYNTHETIC0000000000000000000000paste";

test("without the optional GitHub token, Updates points to Setup and the workflow instead of an error", async ({ page }) => {
  // A new installation: the launcher deployed its Worker, so it is known to be on the launcher before any token exists.
  const state = await setup(page); state.readiness = notSetUp({ controller: "unknown", workflow: "launcher" });
  await page.goto("/settings/updates");
  const card = page.locator(".web-update-card");
  await expect(pill(page)).toHaveText("Update available");
  const pointer = card.locator(".update-not-set-up-pointer");
  await expect(pointer).toHaveText(/To install it from this page, paste a GitHub token under Setup, or run the "LancerLogin" workflow with operation "upgrade" in the deployment repository\./);
  await expect(pointer.getByRole("link", { name: "Run the LancerLogin workflow" })).toHaveAttribute("href", `https://github.com/${repository}/actions/workflows/lancerlogin.yml`);
  await expect(page.getByText(/Install or upgrade LancerLogin|Refresh web update credential|upgrade-web\.yml/)).toHaveCount(0);
  // No update action until the token is set up; nothing is an error.
  await expect(page.getByRole("button", { name: /^Update to / })).toHaveCount(0);
  await expect(webStatus(page)).not.toHaveAttribute("data-tone", "error");
  await expect(page.locator(".settings-notice")).toHaveCount(0);
  await expect(setupPanel(page)).toContainText("Required reviewers on the repository's production environment are the complete protection");
  await pointer.getByRole("link", { name: "Setup", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Setup", exact: true })).toBeFocused();
  // Setup: one row for the one token, its five steps and the field to paste it into.
  await expect(setupPill(page)).toHaveText("Not set up"); await expect(setupPill(page)).toHaveAttribute("data-tone", "neutral");
  await expect(tokenRow(page)).toHaveCount(1);
  await expect(tokenRow(page)).toContainText("GitHub token"); await expect(tokenRow(page)).toContainText("Updates and module changes from the dashboard");
  await expect(tokenBadge(page)).toHaveText("Not set up");
  await expect(tokenRow(page)).toContainText('Optional. Without it, run the "LancerLogin" workflow for updates and edit lancerlogin.modules.json for modules.');
  await expect(tokenSteps(page)).toHaveCount(5);
  await expect(tokenSteps(page).nth(0).getByRole("link", { name: "Create a GitHub fine-grained token" })).toHaveAttribute("href", "https://github.com/settings/personal-access-tokens/new");
  await expect(tokenSteps(page).nth(1)).toHaveText("Set Resource owner to example. Under Repository access, choose Only select repositories and pick private-install.");
  await expect(tokenSteps(page).nth(2)).toHaveText("Under Repository permissions, set Actions and Contents to Read and write.");
  await expect(tokenSteps(page).nth(4)).toHaveText("Paste it below and choose Save.");
  // No environment secret, second token or workflow run is part of setting it up.
  await expect(setupPanel(page)).not.toContainText(/LANCERLOGIN_|environment secret|Refresh web update credential|two separate tokens/);
  await expect(setupPanel(page).getByRole("table")).toHaveCount(0);
  await expect(tokenLabel(page)).toHaveText("GitHub token"); await expect(tokenField(page)).toHaveAttribute("type", "password");
  await expect(tokenField(page)).toHaveAttribute("autocomplete", "new-password");
  // A read cannot prove a write permission, and the card says so.
  await expect(setupPanel(page)).toContainText("GitHub shows a missing write permission only when an update starts or a module change is committed.");
  await expect(saveButton(page)).toBeDisabled(); await expect(removeButton(page)).toHaveCount(0);
  for (const link of await setupPanel(page).locator(".update-setup-steps a").all()) expect(await link.evaluate((element) => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
  // Workflow checks stay under Diagnostics, which stays closed while nothing fails.
  await expect(diagnostics(page)).not.toHaveAttribute("open", "");
  await openDiagnostics(page);
  // Nothing is asked of GitHub without a token, and an installation on the launcher has no controller row to leave unchecked.
  await expect(checksRow(page, "Update controller workflow")).toHaveCount(0);
  // One still on the earlier workflows keeps the row, and its links name the earlier installation workflow.
  // Which workflows the repository has is not known (an earlier Worker's deployment, no token to ask GitHub with): the
  // text names both and the link opens the repository's Actions page, never a workflow file that may not exist.
  state.readiness = notSetUp({ controller: "unknown", workflow: "unknown" }); await page.reload();
  await expect(card.locator(".update-not-set-up-pointer")).toHaveText(/or run the installation workflow \("LancerLogin", or "Install or upgrade LancerLogin" in a repository created before it\) with operation "upgrade" in the deployment repository\./);
  await expect(card.locator(".update-not-set-up-pointer").getByRole("link", { name: "Open the deployment repository's Actions" })).toHaveAttribute("href", `https://github.com/${repository}/actions`);
  await expect(card.locator(".update-not-set-up-pointer a[href*='/actions/workflows/']")).toHaveCount(0);
  state.readiness = notSetUp({ controller: "unknown", workflow: "legacy" }); await page.reload(); await openDiagnostics(page);
  await expect(checksRow(page, "Update controller workflow")).toContainText("Not checked");
  await expect(card.locator(".update-not-set-up-pointer").getByRole("link", { name: "Run Install or upgrade LancerLogin" })).toHaveAttribute("href", `https://github.com/${repository}/actions/workflows/provision-template.yml`);
  // Setup itself is the switch to the LancerLogin workflow, as for any repository that still has upgrade-web.yml.
  await expect(tokenRow(page)).toContainText("Choose Switch to the LancerLogin workflow.");
  await expect(page.locator(".update-credential-banner")).toHaveCount(0);
  expect(state.prepares).toBe(0);
});

test("a pasted token is saved and never shown again, a refusal changes nothing, and Remove asks first", async ({ page }, testInfo) => {
  const state = await setup(page); state.readiness = notSetUp();
  const sent: Array<{ method: string; body: unknown }> = []; let rechecks = 0;
  let reply: { status: number; json: object } = { status: 400, json: { code: "token_rejected", error: "GitHub rejected this token. It was mistyped, revoked or has expired. Nothing was saved." } };
  let after: UpdateSetup = notSetUp();
  await page.route("**/admin/web-updates/credential", (route) => { sent.push({ method: route.request().method(), body: route.request().postDataJSON() }); return route.fulfill(reply); });
  await page.route("**/admin/web-updates/setup/recheck", (route) => { rechecks++; state.readiness = after; return route.fulfill({ json: { setup: after } }); });
  await page.goto("/settings/updates");
  // A token GitHub refuses: the reason is shown, nothing is saved and the row stays as it was.
  await tokenField(page).fill(`  ${syntheticToken}  `);
  await saveButton(page).click();
  await expect(tokenRow(page).getByRole("alert")).toHaveText("GitHub rejected this token. It was mistyped, revoked or has expired. Nothing was saved.");
  await expect(tokenBadge(page)).toHaveText("Not set up"); expect(rechecks).toBe(0);
  expect(sent).toEqual([{ method: "PUT", body: { token: syntheticToken } }]);
  // Saved: Ready with its expiry and what was checked. The field is empty again and the value is nowhere on the page.
  const expiresAt = "2027-06-30T12:00:00.000Z";
  reply = { status: 200, json: { saved: true, expiresAt, verifiedAt: "2026-12-19T10:00:00.000Z", workflow: "lancerlogin.yml", contents: "readable" } };
  after = readiness({ credential: tokenState({ expiresAt, verifiedAt: "2026-12-19T10:00:00.000Z" }), dispatchCredential: { state: "ready", expiresAt }, selectionCredential: { state: "ready", expiresAt } });
  await tokenField(page).press("Enter");
  await expect(tokenBadge(page)).toHaveText("Ready"); await expect(tokenBadge(page)).toHaveAttribute("data-tone", "success");
  await expect(setupPill(page)).toHaveText("Set up"); await expect(setupPill(page)).toHaveAttribute("data-tone", "success");
  await expect(tokenRow(page).getByRole("status")).toHaveText("Token saved.");
  // The shared notice style: padded and bordered, not bare text on a coloured strip.
  expect(await tokenRow(page).getByRole("status").evaluate((element) => { const style = getComputedStyle(element); return parseFloat(style.paddingLeft) > 0 && parseFloat(style.paddingTop) > 0 && style.borderTopStyle !== "none"; })).toBe(true);
  await expect(tokenRow(page)).toContainText(`${repository} is private and its update workflow is active. Saved encrypted; it is never shown again.`);
  await expect(tokenRow(page)).toContainText(/Expires June 30, 2027\./);
  await expect(tokenField(page)).toHaveValue(""); await expect(tokenField(page)).toBeFocused();
  expect(await page.content()).not.toContain(syntheticToken);
  await expect(tokenLabel(page)).toHaveText("Replace token");
  await expect(tokenSteps(page)).toHaveCount(0);
  expect(sent.length).toBe(2); expect(rechecks).toBe(1);
  // Once the token is ready, the Dashboard card offers the update instead of pointing to Setup.
  await expect(page.locator(".update-not-set-up-pointer")).toHaveCount(0);
  await expect(page.getByRole("button", { name: updateLabel })).toBeEnabled();
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    for (const control of [tokenField(page), saveButton(page), removeButton(page)]) expect(await control.evaluate((element) => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await setupPanel(page).screenshot({ path: testInfo.outputPath("setup-token-ready.png") });
  // Remove asks first; Cancel changes nothing and returns focus to Remove.
  await removeButton(page).click();
  const confirm = setupPanel(page).getByRole("group", { name: /Remove the token\? Updates and module changes from the dashboard stop working/ });
  await expect(confirm.getByRole("button", { name: "Remove token", exact: true })).toBeFocused();
  await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(confirm).toHaveCount(0); await expect(removeButton(page)).toBeFocused(); expect(sent.length).toBe(2);
  reply = { status: 200, json: { removed: true, moduleChanges: "removed" } };
  after = notSetUp({ credential: { ...noToken, removed: true } });
  await removeButton(page).click();
  await confirm.getByRole("button", { name: "Remove token", exact: true }).click();
  await expect(tokenBadge(page)).toHaveText("Not set up");
  await expect(tokenRow(page)).toContainText("An Admin removed the token. Updates and module changes from the dashboard are off until a token is pasted.");
  await expect(removeButton(page)).toHaveCount(0); await expect(tokenSteps(page)).toHaveCount(5);
  expect(sent[2]).toEqual({ method: "DELETE", body: {} });
  // While the repository still has the earlier update workflow, a token with Contents is refused, and the Worker's reason is shown whole.
  const guard = "example/private-install still has the earlier update workflow, upgrade-web.yml. Choose Switch to the LancerLogin workflow under Settings > Updates > Setup. Required reviewers on the production environment are the complete protection either way. Nothing was saved.";
  reply = { status: 409, json: { code: "token_contents_with_earlier_workflow", error: guard } };
  await tokenField(page).fill(syntheticToken); await saveButton(page).click();
  await expect(tokenRow(page).getByRole("alert")).toHaveText(guard);
  await expect(tokenBadge(page)).toHaveText("Not set up");
});

test("an expiring token shows a dismissible warning, a card notice and its row in both themes and widths", async ({ page }, testInfo) => {
  const state = await setup(page);
  const expiresAt = new Date(Date.now() + 5 * 86_400_000).toISOString();
  state.readiness = readiness({ credential: tokenState({ state: "expiring", expiresAt }), dispatchCredential: { state: "expiring", expiresAt }, selectionCredential: { state: "expiring", expiresAt }, controller: "upgrade_required", workflow: "legacy" });
  for (const width of [1280, 390]) for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width, height: width === 1280 ? 900 : 844 }); await page.addInitScript((theme) => localStorage.setItem("lancerlogin-theme", theme), theme);
    await page.goto("/settings/updates"); await expect(page.locator(".app")).toHaveAttribute("data-theme", theme);
    const banner = page.locator(".update-credential-banner");
    await expect(banner).toContainText("create a new token and paste it under Setup below");
    await expect(banner).not.toContainText(/LANCERLOGIN_|Refresh web update credential/);
    await expect(banner).toHaveAttribute("data-tone", "warning");
    await expect(banner.getByRole("link", { name: "Create a GitHub fine-grained token" })).toHaveAttribute("href", "https://github.com/settings/personal-access-tokens/new");
    await expect(page.locator(".web-update-credential-notice")).toContainText("The GitHub token expires");
    await expect(page.getByRole("button", { name: updateLabel })).toBeEnabled();
    await expect(tokenBadge(page)).toHaveText("Expiring soon");
    await expect(tokenBadge(page)).toHaveAttribute("data-tone", "warning");
    await expect(tokenRow(page)).toContainText("Paste a new token below before then.");
    await expect(setupPill(page)).toHaveText("Set up"); await expect(setupPill(page)).toHaveAttribute("data-tone", "warning");
    // A failing workflow check opens Diagnostics by itself.
    await expect(diagnostics(page)).toHaveAttribute("open", "");
    await expect(checksRow(page, "Update controller workflow")).toContainText("Beta updates need a newer update workflow: use Update repository files below, which replaces the earlier workflows with the LancerLogin workflow.");
    await expect(checksRow(page, "Update controller workflow").getByRole("link", { name: "Open the update controller workflow" })).toHaveAttribute("href", `https://github.com/${repository}/actions/workflows/upgrade-web.yml`);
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
  // A renewed token with a new expiry warns again.
  const renewed = new Date(Date.now() + 9 * 86_400_000).toISOString();
  state.readiness = readiness({ credential: tokenState({ state: "expiring", expiresAt: renewed }), dispatchCredential: { state: "expiring", expiresAt: renewed } });
  await page.reload(); await expect(banner).toBeVisible();
});

test("a rejected or expired token says to paste a new one, in the row and when an update is refused", async ({ page }) => {
  const state = await setup(page); state.readiness = readiness(); state.prepareError = "dispatch_credential_rejected";
  await page.goto("/settings/updates");
  await expect(setupPill(page)).toHaveText("Set up");
  await expect(tokenRow(page)).toContainText("No expiry.");
  await expect(tokenSteps(page)).toHaveCount(0);
  await page.getByRole("button", { name: updateLabel }).click();
  await expect(webStatus(page)).toContainText("GitHub rejected the GitHub token. It was revoked, regenerated or has expired. Create a new token and paste it under Settings > Updates > Setup.");
  await expect(pill(page)).toHaveText("Needs attention");
  const fixes = page.locator(".web-update-card").getByRole("list", { name: "Fix this update problem" });
  await expect(fixes.getByRole("link", { name: "Create a GitHub fine-grained token" })).toHaveAttribute("href", "https://github.com/settings/personal-access-tokens/new");
  await expect(fixes.getByRole("link", { name: "Run Refresh web update credential" })).toHaveCount(0);
  await page.getByRole("button", { name: "Refresh update status", exact: true }).click();
  await expect(fixes).toHaveCount(0);
  // The row itself, once GitHub has rejected the token or it has expired: an error, the steps again and the field.
  state.readiness = readiness({ credential: tokenState({ state: "rejected" }), dispatchCredential: { state: "rejected", expiresAt: null }, selectionCredential: { state: "rejected", expiresAt: null } });
  await page.reload();
  await expect(tokenBadge(page)).toHaveText("Rejected by GitHub"); await expect(tokenBadge(page)).toHaveAttribute("data-tone", "error");
  await expect(tokenRow(page)).toContainText("GitHub rejected this token: it was revoked, regenerated or has expired. Paste a new token below.");
  await expect(setupPill(page)).toHaveText("Not set up"); await expect(setupPill(page)).toHaveAttribute("data-tone", "error");
  await expect(tokenSteps(page)).toHaveCount(5); await expect(tokenField(page)).toBeVisible();
  const expired = "2026-11-01T12:00:00.000Z";
  state.readiness = readiness({ credential: tokenState({ state: "expired", expiresAt: expired }), dispatchCredential: { state: "expired", expiresAt: expired }, selectionCredential: { state: "expired", expiresAt: expired } });
  await page.reload();
  await expect(tokenBadge(page)).toHaveText("Expired");
  await expect(tokenRow(page)).toContainText(/Expired November 1, 2026\. Paste a new token below\./);
});

// A repository created before the launcher: the pull request adds the launcher and removes the earlier files.
const earlierFiles = [".github/workflows/refresh-web-update-credential.yml", ".github/workflows/upgrade-web.yml", "scripts/refresh-web-update-credential.mjs"];
const filesFixture = (overrides: Partial<NonNullable<UpdateSetup["repositoryFiles"]>> = {}): NonNullable<UpdateSetup["repositoryFiles"]> => ({ state: "outdated", release: `v${bundledVersion}`, outdated: [".github/workflows/lancerlogin.yml", ...earlierFiles], removed: earlierFiles, pullRequest: null, ...overrides });
const runFixture = (overrides: Partial<NonNullable<UpdateSetup["refreshRun"]>> = {}): NonNullable<UpdateSetup["refreshRun"]> => ({ state: "succeeded", runUrl: `https://github.com/${repository}/actions/runs/41`, finishedAt: "2026-10-28T10:00:00.000Z", code: null, reason: null, failedStep: null, ...overrides });
const pullRequest = { number: 12, url: `https://github.com/${repository}/pull/12` };
/** An installation still on the token secrets stored earlier, which "Refresh web update credential" installs. */
const onEarlierTokens = (overrides: Partial<UpdateSetup> = {}) => readiness({ credential: tokenState({ source: "legacy", verifiedAt: null }), ...overrides });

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

test("the earlier two secrets keep working behind one row, and a token without Contents says what module changes need", async ({ page }) => {
  // An installation that has not pasted a token: its two earlier secrets still work and are offered one replacement.
  const state = await setup(page);
  state.readiness = readiness({ credential: tokenState({ source: "legacy", verifiedAt: null, moduleChanges: "not_set_up" }), selectionCredential: missing });
  await page.goto("/settings/updates");
  await expect(tokenRow(page)).toHaveCount(1);
  await expect(tokenBadge(page)).toHaveText("Ready"); await expect(setupPill(page)).toHaveText("Set up");
  await expect(tokenRow(page)).toContainText("This installation still uses the tokens stored earlier as GitHub environment secrets: updates ready, no expiry; module changes not set up. They keep working. Paste one token with Actions and Contents: Read and write to replace both; you can then delete the two secrets on GitHub.");
  await expect(tokenSteps(page)).toHaveCount(5);
  await expect(tokenLabel(page)).toHaveText("Replace token"); await expect(removeButton(page)).toBeVisible();
  await expect(page.getByRole("button", { name: updateLabel })).toBeEnabled();
  // A Worker older than the pasted token reports only the two earlier credentials; the row reads them the same way.
  const { credential: _absent, ...older } = readiness();
  state.readiness = older; await page.reload();
  await expect(tokenBadge(page)).toHaveText("Ready");
  await expect(tokenRow(page)).toContainText("updates ready, no expiry; module changes ready, no expiry.");
  // An Actions-only token beside an earlier module token: updates use the pasted one, module changes keep the earlier one.
  state.readiness = readiness({ credential: tokenState({ selection: "legacy", savedWithoutContents: true }) }); await page.reload();
  await expect(tokenBadge(page)).toHaveText("Ready");
  await expect(tokenRow(page)).toContainText("Module changes still use the module token stored earlier as a GitHub environment secret (ready, no expiry), because this token has no access to the repository's contents.");
  await expect(tokenRow(page).locator(".update-token-note")).toHaveCount(0);
  // The owner adds Contents on GitHub: Check again asks the Worker, and the pasted token takes over with nothing pasted.
  let rechecks = 0; const tookOver = readiness({ credential: tokenState({ selection: "stored", savedWithoutContents: false }) });
  await page.route("**/admin/web-updates/setup/recheck", (route) => { rechecks++; state.readiness = tookOver; return route.fulfill({ json: { setup: tookOver } }); });
  await expect(tokenRow(page)).toContainText("If you add Contents: Read and write to it on GitHub, choose Check again and it takes over.");
  await tokenRow(page).getByRole("button", { name: "Check again", exact: true }).click();
  await expect(tokenRow(page)).not.toContainText("Module changes still use the module token stored earlier");
  await expect(tokenRow(page).getByRole("button", { name: "Check again", exact: true })).toHaveCount(0);
  expect(rechecks).toBe(1);
  // A classic token works like any other, with a recommendation beside it.
  state.readiness = readiness({ credential: tokenState({ classic: true }) }); await page.reload();
  await expect(tokenBadge(page)).toHaveText("Ready");
  await expect(tokenRow(page).locator(".update-token-classic")).toContainText("This is a classic GitHub token, which can reach every repository its owner can. It works, but a fine-grained token limited to");
  // After Remove, that earlier module token still works, and Remove is still offered for it.
  state.readiness = readiness({ credential: { ...noToken, source: "legacy", removed: true, selection: "legacy" }, dispatchCredential: missing }); await page.reload();
  await expect(tokenBadge(page)).toHaveText("Not set up");
  await expect(tokenRow(page)).toContainText("An Admin removed the token. Updates from this page are off until a token is pasted. Module changes still use the module token stored earlier as a GitHub environment secret (ready, no expiry); choose Remove again to remove that too.");
  await expect(removeButton(page)).toBeVisible();
  // One pasted token that GitHub refused the repository's contents: updates work, and the row says what modules need.
  state.readiness = readiness({ credential: tokenState({ moduleChanges: "contents_refused" }) }); await page.reload();
  await expect(tokenBadge(page)).toHaveText("Ready");
  await expect(setupPill(page)).toHaveAttribute("data-tone", "warning");
  await expect(tokenRow(page).locator(".update-token-note")).toHaveText("Module changes need Contents: Read and write on this token. Edit the token on GitHub to add it; its value does not change, so there is nothing to paste again. Then choose Check again.");
  await expect(tokenRow(page).getByRole("button", { name: "Check again", exact: true })).toBeVisible();
  await expect(tokenRow(page).getByRole("link", { name: "Open your fine-grained tokens" })).toHaveAttribute("href", "https://github.com/settings/personal-access-tokens");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

test("while the repository still has upgrade-web.yml, Setup is the switch: one token, Save, Switch to the LancerLogin workflow, merge", async ({ page }, testInfo) => {
  // A: a 2.0 installation, still on the earlier workflows and their two token secrets.
  const state = await setup(page);
  const before = readiness({ credential: tokenState({ source: "legacy", verifiedAt: null, moduleChanges: "ready" }), controller: "current", workflow: "legacy", repositoryFiles: filesFixture() });
  state.readiness = before;
  const expiresAt = "2027-12-21T12:00:00.000Z";
  const saved = (files = filesFixture()) => readiness({ credential: tokenState({ expiresAt, selection: "legacy", switchPending: true }), dispatchCredential: { state: "ready", expiresAt }, controller: "current", workflow: "legacy", repositoryFiles: files });
  const switched = readiness({ credential: tokenState({ expiresAt }), dispatchCredential: { state: "ready", expiresAt }, workflow: "launcher", repositoryFiles: filesFixture({ state: "current", outdated: [], removed: undefined }) });
  let after: UpdateSetup = saved(); const sent: unknown[] = []; let rechecks = 0;
  let proposal: { status: number; json: object } = { status: 403, json: { code: "repository_files_pull_requests_permission", error: "The dashboard update credential needs Pull requests: Read and write on example/private-install." } };
  await page.route("**/admin/web-updates/credential", (route) => { sent.push(route.request().postDataJSON()); return route.fulfill({ json: { saved: true, expiresAt, verifiedAt: "2026-12-21T10:00:00.000Z", workflow: "upgrade-web.yml", contents: "readable", moduleChanges: "legacy", switchPending: true } }); });
  await page.route("**/admin/web-updates/setup/recheck", (route) => { rechecks++; state.readiness = after; return route.fulfill({ json: { setup: after } }); });
  await page.route("**/admin/web-updates/repository-files", (route) => { expect(route.request().postDataJSON()).toEqual({}); return route.fulfill(proposal); });
  await page.goto("/settings/updates");
  await expect(setupPill(page)).toHaveText("Earlier workflow"); await expect(setupPill(page)).toHaveAttribute("data-tone", "warning");
  await expect(tokenBadge(page)).toHaveText("Not saved");
  const steps = setupPanel(page).getByRole("list", { name: "Steps to switch to one token" }).getByRole("listitem");
  await expect(steps).toHaveText([
    "Create a fine-grained GitHub token for example/private-install with Actions, Contents, Pull requests and Workflows set to Read and write, and a long expiration. Create the token on GitHub",
    "Paste it below and choose Save.",
    "Choose Switch to the LancerLogin workflow.",
    "Merge the pull request it opens on GitHub. Pull requests on GitHub",
  ]);
  await expect(steps.nth(0).getByRole("link", { name: "Create the token on GitHub" })).toHaveAttribute("href", "https://github.com/settings/personal-access-tokens/new");
  await expect(steps.nth(3).getByRole("link", { name: "Pull requests on GitHub" })).toHaveAttribute("href", `https://github.com/${repository}/pulls`);
  await expect(tokenRow(page)).toContainText("That's it. Afterwards you can delete the two earlier token secrets on GitHub.");
  await expect(page.locator("#update-token-field-help")).toHaveText(`Saving checks that the token can reach ${repository}.`);
  await expect(tokenLabel(page)).toHaveText("GitHub token"); await expect(removeButton(page)).toHaveCount(0);
  // Nothing asks to take permissions off again, or for a token with Actions only.
  await expect(setupPanel(page)).not.toContainText(/Remove Pull requests|Actions only|Actions: Read and write only|Update repository files/);
  // B: saved pending the switch. The card says so and offers the one button; there is nothing else to do.
  await tokenField(page).fill(syntheticToken); await saveButton(page).click();
  await expect(tokenBadge(page)).toHaveText("Saved"); await expect(tokenBadge(page)).toHaveAttribute("data-tone", "success");
  expect(sent).toEqual([{ token: syntheticToken }]); expect(rechecks).toBe(1);
  await expect(tokenRow(page).locator(".update-token-saved")).toHaveText(`Token saved. Valid until ${new Date(expiresAt).toLocaleDateString("en-US")}.`);
  const switchButton = tokenRow(page).getByRole("button", { name: "Switch to the LancerLogin workflow", exact: true });
  await expect(switchButton).toBeVisible();
  await expect(tokenRow(page)).toContainText("Opens a pull request that adds lancerlogin.yml and removes the earlier workflows.");
  await expect(tokenField(page)).toHaveCount(0); await expect(setupPill(page)).toHaveText("Earlier workflow");
  expect(await page.content()).not.toContain(syntheticToken);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    expect(await switchButton.evaluate((element) => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await setupPanel(page).scrollIntoViewIfNeeded();
  await setupPanel(page).screenshot({ path: testInfo.outputPath("one-token-built.png") });
  // The way out: Remove, with the usual confirmation and no field.
  await expect(removeButton(page)).toBeVisible(); await removeButton(page).click();
  const confirmRemove = setupPanel(page).getByRole("group", { name: /Remove the token\?/ });
  await expect(confirmRemove.getByRole("button", { name: "Remove token", exact: true })).toBeFocused();
  await confirmRemove.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(removeButton(page)).toBeFocused(); expect(sent.length).toBe(1);
  // A permission the token lacks is named, with how to add it and what to choose afterwards.
  await switchButton.click();
  await expect(tokenRow(page).getByRole("alert")).toHaveText("The GitHub token needs Pull requests: Read and write to open a pull request with the updated files.");
  await expect(tokenRow(page).getByRole("list", { name: "Add the missing permission" })).toContainText("Come back to this page and choose Switch to the LancerLogin workflow again.");
  // C: the pull request is open.
  proposal = { status: 201, json: { pullRequest, created: true, release: `v${bundledVersion}`, files: filesFixture().outdated, removed: earlierFiles } };
  await switchButton.click();
  await expect(tokenRow(page)).toContainText("Pull request #12 is open — merge it on GitHub to finish.");
  await expect(tokenRow(page).getByRole("link", { name: "Open the pull request" })).toHaveAttribute("href", pullRequest.url);
  await expect(switchButton).toHaveCount(0); await expect(tokenRow(page).getByRole("alert")).toHaveCount(0);
  await expect(removeButton(page)).toBeVisible(); await expect(tokenField(page)).toHaveCount(0);
  // A reload still shows it: the repository files check reports the open pull request.
  state.readiness = saved(filesFixture({ pullRequest })); await page.reload();
  await expect(tokenRow(page)).toContainText("Pull request #12 is open — merge it on GitHub to finish.");
  await expect(tokenBadge(page)).toHaveText("Saved");
  // Merged: Check again turns the card into the usual token card.
  after = switched;
  await tokenRow(page).getByRole("button", { name: "Check again", exact: true }).click();
  await expect(setupPill(page)).toHaveText("Set up"); await expect(tokenBadge(page)).toHaveText("Ready");
  await expect(tokenLabel(page)).toHaveText("Replace token"); await expect(removeButton(page)).toBeVisible();
  await expect(tokenRow(page)).not.toContainText(/Switch to the LancerLogin workflow|Pull request #12/);
  await expect(page.locator("#update-token-field-help")).toContainText("with Actions and Contents: Read and write. Saving checks");
  // A stale workflow check (still "legacy") beside the switched token does not bring the steps back.
  state.readiness = readiness({ credential: tokenState({ expiresAt }), dispatchCredential: { state: "ready", expiresAt }, workflow: "legacy", repositoryFiles: filesFixture() }); await page.reload();
  await expect(setupPill(page)).toHaveText("Set up"); await expect(tokenLabel(page)).toHaveText("Replace token");
  await expect(setupPanel(page).getByRole("list", { name: "Steps to switch to one token" })).toHaveCount(0);
  // Merged moments ago, before this page knew: the button's "already current" answer reads setup again and shows it done.
  state.readiness = saved(); after = switched; const checksBefore = rechecks;
  proposal = { status: 409, json: { code: "repository_files_current", error: "The repository's workflow files already match the installed release." } };
  await page.reload(); await switchButton.click();
  await expect(setupPill(page)).toHaveText("Set up"); await expect(tokenBadge(page)).toHaveText("Ready");
  await expect(tokenRow(page).getByRole("alert")).toHaveCount(0); expect(rechecks).toBe(checksBefore + 1);
  // A Worker that cannot switch (no installation slug) keeps the earlier card: an Actions-only token for updates.
  state.readiness = { ...before, switchAvailable: false }; await page.reload();
  await expect(setupPill(page)).not.toHaveText("Earlier workflow");
  await expect(tokenRow(page)).not.toContainText(/Switch to the LancerLogin workflow|Pull requests/);
  await expect(tokenSteps(page).nth(2)).toHaveText("Under Repository permissions, set only Actions to Read and write. While the repository still has the earlier workflow upgrade-web.yml, Save refuses a token with Contents.");
  await expect(page.locator("#update-token-field-help")).toContainText("with Actions: Read and write only: while the repository still has upgrade-web.yml, a token with Contents is refused.");
  // A token pending the switch that has since expired: back to the steps and the field.
  state.readiness = readiness({ credential: tokenState({ state: "expired", expiresAt: "2026-11-01T12:00:00.000Z", switchPending: true }), dispatchCredential: { state: "expired", expiresAt: "2026-11-01T12:00:00.000Z" }, workflow: "legacy", repositoryFiles: filesFixture() }); await page.reload();
  await expect(tokenBadge(page)).toHaveText("Expired"); await expect(tokenField(page)).toBeVisible(); await expect(removeButton(page)).toBeVisible();
  await expect(setupPanel(page).getByRole("list", { name: "Steps to switch to one token" }).getByRole("listitem")).toHaveCount(4);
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
  await expect(row).toContainText("Your repository still has the earlier update workflows, which the LancerLogin launcher replaces.");
  await expect(row).toContainText(`adds v${bundledVersion}'s LancerLogin launcher workflow and removes 3 files it replaces`);
  await row.getByText("Files to add and remove").click();
  await expect(row.getByRole("listitem").filter({ hasText: "scripts/refresh-web-update-credential.mjs" })).toHaveText("scripts/refresh-web-update-credential.mjs (removed)");
  await expect(row.getByRole("listitem").filter({ hasText: "lancerlogin.yml" })).toHaveText(".github/workflows/lancerlogin.yml");
  // Missing permission: the refusal names it and lists the steps to add it.
  reply = { status: 403, json: { code: "repository_files_workflows_permission", error: "The dashboard update credential needs Workflows: Read and write." } };
  await row.getByRole("button", { name: "Update repository files" }).click();
  await expect(row.getByRole("alert")).toHaveText("The GitHub token needs Workflows: Read and write, because the updated files include workflows.");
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
  state.readiness = readiness({ repositoryFiles: filesFixture({ state: "permission_required", outdated: [], removed: undefined }) }); await page.reload();
  await expect(checksRow(page, "Repository workflow files").locator(".update-setup-badge")).toHaveText("Needs permission"); await openDiagnostics(page);
  await expect(checksRow(page, "Repository workflow files").locator(".update-setup-badge")).toHaveText("Needs permission");
  await expect(checksRow(page, "Repository workflow files")).toContainText("set Contents, Pull requests and Workflows to Read and write");
  state.readiness = readiness({ repositoryFiles: filesFixture({ state: "current", outdated: [], removed: undefined }) }); await page.reload();
  await expect(checksRow(page, "Repository workflow files").locator(".update-setup-badge")).toHaveText("Up to date");
  // Nothing fails: Diagnostics stays folded until opened.
  await expect(diagnostics(page)).not.toHaveAttribute("open", ""); await openDiagnostics(page);
  await expect(checksRow(page, "Repository workflow files").getByRole("button", { name: "Update repository files" })).toHaveCount(0);
  await expect(checksRow(page, "Repository workflow files").getByRole("button")).toHaveText(["Check again"]);
});

test("Check again rereads the repository files and refresh run rows, and returning to the tab checks unsettled rows again", async ({ page }) => {
  const state = await setup(page);
  const unsettled = onEarlierTokens({ refreshRun: runFixture({ state: "running", finishedAt: null }), repositoryFiles: filesFixture() });
  const settled = onEarlierTokens({ refreshRun: runFixture(), repositoryFiles: filesFixture({ state: "current", outdated: [], removed: undefined }) });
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
  state.readiness = onEarlierTokens({ dispatchCredential: { state: "missing", expiresAt: null }, refreshRun: runFixture({ state: "unknown", runUrl: null }), repositoryFiles: filesFixture({ state: "unknown", outdated: [] }) }); await page.reload();
  await expect(checksRow(page, "Repository workflow files").locator(".update-setup-badge")).toHaveText("Not checked"); await openDiagnostics(page);
  await expect(page.locator(".update-workflow-checks .update-setup-row")).toHaveCount(3);
  await expect(page.locator(".update-workflow-checks").getByRole("button", { name: "Check again" })).toHaveCount(0);
});

test("a status read answered after a check does not bring back the rows from before the check", async ({ page }) => {
  // Returning to the tab sends a status read and a check together. Here the status read carries the rows from before
  // the check and is answered after it, as one slow read does on a real installation.
  const state = await setup(page);
  const unsettled = onEarlierTokens({ refreshRun: runFixture({ state: "running", finishedAt: null }), repositoryFiles: filesFixture() });
  const settled = onEarlierTokens({ refreshRun: runFixture(), repositoryFiles: filesFixture({ state: "current", outdated: [], removed: undefined }) });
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

test("once a token is pasted, Diagnostics leaves out the latest credential refresh unless module changes still use the earlier token", async ({ page }) => {
  const state = await setup(page);
  // A failed refresh from before the token was pasted: nothing it refreshes is in use, so it neither shows nor opens Diagnostics.
  const current = filesFixture({ state: "current", outdated: [], removed: undefined });
  state.readiness = readiness({ refreshRun: runFixture({ state: "failed", reason: "unexplained" }), repositoryFiles: current });
  await page.goto("/settings/updates");
  await expect(checksRow(page, "Repository workflow files").locator(".update-setup-badge")).toHaveText("Up to date");
  await expect(diagnostics(page)).not.toHaveAttribute("open", ""); await openDiagnostics(page);
  await expect(page.locator(".update-workflow-checks .update-setup-row")).toHaveCount(2);
  await expect(page.locator(".update-workflow-checks [data-setup='refresh-run']")).toHaveCount(0);
  await expect(page.getByText("Latest credential refresh")).toHaveCount(0);
  // A pasted token without Contents leaves module changes on the earlier module token, which the refresh still installs.
  state.readiness = readiness({ credential: tokenState({ selection: "legacy" }), refreshRun: runFixture({ state: "failed", reason: "unexplained" }), repositoryFiles: current }); await page.reload();
  await expect(diagnostics(page)).toHaveAttribute("open", "");
  await expect(checksRow(page, "Latest credential refresh").locator(".update-setup-badge")).toHaveText("Failed");
  // An installation still on the earlier tokens keeps the row.
  state.readiness = onEarlierTokens({ refreshRun: runFixture(), repositoryFiles: current }); await page.reload(); await openDiagnostics(page);
  await expect(checksRow(page, "Latest credential refresh").locator(".update-setup-badge")).toHaveText("Succeeded");
});

test("the latest credential refresh failure is explained in plain words with a link to the run", async ({ page }, testInfo) => {
  const state = await setup(page);
  state.readiness = onEarlierTokens({ refreshRun: runFixture({ state: "failed", code: "dispatch_credential_access_denied", reason: "coded" }), repositoryFiles: filesFixture() });
  await page.goto("/settings/updates");
  const row = checksRow(page, "Latest credential refresh");
  await expect(diagnostics(page)).toHaveAttribute("open", "");
  await expect(row.locator(".update-setup-badge")).toHaveText("Failed");
  await expect(row.locator(".update-setup-badge")).toHaveAttribute("data-tone", "error");
  await expect(row).toContainText("LANCERLOGIN_WEB_UPDATE_TOKEN cannot read the deployment repository. Give the token access to this repository with Actions: Read and write, then run the workflow again.");
  await expect(row.getByRole("link", { name: "Open the run on GitHub" })).toHaveAttribute("href", `https://github.com/${repository}/actions/runs/41`);
  await expect(row.getByRole("link", { name: "Run Refresh web update credential" })).toHaveAttribute("href", `https://github.com/${repository}/actions/workflows/refresh-web-update-credential.yml`);
  // An earlier script's generic failure points to Update repository files, which sits right below.
  state.readiness = onEarlierTokens({ refreshRun: runFixture({ state: "failed", reason: "unexplained" }), repositoryFiles: filesFixture() }); await page.reload();
  await expect(row).toContainText("The run stopped without saying why. This usually means the repository runs an older copy of the refresh workflow. Use Update repository files below");
  const order = await page.locator(".update-workflow-checks .update-setup-row").evaluateAll((rows) => rows.map((element) => element.getAttribute("data-setup")));
  expect(order.indexOf("refresh-run")).toBeLessThan(order.indexOf("repository-files"));
  state.readiness = onEarlierTokens({ refreshRun: runFixture({ state: "failed", reason: "unreadable", failedStep: "Install the script's dependencies" }) }); await page.reload();
  await expect(row).toContainText("The run failed at the step \"Install the script's dependencies\". To see the reason here, add Checks: Read-only to the GitHub token");
  state.readiness = onEarlierTokens({ refreshRun: runFixture() }); await page.reload();
  await expect(row.locator(".update-setup-badge")).toHaveText("Succeeded");
  for (const width of [1280, 390]) for (const theme of ["light", "dark"]) {
    state.readiness = onEarlierTokens({ refreshRun: runFixture({ state: "failed", reason: "unexplained" }), repositoryFiles: filesFixture(), selectionCredential: { state: "missing", expiresAt: null } });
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

test("an installation on the launcher sees one workflow check, and one with no active workflow is pointed at the files it has", async ({ page }, testInfo) => {
  const state = await setup(page);
  // A new installation: created from the template with the LancerLogin workflow alone, the token pasted in Settings.
  state.readiness = readiness({ workflow: "launcher", repositoryFiles: filesFixture({ state: "current", outdated: [], removed: undefined }) });
  await page.goto("/settings/updates");
  await expect(setupPill(page)).toHaveText("Set up");
  await openDiagnostics(page);
  const rows = page.locator(".update-workflow-checks .update-setup-row");
  await expect(rows).toHaveCount(1);
  const files = checksRow(page, "Repository workflow files");
  await expect(files.locator(".update-setup-badge")).toHaveText("Up to date");
  await expect(files).toContainText(`The deployment repository's workflow files match v${bundledVersion}.`);
  await expect(files.getByRole("button")).toHaveText(["Check again"]);
  // Nothing names the earlier workflows, the two tokens or the three variables.
  await expect(page.getByText(/Update controller workflow|Latest credential refresh|Install or upgrade LancerLogin|Refresh web update credential|upgrade-web\.yml|provision-template|LANCERLOGIN_[A-Z_]+/)).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.screenshot({ path: testInfo.outputPath("updates-on-launcher.png"), fullPage: true });

  // An old installation with no active update workflow and no launcher: the repository still has the earlier files, so
  // the advice is to enable upgrade-web.yml (or take the launcher), and no link opens lancerlogin.yml, which it lacks.
  state.readiness = readiness({ workflow: "none", controller: "missing", repositoryFiles: filesFixture() }); await page.reload();
  const controller = checksRow(page, "Update controller workflow");
  await expect(controller.locator(".update-setup-badge")).toHaveText("Missing");
  await expect(controller).toContainText("upgrade-web.yml is missing or disabled in the deployment repository, or the GitHub token cannot read it. Enable it on GitHub, or use Update repository files below to add the LancerLogin workflow, which replaces it.");
  await expect(controller.getByRole("link", { name: "Open the update controller workflow" })).toHaveAttribute("href", `https://github.com/${repository}/actions/workflows/upgrade-web.yml`);
  await expect(page.locator("a[href$='/actions/workflows/lancerlogin.yml']")).toHaveCount(0);
  await expect(files.getByRole("button", { name: "Update repository files" })).toBeVisible();
  // Nothing says which files the repository has: neutral advice and the Actions page.
  state.readiness = readiness({ workflow: "none", controller: "missing", repositoryFiles: filesFixture({ state: "unknown", outdated: [], removed: undefined }) }); await page.reload();
  await expect(checksRow(page, "Update workflow")).toContainText("Open the repository's Actions page and enable the LancerLogin workflow, or the earlier upgrade-web.yml if the repository still has it.");
  await expect(checksRow(page, "Update workflow").getByRole("link", { name: "Open the deployment repository's Actions" })).toHaveAttribute("href", `https://github.com/${repository}/actions`);
  // (The mocked status supplies its own diagnostic link; no link the page builds for this repository names a workflow file.)
  await expect(page.locator(`a[href^='https://github.com/${repository}/actions/workflows/']`)).toHaveCount(0);
});

test("an earlier Worker secret set again in Cloudflare after it was marked removed is explained in one status line", async ({ page }) => {
  const state = await setup(page);
  state.readiness = notSetUp({ credential: { ...noToken, removed: true, ignoredSecrets: ["WEB_UPDATE_TOKEN"], ignoredAfter: "removal" } });
  await page.goto("/settings/updates");
  const line = tokenRow(page).locator(".update-token-ignored");
  await expect(line).toHaveText("Cloudflare has the earlier Worker secret WEB_UPDATE_TOKEN again, set after an Admin removed it here. LancerLogin does not use it; to set up updates, paste a token below. To remove the value, delete it from the API Worker in Cloudflare.");
  await expect(line).toHaveClass(/ui-status/); await expect(line).toHaveAttribute("role", "status");
  // After the installation was deleted, the next Admin is told that, not that someone removed it here.
  state.readiness = notSetUp({ credential: { ...noToken, ignoredSecrets: ["WEB_UPDATE_TOKEN", "MODULE_SELECTION_TOKEN"], ignoredAfter: "deletion" } }); await page.reload();
  await expect(line).toHaveText("Cloudflare has the earlier Worker secrets WEB_UPDATE_TOKEN and MODULE_SELECTION_TOKEN again, set after this installation's data was deleted. LancerLogin does not use them; to set up updates, paste a token below. To remove the values, delete them from the API Worker in Cloudflare.");
  // Nothing set again: no line.
  state.readiness = notSetUp({ credential: { ...noToken, removed: true } }); await page.reload();
  await expect(tokenBadge(page)).toHaveText("Not set up");
  await expect(line).toHaveCount(0);
});

test("Check again on the token says when only the workflow checks were read again", async ({ page }) => {
  const state = await setup(page);
  const saved = readiness({ credential: tokenState({ selection: "legacy", savedWithoutContents: true }) }); state.readiness = saved;
  await page.route("**/admin/web-updates/setup/recheck", (route) => route.fulfill({ json: { setup: saved, retryAfterMs: 30_000, tokenRetryAfterMs: 25_000 } }));
  await page.goto("/settings/updates");
  await tokenRow(page).getByRole("button", { name: "Check again", exact: true }).click();
  await expect(tokenRow(page).getByRole("status").filter({ hasText: "the token was checked moments ago" })).toHaveText(/^The workflow checks were read again, but the token was checked moments ago\. Check it again after .+\.$/);
});

test("Check again counts the Worker's delay from this browser's own clock, and a click that read nothing says so", async ({ page }) => {
  const state = await setup(page);
  const waitingSetup = readiness({ credential: tokenState({ selection: "legacy", savedWithoutContents: true }) }); state.readiness = waitingSetup;
  let rechecks = 0; let reply: object = { setup: waitingSetup, retryAfterMs: 3_000, throttled: true };
  await page.route("**/admin/web-updates/setup/recheck", (route) => { rechecks++; return route.fulfill({ json: reply }); });
  await page.goto("/settings/updates");
  const row = tokenRow(page);
  await row.getByRole("button", { name: "Check again", exact: true }).click();
  const waiting = row.getByRole("button", { name: /^Check again after / });
  await expect(waiting).toBeDisabled();
  await expect(row.getByRole("status").filter({ hasText: "GitHub was checked moments ago" })).toHaveText(/^GitHub was checked moments ago, so these are the latest results\. Check again after .+\.$/);
  expect(rechecks).toBe(1);
  // The delay runs out on this browser's clock: the button works again and the notice goes.
  await expect(row.getByRole("button", { name: "Check again", exact: true })).toBeEnabled({ timeout: 8_000 });
  await expect(row.getByText("GitHub was checked moments ago")).toHaveCount(0);
  // A click that did read something waits too, but says nothing about it.
  reply = { setup: waitingSetup, retryAfterMs: 3_000 };
  await row.getByRole("button", { name: "Check again", exact: true }).click();
  await expect(waiting).toBeDisabled();
  await expect(row.getByText("GitHub was checked moments ago")).toHaveCount(0);
  expect(rechecks).toBe(2);
});
