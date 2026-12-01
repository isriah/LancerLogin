import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { adminApi, answerAsModule, enterMemberId, kiosk, kioskReady, linkScans, useAuthenticationMethod } from "./virtual-kiosk";

// Module kiosk hooks (module SDK 1.13.0) on the Pi kiosk: a check-in notice on Welcome, a check-out warning on Goodbye,
// and a check-out a module refuses. The kiosk's link to the Worker stands in for the module (answerAsModule): it adds the
// notice to the Worker's real answer, or refuses a live check-out as the Worker does. The Worker's own handling of real
// hooks is covered by tests-ts/module-kiosk-hooks.test.ts. Every screen is checked at the kiosk's 800 x 480.
// Test Students Q (1017) and R (1018) are seeded for these scenarios only.
test.describe.configure({ mode: "serial" });
test.use({ viewport: { width: 800, height: 480 } });
test.beforeEach(async ({ request }) => { await kioskReady(request); });
test.afterAll(async ({ request }) => { await answerAsModule(request, []); await useAuthenticationMethod(request, "fingerprint"); });

// The longest text a module can show: a 60-character title and two lines of 80.
const longTitle = "Your chore today: Trash, recycling, and all the robot carts.";
const longLines = ["Area: the classroom, the hallway by the shop, and the bins near the loading dock", "Tick it Done in Notion before you go, or ask a coach to release you from it now."];

/** Clears the member's attendance for Test meeting A and enters an arrival two minutes ago, so the next scan is a departure. */
async function arriveEarlier(request: APIRequestContext, memberNumber: string) {
  const api = await adminApi(request);
  const memberId = (await api.get("/admin/members")).members.find((item: { memberId: string }) => item.memberId === memberNumber).id as string;
  const meetingId = (await api.get("/meetings")).meetings.find((item: { title: string }) => item.title === "Test meeting A").id as string;
  await api.post("/attendance/cleanup", { memberId, meetingId, confirmation: "CLEAR ATTENDANCE" });
  await api.post("/attendance", { eventId: `virtual-arrival-${memberNumber}-${Date.now()}`, memberId, meetingId, occurredAt: new Date(Date.now() - 120_000).toISOString() });
  return async () => (await api.get(`/attendance?meetingId=${encodeURIComponent(meetingId)}`)).attendance.find((row: { memberId: string }) => row.memberId === memberId) as { checkedInAt?: string; checkedOutAt?: string };
}

/**
 * Everything on the scan screen fits the 800 x 480 viewport: every shown line of the panel sits above the status bar and
 * inside the screen's width, and no text is cut off sideways.
 */
async function expectFits(page: Page) {
  const problems = await page.evaluate(() => {
    const footer = document.querySelector(".debug-status")!.getBoundingClientRect();
    const found: string[] = [];
    if (footer.bottom > window.innerHeight + 0.5) found.push(`status bar ends at ${footer.bottom}px`);
    for (const element of Array.from(document.querySelectorAll<HTMLElement>("#display > *, #display-notice > *"))) {
      if (element.hidden || element.offsetParent === null) continue;
      const box = element.getBoundingClientRect();
      if (box.height === 0) continue;
      if (box.top < 0 || box.bottom > footer.top + 0.5) found.push(`#${element.id || element.className} spans ${Math.round(box.top)}-${Math.round(box.bottom)}px, status bar at ${Math.round(footer.top)}px`);
      if (box.left < 0 || box.right > window.innerWidth + 0.5) found.push(`#${element.id || element.className} spans ${Math.round(box.left)}-${Math.round(box.right)}px wide`);
      if (element.scrollWidth > element.clientWidth + 1) found.push(`#${element.id || element.className} text is cut off`);
    }
    return found;
  });
  expect(problems).toEqual([]);
}

test("a module's check-in notice shows on Welcome for ten seconds, as text, with no reader mark and a timer bar", async ({ page, request }) => {
  await useAuthenticationMethod(request, "member_id");
  // Markup in a module's title is shown as the characters it is, never as markup.
  const hostile = `<b>Hi</b> <img src=x onerror="window.__moduleMarkup=1">`;
  await answerAsModule(request, [{ kind: "notice", title: hostile, lines: ["Area: <i>Classroom</i>"] }]);
  await enterMemberId(page, (await kiosk(request)).screenUrl, "1017");
  await expect(page.locator("#display-message")).toHaveText("Welcome", { timeout: 20_000 });
  const shownAt = Date.now();
  await expect(page.locator("#display-name")).toHaveText("Test Student Q");
  const notice = page.locator("#display-notice");
  await expect(notice).toBeVisible();
  await expect(notice.locator(".notice-title")).toHaveText(hostile);
  await expect(notice.locator(".notice-line")).toHaveText(["Area: <i>Classroom</i>"]);
  await expect(notice.locator("b, i, img")).toHaveCount(0);
  expect(await page.evaluate(() => (window as { __moduleMarkup?: number }).__moduleMarkup)).toBeUndefined();
  // A check-in notice keeps the team's accent; only a check-out reminder is amber.
  await expect(notice).not.toHaveClass(/notice-warn/);
  await expect(page.locator("#display")).toHaveClass(/with-module-notice/);
  await expect(page.locator(".reader-mark")).toBeHidden();
  await expect(page.locator("#display-timer")).toBeVisible();
  await expect(page.locator("#display-timer")).toHaveText("Tap to close");
  await expectFits(page);
  // The live scan asked for module checks.
  expect((await linkScans(request)).filter((scan) => scan.scan === "1017")).toEqual([{ scan: "1017", moduleChecks: true, status: 202, forwarded: true }]);
  // Up for ten seconds instead of Welcome's usual 2.4.
  await page.waitForTimeout(Math.max(0, shownAt + 8_000 - Date.now()));
  await expect(page.locator("#display-message")).toHaveText("Welcome");
  await expect(page.locator("#display-message")).not.toHaveText("Welcome", { timeout: 8_000 });
  await expect(page.locator("#display")).not.toHaveClass(/with-module-notice/);
});

test("a module's warning on a check-out records the departure and shows the reminder in amber", async ({ page, request }) => {
  const attendance = await arriveEarlier(request, "1017");
  await answerAsModule(request, [{ kind: "warn", title: longTitle, lines: longLines }]);
  await enterMemberId(page, (await kiosk(request)).screenUrl, "1017");
  await expect(page.locator("#display-message")).toHaveText("Goodbye", { timeout: 20_000 });
  await expect(page.locator("#display-detail")).toHaveText("Departure recorded");
  const notice = page.locator("#display-notice");
  await expect(notice.locator(".notice-title")).toHaveText(longTitle);
  await expect(notice.locator(".notice-line")).toHaveText(longLines);
  await expect(notice).toHaveClass(/notice-warn/);
  // The longest notice a module can send still fits, with the name and the meeting.
  await expect(page.locator("#display-meeting")).toHaveText("Test meeting A");
  await expectFits(page);
  await expect.poll(async () => (await attendance()).checkedOutAt ?? null, { timeout: 20_000 }).not.toBeNull();
  expect((await kiosk(request)).pendingScans).toBe(0);
});

test("a check-out a module refuses keeps the member checked in and says why, in amber, with the member's name", async ({ page, request }) => {
  const attendance = await arriveEarlier(request, "1018");
  await answerAsModule(request, [{ kind: "block", title: "Finish your chore first", lines: longLines, memberName: "Test Student R" }]);
  await enterMemberId(page, (await kiosk(request)).screenUrl, "1018");
  await expect(page.locator("#display-message")).toHaveText("Finish your chore first", { timeout: 20_000 });
  const shownAt = Date.now();
  await expect(page.locator("#display-name")).toHaveText("Test Student R");
  // The first line is the notice box's heading and the second the line under it; the plain second line gives way.
  const notice = page.locator("#display-notice");
  await expect(notice).toHaveClass(/notice-refusal/);
  await expect(notice).toHaveClass(/notice-warn/);
  await expect(notice.locator(".notice-title")).toHaveText(longLines[0]!);
  await expect(notice.locator(".notice-line")).toHaveText([longLines[1]!]);
  await expect(page.locator("#display-detail")).toBeHidden();
  await expect(page.locator("#display-timer")).toBeVisible();
  // A notice, not a failure: amber, never the red flash.
  await expect(page.locator(".kiosk-shell")).toHaveClass(/kiosk-shell-scan_notice/);
  await expect(page.locator(".kiosk-shell")).not.toHaveClass(/kiosk-shell-rejected/);
  await expectFits(page);
  // The refused scan is settled: nothing waits in the queue to be sent again, and the Worker recorded no departure.
  expect((await linkScans(request)).filter((scan) => scan.scan === "1018")).toEqual([{ scan: "1018", moduleChecks: true, status: 409, forwarded: false }]);
  await expect.poll(async () => (await kiosk(request)).pendingScans, { timeout: 20_000 }).toBe(0);
  expect((await attendance()).checkedOutAt ?? null).toBeNull();
  expect((await attendance()).checkedInAt).toBeTruthy();
  // Up for twenty seconds, but a tap anywhere closes it sooner. A tap on the brand header (hold for maintenance) does not.
  await page.waitForTimeout(Math.max(0, shownAt + 8_000 - Date.now()));
  await expect(page.locator("#display-message")).toHaveText("Finish your chore first");
  await page.locator("#brand").click();
  await page.waitForTimeout(1_000);
  await expect(page.locator("#display-message")).toHaveText("Finish your chore first");
  await page.mouse.click(400, 300);
  await expect(page.locator("#display-message")).not.toHaveText("Finish your chore first", { timeout: 3_000 });
  await expect(page.locator("#display")).not.toHaveClass(/with-module-notice/);
  expect(await page.locator("#display-detail").evaluate((element) => (element as HTMLElement).hidden)).toBe(false);
});
