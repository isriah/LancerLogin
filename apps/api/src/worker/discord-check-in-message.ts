// The Discord check-in message (migration 0123): while a meeting's attendance is open and its Discord check-in is on, one
// message in the attendance channel with Check in and Check out buttons. The scheduler keeps it in step with the meeting;
// an Admin or Operator can post it again from the meeting's page when Discord refused it. The clicks are handled in
// discord-interaction.ts and follow the same rules as /checkin and /checkout.
import { attendanceWindow } from "../attendance-lifecycle.ts";
import { savedAttendanceAllowances } from "../attendance-allowances.ts";
import { type D1Database } from "../d1-usage.ts";
import { discordCheckInButtons, discordCheckInSql, type DiscordCheckInMode } from "../discord-check-in.ts";
import { HttpError } from "../http-error.ts";
import { SchedulerBudgetError, type PassCost } from "../scheduler-budget.ts";
import { type Env, passAllows, passFits, passMore, requireDatabase, requireRole, response, sha256, writeAudit } from "./core.ts";
import { deliveryPausedUntil, requireDeliveryRunning } from "./delivery.ts";
import { discordConfiguration, discordRequest } from "./discord-core.ts";
import { clockTime, discordChannelMissing, discordDeliveryRetryDue, discordMessageMissing, discordReportText, DISCORD_DELIVERY_MAX_ATTEMPTS } from "./discord-notifications.ts";
import { integrationRecord } from "./integration-support.ts";

type Tracked = { meetingId: string; postId: string; channelId: string; messageId: string | null; contentHash: string | null; attempts: number; updatedAt: string };
type CheckInMeeting = { id: string; title: string; startsAt: string; endsAt: string; mode: DiscordCheckInMode };
type Timing = { lateScanMinutes: number; earlyScanMinutes: number; timeZone: string };

const trackedColumns = "p.meeting_id AS meetingId, p.post_id AS postId, p.channel_id AS channelId, p.message_id AS messageId, p.content_hash AS contentHash, p.attempts, p.updated_at AS updatedAt";
const messageOf = (row: Tracked) => `/channels/${encodeURIComponent(row.channelId)}/messages/${encodeURIComponent(row.messageId!)}`;
const gone = (error: unknown) => discordMessageMissing(error) || discordChannelMissing(error);

/** Discord's "components v2" layout: a colored container instead of an embed, which would need the Embed Links permission. */
const COMPONENTS_V2 = 1 << 15;
const container = 17, textDisplay = 10;
function checkInMessage(meeting: CheckInMeeting, timing: Timing) {
  const { closes } = attendanceWindow(meeting, timing.lateScanMinutes, timing.earlyScanMinutes);
  const time = (value: string) => clockTime(value, timing.timeZone);
  const text = `### ${discordReportText(meeting.title, 200) || "Meeting"}\n${time(meeting.startsAt)} to ${time(meeting.endsAt)}\n-# Attendance is open until ${time(new Date(closes).toISOString())}. Only you see the reply.`;
  return {
    flags: COMPONENTS_V2,
    components: [{ type: container, accent_color: 0x248046, components: [{ type: textDisplay, content: text }] }, ...discordCheckInButtons(meeting.id)],
    allowed_mentions: { parse: [] },
  };
}
/**
 * This meeting's message among the channel's latest, when an earlier attempt posted it but could not record it. Discord
 * drops a repeated nonce only for a few minutes, and a retry can come later. A reminder has the buttons but no container.
 */
async function findPosted(config: Record<string, string>, meetingId: string): Promise<string | undefined> {
  try {
    const { body } = await discordRequest<unknown>(config, `/channels/${encodeURIComponent(config.channelId)}/messages?limit=50`, { method: "GET" });
    const button = discordCheckInButtons(meetingId)[0]!.components[0]!.custom_id;
    const found = (Array.isArray(body) ? body as { id?: unknown; components?: { type?: unknown; components?: { custom_id?: unknown }[] }[] }[] : [])
      .find((message) => message.components?.[0]?.type === container && message.components.some((row) => row.components?.some((item) => item.custom_id === button)));
    return found ? String(found.id) : undefined;
  } catch (error) { if (error instanceof SchedulerBudgetError) throw error; return undefined; }
}
/** The meeting's attendance window, or undefined when its stored times cannot be read: one bad row must not stop the job. */
const windowOf = (meeting: CheckInMeeting, timing: Timing) => { try { const window = attendanceWindow(meeting, timing.lateScanMinutes, timing.earlyScanMinutes); return Number.isFinite(window.opens) && Number.isFinite(window.closes) ? window : undefined; } catch { return undefined; } };
const forget = (db: D1Database, row: Tracked) => db.prepare("DELETE FROM discord_check_in_messages WHERE installation_id = 'primary' AND meeting_id = ? AND post_id = ?").bind(row.meetingId, row.postId).run();
const recordFailure = (db: D1Database, row: Pick<Tracked, "meetingId" | "postId">, error: unknown, attempted: boolean) => db.prepare(`UPDATE discord_check_in_messages SET last_error = ?, updated_at = ?${attempted ? "" : ", attempts = attempts + 1"} WHERE installation_id = 'primary' AND meeting_id = ? AND post_id = ?`)
  .bind(error instanceof Error ? error.message.slice(0, 300) : "Discord delivery failed", new Date().toISOString(), row.meetingId, row.postId).run();

/**
 * Posts the meeting's message. The row is claimed first, so of two passes only one posts; and the post carries a nonce
 * from the row's post_id, so a pass stopped after Discord accepted it gets the same message back on a quick retry; a later one looks for it first. False when
 * another pass has the claim.
 */
async function post(db: D1Database, config: Record<string, string>, meeting: CheckInMeeting, timing: Timing, row: Tracked | null): Promise<boolean> {
  const now = new Date().toISOString(); const postId = row?.postId ?? crypto.randomUUID();
  const claim = row
    ? await db.prepare("UPDATE discord_check_in_messages SET channel_id = ?, attempts = attempts + 1, updated_at = ? WHERE installation_id = 'primary' AND meeting_id = ? AND post_id = ? AND message_id IS NULL AND attempts = ? AND updated_at = ?").bind(config.channelId, now, meeting.id, postId, row.attempts, row.updatedAt).run()
    : await db.prepare("INSERT OR IGNORE INTO discord_check_in_messages (installation_id, meeting_id, post_id, channel_id, attempts, updated_at) VALUES ('primary', ?, ?, ?, 1, ?)").bind(meeting.id, postId, config.channelId, now).run();
  if ((claim.meta?.changes ?? 1) !== 1) return false;
  try {
    const payload = checkInMessage(meeting, timing); const nonce = (await sha256(`discord-check-in-message:primary:${postId}`)).slice(0, 25);
    const already = row ? await findPosted(config, meeting.id) : undefined;
    const { body } = already ? { body: { id: already } } : await discordRequest(config, `/channels/${encodeURIComponent(config.channelId)}/messages`, { method: "POST", body: JSON.stringify({ ...payload, nonce, enforce_nonce: true }) });
    const messageId = String(body.id ?? ""); if (!messageId) throw new HttpError(502, "Discord did not return a message identifier");
    await db.prepare("UPDATE discord_check_in_messages SET message_id = ?, content_hash = ?, attempts = 0, last_error = NULL, updated_at = ? WHERE installation_id = 'primary' AND meeting_id = ? AND post_id = ?").bind(messageId, already ? null : await sha256(JSON.stringify(payload)), new Date().toISOString(), meeting.id, postId).run();
    return true;
  } catch (error) {
    if (!(error instanceof SchedulerBudgetError)) await recordFailure(db, { meetingId: meeting.id, postId }, error, true);
    throw error;
  }
}

// One read of the settings and both lists, then per message a claim, the write after it and the authority check before its request.
const CHECK_IN_MESSAGE_COST: PassCost = { d1: 5, external: 2 };
const CHECK_IN_MESSAGES_PER_PASS = 2;
const DAY = 86_400_000;
/** How often an open, unchanged message is checked in Discord, so one deleted there by hand is posted again. */
const CHECK_IN_MESSAGE_REFRESH_MS = 10 * 60_000;
/** The scheduled job: posts what is missing for meetings open now and brings every tracked message up to date. */
export async function processDiscordCheckInMessages(env: Env, now = Date.now()): Promise<void> {
  const discord = await integrationRecord(env, "discord"); if (!discord || discord.enabled === 0 || !discord.verifiedAt) return;
  if (await deliveryPausedUntil(env) !== null) return;
  const db = requireDatabase(env);
  // Stored meeting times may hold an offset, so the text bounds leave a day each way and attendanceWindow decides.
  const [settings, waiting, tracked] = await db.batch([
    db.prepare("SELECT late_scan_minutes AS lateScanMinutes, early_scan_minutes AS earlyScanMinutes, time_zone AS timeZone FROM organization_settings WHERE installation_id = 'primary'"),
    db.prepare(`SELECT m.id, m.title, m.starts_at AS startsAt, m.ends_at AS endsAt, ${discordCheckInSql("m")} AS mode FROM meetings m WHERE m.installation_id = 'primary' AND m.deleted_at IS NULL AND m.is_test = 0 AND m.ends_at > ? AND m.starts_at < ? AND ${discordCheckInSql("m")} <> 'off'
      AND NOT EXISTS (SELECT 1 FROM discord_check_in_messages p WHERE p.installation_id = m.installation_id AND p.meeting_id = m.id) ORDER BY m.starts_at LIMIT 100`).bind(new Date(now - 2 * DAY).toISOString(), new Date(now + 2 * DAY).toISOString()),
    db.prepare(`SELECT ${trackedColumns}, m.id, m.title, m.starts_at AS startsAt, m.ends_at AS endsAt, CASE WHEN m.id IS NULL THEN 'off' ELSE ${discordCheckInSql("m")} END AS mode FROM discord_check_in_messages p LEFT JOIN meetings m ON m.installation_id = p.installation_id AND m.id = p.meeting_id AND m.deleted_at IS NULL WHERE p.installation_id = 'primary' ORDER BY p.updated_at LIMIT 100`),
  ]);
  const saved = settings?.results?.[0] as Partial<Timing> | undefined; const timing: Timing = { lateScanMinutes: saved?.lateScanMinutes ?? 30, earlyScanMinutes: saved?.earlyScanMinutes ?? 15, timeZone: saved?.timeZone || "UTC" };
  const work: { retry: boolean; run: (config: Record<string, string>) => Promise<unknown> }[] = [];
  for (const meeting of (waiting?.results ?? []) as CheckInMeeting[]) {
    const window = windowOf(meeting, timing);
    if (window && now >= window.opens && now <= window.closes) work.push({ retry: false, run: (config) => post(db, config, meeting, timing, null) });
  }
  for (const row of (tracked?.results ?? []) as (Tracked & CheckInMeeting)[]) {
    const window = row.id ? windowOf(row, timing) : undefined;
    const open = Boolean(window) && row.mode !== "off" && now >= window!.opens && now <= window!.closes;
    const due = row.attempts === 0 || discordDeliveryRetryDue(row.attempts, row.updatedAt, now); const retry = row.attempts > 0;
    if (!row.messageId) {
      // Never posted. Nothing is left to post once attendance is not open.
      if (!open) work.push({ retry, run: () => forget(db, row) });
      else if (due) work.push({ retry, run: (config) => post(db, config, row, timing, row) });
      continue;
    }
    // Discord kept refusing: stop following it once the meeting no longer needs it.
    if (!open && row.attempts >= DISCORD_DELIVERY_MAX_ATTEMPTS) { work.push({ retry, run: () => forget(db, row) }); continue; }
    if (!due) continue;
    work.push({ retry, run: async (config) => {
      const moved = open && row.channelId !== config.channelId;
      // A deleted meeting has no title or times to show, so its message is only ever removed.
      const payload = open && !moved ? checkInMessage(row, timing) : null; const hash = payload ? await sha256(JSON.stringify(payload)) : null;
      const same = hash !== null && hash === row.contentHash;
      if (same && Date.parse(row.updatedAt) + CHECK_IN_MESSAGE_REFRESH_MS > now) return false;
      try {
        // Attendance closed, or the meeting was deleted, turned off or moved to a later time: the message goes, and a later
        // pass posts a new one if the meeting opens again. The same when the attendance channel was changed.
        if (same) await discordRequest(config, messageOf(row), { method: "GET" });
        else if (payload) await discordRequest(config, messageOf(row), { method: "PATCH", body: JSON.stringify(payload) });
        else await discordRequest(config, messageOf(row), { method: "DELETE" });
      } catch (error) {
        if (error instanceof SchedulerBudgetError) throw error;
        // An old channel the bot can no longer reach must not hold back the post in the new one.
        if (!gone(error) && !moved) { await recordFailure(db, row, error, false); throw error; }
        // Another slice posts the replacement.
        await forget(db, row); if (open) passMore(env); return true;
      }
      if (hash) await db.prepare("UPDATE discord_check_in_messages SET content_hash = ?, attempts = 0, last_error = NULL, updated_at = ? WHERE installation_id = 'primary' AND meeting_id = ? AND post_id = ?").bind(hash, new Date().toISOString(), row.meetingId, row.postId).run();
      else { await forget(db, row); if (moved) passMore(env); }
      return true;
    } });
  }
  if (!work.length) return;
  const config = await discordConfiguration(env); let done = 0;
  for (const [index, { retry, run }] of work.entries()) {
    if (done >= CHECK_IN_MESSAGES_PER_PASS) { if (work.slice(index).some((item) => !item.retry)) passMore(env); break; }
    if (!(retry ? passFits(env, CHECK_IN_MESSAGE_COST) : passAllows(env, CHECK_IN_MESSAGE_COST))) break;
    // One message that fails (its row says why) must not hold back the others.
    try { if (await run(config)) done += 1; } catch (error) { if (error instanceof SchedulerBudgetError) throw error; done += 1; }
  }
}

/** Post again on the meeting's page, shown when Discord refused the message. It tries now, whatever the retry's wait. */
export async function postDiscordCheckInMessage(request: Request, env: Env, meetingId: string): Promise<Response> {
  const principal = await requireRole(request, env, ["admin", "operator"]); const db = requireDatabase(env);
  const [meeting, allowances, settings, row] = await Promise.all([
    db.prepare(`SELECT m.id, m.title, m.starts_at AS startsAt, m.ends_at AS endsAt, ${discordCheckInSql("m")} AS mode FROM meetings m WHERE m.installation_id = 'primary' AND m.id = ? AND m.deleted_at IS NULL`).bind(meetingId).first<CheckInMeeting>(),
    savedAttendanceAllowances(db),
    db.prepare("SELECT time_zone AS timeZone FROM organization_settings WHERE installation_id = 'primary'").first<{ timeZone?: string }>(),
    db.prepare(`SELECT ${trackedColumns} FROM discord_check_in_messages p WHERE p.installation_id = 'primary' AND p.meeting_id = ?`).bind(meetingId).first<Tracked>(),
  ]);
  if (!meeting) throw new HttpError(404, "Meeting not found");
  if (meeting.mode === "off") throw new HttpError(409, "Discord check-in is off for this meeting");
  const timing: Timing = { lateScanMinutes: allowances.lateScanMinutes, earlyScanMinutes: allowances.earlyScanMinutes, timeZone: settings?.timeZone || "UTC" };
  const { opens, closes } = attendanceWindow(meeting, timing.lateScanMinutes, timing.earlyScanMinutes);
  if (Date.now() < opens || Date.now() > closes) throw new HttpError(409, "The check-in message is posted only while the meeting's attendance is open");
  if (row?.messageId) return response({ posted: true });
  await requireDeliveryRunning(env);
  if (!await post(db, await discordConfiguration(env), meeting, timing, row)) throw new HttpError(409, "The check-in message is already being posted. Try again in a moment.");
  await writeAudit(db, principal, "discord.check_in_message_posted", "meeting", meetingId, { manual: true });
  return response({ posted: true });
}
