import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { passwordProof } from "../packages/shared/src/password-key.mjs";
import { scanDebounceMs as productionScanDebounceMs } from "../apps/kiosk/src/scanner.mjs";
import { virtualTiming } from "../scripts/virtual-kiosk/fakes.mjs";

// Helpers for the virtual kiosk scenarios. The panel (scripts/virtual-kiosk.mjs) reports each kiosk and drives its
// virtual reader; the local Worker is called as the virtual Admin.
export type KioskStatus = { name: string; screenUrl: string; url: string; running: boolean; serviceReachable: boolean; screenReachable: boolean; starts: number; paired: boolean; kioskId: string | null; cloudOnline: boolean; pendingScans: number | null; lastSeenAt: string | null; readerOnline: boolean; reader: { finger: string | null; slots: Record<string, string> } | null;
  bootId: string; network: { connection: string; ssid: string | null }; linkOnline: boolean; clockVerified: boolean | null; release: string;
  commands: { id: string; type: string; completedAt: string | null; success: number | null; resultMessage: string | null; requestedReleaseVersion: string | null }[] };
// Where Test meeting A stands and what the Worker would do with a scan sent now (the panel's Meeting card).
export type MeetingState = "in_progress" | "early" | "later" | "none_today" | "late" | "ended";
export type MeetingStatus = { state: MeetingState | "missing"; title: string; startsAt: string | null; endsAt: string | null; opensAt: string | null; closesAt: string | null; scanAccepted: boolean; scanMeetingTitle: string | null; meetingCount: number };
export type PanelStatus = { cloudOnline: boolean; apiUrl: string; dashboardUrl: string | null; adminFile: string; meeting: MeetingStatus | null; kiosks: KioskStatus[] };
const panel = () => process.env.LANCERLOGIN_VIRTUAL_KIOSK_PANEL as string;
// The kiosk's timing in this run: the virtual kiosk's short timing, or the Pi's with LANCERLOGIN_VIRTUAL_TIMERS=production.
const productionTimers = process.env.LANCERLOGIN_VIRTUAL_TIMERS === "production";
/** How long the kiosk ignores the same finger again after a scan. */
export const scanDebounceMs = productionTimers ? productionScanDebounceMs : virtualTiming.scanDebounceMs;

export async function status(request: APIRequestContext): Promise<PanelStatus> { return (await request.get(`${panel()}/api/status`)).json(); }
/** Virtual kiosk 1 by default; the stack runs two, and Virtual kiosk 2 (index 1) is used only by the Update all kiosks scenarios. */
export async function kiosk(request: APIRequestContext, index = 0) { return (await status(request)).kiosks[index]!; }
export async function panelPost(request: APIRequestContext, path: string, data: object = {}) {
  const response = await request.post(`${panel()}${path}`, { data });
  expect(response.ok(), await response.text()).toBe(true);
}

/**
 * Waits until the kiosk can run a scenario: its service runs, answers on its own port, is paired and answers through
 * the panel's screen proxy. An earlier scenario can leave it restarting (after an update or a reboot), so each scenario
 * starts from a ready kiosk instead of failing on whatever the last one left behind. A kiosk that never becomes ready
 * fails the scenario here, naming the check that did not pass.
 */
export async function kioskReady(request: APIRequestContext, timeoutMs = 30_000, index = 0) {
  const deadline = Date.now() + timeoutMs;
  let failing = "";
  do {
    // The panel reads the local Worker for its status, so a stalled Worker shows here instead of as a hung scenario.
    const response = await request.get(`${panel()}/api/status`, { timeout: 5_000 }).catch(() => undefined);
    const current = response?.ok() ? ((await response.json()) as PanelStatus).kiosks[index] : undefined;
    failing = !current ? "the control panel, which reads the local Worker, did not answer within 5 s"
      : !current.running ? "its kiosk service is not running"
      : !current.serviceReachable ? `its kiosk service does not answer on its own port (${current.url})`
      : !current.paired ? "it is not paired"
      : !current.screenReachable ? `its screen does not answer through the panel's screen proxy (${current.screenUrl})`
      : "";
    if (!failing) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));
  } while (Date.now() < deadline);
  throw new Error(`Virtual kiosk ${index + 1} was not ready within ${Math.round(timeoutMs / 1000)} s: ${failing}.`);
}

// One Admin session for the whole run: the Worker allows 30 sign-ins per address in 10 minutes, and the suite calls
// adminApi far more often than that. The session is checked before reuse and signed in again only when it has ended.
let adminSession: { apiUrl: string; cookie: string } | undefined;

/**
 * Signs in to the local Worker as the virtual Admin (once per run) and returns a dashboard-style API caller. `signIn: true`
 * signs this request context in for real, so its cookie jar (and a browser context it belongs to) is signed in too.
 */
export async function adminApi(request: APIRequestContext, options: { signIn?: boolean } = {}) {
  const { apiUrl, adminFile } = await status(request);
  const origin = "http://localhost:" + (Number(new URL(apiUrl).port) + 1);
  const reusable = !options.signIn && adminSession?.apiUrl === apiUrl && (await request.get(`${apiUrl}/auth/session`, { headers: { origin, cookie: adminSession.cookie } })).ok();
  if (!reusable) {
    const admin = JSON.parse(readFileSync(adminFile, "utf8")) as { username: string; password: string };
    const params = await request.post(`${apiUrl}/auth/local/params`, { headers: { origin }, data: { username: admin.username } });
    expect(params.ok(), await params.text()).toBe(true);
    const signIn = await request.post(`${apiUrl}/auth/local`, { headers: { origin }, data: { username: admin.username, ...await passwordProof(admin.password, await params.json()) } });
    expect(signIn.ok(), await signIn.text()).toBe(true);
    const cookie = signIn.headersArray().filter((header) => header.name.toLowerCase() === "set-cookie").map((header) => header.value.split(";")[0]!).find((value) => value.startsWith("lancerlogin_session="));
    expect(cookie, "the sign-in sets a session cookie").toBeTruthy();
    adminSession = { apiUrl, cookie: cookie! };
  }
  const headers = { origin, cookie: adminSession!.cookie };
  return {
    get: async (path: string) => (await request.get(`${apiUrl}${path}`, { headers })).json(),
    put: async (path: string, data: object) => { const response = await request.put(`${apiUrl}${path}`, { headers, data }); expect(response.ok(), await response.text()).toBe(true); return response.json(); },
    patch: async (path: string, data: object) => { const response = await request.patch(`${apiUrl}${path}`, { headers, data }); expect(response.ok(), await response.text()).toBe(true); return response.json(); },
    post: async (path: string, data: object) => { const response = await request.post(`${apiUrl}${path}`, { headers, data }); expect(response.ok(), await response.text()).toBe(true); return response.json(); },
    delete: async (path: string, data: object) => { const response = await request.delete(`${apiUrl}${path}`, { headers, data }); expect(response.ok(), await response.text()).toBe(true); return response.json(); },
  };
}

/** Sets the kiosk's identification method and waits until the kiosk uses it. */
/**
 * Runs one SQL statement on the local stack's D1 database directly, for state no API can set. The running Worker holds
 * the same database, so a write can meet SQLITE_BUSY: it is tried again, waiting a little longer each time.
 */
export async function executeLocalD1(request: APIRequestContext, sql: string) {
  const preview = join(dirname((await status(request)).adminFile), "preview");
  const run = () => spawnSync(process.execPath, [resolve("node_modules/wrangler/bin/wrangler.js"), "d1", "execute", "lancerlogin-plugin-dev", "--local", "--config", join(preview, "wrangler.json"), "--persist-to", join(preview, "state"), "--command", sql], { encoding: "utf8", env: { ...process.env, CI: "true" } });
  let result = run();
  for (let attempt = 1; attempt < 6 && result.status !== 0 && /SQLITE_BUSY|database is locked/.test(`${result.stdout}${result.stderr}`); attempt++) {
    await new Promise((done) => setTimeout(done, 500 * attempt));
    result = run();
  }
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
}

/**
 * Waits until the Worker, not only the kiosk, has the kiosk online with its fingerprint reader ready, as dashboard
 * enrollment requires. The Worker holds what the last heartbeat said (every 5 s on the virtual kiosk), so after a reader
 * fault it can still say offline for a moment after the kiosk itself has recovered.
 */
export async function workerReaderReady(request: APIRequestContext, index = 0) {
  const api = await adminApi(request), { kioskId } = await kiosk(request, index);
  await expect.poll(async () => {
    const listed = (await api.get("/admin/kiosks")).kiosks.find((item: { id: string }) => item.id === kioskId) as { readerOnline?: number; authenticationMethod?: string; lastSeenAt?: string } | undefined;
    return Boolean(listed?.readerOnline === 1 && listed.authenticationMethod === "fingerprint" && listed.lastSeenAt && Date.now() - Date.parse(listed.lastSeenAt) < 60_000);
  }, { timeout: 30_000 }).toBe(true);
}

export async function useAuthenticationMethod(request: APIRequestContext, method: "fingerprint" | "member_id") {
  const api = await adminApi(request);
  const { kioskId, url } = await kiosk(request);
  const current = async () => (await (await request.get(`${url}health`)).json()).authenticationMethod;
  if (await current() !== method) {
    await api.patch(`/admin/kiosks/${kioskId}/authentication-method`, { authenticationMethod: method });
    // The kiosk picks up its configured method on its next configuration poll: seconds on the virtual kiosk, at most a
    // minute with production timers (LANCERLOGIN_VIRTUAL_TIMERS=production).
    await expect.poll(current, { timeout: 75_000 }).toBe(method);
  }
  // The kiosk reports member ID entry before its roster has arrived: it loads the roster next, and until then it has no
  // member to ask "Is this you?" about. Every seeded member ID is digits, and a kiosk offers the digit keypad only once
  // its cached roster is all digits, so the keypad says the roster is there. A load that failed is made again with the
  // next configuration poll. Checked also when the kiosk already uses member ID entry: an earlier scenario may have
  // left it there before the roster arrived.
  if (method === "member_id") await expect.poll(async () => (await (await request.get(`${url}display-state`)).json()).memberIdKeypad, { timeout: 75_000 }).toBe(true);
  return api;
}

/** The release this checkout is, which a Pi kiosk reports once it is installed from it or updated to it. */
export const checkoutRelease = (JSON.parse(readFileSync("package.json", "utf8")) as { version: string }).version;

/**
 * Has the virtual kiosk report a release, as a Pi does after an install or an update: the service restarts and sends it
 * in its next heartbeat. Waits until the Worker has stored it, because the Worker decides by the last reported release
 * (Require PIN is refused for a Pi kiosk that reports a release from before member PINs). Returns the release it
 * reported before. The virtual kiosk starts on an old release, and a virtual update moves it to the latest stable one.
 */
export async function reportRelease(request: APIRequestContext, release: string, index = 0) {
  const api = await adminApi(request);
  const { kioskId, starts, release: previous } = await kiosk(request, index);
  await panelPost(request, `/api/kiosks/${index}/system`, { release });
  await panelPost(request, `/api/kiosks/${index}/restart`);
  await expect.poll(async () => { const current = await kiosk(request, index); return current.running && current.starts > starts; }, { timeout: 30_000 }).toBe(true);
  await expect.poll(async () => (await api.get("/admin/kiosks")).kiosks.find((item: { id: string }) => item.id === kioskId)?.releaseVersion, { timeout: 60_000 }).toBe(release);
  return previous;
}

export async function enterMemberId(page: Page, screenUrl: string, memberId: string) {
  await page.goto(screenUrl);
  await expect(page.locator("#identity-value")).toBeVisible({ timeout: 20_000 });
  await page.locator("#identity-value").fill(memberId);
  await page.getByRole("button", { name: "Submit member ID" }).click();
  // The kiosk asks "Is this you?" before anything is recorded.
  await expect(page.getByRole("heading", { name: "Is this you?" })).toBeVisible({ timeout: 20_000 });
  await page.getByRole("button", { name: "Confirm" }).click();
}


/** Taps a finger on the kiosk's virtual reader: it rests there for holdMs, then lifts. */
export async function tapFinger(request: APIRequestContext, finger: string, holdMs = 1200) {
  await panelPost(request, "/api/kiosks/0/reader", { action: "present", finger, holdMs });
}

export async function readerFaults(request: APIRequestContext, faults: object) {
  await panelPost(request, "/api/kiosks/0/reader", { action: "faults", faults });
}

/** Puts Test meeting A in a state through the panel's Meeting card route and returns what the panel then reports. */
export async function setMeetingState(request: APIRequestContext, state: MeetingState) {
  await panelPost(request, "/api/meeting", { state });
  return (await status(request)).meeting;
}

/**
 * One scan delivery the kiosk's link to the Worker saw: who it was for ("code" for a Discord code), whether the kiosk sent
 * moduleChecks (live scans only), and the answer.
 */
export type LinkScan = { scan: string | null; moduleChecks: boolean; status: number; forwarded: boolean };
/** The scan deliveries the kiosk's link to the Worker has seen, in the order they arrived. */
export async function linkScans(request: APIRequestContext): Promise<LinkScan[]> {
  return (await (await request.get(`${panel()}/api/kiosks/0/link`)).json()).scans;
}
/**
 * Has the kiosk's link answer its next scan deliveries itself with a refusal the kiosk does not know, so those scans stay
 * queued while the Worker stays reachable. Zero passes scans again. clearScans starts the list of deliveries over.
 */
/**
 * Has the kiosk's link answer its next scan deliveries as a module's kiosk hooks would (module SDK 1.13.0): a check-in
 * notice or check-out warning added to the Worker's answer, or a refused check-out for a live scan.
 */
export type ModuleAnswer = { kind: "notice" | "warn" | "block"; title: string; lines: string[]; memberName?: string };
export async function answerAsModule(request: APIRequestContext, answers: ModuleAnswer[]) {
  await panelPost(request, "/api/kiosks/0/link", { moduleAnswers: answers, clearScans: true });
}
export async function refuseScanDeliveries(request: APIRequestContext, count: number, { clearScans = false } = {}) {
  await panelPost(request, "/api/kiosks/0/link", { refuseScans: count, ...(clearScans ? { clearScans: true } : {}) });
}
