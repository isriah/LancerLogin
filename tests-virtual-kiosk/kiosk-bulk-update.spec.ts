import { expect, test, type APIRequestContext, type BrowserContext, type Page } from "@playwright/test";
import { adminApi, kiosk, kioskReady, panelPost, reportRelease, status } from "./virtual-kiosk";

// Update all kiosks on the Kiosks page, against Virtual kiosks 1 and 2: both online, both on 2.0.0, and the stack's
// release feed offers 2.0.1 (scripts/virtual-kiosk/worker-entry.mjs). The page sends each kiosk the same install_latest
// command as its own Update kiosk button, one at a time (apps/dashboard/src/kiosk-bulk-update.ts).
test.describe.configure({ mode: "serial" });
const oldRelease = "2.0.0";
const newRelease = "2.0.1";
type Command = { id: string; type: string; createdAt: string; completedAt: string | null; success: number | null; resolutionStatus: string | null; resolvedReleaseVersion: string | null; resolvedAt: string | null };
const releasesBefore: (string | undefined)[] = [];

test.beforeAll(async ({ request }) => {
  for (const index of [0, 1]) releasesBefore[index] = (await kiosk(request, index)).release;
});
test.beforeEach(async ({ request }) => {
  for (const index of [0, 1]) {
    await kioskReady(request, 30_000, index);
    await panelPost(request, `/api/kiosks/${index}/system`, { nextUpdate: "install" });
    // Each scenario starts with both kiosks reporting 2.0.0 to the Worker, so the latest release is an upgrade for both.
    await reportRelease(request, oldRelease, index);
  }
});
test.afterAll(async ({ request }) => {
  for (const index of [0, 1]) {
    await panelPost(request, `/api/kiosks/${index}/system`, { nextUpdate: "install" });
    const before = releasesBefore[index];
    if (before && before !== (await kiosk(request, index)).release) { await kioskReady(request, 60_000, index); await reportRelease(request, before, index); }
  }
});

/** The install_latest commands the Worker has for a kiosk since `since`, oldest first. */
async function installCommands(request: APIRequestContext, kioskId: string, since: string): Promise<Command[]> {
  const api = await adminApi(request);
  const { commands } = await api.get(`/admin/kiosks/${encodeURIComponent(kioskId)}/commands`) as { commands: Command[] };
  return commands.filter((command) => command.type === "install_latest" && command.createdAt >= since).reverse();
}

/**
 * The two virtual kiosks in the order the Kiosks page lists them, which is the order Update all updates them in, each
 * with its panel index.
 */
async function updateOrder(request: APIRequestContext) {
  const virtual = await Promise.all([0, 1].map(async (index) => ({ index, ...(await kiosk(request, index)) })));
  const listed = ((await (await adminApi(request)).get("/admin/kiosks")).kiosks as { id: string }[]).map((item) => item.id);
  const ordered = virtual.filter((item) => listed.includes(item.kioskId!)).sort((a, b) => listed.indexOf(a.kioskId!) - listed.indexOf(b.kioskId!));
  expect(ordered).toHaveLength(2);
  return ordered as [typeof virtual[number], typeof virtual[number]];
}

/** Signs the browser in as the virtual Admin and opens the Kiosks page with both kiosks listed. */
async function openKiosksPage(page: Page, context: BrowserContext, request: APIRequestContext) {
  const { dashboardUrl } = await status(request);
  expect(dashboardUrl).toBeTruthy();
  const api = await adminApi(context.request, { signIn: true });
  // The Kiosks page walkthrough would otherwise offer itself over the page.
  const { progress } = await api.get("/auth/walkthroughs/kiosks") as { progress: { version: number } };
  await api.patch("/auth/walkthroughs/kiosks", { version: progress.version, status: "dismissed", stepId: null });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${dashboardUrl}/kiosks`);
  await expect(page.getByRole("heading", { name: "Kiosks", exact: true, level: 1 })).toBeVisible({ timeout: 30_000 });
  const updateAll = page.getByRole("button", { name: "Update all kiosks (2)" });
  await expect(updateAll).toBeVisible({ timeout: 30_000 });
  return updateAll;
}

async function startUpdateAll(page: Page, updateAll: ReturnType<Page["getByRole"]>) {
  const confirmation = new Promise<string>((resolveDialog) => page.once("dialog", (dialog) => { resolveDialog(dialog.message()); void dialog.accept(); }));
  await updateAll.click();
  expect(await confirmation).toMatch(new RegExp(`^Update 2 kiosks to ${newRelease.replace(/\./g, "\\.")}, one at a time\\?`));
}

test("Update all kiosks updates both kiosks one at a time, starting the second only once the first reports the new release", async ({ page, context, request }, testInfo) => {
  const [first, second] = await updateOrder(request);
  const since = new Date(Date.now() - 1_000).toISOString();
  const updateAll = await openKiosksPage(page, context, request);
  await page.screenshot({ path: testInfo.outputPath("update-all-kiosks.png") });
  await startUpdateAll(page, updateAll);
  const notice = page.locator(".kiosk-notice");
  await expect(page.getByRole("button", { name: "Updating kiosks…" })).toBeDisabled();
  await expect(notice).toHaveText(`Updating kiosk 1 of 2: ${first.name}. The next one starts when it is back on ${newRelease}.`, { timeout: 20_000 });

  // The first kiosk installs the update, restarts and reports 2.0.1; only then does the second get its command.
  await expect.poll(async () => (await installCommands(request, second.kioskId!, since)).length, { timeout: 120_000 }).toBe(1);
  const [firstCommand] = await installCommands(request, first.kioskId!, since);
  const [secondCommand] = await installCommands(request, second.kioskId!, since);
  expect(firstCommand).toMatchObject({ success: 1, resolutionStatus: "succeeded", resolvedReleaseVersion: newRelease });
  // The Worker stores the release a kiosk reports and resolves its update in the same heartbeat (resolvedAt), so the
  // second command was queued after the first kiosk was back on the new release.
  expect(Date.parse(secondCommand!.createdAt)).toBeGreaterThanOrEqual(Date.parse(firstCommand!.resolvedAt!));
  await expect(notice).toHaveText(`Updating kiosk 2 of 2: ${second.name}. The next one starts when it is back on ${newRelease}.`);

  await expect(notice).toHaveText(`Updated ${first.name}, ${second.name}. Every kiosk is on ${newRelease}.`, { timeout: 120_000 });
  await expect(notice).toHaveAttribute("data-tone", "success");
  for (const { index } of [first, second]) expect((await kiosk(request, index)).release).toBe(newRelease);
  const api = await adminApi(request);
  const records = (await api.get("/admin/kiosks")).kiosks as { id: string; releaseVersion: string }[];
  expect(records.filter((item) => [first.kioskId, second.kioskId].includes(item.id)).map((item) => item.releaseVersion)).toEqual([newRelease, newRelease]);
  expect(await installCommands(request, first.kioskId!, since)).toHaveLength(1);
  // Nothing is left to update, so the button is gone.
  await expect(page.getByRole("button", { name: /^Update all kiosks/ })).toHaveCount(0);
});

test("Update all kiosks stops at a kiosk that does not come back on the new release, and never starts the next", async ({ page, context, request }) => {
  const [first, second] = await updateOrder(request);
  // The first kiosk's update fails, so it keeps reporting 2.0.0.
  await panelPost(request, `/api/kiosks/${first.index}/system`, { nextUpdate: "fail" });
  const since = new Date(Date.now() - 1_000).toISOString();
  // The page's clock runs at normal speed until the scenario moves it on: the run waits up to ten minutes per kiosk.
  await page.clock.install();
  const updateAll = await openKiosksPage(page, context, request);
  await startUpdateAll(page, updateAll);
  const notice = page.locator(".kiosk-notice");
  await expect(notice).toHaveText(`Updating kiosk 1 of 2: ${first.name}. The next one starts when it is back on ${newRelease}.`, { timeout: 20_000 });
  await expect.poll(async () => (await installCommands(request, first.kioskId!, since))[0]?.success ?? null, { timeout: 60_000 }).toBe(0);

  // Ten minutes pass in the page without the first kiosk reporting 2.0.1.
  await page.clock.fastForward("10:00");
  const stopped = `Update all stopped at ${first.name}: It did not report the new release within 10 minutes. Not started: ${second.name}.`;
  await expect(notice).toHaveText(stopped, { timeout: 30_000 });
  await expect(notice).toHaveAttribute("data-tone", "error");
  // The page's 30-second refresh leaves the result on screen.
  const refreshed = page.waitForResponse((response) => response.request().method() === "GET" && new URL(response.url()).pathname.endsWith("/admin/kiosks"));
  await page.clock.fastForward(31_000);
  await refreshed;
  await page.waitForTimeout(500);
  await expect(notice).toHaveText(stopped);

  expect(await installCommands(request, second.kioskId!, since)).toEqual([]);
  expect(await installCommands(request, first.kioskId!, since)).toHaveLength(1);
  for (const { index } of [first, second]) expect((await kiosk(request, index)).release).toBe(oldRelease);
});
