import { expect, test, type Page } from "@playwright/test";

// The Deleted meetings card on the Dashboard, under Calendar or Table (ledger N27). Every route it calls is answered here; the meetings,
// counts and IDs are synthetic.
const counts = (extra: Record<string, number> = {}) => ({ scans: 14, corrections: 1, contests: 0, openContests: 0, notices: 2, ...extra });
const meetingA = { id: "test-meeting-a", title: "Test Meeting A", startsAt: "2026-10-14T22:00:00.000Z", deletedAt: "2026-11-02T15:00:00.000Z", seriesId: null, counts: counts(), otherRecords: 1 };
const meetingB = { id: "test-meeting-b", title: "Test Meeting B", startsAt: "2026-10-21T22:00:00.000Z", deletedAt: "2026-11-02T15:00:00.000Z", seriesId: "test-series", counts: counts({ scans: 9, corrections: 0, contests: 1, openContests: 1, notices: 0 }) };

async function openTable(page: Page) {
  await page.goto("/dashboard");
  await page.getByRole("radio", { name: "Table" }).check();
}

test("an Admin sees deleted meetings that still have data, and deletes one meeting's data after typing DELETE", async ({ page }) => {
  let listed = [meetingA, meetingB]; const posts: unknown[] = [];
  await page.route(/\/meetings\/deleted-with-data(?:\?.*)?$/, (route) => route.fulfill({ json: { meetings: listed, more: false } }));
  await page.route(/\/meetings\/test-meeting-a\/data(?:\?.*)?$/, (route) => route.fulfill({ json: { deleted: true, ...meetingA.counts } }));
  await page.route("**/meetings/test-meeting-a/delete-data", async (route) => { posts.push(route.request().postDataJSON()); listed = [meetingB]; await route.fulfill({ json: { dataDeleted: true, removed: meetingA.counts } }); });
  await openTable(page);
  const card = page.getByRole("region", { name: "Deleted meetings" });
  await expect(card.locator("summary")).toHaveText("Deleted meetings (2)");
  const rows = card.locator(".deleted-meeting");
  await expect(rows.nth(0)).toContainText("Test Meeting A"); await expect(rows.nth(0)).toContainText("Oct 14, 2026"); await expect(rows.nth(0)).toContainText("Deleted Nov 2, 2026");
  await expect(rows.nth(0)).toContainText("14 scans, 1 correction, 2 absence notices, 1 other record");
  await expect(rows.nth(1).locator(".status-pill[data-tone=warning]")).toHaveText("1 open contest");
  await card.getByRole("button", { name: "Delete data of Test Meeting A, Oct 14, 2026" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete meeting data" });
  // Not part of a series: no choice of scope.
  await expect(dialog.getByRole("radio")).toHaveCount(0);
  await expect(dialog.locator(".meeting-data-counts li")).toHaveText(["14 scans and 1 correction", "0 contests", "2 absence notices LancerLogin recorded"]);
  await expect(dialog).toContainText("Also 1 other record: the anomaly report and the records of missed-meeting emails.");
  await expect(dialog.getByRole("status").filter({ hasText: "cannot be undone" })).toContainText("the meeting cannot be restored");
  const remove = dialog.getByRole("button", { name: "Delete this meeting's data" });
  await expect(remove).toBeDisabled();
  await dialog.getByLabel("Type DELETE to confirm").fill("delete"); await expect(remove).toBeDisabled();
  await dialog.getByLabel("Type DELETE to confirm").fill("DELETE"); await remove.click();
  await expect(dialog).toHaveCount(0);
  await expect(card.getByRole("status")).toHaveText("The attendance data of Test Meeting A was deleted.");
  await expect(card.locator("summary")).toHaveText("Deleted meetings (1)");
  expect(posts).toEqual([{ confirmation: "DELETE" }]);
});

test("for a series meeting the confirmation offers the whole series, with its combined counts, and repeats until none are left", async ({ page }) => {
  const posts: unknown[] = []; let calls = 0;
  await page.route(/\/meetings\/deleted-with-data(?:\?.*)?$/, (route) => route.fulfill({ json: { meetings: calls ? [meetingA] : [meetingA, meetingB], more: false } }));
  await page.route(/\/meetings\/test-meeting-b\/data(?:\?.*)?$/, (route) => route.fulfill({ json: new URL(route.request().url()).searchParams.get("scope") === "series"
    ? { deleted: true, scans: 40, corrections: 3, contests: 2, openContests: 1, notices: 5, meetings: 26 } : { deleted: true, ...meetingB.counts } }));
  await page.route("**/meetings/test-meeting-b/delete-data", async (route) => {
    posts.push(route.request().postDataJSON()); calls += 1;
    await route.fulfill({ json: calls === 1 ? { dataDeleted: true, scope: "series", meetings: 25, remaining: 1, removed: counts() } : { dataDeleted: true, scope: "series", meetings: 1, remaining: 0, removed: counts() } });
  });
  await openTable(page);
  await page.getByRole("region", { name: "Deleted meetings" }).getByRole("button", { name: /^Delete data of Test Meeting B/ }).click();
  const dialog = page.getByRole("dialog", { name: "Delete meeting data" });
  await expect(dialog.getByRole("radio", { name: "This meeting only" })).toBeChecked();
  await expect(dialog.locator(".meeting-data-counts li").first()).toHaveText("9 scans and 0 corrections");
  await dialog.getByRole("radio", { name: "Every deleted meeting in this series (26)" }).check();
  await expect(dialog.getByText("This removes, from 26 deleted meetings:")).toBeVisible();
  await expect(dialog.locator(".meeting-data-counts li")).toHaveText(["40 scans and 3 corrections", "2 contests (1 still open)", "5 absence notices LancerLogin recorded"]);
  await dialog.getByLabel("Type DELETE to confirm").fill("DELETE");
  await dialog.getByRole("button", { name: "Delete the series' data" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Deleted meetings" }).getByRole("status")).toHaveText("The attendance data of 26 deleted meetings in this series was deleted.");
  expect(posts).toEqual([{ confirmation: "DELETE", scope: "series" }, { confirmation: "DELETE", scope: "series" }]);
});

test("meetings the Dashboard can still Undo stay off the list until that Undo is gone", async ({ page }) => {
  const lists: string[] = [];
  page.on("dialog", (dialog) => void dialog.accept());
  await page.route(/\/meetings\/deleted-with-data(?:\?.*)?$/, (route) => { lists.push(new URL(route.request().url()).search); return route.fulfill({ json: { meetings: [meetingA], more: false } }); });
  await page.route("**/meetings/bulk-delete", (route) => route.fulfill({ json: { deleted: 1, deletion: { meetingIds: ["synthetic-deleted"], deletedAt: "2026-11-30T12:00:00.000Z" } } }));
  await openTable(page);
  await expect(page.getByRole("region", { name: "Deleted meetings" })).toBeVisible();
  await page.getByRole("checkbox", { name: /^Select / }).first().check();
  await page.getByRole("button", { name: /Delete selected/ }).click();
  await expect(page.getByRole("button", { name: "Undo" })).toBeVisible();
  await expect.poll(() => lists.at(-1)).toBe("?undoable=2026-11-30T12%3A00%3A00.000Z");
  expect(lists[0]).toBe("");
});

test("the card also shows under the Calendar view", async ({ page }) => {
  await page.route(/\/meetings\/deleted-with-data(?:\?.*)?$/, (route) => route.fulfill({ json: { meetings: [meetingA], more: false } }));
  await page.goto("/dashboard");
  await expect(page.getByRole("radio", { name: "Calendar" })).toBeChecked();
  await expect(page.getByRole("region", { name: "Meeting calendar" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Deleted meetings" }).locator("summary")).toHaveText("Deleted meetings (1)");
});

test("an Operator does not see the Deleted meetings card", async ({ page }) => {
  let asked = 0;
  await page.route("**/auth/session", (route) => route.fulfill({ json: { user: { id: "operator-1", role: "operator", debugMode: false } } }));
  await page.route(/\/meetings\/deleted-with-data(?:\?.*)?$/, (route) => { asked += 1; return route.fulfill({ json: { meetings: [meetingA], more: false } }); });
  await openTable(page);
  await expect(page.getByLabel("Search Meetings")).toBeVisible();
  await expect(page.getByRole("region", { name: "Deleted meetings" })).toHaveCount(0);
  expect(asked).toBe(0);
});
