import { scanRefusalFrom } from "./kiosk-presentation.mjs";

const normalizeApiUrl = (value) => {
  const url = new URL(String(value));
  if (url.protocol !== "https:" && url.hostname !== "127.0.0.1" && url.hostname !== "localhost") throw new Error("The Worker API URL must use HTTPS");
  return url.toString().replace(/\/$/, "");
};

async function parseResponse(response) {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error ?? `LancerLogin API returned ${response.status}`);
  return body;
}

// releaseVersion is this kiosk's release, stated when it pairs so the installation knows it before the first heartbeat
// (Require PIN can be turned on only for a kiosk known to ask for PINs). A Worker from before this ignores the field.
export async function pairInstallation({ apiUrl, code, kioskName, releaseVersion, fetchImpl = fetch }) {
  const endpoint = normalizeApiUrl(apiUrl);
  if (!String(code).trim() || !String(kioskName).trim()) throw new Error("Pairing code and kiosk name are required");
  const response = await fetchImpl(`${endpoint}/kiosk/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: String(code).trim().toUpperCase(), kioskName: String(kioskName).trim(), ...(typeof releaseVersion === "string" && releaseVersion.trim() ? { releaseVersion: releaseVersion.trim() } : {}) }),
  });
  const paired = await parseResponse(response);
  if (!paired.kioskId || !paired.kioskToken || !paired.pairingId) throw new Error("The pairing response did not include kiosk credentials");
  return { apiUrl: endpoint, kioskId: paired.kioskId, kioskToken: paired.kioskToken, pairingId: paired.pairingId, kioskName: paired.name ?? kioskName, pairedAt: new Date().toISOString() };
}

export async function sendHeartbeat(config, { readerOnline = false, authenticationMethod, releaseVersion = "development", uptimeSeconds = 0, networkType = "offline", networkSignal = null, lastWifiScanAt = null, pendingEvents = 0, lastSyncAt = null, errorCategory = null, attention, storage, updatePolicyVersion, fetchImpl = fetch } = {}) {
  const response = await fetchImpl(`${normalizeApiUrl(config.apiUrl)}/kiosk/heartbeat`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${config.kioskToken}` },
    // The Worker records a missing policy as 1 and rejects unknown values, so send only a recognized installed-helper policy.
    // Workers before 2.0.0-beta.14 ignore the attention details, and Workers before 2.1.0-beta.11 the storage details.
    body: JSON.stringify({ readerOnline: Boolean(readerOnline), ...(authenticationMethod ? { authenticationMethod } : {}), releaseVersion, uptimeSeconds, networkType, networkSignal, lastWifiScanAt, pendingEvents, lastSyncAt, errorCategory, ...(attention ? { attention } : {}), ...(storage ? { storage } : {}), ...(updatePolicyVersion === 1 || updatePolicyVersion === 2 ? { updatePolicyVersion } : {}) }),
  });
  return parseResponse(response);
}

export async function sendScanReviews(config, records, { fetchImpl = fetch } = {}) {
  const response = await fetchImpl(`${normalizeApiUrl(config.apiUrl)}/kiosk/scan-reviews`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${config.kioskToken}` },
    body: JSON.stringify({ records }),
  });
  try { return await parseResponse(response); }
  catch (error) { error.status = response.status; throw error; }
}

export async function fetchKioskConfiguration(config, { fetchImpl = fetch } = {}) {
  const response = await fetchImpl(`${normalizeApiUrl(config.apiUrl)}/kiosk/config`, { headers: { authorization: `Bearer ${config.kioskToken}` } });
  return parseResponse(response);
}

export async function fetchKioskRoster(config, { fetchImpl = fetch } = {}) {
  const response = await fetchImpl(`${normalizeApiUrl(config.apiUrl)}/kiosk/roster`, { headers: { authorization: `Bearer ${config.kioskToken}` } });
  return parseResponse(response);
}

export async function fetchKioskCommand(config, { fetchImpl = fetch } = {}) {
  const response = await fetchImpl(`${normalizeApiUrl(config.apiUrl)}/kiosk/commands`, { headers: { authorization: `Bearer ${config.kioskToken}` } });
  return parseResponse(response);
}

export async function completeKioskCommand(config, commandId, result, { fetchImpl = fetch } = {}) {
  const response = await fetchImpl(`${normalizeApiUrl(config.apiUrl)}/kiosk/commands/${encodeURIComponent(commandId)}/result`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${config.kioskToken}` },
    body: JSON.stringify({ success: Boolean(result.success), message: String(result.message || "").slice(0, 200) }),
  });
  return parseResponse(response);
}

export async function fetchKioskEnrollment(config, { fetchImpl = fetch } = {}) {
  const response = await fetchImpl(`${normalizeApiUrl(config.apiUrl)}/kiosk/enrollment`, { headers: { authorization: `Bearer ${config.kioskToken}` } });
  if ([404, 405].includes(response.status)) { await response.body?.cancel(); return null; }
  const value = await parseResponse(response);
  if (!Object.hasOwn(value, "enrollment")) throw new Error("Dashboard enrollment authority is unavailable.");
  return value.enrollment;
}

export async function sendKioskEnrollmentProgress(config, sessionId, progress, { fetchImpl = fetch } = {}) {
  const response = await fetchImpl(`${normalizeApiUrl(config.apiUrl)}/kiosk/enrollment/${encodeURIComponent(sessionId)}/progress`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${config.kioskToken}` }, body: JSON.stringify(progress),
  });
  const value = await parseResponse(response);
  if (!Object.hasOwn(value, "session")) throw new Error("Dashboard enrollment progress was not confirmed.");
  return value.session;
}

// Reasons the API uses to reject a scan on its merits. Only these stop delivery;
// the scan is then retained locally for review. Anything else (a bare 404 from a
// misrouted deploy or proxy, 405, 410, 413, an HTML error page) is treated as
// transient, so the scan stays queued and is retried with backoff.
export const permanentScanRejections = new Set(["roster_inactive", "no_eligible_meeting", "attendance_complete", "participation_not_started", "pairing_mismatch", "scan_window_closed", "invalid_scan"]);
// The Worker refused the scan because the member scanned on another kiosk seconds before or after it, so the reader
// most likely matched someone else's finger. Nothing was recorded and there is nothing to review: the person rescans.
// Uploads say `rescanSupported` so the Worker refuses only kiosks that understand this; older Workers ignore it.
export const rescanScanRefusals = new Set(["possible_wrong_match"]);
// A module refused a check-out sent live with `moduleChecks` (module SDK 1.13.0). Queued scans never send it, so they are
// never refused this way.
export const moduleCheckOutRefusal = "module_check_out_refused";

// A heartbeat reply's `features` names this when the Worker keeps a refused scan's rosterId for review (ledger N34 a).
// A Worker before it refuses a review record with an unknown field, so records carry it only after a reply named it.
export const scanRosterIdFeature = "scanRosterId";
/** Retained scan records as this Worker accepts them: without rosterId unless it said it keeps them. */
export function scanReviewRecordsFor(records, rosterIdAccepted) {
  return rosterIdAccepted ? records : records.map(({ rosterId: _rosterId, ...record }) => record);
}

// Older APIs send no code. Recognize only their exact semantic messages.
function legacyRejectionCode(status, error) {
  if (status === 404 && /(?:fingerprint|identity) is not linked to an active roster member/i.test(error)) return "roster_inactive";
  if (status === 409 && /No meeting is accepting/i.test(error)) return "no_eligible_meeting";
  if (status === 409 && /already complete/i.test(error)) return "attendance_complete";
  if (status === 409 && /begins on/i.test(error)) return "participation_not_started";
  if (status === 409 && /different kiosk pairing/i.test(error)) return "pairing_mismatch";
  if (status === 409 && /(?:meeting has not started|Attendance is closed for this meeting)/i.test(error)) return "scan_window_closed";
  if (status === 400 && /eventId, memberId, and a valid occurredAt timestamp are required/i.test(error)) return "invalid_scan";
  return undefined;
}

// The PIN step refused a scan: nothing was recorded. For a scan sent with a PIN the member sees why at the kiosk; a
// scan sent without one is settled as a rejection (see sendAttendance).
// pin_throttled: too many wrong PINs online, so the member waits before the next try. It must never fall back to the
// cached hash.
export const pinScanRefusals = new Set(["pin_required", "invalid_pin", "pin_not_set", "pin_locked", "pin_incorrect", "pin_throttled"]);

// The code step refused a scan sent with a Discord code: nothing was recorded, and the member sees why at the kiosk.
// A code scan is sent once, straight from the code screen; it is never queued or sent again.
export const codeScanRefusals = new Set(["code_invalid", "code_throttled", "code_not_enabled", "invalid_code"]);

/** A Worker answer other than 2xx to kioskApiRequest, with its status, code and body. */
export class KioskApiError extends Error {
  constructor(status, body) { super(typeof body?.error === "string" ? body.error.slice(0, 300) : `LancerLogin API returned ${status}`); this.status = status; this.code = typeof body?.code === "string" ? body.code : undefined; this.body = body && typeof body === "object" ? body : {}; }
}

/** A JSON call to a kiosk endpoint with the kiosk credential. A refusal throws KioskApiError; no connection throws as fetch does. */
export async function kioskApiRequest(config, method, path, data, { fetchImpl = fetch } = {}) {
  const response = await fetchImpl(`${normalizeApiUrl(config.apiUrl)}${path}`, { method, headers: { ...(data === undefined ? {} : { "content-type": "application/json" }), authorization: `Bearer ${config.kioskToken}` }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new KioskApiError(response.status, body);
  return body;
}

export class TransientDeliveryError extends Error {
  constructor(status, message) { super(message || `LancerLogin API returned ${status}; the scan stays queued`); this.status = status; this.transient = true; }
}

// Unexpected HTTP rejections (not plain connectivity loss) pause replay with
// capped exponential backoff so a misrouted API is not hammered by every scan.
/** Replay pauses after an unexpected rejection: 30 s, doubling to at most 15 minutes. */
export const deliveryBackoffMs = Object.freeze({ baseMs: 30_000, maxMs: 15 * 60_000 });

export function createDeliveryBackoff({ now = Date.now, baseMs = deliveryBackoffMs.baseMs, maxMs = deliveryBackoffMs.maxMs } = {}) {
  let failures = 0, until = 0;
  return {
    blocked: () => now() < until,
    retryAt: () => until > now() ? until : null,
    succeeded() { failures = 0; until = 0; },
    failed(error) {
      if (!error?.transient) return;
      failures = Math.min(failures + 1, 32);
      until = now() + Math.min(maxMs, baseMs * 2 ** (failures - 1));
    },
  };
}

export async function sendAttendance(config, event, { fetchImpl = fetch } = {}) {
  const response = await fetchImpl(`${normalizeApiUrl(config.apiUrl)}/kiosk/attendance`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${config.kioskToken}` },
    // pin travels only on a scan sent straight from a Require PIN kiosk; it is never part of a queued event. A scan
    // queued after the kiosk checked its cached hash says pinCheck "offline" instead. discordCode takes the place of
    // memberId on a scan sent straight from the code screen, and is likewise never part of a queued event.
    // rosterId goes with the memberId of a fingerprint, badge or code scan: the Worker records the scan for that roster
    // member, never for whoever holds the typed ID now (ledger N34 a). A Worker before it ignores it.
    body: JSON.stringify({ eventId: event.eventId, ...(typeof event.discordCode === "string" ? { discordCode: event.discordCode } : { memberId: event.memberId, ...(typeof event.rosterId === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(event.rosterId) ? { rosterId: event.rosterId } : {}) }), ...(event.meetingId ? { meetingId: event.meetingId } : {}), occurredAt: event.occurredAt, ...(event.pairingId ? { pairingId: event.pairingId } : {}), ...(Number.isInteger(event.matchScore) ? { matchScore: event.matchScore } : {}), ...(typeof event.pin === "string" ? { pin: event.pin } : {}), ...(event.pinCheck === "offline" ? { pinCheck: "offline" } : {}), rescanSupported: true, ...(event.moduleChecks === true ? { moduleChecks: true } : {}) }),
  });
  if (response.status >= 400 && response.status < 500) {
    const contentType = response.headers.get("content-type") ?? "";
    const body = /^application\/json(?:\s*;|\s*$)/i.test(contentType) ? await response.json().catch(() => ({})) : (await response.body?.cancel(), {});
    const error = typeof body?.error === "string" ? body.error.slice(0, 300) : "";
    if (typeof event.pin === "string" && pinScanRefusals.has(body?.code)) return { accepted: false, duplicate: false, pinRefused: true, status: response.status, code: body.code, error, ...(Number.isInteger(body.attemptsLeft) ? { attemptsLeft: body.attemptsLeft } : {}), ...(typeof body.lockedUntil === "string" ? { lockedUntil: body.lockedUntil } : {}) };
    // A PIN refusal for a scan that carries no PIN: Require PIN was turned on after the scan was queued, or before this
    // kiosk heard of it. Sending it again cannot change the answer, so it is settled as a rejection and kept for review
    // like any other; retrying it would hold up every scan queued behind it. The Worker records such a scan itself when
    // it was made before the setting changed, so this is left for scans made after.
    if (typeof event.pin !== "string" && pinScanRefusals.has(body?.code)) return { accepted: false, rejected: true, status: response.status, code: body.code, error };
    if (typeof event.discordCode === "string" && codeScanRefusals.has(body?.code)) return { accepted: false, duplicate: false, codeRefused: true, status: response.status, code: body.code, error, ...(typeof body.retryAt === "string" ? { retryAt: body.retryAt } : {}), ...(Number.isInteger(body.retryAfterSeconds) ? { retryAfterSeconds: body.retryAfterSeconds } : {}) };
    if (response.status === 409 && rescanScanRefusals.has(body?.code)) return { accepted: false, duplicate: false, rescan: true, status: response.status, code: body.code, error, eventId: event.eventId };
    // A module refused a live check-out (module SDK 1.13.0): nothing was recorded, the member stays checked in, and the
    // scan is settled without review. Only a scan sent with moduleChecks can get this answer.
    if (response.status === 409 && body?.code === moduleCheckOutRefusal && event.moduleChecks === true) {
      const refusal = scanRefusalFrom({ ...body, reason: "module_refused" }) ?? { reason: "module_refused", title: "Check-out not recorded", lines: [] };
      return { accepted: false, duplicate: false, moduleRefused: true, status: response.status, code: body.code, error, eventId: event.eventId, refusal };
    }
    const code = typeof body?.code === "string" && permanentScanRejections.has(body.code) ? body.code : legacyRejectionCode(response.status, error);
    // A Worker that says why (no meeting open, attendance already settled) lets the kiosk show that instead of its
    // generic refusal screen. Older Workers send no reason, and the screen stays as it was.
    const refusal = scanRefusalFrom(body);
    if (code) return { accepted: false, rejected: true, status: response.status, code, error, ...(refusal ? { refusal } : {}) };
    throw new TransientDeliveryError(response.status, error);
  }
  const result = await parseResponse(response);
  if (result?.eventId !== event.eventId || (result.accepted !== true && result.duplicate !== true)) throw new Error("The attendance response did not confirm this scan");
  return result;
}

// Reasons the Worker refuses a local enrollment report on its merits. Resending cannot change them, so the kiosk
// drops the report: the member left the roster, the kiosk was paired again, or the report is malformed.
export const permanentEnrollmentRejections = new Set(["roster_inactive", "pairing_mismatch", "invalid_enrollment"]);

// A Worker older than the kiosk has no local enrollment endpoint. The report stays parked in its queue and is
// retried with a long backoff until the Worker is updated; attendance never waits on it.
export class MissingEndpointError extends TransientDeliveryError {
  constructor(status) { super(status, `LancerLogin API returned ${status} for local enrollment reports; the report stays queued until the Worker is updated`); this.missing = true; }
}

/** Report that a fingerprint was enrolled on this kiosk. Only the member, time and pairing are sent, never templates. */
export async function sendLocalEnrollment(config, report, { fetchImpl = fetch } = {}) {
  const response = await fetchImpl(`${normalizeApiUrl(config.apiUrl)}/kiosk/fingerprint-enrollments`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${config.kioskToken}` },
    body: JSON.stringify({ eventId: report.eventId, rosterId: report.rosterId, enrolledAt: report.enrolledAt, ...(report.pairingId ? { pairingId: report.pairingId } : {}) }),
  });
  if (response.status >= 400 && response.status < 500) {
    const contentType = response.headers.get("content-type") ?? "";
    const body = /^application\/json(?:\s*;|\s*$)/i.test(contentType) ? await response.json().catch(() => ({})) : (await response.body?.cancel(), {});
    if (typeof body?.code === "string" && permanentEnrollmentRejections.has(body.code)) return { accepted: false, dropped: true, status: response.status, code: body.code };
    if ([404, 405].includes(response.status)) throw new MissingEndpointError(response.status);
    throw new TransientDeliveryError(response.status, typeof body?.error === "string" ? body.error.slice(0, 300) : "");
  }
  const result = await parseResponse(response);
  if (result?.eventId !== report.eventId || (result.accepted !== true && result.duplicate !== true)) throw new Error("The enrollment report response did not confirm this report");
  return result;
}

export { normalizeApiUrl };
