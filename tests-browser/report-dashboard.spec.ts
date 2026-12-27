import { expect, test, type Page, type Request } from "@playwright/test";
import { expectResponsiveFit } from "./api-fixtures";

type Stored = { layout: { version: 1; widgets: { id: string; type: string; title: string; width: number; height: number }[] }; errors: string[]; revision: number; updatedAt: string } | null;
/** The dashboard routes with the API's own rules: revisions, a personal copy over the team default, and Admin-only defaults. */
async function routeDashboards(page: Page, { personal = null, team = null, canSetDefault = true }: { personal?: Stored; team?: Stored; canSetDefault?: boolean } = {}) {
  const state = { personal, team, saves: [] as { method: string; path: string; body: any }[], refuse: undefined as undefined | { status: number; json: unknown } }; let revision = 100;
  await page.route(/\/reports\/dashboard(\/team)?(\?.*)?$/, async (route) => {
    const request = route.request(), url = new URL(request.url()), method = request.method(), key = url.pathname.endsWith("/team") ? "team" as const : "personal" as const;
    if (method === "OPTIONS") return route.continue();
    if (method !== "GET") {
      const body = method === "PUT" ? request.postDataJSON() : { revision: Number(url.searchParams.get("revision")) }; state.saves.push({ method, path: url.pathname, body });
      if (state.refuse) { const refuse = state.refuse; state.refuse = undefined; return route.fulfill(refuse); }
      if (body.revision !== (state[key]?.revision ?? 0)) return route.fulfill({ status: 409, json: { error: "This dashboard changed after you opened it. Reload and reapply your changes.", code: "report_dashboard_changed" } });
      state[key] = method === "PUT" ? { layout: body.layout, errors: [], revision: ++revision, updatedAt: "2026-10-01" } : null;
    }
    return route.fulfill({ json: { personal: state.personal, team: state.team, canSetDefault } });
  });
  return state;
}
const note = (id: string, title: string) => ({ id, type: "number", title, width: 4, height: 5, source: { type: "report", reportId: "deleted-report" }, measure: { calculate: "count" }, compare: false });
const stored = (...titles: string[]): Stored => ({ layout: { version: 1, widgets: titles.map((title, index) => note(`w${index}`, title)) }, errors: [], revision: 7, updatedAt: "2026-10-01" });
const titles = (page: Page) => page.locator(".dashboard-widget h2");
const customize = (page: Page) => page.getByRole("button", { name: "Customize", exact: true });

test("the built-in dashboard shows what needs action, shares requests, and fits every width", async ({ page }) => {
  await routeDashboards(page); const bodies: string[] = []; page.on("request", (request: Request) => { if (request.method() === "POST" && /\/reports\/(summary|query)$/.test(request.url())) bodies.push(request.url() + request.postData()); });
  await page.goto("/reports");
  await expect(titles(page)).toHaveText(["Below target", "Team attendance rate", "Attendance rate by week", "Upcoming meetings", "Highest attendance"]);
  await expect(page.getByRole("article", { name: "Team attendance rate" })).toContainText("50%");
  await expect(page.getByRole("article", { name: "Highest attendance" }).getByRole("link", { name: "Avery Stone" })).toHaveAttribute("href", "/roster/A-101");
  await expect(page.getByRole("table", { name: "Attendance rate by week" })).toContainText("60%");
  await expect(page.locator(".dashboard-overview")).not.toContainText("Loading"); expect(new Set(bodies).size).toBe(bodies.length);
  for (const width of [1440, 800, 750, 600, 390]) { await page.setViewportSize({ width, height: 900 }); await expectResponsiveFit(page, { controls: ".dashboard-overview button, .dashboard-overview select", scrollers: ".report-tabs, .dashboard-table" }); }
});

test("widgets are added, configured, moved, resized and removed, and only Save keeps them", async ({ page }) => {
  const state = await routeDashboards(page); await page.goto("/reports"); await customize(page).click();
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Add widget" }).click(); const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: /^Goal/ }).click(); await expect(dialog.getByRole("button", { name: "Add widget" })).toBeDisabled(); await expect(dialog.getByRole("status")).toHaveText("Enter a target above zero.");
  await dialog.getByLabel("Title").fill("Test goal"); await dialog.getByLabel("Target").fill("200"); await expect(dialog.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "25");
  await dialog.getByRole("button", { name: "Add widget" }).click(); await expect(dialog).toHaveCount(0); await expect(titles(page).last()).toHaveText("Test goal");
  // Only sources with dates can draw a line, and a longer type list never offers what can't work.
  await page.getByRole("button", { name: "Edit Test goal" }).click(); await dialog.getByRole("combobox", { name: "Type", exact: true }).selectOption("comparison"); await dialog.getByRole("combobox", { name: "Data", exact: true }).selectOption({ label: "Meetings" });
  await expect(dialog.getByRole("combobox", { name: "Date", exact: true })).toHaveValue("attendance.meeting.date"); await dialog.getByRole("combobox", { name: "Period", exact: true }).selectOption("all"); await expect(dialog.getByRole("combobox", { name: "Compare with", exact: true }).locator("option:not([disabled])")).toHaveCount(0);
  await dialog.getByRole("combobox", { name: "Period", exact: true }).selectOption("current_month"); await expect(dialog.getByRole("combobox", { name: "Compare with", exact: true }).locator("option:not([disabled])")).toHaveCount(2); await dialog.getByRole("button", { name: "Done" }).click();
  const grip = page.getByRole("button", { name: "Move Test goal", exact: true }); await grip.press("ArrowUp"); await expect(titles(page).nth(4)).toHaveText("Test goal"); await expect(grip).toBeFocused();
  const width = page.getByRole("separator", { name: "Width of Test goal" }), height = page.getByRole("separator", { name: "Height of Test goal" }); await width.press("ArrowRight"); await expect(width).toBeFocused(); await expect(width).toHaveAttribute("aria-valuetext", "75% of the row"); await height.press("ArrowDown"); await expect(height).toHaveAttribute("aria-valuenow", "10"); await page.getByRole("button", { name: "Remove Below target" }).click(); expect(state.saves).toEqual([]);
  await page.getByRole("button", { name: "Save", exact: true }).click(); await expect(page.getByText("Your dashboard is saved.")).toBeVisible();
  expect(state.saves).toHaveLength(1); expect(state.saves[0]!.body.revision).toBe(0); const saved = state.personal!.layout.widgets; expect(saved.map((widget) => widget.title)).toEqual(["Team attendance rate", "Attendance rate by week", "Upcoming meetings", "Test goal", "Highest attendance"]); expect(saved[3]).toMatchObject({ type: "comparison", width: 9, height: 10, against: "previous" });
  await customize(page).click(); await page.getByRole("button", { name: "Remove Test goal" }).click(); await page.getByRole("button", { name: "Cancel", exact: true }).click(); await expect(titles(page)).toHaveCount(5); expect(state.saves).toHaveLength(1);
});

test("dragging moves a widget, a border resizes both neighbors, and Escape puts everything back", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 }); const state = await routeDashboards(page); await page.goto("/reports"); await customize(page).click(); const card = (name: string) => page.getByRole("article", { name, exact: true }); const box = async (name: string) => (await card(name).boundingBox())!;
  await expect(page.locator(".dashboard-overview")).not.toContainText("Loading"); const rate = await box("Team attendance rate"), below = await box("Below target");
  const hold = async (name: string) => { const heading = (await card(name).locator("h2").boundingBox())!; await page.mouse.move(heading.x + 40, heading.y + 10); await page.mouse.down(); return heading; };
  const start = await hold("Team attendance rate"); await page.mouse.move(below.x + 60, start.y + 14, { steps: 6 }); await expect(page.locator('[data-held="move"]')).toHaveCount(1); await page.keyboard.press("Escape"); await page.mouse.up(); await expect(titles(page).first()).toHaveText("Below target"); expect((await box("Team attendance rate")).x).toBeCloseTo(rate.x, 0);
  await hold("Team attendance rate"); await page.mouse.move(below.x + 60, start.y + 14, { steps: 6 }); await page.mouse.up(); await expect(titles(page).first()).toHaveText("Team attendance rate"); expect((await box("Team attendance rate")).x).toBeCloseTo(below.x, 0);
  const border = async (name: string, by: [number, number]) => { const handle = page.getByRole("separator", { name, exact: true }); await handle.evaluate((element) => element.scrollIntoView({ block: "center", behavior: "instant" })); const at = (await handle.boundingBox())!; const x = at.x + at.width / 2, y = at.y + at.height / 2; await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + by[0], y + by[1], { steps: 6 }); await page.mouse.up(); };
  const column = ((await page.locator(".dashboard-grid").boundingBox())!.width + 16) / 12; await border("Width of Team attendance rate", [column * 2, 0]); await border("Height of Team attendance rate", [0, 80]);
  await page.getByRole("button", { name: "Save", exact: true }).click(); await expect(page.getByText("Your dashboard is saved.")).toBeVisible(); expect(state.personal!.layout.widgets.slice(0, 2)).toMatchObject([{ title: "Team attendance rate", width: 6, height: 11 }, { title: "Below target", width: 6, height: 9 }]);
  await expect(page.getByRole("separator")).toHaveCount(0); await expect(page.locator(".dashboard-grip")).toHaveCount(0);
});

test.describe("an unfolded phone", () => {
  test.use({ viewport: { width: 750, height: 832 }, isMobile: true, hasTouch: true });
  test("has side borders, and dropping a widget beside another puts both on one line", async ({ page }) => {
    const wide = stored("Test one", "Test two")!; wide.layout.widgets.forEach((widget) => { widget.width = 12; }); const state = await routeDashboards(page, { personal: wide }); await page.goto("/reports"); await customize(page).click();
    const box = async (name: string) => (await page.getByRole("article", { name, exact: true }).boundingBox())!; const session = await page.context().newCDPSession(page);
    const drag = async (from: { x: number; y: number }, to: { x: number; y: number }, release = true) => { const at = (x: number, y: number) => [{ x, y }]; await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(from.x, from.y) }); for (let step = 1; step <= 6; step += 1) await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(from.x + (to.x - from.x) * step / 6, from.y + (to.y - from.y) * step / 6) }); if (release) await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); };
    const one = await box("Test one"), grip = (await page.getByRole("button", { name: "Move Test two", exact: true }).boundingBox())!, start = { x: grip.x + 16, y: grip.y + 16 };
    // Straight up only reorders.
    await drag(start, { x: start.x, y: one.y + 30 }); await expect(titles(page)).toHaveText(["Test two", "Test one"]); expect((await box("Test two")).width).toBeCloseTo(one.width, 0);
    const lower = (await page.getByRole("button", { name: "Move Test one", exact: true }).boundingBox())!, upper = await box("Test two"); await drag({ x: lower.x + 16, y: lower.y + 16 }, { x: upper.x + upper.width * .85, y: upper.y + 60 }, false);
    await expect(page.locator('[data-held="move"]')).toHaveCSS("outline-style", "dashed"); await expect(page.locator(".dashboard-held-size")).toHaveText("50%"); await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    const [left, right] = [await box("Test two"), await box("Test one")]; expect(right.y).toBeCloseTo(left.y, 0); expect(right.width).toBeCloseTo(left.width, 0); expect(right.x).toBeGreaterThan(left.x + left.width);
    const handle = (await page.getByRole("separator", { name: "Width of Test two", exact: true }).boundingBox())!; expect(handle.width).toBeGreaterThanOrEqual(32); const middle = { x: handle.x + 8, y: handle.y + handle.height / 2 }; await drag(middle, { x: middle.x - (left.width + 16) / 3, y: middle.y });
    await page.getByRole("button", { name: "Save", exact: true }).click(); await expect(page.getByText("Your dashboard is saved.")).toBeVisible(); expect(state.personal!.layout.widgets).toMatchObject([{ title: "Test two", width: 4 }, { title: "Test one", width: 8 }]);
  });
});

test("a number fills its card, and charts show each exact value", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 }); await routeDashboards(page); await page.goto("/reports"); await expect(page.locator(".dashboard-overview")).not.toContainText("Loading");
  const space = page.locator(".dashboard-big-value"), value = space.locator("strong"); const [outer, inner] = [(await space.boundingBox())!, (await value.boundingBox())!];
  expect(Math.max(inner.width / outer.width, inner.height / outer.height)).toBeGreaterThan(.8); expect(inner.width).toBeLessThanOrEqual(outer.width + 1); expect(inner.height).toBeLessThanOrEqual(outer.height + 1);
  const chart = page.getByRole("group", { name: /^Attendance rate by week\./ }), tip = page.locator(".dashboard-tip"); await chart.scrollIntoViewIfNeeded(); const plot = (await chart.boundingBox())!; await page.mouse.move(plot.x + plot.width - 4, plot.y + 5); await expect(tip).toContainText("60%"); await expect(tip).toBeInViewport();
  await page.mouse.move(5, 5); await expect(tip).toHaveCount(0); await chart.press("ArrowRight"); await expect(tip).toBeVisible(); await expect(chart.locator("[data-active]")).toHaveCount(1); await page.keyboard.press("Escape"); await expect(tip).toHaveCount(0);
  const bars = page.getByRole("list", { name: /^Highest attendance\./ }); await bars.getByRole("listitem").first().hover(); await expect(tip).toContainText("Avery Stone");
});

test("a note, links and an activity feed show what their editor chose", async ({ page }) => {
  const state = await routeDashboards(page, { personal: stored("Test one") }); await page.goto("/reports"); await customize(page).click(); const dialog = page.getByRole("dialog"); const add = dialog.getByRole("button", { name: "Add widget" });
  const start = async (type: string) => { await page.getByRole("button", { name: "Add widget" }).click(); await dialog.getByRole("button", { name: new RegExp(`^${type}`) }).click(); };
  // A note is text and nothing else.
  const text = "<img src=x onerror=alert(1)> **Test**\nSecond line"; await start("Note"); await expect(add).toBeDisabled(); await dialog.getByLabel("Note", { exact: true }).fill(text); await add.click();
  const noteCard = page.getByRole("article", { name: "Note" }); await expect(noteCard.locator(".dashboard-note")).toHaveText(text, { useInnerText: true }); await expect(noteCard.locator("img")).toHaveCount(0);
  await start("Links"); await expect(dialog.getByRole("status")).toHaveText("Choose at least one page or report."); await dialog.getByRole("checkbox", { name: "Roster", exact: true }).check(); await dialog.getByRole("checkbox", { name: "Settings", exact: true }).check(); await add.click();
  await start("Activity feed"); await expect(dialog.getByRole("checkbox", { name: "Meetings added", exact: true })).toBeChecked(); await expect(dialog.getByRole("checkbox", { name: "Users and their access" })).not.toBeChecked(); await dialog.getByLabel("Entries").fill("5"); await add.click();
  const feed = page.getByRole("article", { name: "Activity feed" }); await expect(feed.getByRole("listitem")).toHaveCount(2); await expect(feed.getByRole("link")).toHaveAttribute("href", "/meetings/active-meeting");
  for (const width of [1280, 390]) { await page.setViewportSize({ width, height: 900 }); await expectResponsiveFit(page, { controls: ".dashboard-overview button, .dashboard-overview select", scrollers: ".report-tabs, .dashboard-table" }); }
  await page.getByRole("button", { name: "Save", exact: true }).click(); await expect(page.getByText("Your dashboard is saved.")).toBeVisible();
  expect(state.personal!.layout.widgets.slice(1)).toMatchObject([{ type: "note", text }, { type: "links", links: [{ type: "page", path: "/roster", label: "Roster" }, { type: "page", label: "Settings" }] }, { type: "activity", limit: 5, events: expect.arrayContaining(["meeting.added"]) }]);
  await page.getByRole("article", { name: "Links" }).getByRole("link", { name: "Roster" }).click(); await expect(page).toHaveURL(/\/roster$/);
});

test("leaving with unsaved changes asks first, and a conflicting save keeps them", async ({ page }) => {
  const state = await routeDashboards(page, { personal: stored("Test one", "Test two") }); await page.goto("/reports"); await customize(page).click(); await page.getByRole("button", { name: "Remove Test two" }).click();
  await page.getByRole("button", { name: "New report" }).click(); const dialog = page.getByRole("dialog", { name: "Save changes before leaving?" }); await expect(dialog).toContainText("Save this dashboard");
  await dialog.getByRole("button", { name: "Cancel" }).click(); await expect(page).toHaveURL(/\/reports$/); await expect(titles(page)).toHaveText(["Test one"]);
  state.personal!.revision = 8; await page.getByRole("button", { name: "Save", exact: true }).click(); await expect(page.getByRole("alert")).toContainText("changed after you opened it"); await expect(titles(page)).toHaveText(["Test one"]);
  await page.getByRole("button", { name: "New report" }).click(); await dialog.getByRole("button", { name: "Discard changes" }).click(); await expect(page).toHaveURL(/\/reports\/new$/);
});

test("an Admin sets the team default after confirming, and a private report in it is named", async ({ page }) => {
  const state = await routeDashboards(page, { personal: stored("Test mine") }); await page.goto("/reports"); await customize(page).click();
  state.refuse = { status: 400, json: { error: "The team default can only use shared reports", details: ["“Test private report” is private. Share it, or remove its widget or link."] } };
  const set = async () => { await page.getByRole("button", { name: "Set as team default" }).click(); const dialog = page.getByRole("alertdialog").or(page.getByRole("dialog")); await expect(dialog).toContainText("hasn't customized theirs"); await dialog.getByRole("button", { name: "Set as team default" }).click(); };
  await set(); await expect(page.locator(".dashboard-overview").getByRole("alert")).toContainText("“Test private report” is private."); expect(state.team).toBeNull();
  await set(); await expect(page.getByText("This is now the team default.")).toBeVisible(); expect(state.team!.layout.widgets[0]!.title).toBe("Test mine"); expect(state.personal!.revision).toBe(7);
});

test("an Operator follows the team default, can reset to it, and a missing report fails only its card", async ({ page }) => {
  const state = await routeDashboards(page, { personal: stored("Test mine"), team: stored("Test team one", "Test team two"), canSetDefault: false }); await page.goto("/reports");
  await expect(page.getByRole("article", { name: "Test mine" })).toContainText("This report isn't available."); await customize(page).click(); await expect(page.getByRole("button", { name: /team default$/ })).toHaveText(["Reset to team default"]);
  await page.getByRole("button", { name: "Reset to team default" }).click(); await page.getByRole("button", { name: "Reset dashboard" }).click();
  await expect(titles(page)).toHaveText(["Test team one", "Test team two"]); expect(state.saves).toEqual([{ method: "DELETE", path: expect.stringMatching(/\/reports\/dashboard$/), body: { revision: 7 } }]); await expect(customize(page)).toBeFocused();
});

test("one widget's failure leaves the others", async ({ page }) => {
  await routeDashboards(page); await page.route("**/reports/query", (route) => route.fulfill({ status: 503, json: { error: "Test failure" } })); await page.goto("/reports");
  await expect(page.getByRole("article", { name: "Below target" })).toContainText("This couldn't be loaded. Test failure"); await expect(page.getByRole("article", { name: "Team attendance rate" })).toContainText("50%");
});
