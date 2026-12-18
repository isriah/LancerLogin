import { expect, test, type Page } from "@playwright/test";
import { outreachSnapshot } from "./module-fixtures";
import { requireOutreachPlugin } from "./outreach-fixtures";
import { mockSetupStatus } from "./api-fixtures";

requireOutreachPlugin();

async function fixture(page: Page) {
  await page.clock.install({ time: new Date("2026-12-15T18:00:00Z") });
  const state = {
    settings: { enabled: false, postEvents: false, channelId: null as string | null, channelName: null as string | null, revision: 0, discordReady: true, problem: null as string | null },
    items: [
      { id: "old", memberName: "Test Student B", externalId: "TEST-B", activityTitle: "Test Outreach Toy Drive", activityId: "toys", serviceDate: "2026-12-12", checkedInAt: "09:02", startLocal: "09:00" },
      { id: "current", memberName: "Test Student With A Particularly Long Family Name", externalId: "TEST-A", activityTitle: "Test Outreach Robot Parade", activityId: "parade", serviceDate: "2026-12-15", checkedInAt: "09:07", startLocal: "09:05" },
    ],
    writes: [] as Array<{ method: string; path: string; body: unknown }>,
  };
  await page.route("**/platform/modules", route => route.fulfill({ json: outreachSnapshot() }));
  await page.route("**/auth/walkthroughs/*", route => route.fulfill({ json: { progress: { pageId: "outreach", version: 1, status: "completed", stepId: null } } }));
  await mockSetupStatus(page, { settings: { organizationName: "Synthetic Robotics", subtitle: "Member services", logoData: "", primaryColor: "#146c5b", secondaryColor: "#dba72d", appearance: "dark", logoBackdrop: "auto", lateScanMinutes: 30, discordContestWindowHours: 24 } });
  await page.route("**/module-setup/hour-tracking/rules", route => route.fulfill({ json: { values: { reportingDays: 30, reopenHours: 24, revision: 0 } } }));
  await page.route(/\/admin\/hours(?:\/.*)?(?:\?.*)?$/, async route => {
    const path = new URL(route.request().url()).pathname; const method = route.request().method(); const body = method === "GET" || method === "DELETE" ? undefined : route.request().postDataJSON();
    if (method !== "GET") state.writes.push({ method, path, body });
    if (path === "/admin/hours/context") return route.fulfill({ json: { reportingDays: 30, reopenHours: 24, revision: 0, timeZone: "America/New_York", today: "2026-12-15" } });
    if (path === "/admin/hours/publication-providers") return route.fulfill({ json: { google_calendar: true, discord: true } });
    if (path === "/admin/hours/public-form-settings") return route.fulfill({ json: { memberValidation: "off", revision: 0 } });
    if (path === "/admin/hours/check-in-settings/channels") return route.fulfill({ json: { channels: [{ id: "700000000000000001", name: "test-outreach" }, { id: "700000000000000002", name: "test-general" }] } });
    if (path === "/admin/hours/check-in-settings") {
      if (body) Object.assign(state.settings, body, { channelName: body.channelId ? "test-outreach" : null, revision: state.settings.revision + 1, problem: null });
      return route.fulfill({ json: state.settings });
    }
    const one = /^\/admin\/hours\/check-ins\/([^/]+)/.exec(path)?.[1];
    if (one) { state.items = state.items.filter(item => item.id !== one); return route.fulfill({ json: {} }); }
    if (path === "/admin/hours/check-ins") return route.fulfill({ json: { today: "2026-12-15", items: state.items } });
    return route.fulfill({ json: { items: [], nextCursor: null } });
  });
  return state;
}

for (const [name, viewport] of [["desktop", { width: 1280, height: 900 }], ["phone", { width: 375, height: 812 }]] as const) {
  test(`an Admin turns on Discord check-in and its channel post on ${name}`, async ({ page }, info) => {
    await page.setViewportSize(viewport); const state = await fixture(page);
    await page.goto("/settings/outreach-setup?section=general");
    const card = page.getByRole("region", { name: "Discord check-in" }); await expect(card.getByRole("button")).toBeDisabled();
    await expect(card.getByLabel("Post each event in a channel on its day")).toHaveCount(0);
    await card.getByLabel("Let members check in and out in Discord").check(); await card.getByLabel("Post each event in a channel on its day").check();
    await card.getByRole("combobox").selectOption({ label: "# test-outreach" });
    await info.attach("settings", { body: await card.screenshot({ path: info.outputPath("settings.png") }), contentType: "image/png" });
    await card.getByRole("button", { name: "Save Discord check-in" }).click(); await expect(card.getByText("Discord check-in saved.")).toBeVisible();
    expect(state.writes).toEqual([{ method: "PUT", path: "/admin/hours/check-in-settings", body: { enabled: true, postEvents: true, channelId: "700000000000000001", revision: 0 } }]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });

  test(`Staff finish or discard open check-ins on ${name}`, async ({ page }, info) => {
    await page.setViewportSize(viewport); const state = await fixture(page); await page.goto("/hours");
    const list = page.getByRole("region", { name: "Open check-ins" }); await expect(list.getByRole("article")).toHaveCount(2);
    const old = list.getByRole("article").filter({ hasText: "Test Student B" }); await expect(old.getByText("Didn't check out")).toBeVisible(); await expect(list.getByText("today at 9:07 AM")).toBeVisible();
    const top = async (target: ReturnType<typeof old.locator>) => { const box = (await target.boundingBox())!; return box.y + box.height / 2; };
    const [person, chip, finish, discard] = await Promise.all([old.locator("strong"), old.locator(".status-pill"), old.getByRole("button", { name: "Enter end time" }), old.getByRole("button", { name: "Discard" })].map(top));
    expect(Math.abs(finish! - discard!)).toBeLessThan(2); expect(Math.abs((name === "phone" ? person! : finish!) - chip!)).toBeLessThan(2);
    await info.attach("list", { body: await list.screenshot({ path: info.outputPath("list.png") }), contentType: "image/png" });
    await old.getByRole("button", { name: "Enter end time" }).click(); const dialog = page.getByRole("dialog"); await expect(dialog.getByText("Hours count from 9:00 AM.")).toBeVisible(); await expect(dialog.getByRole("button", { name: "Log hours" })).toBeDisabled();
    await info.attach("dialog", { body: await page.screenshot({ path: info.outputPath("dialog.png") }), contentType: "image/png" });
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await old.getByRole("button", { name: "Discard" }).click(); await dialog.getByRole("button", { name: "Discard check-in" }).click();
    await expect(page.getByText("Check-in discarded. No hours were logged.")).toBeVisible(); await expect(list.getByRole("article")).toHaveCount(1);
    expect(state.writes).toEqual([{ method: "DELETE", path: "/admin/hours/check-ins/old", body: undefined }]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}

test("the list is absent while nobody is checked in", async ({ page }) => {
  const state = await fixture(page); state.items = []; await page.goto("/hours");
  await expect(page.getByRole("heading", { name: "Outreach", exact: true })).toBeVisible(); await expect(page.getByRole("heading", { name: "Open check-ins" })).toHaveCount(0);
});
