import { expect, test, type Page } from "@playwright/test";
import { dashboardConformanceReferences } from "../apps/dashboard/src/design-conformance";
import { expectOpensRealTab } from "./new-tab";
import { mockSession, mockSetupStatus } from "./api-fixtures";

async function memberFixture(page: Page, role: "admin" | "operator" = "admin") {
  const member = { id: "member-1", memberId: "A-101", firstName: "Avery", lastName: "Stone", email: "avery@example.test", active: 1, attendanceRequiredFrom: "2026-01-01" };
  const state = {
    writes: [] as Array<{ path: string; body: Record<string, unknown> }>,
    reads: 0,
    history: [
      { meetingId: "meeting-one", title: "Completed build session", startsAt: "2026-09-01T18:00:00Z", endsAt: "2026-09-01T20:00:00Z", checkedInAt: "2026-09-01T18:05:00Z" as string | undefined, checkedOutAt: undefined as string | undefined, disposition: "absent", reason: "", audience: "All", eligibility: "required", policy: "standard" },
      { meetingId: "meeting-two", title: "Another completed meeting", startsAt: "2026-09-02T18:00:00Z", endsAt: "2026-09-02T20:00:00Z", checkedInAt: "2026-09-02T18:00:00Z" as string | undefined, checkedOutAt: "2026-09-02T20:00:00Z" as string | undefined, disposition: "present", reason: "", audience: "All", eligibility: "required", policy: "standard" },
    ],
  };
  await mockSetupStatus(page, { settings: { organizationName: "Reference Arts Collective", subtitle: "Shared operations", primaryColor: dashboardConformanceReferences.brand.primary, secondaryColor: dashboardConformanceReferences.brand.secondary, appearance: "dark", logoBackdrop: "auto", lateScanMinutes: 30 } });
  await mockSession(page, role, { debugMode: false });
  await page.route("**/labels", route => route.fulfill({ json: { labels: [], history: [], periods: [], today: "2026-09-25" } }));
  await page.route("**/admin/members/A-101/history", route => {
    state.reads += 1;
    const attended = state.history.filter(row => row.disposition === "present").length;
    return route.fulfill({ json: { member, labels: [], labelHistory: [], meanAnomalyMinutes: null, attendancePolicy: { currentLabelIds: [], currentCompliances: [], regularAttendance: { rate: attended * 50, from: "2026-01-01", to: "2026-09-25" }, belowTargetWeeks: [], historySummaries: [] }, history: state.history } });
  });
  for (const path of ["/attendance/corrections", "/attendance/cleanup"]) {
    await page.route("**" + path, route => {
      expect(route.request().method()).toBe("POST");
      const body = route.request().postDataJSON();
      state.writes.push({ path, body });
      expect(body.memberId).toBe(member.id);
      const row = state.history.find(item => item.meetingId === body.meetingId)!;
      expect(row).toBeDefined();
      row.disposition = path.endsWith("cleanup") ? "absent" : body.disposition;
      row.reason = path.endsWith("cleanup") ? "" : body.reason;
      if (path.endsWith("cleanup")) { row.checkedInAt = undefined; row.checkedOutAt = undefined; }
      return route.fulfill({ json: { cleared: 1 } });
    });
  }
  return state;
}

function historyRow(page: Page, title = "Completed build session") {
  return page.getByRole("table", { name: "Complete attendance history" }).getByRole("row").filter({ hasText: title });
}

test("member history applies meeting status actions and refreshes outcomes and profile rates", async ({ page }) => {
  const state = await memberFixture(page);
  await page.goto("/roster/A-101");
  const row = historyRow(page);
  await row.locator("summary").click();
  await expect(row.getByRole("button", { name: "Absent", exact: true })).toBeDisabled();
  await expect(page.locator(".member-profile-details")).toContainText("50%");
  const initialReads = state.reads;
  // One click saves with no prompt (N47); a browser dialog here would fail the test.
  const prompts: string[] = []; const noPrompt = (dialog: { message(): string; dismiss(): Promise<void> }) => { prompts.push(dialog.message()); void dialog.dismiss(); };
  page.on("dialog", noPrompt);
  await row.getByRole("button", { name: "Present", exact: true }).click();
  await expect(row.getByRole("status")).toHaveText("Marked present. Add a note");
  await expect(row.getByRole("button", { name: "Present", exact: true })).toBeDisabled();
  await expect(page.locator(".member-profile-details")).toContainText("100%");

  expect(state.writes).toHaveLength(1);
  await row.getByRole("button", { name: "Excuse", exact: true }).click();
  await expect(row.getByRole("status")).toHaveText("Marked excused. Add a note");
  expect(state.writes).toHaveLength(2);
  // The note is added afterwards: Escape leaves it out, Enter saves it as the reason.
  await row.getByRole("button", { name: "Add a note" }).click();
  const note = row.getByRole("textbox", { name: "Note for marking Avery excused in Completed build session" });
  await expect(note).toBeFocused();
  await note.fill("Not saved"); await note.press("Escape");
  await expect(note).toHaveCount(0);
  expect(state.writes).toHaveLength(2);
  await row.getByRole("button", { name: "Add a note" }).click();
  await note.fill("School event"); await note.press("Enter");
  await expect(row.getByRole("status")).toHaveText("Marked excused. Edit note");
  expect(state.writes).toHaveLength(3);
  await expect(row.locator(".member-history-outcome")).toContainText("School event");
  await expect(row.getByRole("button", { name: "Excuse", exact: true })).toBeDisabled();
  await row.getByRole("button", { name: "Absent", exact: true }).click();
  await expect(row.getByRole("status")).toHaveText("Marked absent. Add a note");
  expect(prompts).toEqual([]);
  page.off("dialog", noPrompt);

  page.once("dialog", dialog => { expect(dialog.message()).toContain("Completed build session"); return dialog.dismiss(); });
  await row.getByRole("button", { name: "Clear", exact: true }).click();
  expect(state.writes).toHaveLength(4);
  page.once("dialog", dialog => dialog.accept());
  await row.getByRole("button", { name: "Clear", exact: true }).click();
  await expect(row.getByRole("status")).toHaveText("Attendance records cleared.");
  await expect(row.locator(".member-history-check-in")).toHaveText("Not recorded");
  await expect(row.locator(".member-history-check-out")).toHaveText("Not recorded");
  await expect(historyRow(page, "Another completed meeting").locator(".attendance-state")).toHaveText("present");
  expect(state.writes).toEqual([
    { path: "/attendance/corrections", body: { memberId: "member-1", meetingId: "meeting-one", disposition: "present", reason: "" } },
    { path: "/attendance/corrections", body: { memberId: "member-1", meetingId: "meeting-one", disposition: "excused", reason: "" } },
    { path: "/attendance/corrections", body: { memberId: "member-1", meetingId: "meeting-one", disposition: "excused", reason: "School event" } },
    { path: "/attendance/corrections", body: { memberId: "member-1", meetingId: "meeting-one", disposition: "absent", reason: "" } },
    { path: "/attendance/cleanup", body: { memberId: "member-1", meetingId: "meeting-one", confirmation: "CLEAR ATTENDANCE" } },
  ]);
  expect(state.reads).toBe(initialReads + 5);
});

test("meeting titles on the member page link to their meeting pages", async ({ page }) => {
  const state = await memberFixture(page, "operator");
  state.history.push({ meetingId: "", title: "Meeting without an id", startsAt: "2026-09-03T18:00:00Z", endsAt: "2026-09-03T20:00:00Z", checkedInAt: undefined, checkedOutAt: undefined, disposition: "absent", reason: "", audience: "All", eligibility: "required", policy: "standard" });
  const meetingReads: string[] = [];
  await page.route("**/meetings/meeting-one", route => {
    if (route.request().resourceType() === "document") return route.fallback();
    meetingReads.push(new URL(route.request().url()).pathname);
    return route.fulfill({ json: { meeting: { id: "meeting-one", title: "Completed build session", startsAt: "2026-09-01T18:00:00Z", endsAt: "2026-09-01T20:00:00Z", required: true } } });
  });
  await page.goto("/roster/A-101");
  const link = historyRow(page).getByRole("link", { name: "Completed build session", exact: true });
  await expect(link).toHaveAttribute("href", "/meetings/meeting-one");
  await expect(historyRow(page, "Another completed meeting").getByRole("link", { name: "Another completed meeting", exact: true })).toHaveAttribute("href", "/meetings/meeting-two");
  const plain = historyRow(page, "Meeting without an id");
  await expect(plain.locator(".member-history-meeting strong")).toHaveText("Meeting without an id");
  await expect(plain.getByRole("link")).toHaveCount(0);
  const styles = await link.evaluate(element => { const style = getComputedStyle(element); const probe = document.createElement("span"); element.parentElement!.appendChild(probe); probe.style.color = "var(--ui-text)"; const color = getComputedStyle(probe).color; probe.remove(); return { color: style.color, expected: color, decoration: style.textDecorationLine }; });
  expect(styles.color).toBe(styles.expected);
  expect(styles.decoration).toBe("underline");

  await expectOpensRealTab(page, link, /\/meetings\/meeting-one$/, { modifiers: ["ControlOrMeta"] });
  await expect(page).toHaveURL(/\/roster\/A-101$/);

  await link.click();
  await expect(page).toHaveURL(/\/meetings\/meeting-one$/);
  await expect(page.getByRole("table", { name: "Complete attendance history" })).toHaveCount(0);
  await expect.poll(() => meetingReads.length).toBeGreaterThan(0);
});

test("Operators can correct member history but cannot clear attendance or edit the member", async ({ page }) => {
  const state = await memberFixture(page, "operator");
  await page.goto("/roster/A-101");
  await expect(page.getByRole("group", { name: "Member actions", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Clear", exact: true })).toHaveCount(0);
  const row = historyRow(page, "Another completed meeting");
  await row.locator("summary").click();
  await row.getByRole("button", { name: "Excuse", exact: true }).click();
  await expect(row.getByRole("status")).toHaveText("Marked excused. Add a note");
  await row.getByRole("button", { name: "Add a note" }).click();
  await row.getByRole("textbox").fill("Approved absence");
  await row.getByRole("button", { name: "Save note" }).click();
  await expect(row.getByRole("status")).toHaveText("Marked excused. Edit note");
  expect(state.writes).toEqual([
    { path: "/attendance/corrections", body: { memberId: "member-1", meetingId: "meeting-two", disposition: "excused", reason: "" } },
    { path: "/attendance/corrections", body: { memberId: "member-1", meetingId: "meeting-two", disposition: "excused", reason: "Approved absence" } },
  ]);
});

test("a Re-enroll suggested badge shows for Admins and Operators, and only Admins can dismiss it", async ({ page }) => {
  const suggestion = { rosterId: "member-1", memberId: "A-101", firstName: "Avery", lastName: "Stone", medianScore: 48, lowestScore: 31, lastScanAt: "2026-09-21T18:00:00Z" };
  for (const role of ["operator", "admin"] as const) {
    await memberFixture(page, role);
    const dismissals: string[] = [];
    let flagged = true;
    await page.route("**/admin/kiosks/reenroll-suggestions", route => route.fulfill({ json: { threshold: 70, scans: 5, members: flagged ? [suggestion] : [] } }));
    await page.route("**/admin/kiosks/reenroll-suggestions/*/dismissal", route => { expect(route.request().method()).toBe("POST"); dismissals.push(route.request().url()); flagged = false; return route.fulfill({ json: { threshold: 70, scans: 5, members: [] } }); });
    await page.goto("/roster/A-101");
    const profile = page.locator(".member-profile-card");
    await expect(profile.locator(".member-reenroll-badge")).toHaveText("Re-enroll suggested");
    await expect(profile.getByRole("group", { name: "Fingerprint re-enrollment" })).toContainText("Middle score 48");
    const dismiss = profile.getByRole("button", { name: "Dismiss", exact: true });
    if (role === "operator") { await expect(dismiss).toHaveCount(0); await page.unrouteAll(); continue; }
    await dismiss.click();
    await expect(profile.locator(".member-reenroll-badge")).toHaveCount(0);
    await expect(page.getByRole("status").filter({ hasText: "Suggestion dismissed" })).toBeVisible();
    expect(dismissals).toEqual([expect.stringMatching(/\/admin\/kiosks\/reenroll-suggestions\/member-1\/dismissal$/)]);
  }
});

test("member attendance shows pending and failed saves without changing the displayed outcome", async ({ page }) => {
  const state = await memberFixture(page);
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let fail = true;
  await page.route("**/attendance/corrections", async route => {
    if (!fail) return route.fallback();
    await pending;
    return route.fulfill({ status: 500, json: { error: "Attendance could not be saved" } });
  });
  await page.goto("/roster/A-101");
  const row = historyRow(page);
  await row.locator("summary").click();
  await row.getByRole("button", { name: "Present", exact: true }).click();
  await expect(row.getByRole("status")).toHaveText("Saving attendance…");
  for (const button of await page.locator(".member-attendance-actions button").all()) await expect(button).toBeDisabled();
  await expect(row.locator(".attendance-state")).toHaveText("absent");
  release();
  await expect(row.getByRole("status")).toHaveText("Attendance could not be saved");
  await expect(row.getByRole("button", { name: "Present", exact: true })).toBeEnabled();
  expect(state.writes).toHaveLength(0);
  fail = false;
  await row.getByRole("button", { name: "Present", exact: true }).click();
  await expect(row.getByRole("status")).toHaveText("Marked present. Add a note");
});

for (const theme of ["light", "dark"] as const) {
  for (const width of [1280, 390]) {
    test("member controls stay horizontal, themed and keyboard accessible at " + width + " in " + theme, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.addInitScript(value => localStorage.setItem("lancerlogin-theme", value), theme);
      await memberFixture(page);
      await page.goto("/roster/A-101");
      await expect(page.locator(".app")).toHaveAttribute("data-theme", theme);
      const profile = page.getByRole("group", { name: "Member actions", exact: true });
      const edit = profile.getByRole("button", { name: "Edit Avery Stone", exact: true });
      await expect(profile.getByRole("button")).toHaveCount(1);
      const editBounds = (await edit.boundingBox())!;
      expect(editBounds.width).toBeGreaterThanOrEqual(44);
      expect(editBounds.height).toBeGreaterThanOrEqual(44);
      expect((await edit.locator("svg").boundingBox())!.width).toBeGreaterThanOrEqual(20);
      const back = page.getByRole("link", { name: "← Roster", exact: true });
      expect((await back.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      const correction = historyRow(page).locator("summary");
      await expect(historyRow(page).getByRole("button", { name: "Present", exact: true })).toBeHidden();
      await correction.focus();
      await page.keyboard.press("Enter");
      await expect(historyRow(page).getByRole("button", { name: "Present", exact: true })).toBeVisible();
      for (const button of await page.locator(".member-profile-card .member-pencil-button, .member-history-correction[open] .member-attendance-actions button").all()) {
        const styles = await button.evaluate(element => {
          const style = getComputedStyle(element);
          const tokenColor = (name: string) => {
            const probe = document.createElement("span");
            element.appendChild(probe);
            probe.style.color = "var(" + name + ")";
            const color = getComputedStyle(probe).color;
            probe.remove();
            return color;
          };
          const danger = element.classList.contains("ui-button--danger");
          const disabled = (element as HTMLButtonElement).disabled;
          const probe = document.createElement("span");
          element.appendChild(probe);
          probe.style.borderRadius = "var(--radius-control)";
          const tokenRadius = getComputedStyle(probe).borderRadius;
          probe.remove();
          return { actual: [style.backgroundColor, style.color, style.borderTopColor], expected: danger ? [tokenColor("--ui-error-surface"), tokenColor("--ui-error"), tokenColor("--ui-error")] : [tokenColor("--ui-surface-subtle"), tokenColor(disabled ? "--ui-text-muted" : "--ui-text"), tokenColor("--ui-border")], radius: style.borderRadius, tokenRadius, height: element.getBoundingClientRect().height, opacity: style.opacity };
        });
        expect(styles.actual).toEqual(styles.expected);
        expect(styles.height).toBeGreaterThanOrEqual(44);
        expect(styles.radius).toBe(styles.tokenRadius);
        if (await button.isDisabled()) expect(Number(styles.opacity)).toBeLessThan(1);
      }
      const present = historyRow(page).getByRole("button", { name: "Present", exact: true });
      await present.focus();
      await expect(present).toBeFocused();
      expect(await present.evaluate(element => getComputedStyle(element).outlineStyle)).toBe("solid");
      await page.keyboard.press("Tab");
      await expect(historyRow(page).getByRole("button", { name: "Excuse", exact: true })).toBeFocused();
      await present.hover();
      const hover = await present.evaluate(element => {
        const probe = document.createElement("span");
        element.appendChild(probe);
        probe.style.backgroundColor = "var(--ui-surface)";
        probe.style.borderColor = "var(--primary)";
        const expected = [getComputedStyle(probe).backgroundColor, getComputedStyle(probe).borderTopColor];
        const actual = [getComputedStyle(element).backgroundColor, getComputedStyle(element).borderTopColor];
        probe.remove();
        return { actual, expected };
      });
      expect(hover.actual).toEqual(hover.expected);
      await page.mouse.move(0, 0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
      if (width === 390) {
        const scroller = page.locator(".member-history-scroll");
        expect(await scroller.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
      }
      await page.screenshot({ path: testInfo.outputPath("member-controls.png"), fullPage: true });
      await edit.click();
      const editor = page.getByRole("dialog", { name: "Edit roster member" });
      await expect(editor).toBeVisible();
      await expect(editor.getByRole("button", { name: "Deactivate member", exact: true })).toBeVisible();
      await expect(editor.getByRole("button", { name: "Delete member", exact: true })).toBeVisible();
    });
  }
}

// N34: an Admin changes the member ID in the edit dialog. It asks first, asks again for an ID that used to be someone
// else's, and the page moves to the new ID's address.
test("an Admin changes a member's ID from the edit dialog, and the page follows the new ID", async ({ page }) => {
  await memberFixture(page);
  const patches: Record<string, unknown>[] = [];
  await page.route("**/admin/members/member-1", async route => {
    const body = route.request().postDataJSON() as Record<string, unknown>; patches.push(body);
    if (body.memberId === "B-202" && !body.takeFormerId) return route.fulfill({ status: 409, json: { error: "B-202 used to be Test Student B's member ID. Scans and roster files that still use it count for them.", code: "member_id_was_anothers" } });
    return route.fulfill({ json: { member: { id: "member-1", memberId: body.memberId } } });
  });
  await page.route("**/admin/members/B-202/history", route => route.fulfill({ json: { member: { id: "member-1", memberId: "B-202", firstName: "Avery", lastName: "Stone", email: "avery@example.test", active: 1, attendanceRequiredFrom: "2026-01-01" }, labels: [], labelHistory: [], meanAnomalyMinutes: null, attendancePolicy: { currentLabelIds: [], currentCompliances: [], regularAttendance: { rate: 50, from: "2026-01-01", to: "2026-09-25" }, belowTargetWeeks: [], historySummaries: [] }, history: [] } }));
  await page.goto("/roster/A-101");
  await page.getByRole("button", { name: "Edit Avery Stone", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Edit roster member" });
  const field = editor.getByLabel("Member ID");
  await expect(field).toHaveValue("A-101");
  await expect(editor.locator("#edit-member-id-note")).toHaveCount(0);
  await field.fill("B-202");
  await expect(editor.locator("#edit-member-id-note")).toHaveText("Kiosks use the new ID after their next sync. A-101 keeps working for scans and roster files until you give it to someone else.");
  // Declining the first question sends nothing.
  const asked: string[] = [];
  page.once("dialog", dialog => { asked.push(dialog.message()); return dialog.dismiss(); });
  await editor.getByRole("button", { name: "Save member" }).click();
  expect(patches).toEqual([]);
  await expect(editor).toBeVisible();
  page.on("dialog", dialog => { asked.push(dialog.message()); return dialog.accept(); });
  await editor.getByRole("button", { name: "Save member" }).click();
  await expect(page).toHaveURL(/\/roster\/B-202$/);
  await expect(editor).toHaveCount(0);
  expect(asked[0]).toContain("Change Avery Stone's member ID from A-101 to B-202?");
  expect(asked[2]).toBe("B-202 used to be Test Student B's member ID. Scans and roster files that still use it count for them. Give B-202 to Avery Stone anyway?");
  expect(patches.map(body => [body.memberId, body.takeFormerId])).toEqual([["B-202", undefined], ["B-202", true]]);
});
