import { expect, test, type Page } from "@playwright/test";
import { dashboardConformanceReferences } from "../apps/dashboard/src/design-conformance";
import { mockSetupStatus } from "./api-fixtures";
async function setup(page: Page, installed = "1.2.6", setting = { channel: "stable", revision: 0 }) {
  const writes: unknown[] = []; const prepares: string[] = [];
  await mockSetupStatus(page, { settings: { organizationName: "Example team", timeZone: "UTC", primaryColor: dashboardConformanceReferences.brand.primary, secondaryColor: dashboardConformanceReferences.brand.secondary, appearance: "dark", logoBackdrop: "auto" } });
  await page.route("**/admin/update-channel", async (route) => {
    if (route.request().method() === "PUT") {
      const input = route.request().postDataJSON(); writes.push(input);
      // Like the API, a save that names an older revision is refused instead of overwriting another session's change.
      if (input.revision !== setting.revision) return route.fulfill({ status: 409, json: { code: "channel_changed", error: "The update channel changed in another session. Reload its setting." } });
      if (input.channel === "beta" && input.betaConfirmed !== true) return route.fulfill({ status: 400, json: { code: "beta_confirmation_required", error: "Confirm that beta releases may be unstable and cannot be automatically downgraded." } });
      setting.channel = input.channel; setting.revision++;
    }
    await route.fulfill({ json: setting });
  });
  await page.route("**/admin/update-info", (route) => route.fulfill({ json: { releaseVersion: installed, workflowUrl: "https://github.example.test/actions/workflows/upgrade-web.yml" } }));
  await page.route("**/__lancerlogin-release", (route) => route.fulfill({ json: { releaseVersion: installed } }));
  await page.route("**/admin/kiosks", (route) => route.fulfill({ json: { kiosks: [] } }));
  await page.route("**/admin/releases/latest", (route) => route.fulfill({ json: { channel: setting.channel, fresh: true, checkedAt: Date.now(), attemptedAt: Date.now(), release: { tag_name: setting.channel === "beta" ? "v2.0.0-beta.1" : "v1.2.6", draft: false, prerelease: setting.channel === "beta", body: setting.channel === "beta" ? "Example beta notes" : "Example stable notes" } } }));
  await page.route("**/admin/web-updates/prepare", async (route) => { prepares.push(route.request().method()); await route.fulfill({ status: 503, json: { code: "controller_upgrade_required" } }); });
  return { setting, writes, prepares };
}
const track = (page: Page) => page.getByLabel("Track", { exact: true });
const confirmBeta = async (page: Page) => { await page.getByRole("checkbox", { name: /I understand beta/ }).check(); await page.getByRole("button", { name: "Switch to Beta" }).click(); };
const updateAction = (page: Page) => page.getByRole("button", { name: /^Update to / });

test("track selection requires consent, starts no update and never offers a downgrade on opt-out", async ({ page }) => {
  const state = await setup(page, "2.0.0-beta.1"); await page.goto("/settings/updates");
  const select = track(page);
  await expect(select).toHaveValue("stable"); await expect(page.getByRole("article").filter({ has: page.getByRole("heading", { name: "Update track" }) })).toHaveCount(0);
  await expect(updateAction(page)).toHaveCount(0);
  // Beta waits for the acknowledgement; nothing is saved until Switch to Beta.
  await select.selectOption("beta");
  const confirm = page.getByRole("group", { name: "Switch to the Beta track?" });
  await expect(confirm.getByRole("checkbox", { name: /I understand beta/ })).toBeFocused();
  await expect(confirm.getByRole("button", { name: "Switch to Beta" })).toBeDisabled(); expect(state.writes).toEqual([]);
  await confirm.getByRole("button", { name: "Cancel" }).click(); await expect(select).toHaveValue("stable"); await expect(select).toBeFocused(); await expect(confirm).toHaveCount(0);
  await select.selectOption("beta"); await confirmBeta(page);
  await expect(page.getByText("Update track set to Beta. No update was started; checking for updates again.")).toBeVisible();
  expect(state.writes).toEqual([{ channel: "beta", revision: 0, betaConfirmed: true }]); expect(state.prepares).toEqual([]);
  // The installed beta is the newest beta: its notes sit under Details.
  await expect(page.locator(".web-update-pill")).toHaveText("Up to date");
  await page.locator(".web-update-details > summary").click(); await expect(page.getByText("Example beta notes")).toBeVisible();
  // Returning to Stable saves at once, and an older stable release is never offered.
  await select.selectOption("stable");
  await expect(page.locator(".web-update-relation")).toHaveText("No newer release on Stable. The newest Stable release, 1.2.6, is older than this installation.");
  expect(state.writes).toEqual([{ channel: "beta", revision: 0, betaConfirmed: true }, { channel: "stable", revision: 1, betaConfirmed: false }]);
  await expect(page.getByText("Example stable notes")).toHaveCount(0);
  await expect(updateAction(page)).toHaveCount(0);
  const namespaces = await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith("lancerlogin-release-cache-v3:")));
  expect(namespaces.sort()).toEqual(["lancerlogin-release-cache-v3:beta", "lancerlogin-release-cache-v3:stable"]);
  expect(state.prepares).toEqual([]);
});
test("other tabs refresh server settings without accepting browser authority, and a stale save is refused", async ({ page, context }) => {
  const first = await setup(page);
  const other = await context.newPage(); const second = await setup(other, "1.2.6", first.setting);
  await page.goto("/settings/updates"); await other.goto("/settings/updates");
  const choice = track(other); const notice = other.locator(".update-track-notice");
  await expect(choice).toHaveValue("stable");
  await page.evaluate(() => localStorage.setItem("lancerlogin-update-channel-notice", "beta"));
  await expect(choice).toHaveValue("stable"); expect(first.setting.channel).toBe("stable");
  await track(page).selectOption("beta"); await confirmBeta(page);
  await expect(choice).toHaveValue("beta"); await expect(notice).toHaveText("The installation update track changed to Beta in another session.");
  await expect(other.locator(".web-update-details")).toBeVisible();
  // Another session changed the setting without telling this tab: its save names an older revision and is refused.
  first.setting.revision++;
  await choice.selectOption("stable");
  await expect(notice).toHaveText("The update channel changed in another session. Reload its setting.");
  await expect(notice).toHaveAttribute("data-tone", "error");
  await expect(choice).toHaveValue("beta"); expect(first.setting.channel).toBe("beta");
  expect(second.writes).toEqual([{ channel: "stable", revision: 1, betaConfirmed: false }]);
  // The refused save reread the setting, so choosing again saves against the current revision.
  await choice.selectOption("stable"); await expect(notice).toContainText("Update track set to Stable");
  expect(second.writes.at(-1)).toEqual({ channel: "stable", revision: 2, betaConfirmed: false });
  // A Beta choice waiting for its acknowledgement is flagged when another session changes the track meanwhile.
  await choice.selectOption("beta");
  first.setting.revision++;
  await page.evaluate(() => localStorage.setItem("lancerlogin-update-channel-notice", crypto.randomUUID()));
  await expect(notice).toHaveText("The installation update track changed. Review your selection before saving.");
  await expect(choice).toHaveValue("beta");
  await other.getByRole("button", { name: "Cancel" }).click(); await expect(choice).toHaveValue("stable");
  expect(second.writes).toHaveLength(2);
  expect([...first.prepares, ...second.prepares]).toEqual([]);
});
test("beta option reveals matching notes and preserves backup-first and controller bootstrap errors", async ({ page }) => {
  const state = await setup(page); await page.goto("/settings/updates");
  await track(page).selectOption("beta"); await confirmBeta(page);
  const prepare = page.getByRole("button", { name: "Update to 2.0.0-beta.1" }); await expect(prepare).toBeEnabled();
  await expect(page.locator(".web-update-pill")).toHaveText("Update available");
  await expect(page.getByText("Example beta notes")).toBeVisible(); await prepare.click();
  await expect(page.getByText(/Beta updates need a newer update workflow than this repository.s upgrade-web\.yml/)).toBeVisible();
  await expect(page.locator(".web-update-pill")).toHaveText("Needs attention");
  expect(state.prepares).toEqual(["POST"]);
});
test("track controls sit beside Check for updates and use shared branded styles, square checkboxes and keyboard focus at desktop/mobile", async ({ page }) => {
  await setup(page);
  for (const theme of ["light", "dark"]) for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.addInitScript((theme) => localStorage.setItem("lancerlogin-theme", theme), theme);
    await page.goto("/settings/updates");
    await expect(page.locator(".app")).toHaveAttribute("data-theme", theme);
    const select = track(page); const check = page.getByRole("button", { name: "Check for updates", exact: true });
    await expect(select).toHaveAttribute("aria-describedby", "update-track-help");
    await expect(page.locator("#update-track-help")).toHaveText("Stable is recommended; Beta also offers beta releases. Changing tracks installs nothing and checks again; returning to Stable never downgrades.");
    if (width === 1280) { const a = (await select.boundingBox())!; const b = (await check.boundingBox())!; expect(Math.abs((a.y + a.height / 2) - (b.y + b.height / 2))).toBeLessThan(4); expect(a.x).toBeLessThan(b.x); }
    await select.selectOption("beta");
    const confirm = page.getByRole("group", { name: "Switch to the Beta track?" });
    const checkbox = confirm.getByRole("checkbox"); await checkbox.check(); const save = confirm.getByRole("button", { name: "Switch to Beta" }); await expect(save).toBeEnabled(); await checkbox.focus(); await page.keyboard.press("Tab"); await expect(save).toBeFocused();
    const styles = await save.evaluate((element) => {
      const actual = getComputedStyle(element); const probe = document.createElement("span"); probe.style.color = "var(--on-primary)"; probe.style.backgroundColor = "var(--primary)"; probe.style.borderRadius = "var(--radius-control)"; element.append(probe); const expected = getComputedStyle(probe);
      const result = { background: actual.backgroundColor === expected.backgroundColor, color: actual.color === expected.color, radius: actual.borderRadius === expected.borderRadius, focus: actual.outlineStyle, height: element.getBoundingClientRect().height }; probe.remove(); return result;
    });
    expect(styles).toMatchObject({ background: true, color: true, radius: true }); expect(styles.focus).not.toBe("none"); expect(styles.height).toBeGreaterThanOrEqual(44);
    const box = await checkbox.boundingBox(); expect(box!.width).toBeCloseTo(box!.height);
    expect(await select.evaluate((element) => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    expect(await check.evaluate((element) => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.screenshot({ path: test.info().outputPath(`track-${theme}-${width}.png`) });
  }
});

test("while an update is prepared, changing the track asks first and says the prepared update is cancelled", async ({ page }) => {
  const { writes } = await setup(page, "2.0.0-beta.1", { channel: "beta", revision: 3 });
  const prepared = { requestId: "11111111-1111-4111-8111-111111111111", targetTag: "v2.0.0-beta.2", targetCommit: "a".repeat(40), releaseNotes: "Example notes.", releaseUrl: "https://github.example.test/releases/v2.0.0-beta.2", previousVersion: "2.0.0-beta.1", state: "prepared", stage: "backup", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(), updatedAt: new Date().toISOString(), backupExported: false, maintenance: false, errorCode: null, runUrl: null, reloadReady: false };
  await page.route("**/admin/web-updates/status", (route) => route.fulfill({ json: { releaseVersion: "2.0.0-beta.1", workflowUrl: "https://github.example.test/actions/workflows/upgrade-web.yml", request: prepared, activeRequest: prepared, latestCompletedRequest: null } }));
  await page.goto("/settings/updates");
  await expect(track(page)).toHaveValue("beta");
  await expect(page.getByRole("status").filter({ hasText: /prepared|Download|backup/i }).first()).toBeVisible();
  // One arrow key changes a closed select, so the change must not save by itself here.
  await track(page).selectOption("stable");
  const confirm = page.getByRole("group", { name: "Switch to the Stable track?" });
  await expect(confirm).toContainText("Changing tracks cancels a prepared update");
  expect(writes).toEqual([]);
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toHaveCount(0); await expect(track(page)).toHaveValue("beta"); await expect(track(page)).toBeFocused();
  expect(writes).toEqual([]);
  await track(page).selectOption("stable");
  await page.getByRole("button", { name: "Switch to Stable" }).click();
  await expect(track(page)).toHaveValue("stable");
  expect(writes).toEqual([{ channel: "stable", revision: 3, betaConfirmed: false }]);
});
