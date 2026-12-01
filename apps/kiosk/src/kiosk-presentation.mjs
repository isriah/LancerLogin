// This is the presentation contract shared by the physical kiosk and browser emulator.
// Input adapters choose transitions; renderers only consume this display-safe state.
export const kioskStates = Object.freeze({
  ready: { message: "Place finger on reader", detail: "Attendance kiosk ready", tone: "ready" },
  clock_required: { message: "Confirm date and time", detail: "Open maintenance and enter the local PIN to confirm the clock", tone: "notice" },
  processing: { message: "Checking scan", detail: "Hold still", tone: "processing" },
  welcome: { message: "Welcome", detail: "Arrival recorded", tone: "success", durationMs: 2400 },
  goodbye: { message: "Goodbye", detail: "Departure recorded", tone: "success", durationMs: 2600 },
  duplicate: { message: "Already recorded", detail: "Attendance was not changed", tone: "notice", durationMs: 2200 },
  rejected: { message: "Scan needs help", detail: "Ask an operator for help", tone: "error", durationMs: 2800 },
  unknown: { message: "Fingerprint not recognized", detail: "Try the same finger again, or ask an operator for help", tone: "error", durationMs: 2600 },
  // The scan itself was fine, but there is nothing to record: no meeting is open for it, or the member's attendance for
  // the meeting is settled. kioskDisplayForRefusal fills in which; it stays up longer so the reason can be read.
  scan_notice: { message: "No meeting today", detail: "Nothing to scan in for right now", tone: "notice", durationMs: 5000 },
  // A possible wrong match: the member scanned on another kiosk moments apart, so nothing was recorded.
  rescan: { message: "Scan again", detail: "Place your finger flat on the reader and hold it still.", tone: "notice", durationMs: 2600 },
  offline: { message: "Saved for sync", detail: "This scan is stored on the kiosk and will sync automatically", tone: "offline", durationMs: 2600 },
  reader_offline: { message: "Reader offline", detail: "The fingerprint reader is not responding", tone: "error" },
  enroll_wait_first: { message: "Place finger", detail: "Enrollment scan 1 of 2", tone: "processing" },
  enroll_scan_accepted: { message: "Lift your finger", detail: "First scan captured. Lift before the second scan.", tone: "success" },
  enroll_wait_second: { message: "Place same finger", detail: "Enrollment scan 2 of 2", tone: "processing" },
  enroll_success: { message: "Enrollment saved", detail: "Fingerprint slot mapped", tone: "success", durationMs: 2600 },
  finger_removal: { message: "Lift your finger", detail: "Lift, then place your finger again to record attendance", tone: "notice" },
  operator_paused: { message: "Attendance paused", detail: "Return from operator settings to resume attendance", tone: "notice" },
  enroll_failure: { message: "Enrollment failed", detail: "Try again", tone: "error", durationMs: 2800 },
  unpaired: { message: "Setup required", detail: "Pair this kiosk from the LancerLogin dashboard", tone: "notice" },
});

export function kioskState(id, overrides = {}) {
  const state = kioskStates[id] ?? kioskStates.rejected;
  return { id, message: state.message, detail: state.detail, tone: state.tone, durationMs: state.durationMs, ...overrides, updatedAt: new Date().toISOString() };
}

export function kioskDisplayForAttendance(result) {
  if (result?.duplicate) return kioskState("duplicate");
  return kioskState(result?.action === "check_out" ? "goodbye" : "welcome");
}

const refusalText = (value, limit) => typeof value === "string" && value.trim() ? value.trim().slice(0, limit) : undefined;
// A module's text (module SDK 1.13.0): plain text, a title of at most 60 characters and at most 2 lines of 80. The Worker
// already cuts it; the kiosk cuts it again, and the screen shows it as text, never markup. Both cut by character (code
// point), so text the Worker passed is never cut again here, and an emoji is never cut in half.
const moduleText = (value, limit) => typeof value === "string" ? Array.from(value.replace(/\s+/g, " ").trim()).slice(0, limit).join("") || undefined : undefined;
const moduleLines = lines => Array.isArray(lines) ? lines.map(line => moduleText(line, 80)).filter(Boolean).slice(0, 2) : [];
/** How long Welcome and Goodbye stay up with a module's notice. A tap on the screen or the next scan closes it sooner. */
export const moduleNoticeDurationMs = 10_000;
/** How long a module's refusal stays up, long enough to read what to do. A tap or the next scan closes it sooner. */
export const moduleRefusalDurationMs = 20_000;
/** A screen a tap closes early: Welcome or Goodbye with a module's notice, and a module's refusal. */
export function closesOnTap(display) { return Boolean(display && (display.noticeTitle || display.moduleNotice === true)); }
/** A module refusal's text for its notice box: the first row as the heading, the next (if any) under it. Text only. */
export function moduleRefusalRows(display) {
  const rows = typeof display?.detail === "string" ? display.detail.split("\n").map(row => row.trim()).filter(Boolean) : [];
  return { heading: rows[0] ?? "", lines: rows.slice(1, 2) };
}
/** The share of a timed screen still to run, 0 to 1, from when it was shown (`updatedAt`) and its `durationMs`. */
export function displayTimeLeft(display, now) {
  const duration = Number(display?.durationMs), shown = Date.parse(display?.updatedAt ?? "");
  if (!(duration > 0) || !Number.isFinite(shown)) return 0;
  return Math.min(1, Math.max(0, 1 - (now - shown) / duration));
}

/**
 * The Worker's reason for refusing a scan that has nothing wrong with it, read from its refusal body: `reason` with the
 * meeting title, the time ("5:45 PM", already in the installation's time zone) or the date ("Dec 1, 2026") the wording
 * needs. Undefined for a Worker that sends no reason, a reason this kiosk does not know, or one missing its details.
 */
export function scanRefusalFrom(body) {
  if (!body || typeof body !== "object") return undefined;
  const meetingTitle = refusalText(body.meetingTitle, 120), time = refusalText(body.time, 20), date = refusalText(body.date, 40);
  switch (body.reason) {
    case "too_early": case "meeting_ended": return meetingTitle && time ? { reason: body.reason, meetingTitle, time } : undefined;
    case "no_meeting_today": case "already_done": return { reason: body.reason };
    case "not_started_yet": return date ? { reason: body.reason, date } : undefined;
    // A module refused a check-out (module SDK 1.13.0): its title and lines, and the member's name when the Worker sent it.
    case "module_refused": {
      const title = moduleText(body.title, 60) ?? moduleText(body.error, 60), name = refusalText(body.member?.displayName, 120);
      return title ? { reason: body.reason, title, lines: moduleLines(body.lines), ...(typeof body.moduleId === "string" ? { moduleId: body.moduleId.slice(0, 100) } : {}), ...(name ? { name } : {}) } : undefined;
    }
    default: return undefined;
  }
}

/** The notice screen for a refusal scanRefusalFrom understood, or undefined: the caller then shows its generic screen. */
export function kioskDisplayForRefusal(refusal) {
  switch (refusal?.reason) {
    case "too_early": return kioskState("scan_notice", { message: "Too early", detail: `${refusal.meetingTitle} opens for scans at ${refusal.time}` });
    case "meeting_ended": return kioskState("scan_notice", { message: "Meeting ended", detail: `Scans for ${refusal.meetingTitle} closed at ${refusal.time}` });
    case "no_meeting_today": return kioskState("scan_notice", { message: "No meeting today", detail: "Nothing to scan in for right now" });
    case "already_done": return kioskState("scan_notice", { message: "Already done", detail: "You've already checked in and out of this meeting" });
    case "not_started_yet": return kioskState("scan_notice", { message: "Not started yet", detail: `Your attendance begins on ${refusal.date}` });
    // Amber, not red: the scan worked and the member stays checked in. One line per row: the screens show the first as
    // the notice box's heading and the second under it (moduleRefusalRows).
    case "module_refused": return kioskState("scan_notice", { message: refusal.title, detail: refusal.lines.length ? refusal.lines.join("\n") : "Your check-out was not recorded", ...(refusal.name ? { name: refusal.name } : {}), moduleNotice: true, durationMs: moduleRefusalDurationMs });
    default: return undefined;
  }
}

/** What a refusal screen shows besides its state: what the scanner and the service pass on to the display. */
export function refusalOverrides(notice) {
  return { message: notice.message, detail: notice.detail, ...(notice.name ? { name: notice.name } : {}), ...(notice.moduleNotice ? { moduleNotice: true, durationMs: notice.durationMs } : {}) };
}

/**
 * The first module notice on an accepted scan (module SDK 1.13.0), for Welcome or Goodbye: its title and lines in the
 * notice box, ten seconds on screen. A check-out notice is a reminder, in the notice amber. Nothing for a response
 * without notices, as older Workers send.
 */
export function attendanceNoticeFrom(result) {
  if (result?.duplicate || !Array.isArray(result?.notices)) return {};
  for (const notice of result.notices) {
    const title = moduleText(notice?.title, 60);
    if (title) return { noticeTitle: title, noticeLines: moduleLines(notice.lines), ...(result.action === "check_out" ? { noticeTone: "warn" } : {}), durationMs: moduleNoticeDurationMs };
  }
  return {};
}

// Pending events are the only local direction history. Replay/removal resets that
// history conservatively; the estimate never becomes part of an attendance event.
export function kioskDisplayForQueuedScan(memberId, pending) {
  const count = pending.filter((event) => event.memberId === memberId).length;
  const headline = count % 2 === 0 ? "Welcome" : "Goodbye";
  return kioskState(headline === "Welcome" ? "welcome" : "goodbye", { detail: `Saved for sync | ${headline}` });
}
