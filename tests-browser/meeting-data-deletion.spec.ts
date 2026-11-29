import { expect, test } from "@playwright/test";

// Deleting a meeting's attendance data on request, and Shift-click range selection on the contest card. Every route the
// new controls call is answered here; the names and IDs are synthetic.
const counts = { deleted: false, scans: 0, corrections: 2, contests: 14, openContests: 9, notices: 14 };
const contest = (index: number, extra: Record<string, unknown> = {}) => ({ meetingId: "active-meeting", meetingTitle: "Build session", meetingStartsAt: "2026-09-03T20:00:00Z", memberId: `synthetic-${index}`, externalId: `SYN-${index}`, firstName: "Test Student", lastName: `${index}`, status: "open", createdAt: `2026-09-03T20:0${index}:00Z`, lifetimeContestCount: 1, hasPartialScan: false, rawScanStatus: "none", ...extra });

test("an Admin can delete a meeting together with its attendance data, after seeing the counts and typing DELETE", async ({ page }) => {
  const deletes: unknown[] = [];
  await page.route(/\/meetings\/active-meeting\/data(?:\?.*)?$/, (route) => route.fulfill({ json: counts }));
  await page.route(/\/meetings\/active-meeting$/, async (route) => {
    if (route.request().method() !== "DELETE") return route.continue();
    deletes.push(route.request().postDataJSON());
    await route.fulfill({ json: { deleted: 1, scope: "occurrence", dataDeleted: true } });
  });
  await page.goto("/meetings/active-meeting");
  await page.locator(".meeting-more-actions > summary").click(); await page.getByRole("button", { name: "Delete meeting", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Delete meeting" });
  // Unticked, the dialog is the one it always was.
  await expect(dialog.getByRole("button", { name: "Delete this meeting", exact: true })).toBeEnabled();
  await expect(dialog.getByLabel("Type DELETE to confirm")).toHaveCount(0);
  await dialog.getByRole("checkbox", { name: "Also delete this meeting's attendance data" }).check();
  // The fixture meeting belongs to a series, so the dialog counts this meeting and, below it, this and future ones.
  await expect(dialog.locator(".meeting-data-counts")).toHaveCount(2);
  await expect(dialog.locator(".meeting-data-counts").first().locator("li")).toHaveText(["0 scans and 2 corrections", "14 contests (9 still open)", "14 absence notices LancerLogin recorded"]);
  await expect(dialog.getByRole("status").filter({ hasText: "cannot be undone" })).toContainText("the meeting cannot be restored");
  const remove = dialog.getByRole("button", { name: "Delete this meeting and its data", exact: true });
  await expect(remove).toBeDisabled();
  await dialog.getByLabel("Type DELETE to confirm").fill("delete");
  await expect(remove).toBeDisabled();
  await dialog.getByLabel("Type DELETE to confirm").fill("DELETE");
  await remove.click();
  await expect(page).toHaveURL(/\/dashboard$/);
  const done = page.getByRole("status").filter({ hasText: "Build session was deleted with its attendance data. This cannot be undone." });
  await expect(done).toBeVisible();
  await expect(done.getByRole("button", { name: "Undo" })).toHaveCount(0);
  expect(deletes).toEqual([{ scope: "occurrence", deleteData: true, confirmation: "DELETE" }]);
  await done.getByRole("button", { name: "Dismiss" }).click();
  await expect(done).toHaveCount(0);
});

test("Shift-click selects every contest between two checkboxes, and clears a range the same way", async ({ page }) => {
  await page.route(/\/discord\/contests(?:\?.*)?$/, (route) => route.fulfill({ json: { contests: [0, 1, 2, 3, 4].map((index) => contest(index)) } }));
  await page.goto("/dashboard");
  await page.getByRole("button", { name: /attendance contests awaiting review/ }).click();
  const dialog = page.getByRole("dialog", { name: "Contests awaiting review" });
  const box = (index: number) => dialog.getByRole("checkbox", { name: `Select contest for Test Student ${index} at Build session` });
  const checked = async () => Promise.all([0, 1, 2, 3, 4].map((index) => box(index).isChecked()));
  await box(1).click();
  await box(3).click({ modifiers: ["Shift"] });
  expect(await checked()).toEqual([false, true, true, true, false]);
  await expect(dialog.getByRole("button", { name: "Accept 3 selected contests" })).toBeVisible();
  // A plain click changes one; Shift-click on an earlier row then clears back to it.
  await box(4).click();
  expect(await checked()).toEqual([false, true, true, true, true]);
  await box(2).click({ modifiers: ["Shift"] });
  expect(await checked()).toEqual([false, true, false, false, false]);
  // The keyboard works the same way: Shift+Space on a focused checkbox.
  await box(0).focus(); await page.keyboard.press("Shift+Space");
  expect(await checked()).toEqual([true, true, true, false, false]);
});

test("contests of a deleted meeting are listed apart, cannot be selected, and an Admin can delete that meeting's data from there", async ({ page }) => {
  let contests = [contest(0), contest(1, { meetingId: "gone-meeting", meetingTitle: "Phantom meeting", meetingDeleted: true }), contest(2, { meetingId: "gone-meeting", meetingTitle: "Phantom meeting", meetingDeleted: true })];
  const posts: unknown[] = [];
  await page.route(/\/discord\/contests(?:\?.*)?$/, (route) => route.fulfill({ json: { contests } }));
  await page.route("**/meetings/gone-meeting/data", (route) => route.fulfill({ json: { ...counts, deleted: true, contests: 2, openContests: 2 } }));
  await page.route("**/meetings/gone-meeting/delete-data", async (route) => { posts.push(route.request().postDataJSON()); contests = [contest(0)]; await route.fulfill({ json: { dataDeleted: true, removed: counts } }); });
  await page.goto("/dashboard");
  await page.getByRole("button", { name: /attendance contests awaiting review/ }).click();
  const dialog = page.getByRole("dialog", { name: "Contests awaiting review" });
  await expect(dialog.getByRole("checkbox", { name: /Select contest for/ })).toHaveCount(1);
  await expect(dialog.getByRole("checkbox", { name: "Select all 1 filtered contests" })).toBeVisible();
  const gone = dialog.getByRole("region", { name: "Contests of deleted meetings" });
  await expect(gone).toContainText("Phantom meeting"); await expect(gone).toContainText("Meeting deleted"); await expect(gone).toContainText("2 open contests");
  await gone.getByRole("button", { name: "Delete this meeting's data" }).click();
  await expect(gone.locator(".meeting-data-counts li").nth(1)).toHaveText("2 contests (2 still open)");
  const confirm = gone.getByRole("button", { name: "Delete this meeting's data" });
  await expect(confirm).toBeDisabled();
  await gone.getByLabel("Type DELETE to confirm").fill("DELETE");
  await confirm.click();
  await expect(dialog.getByRole("status").filter({ hasText: "The attendance data of Phantom meeting was deleted." })).toBeVisible();
  await expect(dialog).not.toContainText("Meeting deleted");
  expect(posts).toEqual([{ confirmation: "DELETE" }]);
});
