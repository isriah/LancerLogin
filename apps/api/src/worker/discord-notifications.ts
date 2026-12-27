import { purgedNoticeCleanup } from "../meeting-data-deletion.ts";
import { discordCheckInButtons, discordCheckInSql } from "../discord-check-in.ts";
import { memberDateText } from "../member-date-text.ts";
import { attendanceAnomalyMinutes, attendanceClosesAt, DEFAULT_ANOMALY_THRESHOLD_MINUTES } from "../attendance-lifecycle.ts";
import { evaluateAttendance, localDate as policyLocalDate, participationStartDate } from "../attendance-policy.ts";
import { type D1Database } from "../d1-usage.ts";
import { SchedulerBudgetError, type PassCost } from "../scheduler-budget.ts";
import { HttpError } from "../http-error.ts";
import { coalescingDatabase } from "../d1-coalesce.ts";
import { DiscordResponseError, type Env, type Principal, parseJson, passAllows, passFits, passMore, requireDatabase, requireRole, response, sha256, writeAudit } from "./core.ts";
import { deliveryPausedUntil } from "./delivery.ts";
import { discordConfiguration, discordRequest } from "./discord-core.ts";
import { integrationRecord, requireIntegrationEnabled } from "./integration-support.ts";
import { policyData } from "./policy-data.ts";
import { defaultDiscordReportOptions, discordAttendanceReportParts, parseDiscordReportOptions, type DiscordReportOptions, type DiscordReportSections } from "../discord-attendance-report.ts";

export const discordMessageMissing = (error: unknown): error is DiscordResponseError => error instanceof DiscordResponseError && error.discordStatus === 404 && error.discordCode === 10_008;
export const discordChannelMissing = (error: unknown): error is DiscordResponseError => error instanceof DiscordResponseError && error.discordStatus === 404 && error.discordCode === 10_003;
type DiscordMessageComponents = { type: number; components: { type: number; style: number; label: string; custom_id: string }[] }[];
export const discordAttendanceReportComponents: DiscordMessageComponents = [{ type: 1, components: [{ type: 2, style: 1, label: "View my attendance report", custom_id: "lancerlogin-attendance-report" }] }];
/**
 * Keeps one Discord message per `stateKey` showing `content`: edits it when the content changed, posts it when there is
 * none, and pins it when asked. Its id and content hash are tracked in integration_state.
 *
 * An unchanged message is checked against Discord (does it still exist, is it still pinned) only when its row was last
 * written `refreshMs` or longer ago; in between it costs no request. The check records its time on the row.
 *
 * Posting is idempotent. A pass may post only after claiming the post in D1, and the claim succeeds only while the
 * tracked row is still what this pass read and no other pass claimed within DISCORD_TRACKED_MESSAGE_CLAIM_MS; a pass
 * that loses resolves unchanged, leaving the message to the winner. The post also carries a nonce derived from the key
 * and content with enforce_nonce, so if a pass is stopped after Discord accepted its message but before the id was
 * saved, a retry within Discord's nonce window gets the same message back instead of a second one.
 */
export async function upsertTrackedDiscordMessage(db: D1Database, config: Record<string, string>, stateKey: string, content: string, pin = false, components?: DiscordMessageComponents, refreshMs = 0): Promise<{ changed: boolean; messageId: string }> {
  const payload = { content, allowed_mentions: { parse: [] }, ...(components ? { components } : {}) };
  const contentHash = await sha256(components ? JSON.stringify({ content, components }) : content); const messagesPath = `/channels/${encodeURIComponent(config.channelId)}/messages`;
  const existing = await db.prepare("SELECT external_id AS externalId, content_hash AS contentHash, updated_at AS updatedAt FROM integration_state WHERE installation_id = 'primary' AND provider = 'discord' AND state_key = ?").bind(stateKey).first<{ externalId?: string; contentHash?: string; updatedAt?: string }>();
  let messageId = existing?.externalId ?? ""; let changed = false; let pinned = false; let checked = false;
  if (messageId) {
    const unchanged = existing?.contentHash === contentHash;
    // Checked recently enough: nothing to ask Discord.
    if (unchanged && refreshMs > 0 && Date.parse(existing?.updatedAt ?? "") + refreshMs > Date.now()) return { changed: false, messageId };
    try {
      // An unchanged message is only checked: it still exists, and whether it is still pinned.
      if (unchanged) { pinned = (await discordRequest<{ pinned?: unknown }>(config, `${messagesPath}/${encodeURIComponent(messageId)}`, { method: "GET" })).body?.pinned === true; checked = true; }
      else {
        const { body } = await discordRequest(config, `${messagesPath}/${encodeURIComponent(messageId)}`, { method: "PATCH", body: JSON.stringify(payload) });
        messageId = String(body.id ?? messageId); changed = true;
      }
    } catch (error) {
      if (!discordMessageMissing(error)) throw error;
      messageId = "";
    }
  }
  const claimKey = `${stateKey}:post-claim`; let claimed = false;
  if (!messageId) {
    const now = new Date();
    const claim = await db.prepare("INSERT INTO integration_state (installation_id, provider, state_key, external_id, updated_at) SELECT 'primary', 'discord', ?, ?, ? WHERE COALESCE((SELECT external_id FROM integration_state WHERE installation_id = 'primary' AND provider = 'discord' AND state_key = ?), '') = ? ON CONFLICT(installation_id, provider, state_key) DO UPDATE SET external_id = excluded.external_id, updated_at = excluded.updated_at WHERE integration_state.updated_at < ?")
      .bind(claimKey, contentHash, now.toISOString(), stateKey, existing?.externalId ?? "", new Date(now.getTime() - DISCORD_TRACKED_MESSAGE_CLAIM_MS).toISOString()).run();
    // Another pass is posting this message, or already has.
    if ((claim.meta?.changes ?? 1) !== 1) return { changed: false, messageId: "" };
    claimed = true;
    const nonce = (await sha256(`discord-tracked-message:primary:${stateKey}:${contentHash}`)).slice(0, 25);
    const { body } = await discordRequest(config, messagesPath, { method: "POST", body: JSON.stringify({ ...payload, nonce, enforce_nonce: true }) });
    messageId = String(body.id ?? ""); changed = true;
    if (!messageId) throw new HttpError(502, "Discord did not return a managed message identifier");
  }
  // The recorded message and content only change when Discord's did, and a message Discord reports pinned stays pinned.
  // A check with nothing to change records only its time, so the next one waits for the refresh interval.
  if (changed || checked || messageId !== existing?.externalId || existing?.contentHash !== contentHash) {
    const now = new Date().toISOString();
    const write = db.prepare("INSERT INTO integration_state (installation_id, provider, state_key, external_id, content_hash, updated_at) VALUES ('primary', 'discord', ?, ?, ?, ?) ON CONFLICT(installation_id, provider, state_key) DO UPDATE SET external_id = excluded.external_id, content_hash = excluded.content_hash, updated_at = excluded.updated_at").bind(stateKey, messageId, contentHash, now);
    // The claim is released with the write that makes it unnecessary: later passes read the new message id.
    if (claimed) await db.batch([write, db.prepare("DELETE FROM integration_state WHERE installation_id = 'primary' AND provider = 'discord' AND state_key = ?").bind(claimKey)]);
    else await write.run();
  }
  if (pin && !pinned) await discordRequest(config, `/channels/${encodeURIComponent(config.channelId)}/messages/pins/${encodeURIComponent(messageId)}`, { method: "PUT" });
  return { changed, messageId };
}
export async function linkDiscordMember(request: Request, env: Env): Promise<Response> {
  const principal = await requireRole(request, env, ["admin", "operator"]); await requireIntegrationEnabled(env, "discord"); const db = requireDatabase(env); const input = await parseJson<{ memberId?: string; discordUserId?: string | null }>(request);
  if (!input.memberId || (input.discordUserId !== null && !/^\d{10,24}$/.test(input.discordUserId ?? ""))) throw new HttpError(400, "Member and a valid Discord user ID are required");
  await db.prepare("UPDATE members SET discord_user_id = ? WHERE installation_id = 'primary' AND id = ?").bind(input.discordUserId, input.memberId).run();
  await writeAudit(db, principal, input.discordUserId ? "discord.member_linked" : "discord.member_unlinked", "member", input.memberId);
  return response({ linked: Boolean(input.discordUserId), memberId: input.memberId });
}
export async function linkedAbsentMembers(db: D1Database, meetingId: string): Promise<{ id: string; discordUserId: string }[]> {
  // The evaluation's nine policy reads start together, so they go to D1 as one batch: one query against the
  // invocation's limit instead of nine.
  const data = await policyData(coalescingDatabase(db), { meetingId }); const meeting = data.meetings.find((item) => item.id === meetingId);
  if (!meeting || !meeting.required) return [];
  const expected = new Set(evaluateAttendance({ ...data, meetings: [meeting], now: new Date(Math.max(Date.now(), Date.parse(meeting.attendanceClosesAt) + 1)).toISOString() }).filter((item) => item.member.active && item.rows.some((row) => row.meetingId === meetingId && row.eligibility === "required" && (row.disposition === "absent" || Date.now() >= Date.parse(meeting.attendanceClosesAt) && row.disposition === "active"))).map((item) => item.member.id));
  // The evaluation above projects to the close, where an open check-in counts as absent. Until then that member is still attending.
  if (Date.now() < Date.parse(meeting.attendanceClosesAt)) for (const observation of data.observations) if (observation.meetingId === meetingId && observation.disposition === "active") expected.delete(observation.memberId);
  if (!expected.size) return [];
  const linked = await db.prepare("SELECT id, discord_user_id AS discordUserId FROM members WHERE installation_id = 'primary' AND active = 1 AND discord_user_id IS NOT NULL").all<{ id: string; discordUserId: string }>();
  return (linked.results ?? []).filter((member) => expected.has(member.id));
}
const DISCORD_MESSAGE_CONTENT_LIMIT = 2_000;
const DISCORD_ALLOWED_MENTION_LIMIT = 100;
type DiscordAttendanceMember = { id: string; discordUserId: string };
function discordAttendancePayload(meeting: { id: string; title: string }, members: DiscordAttendanceMember[]) {
  const userIds = members.map((member) => member.discordUserId);
  const mentions = userIds.map((id) => `<@${id}>`).join(" ");
  return {
    content: `Attendance has closed for **${meeting.title}**. The following members are marked absent: ${mentions}\nIf you attended, use the button below to request a private review. Your attendance will not change until an Operator or Admin approves it. Ask general questions in the thread under the first message in this notice.`,
    allowed_mentions: { parse: [], users: userIds },
    components: [{ type: 1, components: [{ type: 2, style: 2, label: "Contest absence", custom_id: `lancerlogin-attendance:${meeting.id}` }] }],
  };
}
/** The message sent by hand while attendance is still open (N35): who hasn't checked in yet, with no contest button. */
const discordCheckInReminderPayload = (buttons: boolean) => (meeting: { id: string; title: string }, members: DiscordAttendanceMember[]) => {
  const userIds = members.map((member) => member.discordUserId);
  return {
    content: `These members haven't checked in yet for **${meeting.title}**: ${userIds.map((id) => `<@${id}>`).join(" ")}\nIf you're here, check in ${buttons ? "below or " : ""}at the kiosk.`,
    allowed_mentions: { parse: [], users: userIds },
    ...(buttons ? { components: discordCheckInButtons(meeting.id) } : {}),
  };
};
type DiscordAttendancePayload = (meeting: { id: string; title: string }, members: DiscordAttendanceMember[]) => { content: string };
function discordAttendanceChunks(meeting: { id: string; title: string }, members: DiscordAttendanceMember[], payloadFor: DiscordAttendancePayload = discordAttendancePayload): DiscordAttendanceMember[][] {
  const chunks: DiscordAttendanceMember[][] = [];
  let current: DiscordAttendanceMember[] = [];
  for (const member of members) {
    const candidate = [...current, member];
    if (candidate.length > DISCORD_ALLOWED_MENTION_LIMIT || payloadFor(meeting, candidate).content.length > DISCORD_MESSAGE_CONTENT_LIMIT) {
      if (!current.length) throw new HttpError(500, "Discord attendance notice text leaves no room for a member mention");
      chunks.push(current);
      current = [member];
      if (payloadFor(meeting, current).content.length > DISCORD_MESSAGE_CONTENT_LIMIT) throw new HttpError(500, "Discord attendance notice text leaves no room for a member mention");
    } else current = candidate;
  }
  if (current.length) chunks.push(current);
  return chunks;
}
/**
 * A check-in reminder sent by hand before attendance closes (N35). It names the linked members the meeting is required
 * for who haven't checked in, and is a snapshot: it is never edited, it opens no thread and offers no contest, and it
 * leaves `discord_attendance_notifications` alone, so the notice at the close still posts with the final list.
 */
export async function sendDiscordCheckInReminder(env: Env, meeting: { id: string; title: string }, actor: Principal): Promise<{ posted: boolean; reminder: true; linkedMissingCount: number; messageId?: string }> {
  const config = await discordConfiguration(env); const db = requireDatabase(env);
  const members = await linkedAbsentMembers(db, meeting.id);
  if (!members.length) return { posted: false, reminder: true, linkedMissingCount: 0 };
  // A meeting that allows Discord check-in gets its buttons on the reminder too.
  const own = await db.prepare(`SELECT ${discordCheckInSql("m")} AS mode FROM meetings m WHERE m.installation_id = 'primary' AND m.id = ?`).bind(meeting.id).first<{ mode: string }>();
  const payloadFor = discordCheckInReminderPayload(own?.mode === "on" || own?.mode === "code");
  let messageId: string | undefined;
  for (const chunk of discordAttendanceChunks(meeting, members, payloadFor)) {
    const { body } = await discordRequest(config, `/channels/${encodeURIComponent(config.channelId)}/messages`, { method: "POST", body: JSON.stringify(payloadFor(meeting, chunk)) });
    messageId ??= String(body.id ?? "") || undefined;
  }
  await writeAudit(db, actor, "discord.check_in_reminder_sent", "meeting", meeting.id, { linkedMissingCount: members.length, ...(messageId ? { messageId } : {}), manual: true });
  return { posted: true, reminder: true, linkedMissingCount: members.length, ...(messageId ? { messageId } : {}) };
}
/**
 * How long after its last attempt a failed Discord notice or anomaly report may be tried again: the calendar operations'
 * backoff (one minute, doubling from 2^attempts seconds, at most an hour), and never again once it has been attempted
 * DISCORD_DELIVERY_MAX_ATTEMPTS times. A row with no readable time is due.
 */
export const DISCORD_DELIVERY_MAX_ATTEMPTS = 16;
const discordDeliveryRetryDelay = (attempts: number) => Math.min(3_600_000, Math.max(60_000, 2 ** Math.min(Math.max(attempts, 0), 12) * 1_000));
export function discordDeliveryRetryDue(attempts: number | null | undefined, updatedAt: string | null | undefined, now: number): boolean {
  const count = Number(attempts ?? 0); if (count >= DISCORD_DELIVERY_MAX_ATTEMPTS) return false;
  const last = Date.parse(updatedAt ?? ""); return !Number.isFinite(last) || last + discordDeliveryRetryDelay(count) <= now;
}
/**
 * A notice still `pending` this long after its last write is one whose delivery never reached its own ending: the
 * invocation was stopped (a platform limit, a deploy) before it could record success or failure. The scheduler then
 * takes it up again; the recipients already recorded for its delivery are not mentioned twice.
 */
const DISCORD_ATTENDANCE_PENDING_STALE_MS = 10 * 60_000;
/** The meeting bound last is still there and not deleted: a notice's records are written only then (N24). */
const liveMeeting = "EXISTS (SELECT 1 FROM meetings WHERE installation_id = 'primary' AND id = ? AND deleted_at IS NULL)";
export async function sendDiscordAttendanceNotification(env: Env, meeting: { id: string; title: string }, options: { force?: boolean; actor?: Principal; contestWindowHours?: number } = {}): Promise<{ posted: boolean; duplicate?: boolean; linkedMissingCount: number; messageId?: string }> {
  const config = await discordConfiguration(env); const db = requireDatabase(env); const now = new Date().toISOString();
  const existing = await db.prepare("SELECT status, message_id AS messageId, attempts, delivery_id AS deliveryId FROM discord_attendance_notifications WHERE installation_id = 'primary' AND meeting_id = ?").bind(meeting.id).first<{ status: string; messageId?: string; attempts: number; deliveryId?: string }>();
  if (!options.force && ["delivered", "no_recipients"].includes(existing?.status ?? "")) return { posted: existing?.status === "delivered", duplicate: true, linkedMissingCount: 0, messageId: existing?.messageId };
  const resume = Boolean(existing?.deliveryId && ["pending", "failed"].includes(existing.status));
  const deliveryId = resume ? existing!.deliveryId! : crypto.randomUUID();
  if (!existing) await db.prepare("INSERT INTO discord_attendance_notifications (installation_id, meeting_id, status, attempts, updated_at, channel_id, delivery_id) VALUES ('primary', ?, 'pending', 1, ?, ?, ?)").bind(meeting.id, now, config.channelId, deliveryId).run();
  else if (resume) await db.prepare("UPDATE discord_attendance_notifications SET status = 'pending', attempts = attempts + 1, last_error = NULL, updated_at = ? WHERE installation_id = 'primary' AND meeting_id = ? AND delivery_id = ?").bind(now, meeting.id, deliveryId).run();
  else await db.prepare("UPDATE discord_attendance_notifications SET status = 'pending', message_id = NULL, attempts = attempts + 1, last_error = NULL, processed_at = NULL, updated_at = ?, channel_id = ?, expires_at = NULL, deleted_at = NULL, thread_created_at = NULL, delivery_id = ? WHERE installation_id = 'primary' AND meeting_id = ?").bind(now, config.channelId, deliveryId, meeting.id).run();
  // Everything after the `pending` write is inside the try, so any failure (the absence evaluation included) is
  // recorded as failed with its reason and retried with backoff instead of leaving the notice pending.
  try {
    const members = await linkedAbsentMembers(db, meeting.id);
    if (!members.length) {
      await db.prepare("UPDATE discord_attendance_notifications SET status = 'no_recipients', processed_at = ?, updated_at = ? WHERE installation_id = 'primary' AND meeting_id = ? AND delivery_id = ?").bind(now, now, meeting.id, deliveryId).run();
      return { posted: false, linkedMissingCount: 0 };
    }
    const delivered = resume ? await db.prepare("SELECT member_id AS memberId, message_id AS messageId FROM discord_attendance_recipients WHERE installation_id = 'primary' AND meeting_id = ? AND delivery_id = ? ORDER BY delivered_at, message_id").bind(meeting.id, deliveryId).all<{ memberId: string; messageId: string }>() : { results: [] };
    const deliveredRows = delivered.results ?? [];
    const deliveredMemberIds = new Set(deliveredRows.map((row) => row.memberId));
    const remaining = members.filter((member) => !deliveredMemberIds.has(member.id));
    let messageId = resume ? existing?.messageId ?? deliveredRows[0]?.messageId : undefined;
    for (const chunk of discordAttendanceChunks(meeting, remaining)) {
      const payload = discordAttendancePayload(meeting, chunk);
      const { body } = await discordRequest(config, `/channels/${encodeURIComponent(config.channelId)}/messages`, { method: "POST", body: JSON.stringify(payload) });
      const chunkMessageId = String(body.id ?? "");
      if (!chunkMessageId) throw new HttpError(502, "Discord did not return a message identifier");
      const deliveredAt = new Date().toISOString();
      // Recorded only while the meeting is still live, so a meeting deleted (or its data deleted) during the send gets no
      // records nothing would clean. The notice's update says whether the message was recorded.
      const [recorded] = await db.batch([
        db.prepare(`UPDATE discord_attendance_notifications SET message_id = COALESCE(message_id, ?), channel_id = ?, updated_at = ? WHERE installation_id = 'primary' AND meeting_id = ? AND delivery_id = ? AND ${liveMeeting}`).bind(chunkMessageId, config.channelId, deliveredAt, meeting.id, deliveryId, meeting.id),
        ...chunk.map((member) => db.prepare(`INSERT OR IGNORE INTO discord_attendance_recipients (installation_id, meeting_id, member_id, discord_user_id, message_id, delivered_at, delivery_id) SELECT 'primary', ?, ?, ?, ?, ?, ? WHERE ${liveMeeting}`).bind(meeting.id, member.id, member.discordUserId, chunkMessageId, deliveredAt, deliveryId, meeting.id)),
      ]);
      if ((recorded?.meta?.changes ?? 1) < 1) {
        // The meeting went away after this send began: take back the message just posted, which no record points to. The
        // ones posted before it were recorded while the meeting was live, so the notice job removes them (expireDiscordAttendanceNotifications).
        try { await discordRequest(config, `/channels/${encodeURIComponent(config.channelId)}/messages/${encodeURIComponent(chunkMessageId)}`, { method: "DELETE" }); } catch (error) { if (error instanceof SchedulerBudgetError) throw error; }
        throw new HttpError(409, "The meeting was deleted while its absence notice was being sent");
      }
      messageId ??= chunkMessageId;
    }
    if (!messageId) throw new HttpError(502, "Discord attendance delivery has no tracked message identifier");
    // The scheduled job has already read the contest window with its other settings.
    const contestWindowHours = options.contestWindowHours ?? (await db.prepare("SELECT discord_contest_window_hours AS contestWindowHours FROM organization_settings WHERE installation_id = 'primary'").first<{ contestWindowHours?: number }>())?.contestWindowHours ?? 24;
    const expiresAt = new Date(Date.parse(now) + contestWindowHours * 3_600_000).toISOString();
    // A meeting deleted since its last message leaves the notice unfinished, for the notice job to remove now rather than at the expiry.
    const done = await db.prepare(`UPDATE discord_attendance_notifications SET status = 'delivered', message_id = ?, channel_id = ?, expires_at = ?, deleted_at = NULL, thread_created_at = NULL, processed_at = ?, updated_at = ? WHERE installation_id = 'primary' AND meeting_id = ? AND delivery_id = ? AND ${liveMeeting}`).bind(messageId, config.channelId, expiresAt, now, now, meeting.id, deliveryId, meeting.id).run();
    if ((done.meta?.changes ?? 1) < 1) throw new HttpError(409, "The meeting was deleted while its absence notice was being sent");
    try { await createDiscordAttendanceThread(db, config, { meetingId: meeting.id, messageId, channelId: config.channelId, title: meeting.title }); } catch { /* The delivered notice remains tracked for a scheduled thread retry. */ }
    if (options.actor) await writeAudit(db, options.actor, "discord.missing_notified", "meeting", meeting.id, { linkedMissingCount: members.length, messageId, manual: true });
    return { posted: true, linkedMissingCount: members.length, messageId };
  } catch (error) {
    // If this write cannot run either (the invocation is out of subrequests), the notice stays pending and the
    // scheduler takes it up again once it is DISCORD_ATTENDANCE_PENDING_STALE_MS old.
    await db.prepare("UPDATE discord_attendance_notifications SET status = 'failed', last_error = ?, updated_at = ? WHERE installation_id = 'primary' AND meeting_id = ? AND delivery_id = ?").bind(error instanceof Error ? error.message.slice(0, 300) : "Discord delivery failed", new Date().toISOString(), meeting.id, deliveryId).run();
    throw error;
  }
}
async function createDiscordAttendanceThread(db: D1Database, config: Record<string, string>, notice: { meetingId: string; messageId: string; channelId: string; title: string }): Promise<void> {
  const path = `/channels/${encodeURIComponent(notice.channelId)}/messages/${encodeURIComponent(notice.messageId)}/threads`;
  try {
    await discordRequest(config, path, { method: "POST", body: JSON.stringify({ name: `Attendance questions - ${discordReportText(notice.title, 70) || "meeting"}` }) });
  } catch (error) {
    // Discord may have created the thread even if the response was lost. Its ID is the starter message ID.
    let exists = false;
    try {
      const { body } = await discordRequest<{ id?: string; parent_id?: string }>(config, `/channels/${encodeURIComponent(notice.messageId)}`, { method: "GET" });
      exists = body.id === notice.messageId && body.parent_id === notice.channelId;
    } catch { /* Retry creation on the next scheduled pass. */ }
    if (!exists) {
      await db.prepare("UPDATE discord_attendance_notifications SET last_error = ?, updated_at = ? WHERE installation_id = 'primary' AND meeting_id = ? AND message_id = ?").bind(error instanceof Error ? error.message.slice(0, 300) : "Discord thread creation failed", new Date().toISOString(), notice.meetingId, notice.messageId).run();
      return;
    }
  }
  const createdAt = new Date().toISOString();
  await db.prepare("UPDATE discord_attendance_notifications SET thread_created_at = ?, last_error = NULL, updated_at = ? WHERE installation_id = 'primary' AND meeting_id = ? AND message_id = ?").bind(createdAt, createdAt, notice.meetingId, notice.messageId).run();
}
// Per pass: an expiry costs 2 or more Discord deletions and about 7 D1 queries, and a thread retry one Discord request.
// A notice costs up to 13 D1 queries when it fits one message: its own row (2), the absence evaluation (the report
// revision before and after, the policy reads as one batch, and the linked members), the recipients already delivered
// when it resumes, one batch per message, the delivered update and the thread's update, and the module authority check
// that precedes each Discord request; and up to 3 Discord requests (the message, its thread, and a check when the
// thread request fails). Each further message of a long absence list adds two queries and a request. (Before the policy
// reads were batched a notice took about 20 queries against a budget of 12.) Notices left over are found again on the
// next pass.
const DISCORD_ATTENDANCE_NOTICES_PER_PASS = 2;
const DISCORD_ATTENDANCE_EXPIRIES_PER_PASS = 2;
const DISCORD_ATTENDANCE_THREAD_RETRIES_PER_PASS = 2;
const DISCORD_ATTENDANCE_NOTICE_COST: PassCost = { d1: 13, external: 3 };
const DISCORD_ATTENDANCE_EXPIRY_COST: PassCost = { d1: 8, external: 3 };
const DISCORD_ATTENDANCE_THREAD_COST: PassCost = { d1: 3, external: 1 };
async function retryDiscordAttendanceThreads(env: Env, config: Record<string, string>, now: number): Promise<void> {
  const db = requireDatabase(env);
  const notices = await db.prepare("SELECT n.meeting_id AS meetingId, n.message_id AS messageId, n.channel_id AS channelId, m.title FROM discord_attendance_notifications n JOIN meetings m ON m.installation_id = n.installation_id AND m.id = n.meeting_id WHERE n.installation_id = 'primary' AND n.status = 'delivered' AND n.message_id IS NOT NULL AND n.thread_created_at IS NULL AND n.deleted_at IS NULL AND n.expires_at > ? LIMIT 100").bind(new Date(now).toISOString()).all<{ meetingId: string; messageId: string; channelId: string; title: string }>();
  const retries = (notices.results ?? []).filter((notice) => notice.channelId === config.channelId).slice(0, DISCORD_ATTENDANCE_THREAD_RETRIES_PER_PASS);
  for (const notice of retries) { if (!passAllows(env, DISCORD_ATTENDANCE_THREAD_COST)) break; await createDiscordAttendanceThread(db, config, notice); }
}
async function expireDiscordAttendanceNotifications(env: Env, config: Record<string, string>, contestWindowHours: number, now: number): Promise<void> {
  const db = requireDatabase(env);
  // Delivered notices, and unfinished ones (`pending` or `failed` after posting some of their messages) whose meeting was
  // deleted: those will never be finished, so their messages go now (N25). A send still running for a deleted meeting
  // records nothing more (sendDiscordAttendanceNotification), so what this reads is all that send left recorded.
  const delivered = await db.prepare("SELECT meeting_id AS meetingId, message_id AS messageId, channel_id AS channelId, processed_at AS processedAt, expires_at AS expiresAt, delivery_id AS deliveryId, status <> 'delivered' AS unfinished FROM discord_attendance_notifications WHERE installation_id = 'primary' AND status IN ('delivered', 'pending', 'failed') AND message_id IS NOT NULL AND deleted_at IS NULL AND (status = 'delivered' OR NOT EXISTS (SELECT 1 FROM meetings m WHERE m.installation_id = 'primary' AND m.id = discord_attendance_notifications.meeting_id AND m.deleted_at IS NULL))").all<{ meetingId: string; messageId: string; channelId?: string; processedAt?: string; expiresAt?: string; deliveryId?: string; unfinished?: number }>();
  let attempted = 0;
  for (const notice of delivered.results ?? []) {
    const expiry = notice.unfinished ? now : notice.expiresAt ? Date.parse(notice.expiresAt) : Date.parse(notice.processedAt ?? "") + contestWindowHours * 3_600_000;
    if (!Number.isFinite(expiry) || expiry > now || notice.channelId && notice.channelId !== config.channelId) continue;
    if (attempted >= DISCORD_ATTENDANCE_EXPIRIES_PER_PASS || !passAllows(env, DISCORD_ATTENDANCE_EXPIRY_COST)) break;
    attempted += 1;
    // An unfinished notice never got a question thread: that is created only once the notice is delivered.
    if (!(await deleteDiscordAttendanceMessages(db, config, notice, !notice.unfinished))) continue;
    if (notice.unfinished) {
      // Its records go with its messages, as a withdrawn notice's do (retractDiscordAttendanceNotices): if the meeting is
      // restored, the scheduler posts a fresh notice instead of resuming one whose messages are gone.
      await db.batch([
        db.prepare("DELETE FROM discord_attendance_recipients WHERE installation_id = 'primary' AND meeting_id = ? AND delivery_id IS ?").bind(notice.meetingId, notice.deliveryId ?? null),
        db.prepare("DELETE FROM discord_attendance_notifications WHERE installation_id = 'primary' AND meeting_id = ? AND message_id = ?").bind(notice.meetingId, notice.messageId),
        ...purgedNoticeCleanup(db, notice.meetingId),
      ]);
      continue;
    }
    const deletedAt = new Date(now).toISOString();
    // One batch: mark the notice deleted, then, when the meeting's data was deleted, drop the notice's records as well.
    await db.batch([db.prepare("UPDATE discord_attendance_notifications SET deleted_at = ?, last_error = NULL, updated_at = ? WHERE installation_id = 'primary' AND meeting_id = ? AND message_id = ?").bind(deletedAt, deletedAt, notice.meetingId, notice.messageId), ...purgedNoticeCleanup(db, notice.meetingId)]);
  }
}
// Deletes every chunk of a notice and, when it has one, its question thread. A refused deletion is recorded on the notice and reported as false.
async function deleteDiscordAttendanceMessages(db: D1Database, config: Record<string, string>, notice: { meetingId: string; messageId: string; deliveryId?: string }, thread = true): Promise<boolean> {
  const messageIds = new Set([notice.messageId]);
  if (notice.deliveryId) {
    const chunks = await db.prepare("SELECT DISTINCT message_id AS messageId FROM discord_attendance_recipients WHERE installation_id = 'primary' AND meeting_id = ? AND delivery_id = ?").bind(notice.meetingId, notice.deliveryId).all<{ messageId: string }>();
    for (const chunk of chunks.results ?? []) messageIds.add(chunk.messageId);
  }
  // Discord keeps a thread when its starter message is deleted. The thread's ID is the starter message ID.
  const paths = [...[...messageIds].map((messageId) => `/channels/${encodeURIComponent(config.channelId)}/messages/${encodeURIComponent(messageId)}`), ...(thread ? [`/channels/${encodeURIComponent(notice.messageId)}`] : [])];
  let failed = false;
  for (const path of paths) {
    try {
      await discordRequest(config, path, { method: "DELETE" });
    } catch (error) {
      if (!discordMessageMissing(error) && !discordChannelMissing(error)) {
        await db.prepare("UPDATE discord_attendance_notifications SET last_error = ?, updated_at = ? WHERE installation_id = 'primary' AND meeting_id = ?").bind(error instanceof Error ? error.message.slice(0, 300) : "Discord deletion failed", new Date().toISOString(), notice.meetingId).run();
        failed = true;
      }
    }
  }
  return !failed;
}
type DiscordNoticeRetraction = { meetingId: string; outcome: "retracted" | "pending_deletion" | "failed" };
// A meeting edit can change who is absent, so a live notice evaluated against the old schedule is withdrawn. Removing its tracking
// row lets the scheduler post a fresh notice once the edited meeting's attendance closes, or on its next pass when that has passed.
// A deletion Discord refuses expires the notice instead, so the scheduled cleanup keeps retrying and no new notice is posted.
// At most `inlineLimit` notices are withdrawn by the request itself; the rest expire now in one statement, as a CSV import's do,
// so a request's cost does not grow with the number of meetings it edits.
export async function retractDiscordAttendanceNotices(env: Env, principal: Principal, meetingIds: string[], inlineLimit = Number.POSITIVE_INFINITY): Promise<DiscordNoticeRetraction[]> {
  if (!meetingIds.length) return [];
  const db = requireDatabase(env); const now = new Date().toISOString();
  const notices = await db.prepare("SELECT meeting_id AS meetingId, message_id AS messageId, channel_id AS channelId, delivery_id AS deliveryId FROM discord_attendance_notifications WHERE installation_id = 'primary' AND meeting_id IN (SELECT value FROM json_each(?)) AND status = 'delivered' AND message_id IS NOT NULL AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)").bind(JSON.stringify(meetingIds), now).all<{ meetingId: string; messageId: string; channelId?: string; deliveryId?: string }>();
  const outcomes: DiscordNoticeRetraction[] = []; const live = notices.results ?? []; const later = live.slice(inlineLimit);
  if (later.length) {
    try { await db.prepare("UPDATE discord_attendance_notifications SET expires_at = ?, updated_at = ? WHERE installation_id = 'primary' AND meeting_id IN (SELECT value FROM json_each(?)) AND status = 'delivered' AND message_id IS NOT NULL AND deleted_at IS NULL").bind(now, now, JSON.stringify(later.map((notice) => notice.meetingId))).run(); } catch { /* The meeting edit is saved; the stale notices still expire on schedule. */ }
  }
  for (const notice of live.slice(0, inlineLimit)) {
    let outcome: DiscordNoticeRetraction["outcome"] = "failed";
    try {
      const config = await discordConfiguration(env);
      if (notice.channelId && notice.channelId !== config.channelId || await deliveryPausedUntil(env) !== null || !(await deleteDiscordAttendanceMessages(db, config, notice))) {
        await db.prepare("UPDATE discord_attendance_notifications SET expires_at = ?, updated_at = ? WHERE installation_id = 'primary' AND meeting_id = ? AND message_id = ?").bind(now, now, notice.meetingId, notice.messageId).run();
        outcome = "pending_deletion";
      } else {
        await db.prepare("DELETE FROM discord_attendance_notifications WHERE installation_id = 'primary' AND meeting_id = ? AND message_id = ?").bind(notice.meetingId, notice.messageId).run();
        outcome = "retracted";
      }
      await writeAudit(db, principal, "discord.missing_notice_retracted", "meeting", notice.meetingId, { outcome, messageId: notice.messageId });
    } catch { /* The meeting edit is saved; the stale notice still expires on schedule. */ }
    outcomes.push({ meetingId: notice.meetingId, outcome });
  }
  return [...outcomes, ...later.map((notice) => ({ meetingId: notice.meetingId, outcome: "pending_deletion" as const }))];
}
export async function processDiscordAttendanceNotifications(env: Env, now = Date.now()): Promise<void> {
  const discord = await integrationRecord(env, "discord"); if (!discord || discord.enabled === 0 || !discord.verifiedAt) return;
  if (await deliveryPausedUntil(env) !== null) return;
  const db = requireDatabase(env); const settings = await db.prepare("SELECT late_scan_minutes AS lateScanMinutes, discord_contest_window_hours AS contestWindowHours FROM organization_settings WHERE installation_id = 'primary'").first<{ lateScanMinutes: number; contestWindowHours?: number }>();
  const config = await discordConfiguration(env);
  await expireDiscordAttendanceNotifications(env, config, settings?.contestWindowHours ?? 24, now);
  await retryDiscordAttendanceThreads(env, config, now);
  const meetings = await db.prepare("SELECT m.id, m.title, m.ends_at AS endsAt, n.status AS notificationStatus, n.updated_at AS notificationUpdatedAt, n.attempts AS notificationAttempts FROM meetings m LEFT JOIN discord_attendance_notifications n ON n.installation_id = m.installation_id AND n.meeting_id = m.id WHERE m.installation_id = 'primary' AND m.deleted_at IS NULL AND m.required = 1 AND m.is_test = 0 AND m.ends_at IS NOT NULL ORDER BY m.ends_at DESC LIMIT 100").all<{ id: string; title: string; endsAt: string; notificationStatus?: string; notificationUpdatedAt?: string; notificationAttempts?: number }>();
  // Notices never attempted go first. A failed notice, or one left pending by an invocation that was stopped, is tried
  // again only when its backoff has passed, and no longer once it has used its attempts (Send Discord absence notice on the meeting still sends it).
  const fresh = [], retries = [];
  for (const meeting of meetings.results ?? []) {
    if (!meeting.notificationStatus) { if (Date.parse(attendanceClosesAt(meeting.endsAt, settings?.lateScanMinutes ?? 30)) <= now) fresh.push(meeting); continue; }
    const stale = meeting.notificationStatus === "pending" && !(Date.parse(meeting.notificationUpdatedAt ?? "") + DISCORD_ATTENDANCE_PENDING_STALE_MS > now);
    if ((meeting.notificationStatus === "failed" || stale) && discordDeliveryRetryDue(meeting.notificationAttempts, meeting.notificationUpdatedAt, now)) retries.push(meeting);
  }
  let sent = 0;
  for (const meeting of [...fresh, ...retries]) {
    // Only new notices ask for another slice right away; retries wait for the job's normal interval and their backoff.
    if (sent >= DISCORD_ATTENDANCE_NOTICES_PER_PASS) { if (!meeting.notificationStatus) passMore(env); break; }
    // A new notice the budget cannot cover asks for another slice; a retry waits for the job's next regular run.
    if (!(meeting.notificationStatus ? passFits(env, DISCORD_ATTENDANCE_NOTICE_COST) : passAllows(env, DISCORD_ATTENDANCE_NOTICE_COST))) break;
    sent += 1;
    // One notice that fails (it is recorded as failed) must not hold back the others.
    try { await sendDiscordAttendanceNotification(env, meeting, { contestWindowHours: settings?.contestWindowHours ?? 24 }); } catch (error) { if (error instanceof SchedulerBudgetError) throw error; }
  }
}
type DiscordAnomalyRow = { memberId: string; firstName: string; lastName: string; checkedInAt?: string; checkedOutAt?: string; lateMinutes?: number; earlyMinutes?: number };
export const discordReportText = (value: string, limit: number) => value.replace(/[\r\n\t]+/g, " ").replace(/[\\`*_~|<>@]/g, "").replace(/\s+/g, " ").trim().slice(0, limit);
export const clockTime = (iso: string, timeZone: string) => { try { return new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).format(new Date(iso)); } catch { return new Date(iso).toISOString().slice(11, 16) + " UTC"; } };
/** Who goes in each section of a meeting's attendance report, as the meeting stands once its attendance has closed. */
async function discordReportSections(db: D1Database, meeting: { id: string; title: string; startsAt: string; endsAt: string }, thresholds: { late: number; early: number }, timeZone: string, options: DiscordReportOptions): Promise<{ sections: DiscordReportSections; labels: Map<string, string> }> {
  const sections: DiscordReportSections = { present: [], absent: [], excused: [], anomalies: [] };
  // Every section but anomalies reads the evaluated attendance; the policy reads go to D1 as one batch.
  const data = options.present || options.absent || options.excused || options.groupByLabels ? await policyData(coalescingDatabase(db), { meetingId: meeting.id }) : undefined;
  const meetingDate = policyLocalDate(meeting.startsAt, timeZone);
  const labelIdsOf = new Map<string, string[]>();
  if (data) for (const change of data.changes) {
    if (change.effectiveDate > meetingDate) continue;
    const held = new Set(labelIdsOf.get(change.memberId) ?? []);
    if (change.action === "add") held.add(change.labelId); else held.delete(change.labelId);
    labelIdsOf.set(change.memberId, [...held]);
  }
  const byInternalId = new Map((data?.members ?? []).map((member) => [member.id, { id: member.id, memberId: member.memberId, firstName: member.firstName, lastName: member.lastName, labelIds: labelIdsOf.get(member.id) ?? [] }]));
  const byExternalId = new Map([...byInternalId.values()].map((member) => [member.memberId, member]));
  if (data) {
    const viaDiscord = new Set(((await db.prepare("SELECT member_id AS memberId, action FROM attendance_events WHERE installation_id = 'primary' AND meeting_id = ? AND via = 'discord'").bind(meeting.id).all<{ memberId: string; action: string }>()).results ?? []).map((row) => `${row.memberId}:${row.action}`));
    const policyMeeting = data.meetings.find((item) => item.id === meeting.id);
    for (const observation of data.observations) {
      if (observation.meetingId !== meeting.id) continue;
      const member = byInternalId.get(observation.memberId); if (!member) continue;
      const entry = { member, checkedInAt: observation.checkedInAt, checkedOutAt: observation.checkedOutAt, discord: viaDiscord.has(`${member.id}:check_in`) || viaDiscord.has(`${member.id}:check_out`) };
      if (observation.disposition === "present") sections.present.push(entry);
      else if (observation.disposition === "excused") sections.excused.push(entry);
    }
    // Absent: active members the meeting was required for, as absence notices count them once attendance has closed.
    if (policyMeeting?.required && options.absent) {
      const evaluated = evaluateAttendance({ ...data, meetings: [policyMeeting], now: new Date(Math.max(Date.now(), Date.parse(policyMeeting.attendanceClosesAt) + 1)).toISOString() });
      for (const item of evaluated) {
        if (!item.member.active || !item.rows.some((row) => row.meetingId === meeting.id && row.eligibility === "required" && (row.disposition === "absent" || row.disposition === "active"))) continue;
        const member = byInternalId.get(item.member.id); if (member) sections.absent.push({ member });
      }
    }
  }
  if (options.anomalies) {
    const raw = await db.prepare("SELECT m.external_id AS memberId, m.first_name AS firstName, m.last_name AS lastName, (SELECT MIN(e.occurred_at) FROM attendance_events e WHERE e.installation_id = m.installation_id AND e.member_id = m.id AND e.meeting_id = ? AND e.action = 'check_in') AS checkedInAt, (SELECT MIN(e.occurred_at) FROM attendance_events e WHERE e.installation_id = m.installation_id AND e.member_id = m.id AND e.meeting_id = ? AND e.action = 'check_out') AS checkedOutAt, m.attendance_required_from AS attendanceRequiredFrom, m.created_at AS rosterAddedAt, (SELECT time_zone FROM organization_settings WHERE installation_id = 'primary') AS timeZone, m.id AS id FROM members m WHERE m.installation_id = 'primary' AND (EXISTS (SELECT 1 FROM attendance_events e WHERE e.installation_id = m.installation_id AND e.member_id = m.id AND e.meeting_id = ?) OR EXISTS (SELECT 1 FROM attendance_events e WHERE e.installation_id = m.installation_id AND e.member_id = m.id AND e.meeting_id = ?)) ORDER BY m.last_name, m.first_name, m.external_id").bind(meeting.id, meeting.id, meeting.id, meeting.id).all<Omit<DiscordAnomalyRow, "lateMinutes" | "earlyMinutes"> & { id: string; attendanceRequiredFrom?: string | null; rosterAddedAt?: string | null; timeZone?: string | null }>();
    // Participation starts on an organization-local date, so the meeting's local date decides (the same read carries the time zone).
    for (const row of raw.results ?? []) {
      const zone = row.timeZone || "UTC"; const startsOn = participationStartDate(row, zone);
      if (startsOn && startsOn > policyLocalDate(meeting.startsAt, zone)) continue;
      const values = attendanceAnomalyMinutes({ ...meeting, checkedInAt: row.checkedInAt, checkedOutAt: row.checkedOutAt }, thresholds.late, thresholds.early);
      if (values.lateMinutes === undefined && values.earlyMinutes === undefined) continue;
      const member = byExternalId.get(row.memberId) ?? { id: row.id, memberId: row.memberId, firstName: row.firstName, lastName: row.lastName, labelIds: labelIdsOf.get(row.id) ?? [] };
      sections.anomalies.push({ member, ...values });
    }
  }
  return { sections, labels: new Map((data?.labels ?? []).map((label) => [label.id, label.name])) };
}
/**
 * Posts a meeting's attendance report, in as many parts as it needs (DISCORD_REPORT_MAX_PARTS at most). message_id keeps
 * the IDs of the parts already posted, comma-separated, so a retry posts only what is missing; each part has its own
 * nonce, the first the report's original one. A report with nothing in any chosen section is marked no_anomalies and
 * nothing is sent.
 */
/** The parts a report was first built with, or undefined when none were kept (a report from before, or a restored one). */
function storedReportParts(json: string | null | undefined): string[] | undefined {
  if (!json) return undefined;
  try { const parts = JSON.parse(json) as unknown; return Array.isArray(parts) && parts.length > 0 && parts.every((part) => typeof part === "string") ? parts as string[] : undefined; } catch { return undefined; }
}
async function sendDiscordAnomalyReport(env: Env, config: Record<string, string>, channelId: string, meeting: { id: string; title: string; startsAt: string; endsAt: string }, thresholds: { late: number; early: number }, timeZone: string, options: DiscordReportOptions = defaultDiscordReportOptions): Promise<void> {
  const db = requireDatabase(env); const now = new Date().toISOString();
  const existing = await db.prepare("SELECT status, nonce, message_id AS messageId, attempts, parts_json AS partsJson FROM discord_anomaly_reports WHERE installation_id = 'primary' AND meeting_id = ?").bind(meeting.id).first<{ status: string; nonce?: string; messageId?: string; attempts: number; partsJson?: string | null }>();
  if (["delivered", "no_anomalies"].includes(existing?.status ?? "")) return;
  const nonce = existing?.nonce ?? (await sha256(`discord-anomaly-report:primary:${meeting.id}`)).slice(0, 25);
  if (!existing) await db.prepare("INSERT INTO discord_anomaly_reports (installation_id, meeting_id, channel_id, status, nonce, attempts, updated_at) VALUES ('primary', ?, ?, 'pending', ?, 1, ?)").bind(meeting.id, channelId, nonce, now).run();
  else await db.prepare("UPDATE discord_anomaly_reports SET channel_id = ?, status = 'pending', attempts = attempts + 1, last_error = NULL, updated_at = ? WHERE installation_id = 'primary' AND meeting_id = ?").bind(channelId, now, meeting.id).run();
  // From here every failure is recorded on the report, so it is retried with backoff rather than left pending.
  try {
    const sent = (existing?.messageId ?? "").split(",").filter(Boolean);
    // A report resumed after some parts were posted posts the rest of the parts it first built, never a rebuilt report:
    // attendance or the options may have changed since, and new part boundaries would repeat or drop lines.
    let parts = storedReportParts(existing?.partsJson);
    if (!parts || !sent.length) {
      const { sections, labels } = await discordReportSections(db, meeting, thresholds, timeZone, options);
      const when = `Meeting date: ${memberDateText(meeting.startsAt, timeZone)} · ${clockTime(meeting.startsAt, timeZone)} – ${clockTime(meeting.endsAt, timeZone)}`;
      parts = discordAttendanceReportParts(meeting, when, sections, options, labels, (iso) => clockTime(iso, timeZone));
      if (!parts.length && !sent.length) {
        await db.prepare("UPDATE discord_anomaly_reports SET status = 'no_anomalies', processed_at = ?, updated_at = ? WHERE installation_id = 'primary' AND meeting_id = ?").bind(now, now, meeting.id).run();
        return;
      }
      if (!sent.length) await db.prepare("UPDATE discord_anomaly_reports SET parts_json = ? WHERE installation_id = 'primary' AND meeting_id = ?").bind(JSON.stringify(parts), meeting.id).run();
    }
    for (let index = sent.length; index < parts.length; index += 1) {
      if (index > 0 && !passFits(env, DISCORD_REPORT_PART_COST)) {
        // Out of budget for this pass: the parts posted so far are kept, and a later pass posts the rest.
        await db.prepare("UPDATE discord_anomaly_reports SET status = 'failed', last_error = ?, updated_at = ? WHERE installation_id = 'primary' AND meeting_id = ?").bind("The rest of the report is posted on a later pass", new Date().toISOString(), meeting.id).run();
        return;
      }
      const partNonce = index === 0 ? nonce : (await sha256(`discord-anomaly-report:primary:${meeting.id}:${index}`)).slice(0, 25);
      const { body } = await discordRequest(config, `/channels/${encodeURIComponent(channelId)}/messages`, { method: "POST", body: JSON.stringify({ content: parts[index], allowed_mentions: { parse: [] }, nonce: partNonce, enforce_nonce: true }) });
      const messageId = String(body.id ?? "");
      if (!/^[^,\s]{1,64}$/.test(messageId)) throw new HttpError(502, "Discord did not return an attendance-report message identifier");
      sent.push(messageId);
      await db.prepare("UPDATE discord_anomaly_reports SET message_id = ?, updated_at = ? WHERE installation_id = 'primary' AND meeting_id = ?").bind(sent.join(","), new Date().toISOString(), meeting.id).run();
    }
    const processedAt = new Date().toISOString();
    await db.prepare("UPDATE discord_anomaly_reports SET status = 'delivered', message_id = ?, last_error = NULL, processed_at = ?, updated_at = ? WHERE installation_id = 'primary' AND meeting_id = ?").bind(sent.join(","), processedAt, processedAt, meeting.id).run();
  } catch (error) {
    await db.prepare("UPDATE discord_anomaly_reports SET status = 'failed', last_error = ?, updated_at = ? WHERE installation_id = 'primary' AND meeting_id = ?").bind(error instanceof Error ? error.message.slice(0, 300) : "Discord delivery failed", new Date().toISOString(), meeting.id).run();
    throw error;
  }
}
// Per pass: one Discord message and about 5 D1 queries per report. Reports left over stay pending for the next pass.
// Reports never attempted go first, oldest meeting first. One that failed (or was left pending by an invocation that
// was stopped) is tried again only after its backoff, and no longer once it has used DISCORD_DELIVERY_MAX_ATTEMPTS, so
// reports that keep failing can neither crowd out a new one nor keep the job asking for another slice.
const DISCORD_ANOMALY_REPORTS_PER_PASS = 3;
// A report with every section on reads the policy data as one batch and the Discord events, then posts its first part.
// Each further part checks the pass's budget itself (DISCORD_REPORT_PART_COST) and, when it is spent, leaves the rest for
// the next pass.
const DISCORD_ANOMALY_REPORT_COST: PassCost = { d1: 10, external: 1 };
// A part: the provider authority check, its post and its progress write, plus the closing write kept in reserve.
const DISCORD_REPORT_PART_COST: PassCost = { d1: 3, external: 1 };
export async function processDiscordAnomalyReports(env: Env, now = Date.now()): Promise<void> {
  const discord = await integrationRecord(env, "discord"); if (!discord || discord.enabled === 0 || !discord.verifiedAt) return;
  const db = requireDatabase(env);
  const settings = await db.prepare("SELECT late_scan_minutes AS lateScanMinutes, anomaly_late_threshold_minutes AS anomalyLateThresholdMinutes, anomaly_early_threshold_minutes AS anomalyEarlyThresholdMinutes, discord_anomaly_reports_enabled AS enabled, discord_anomaly_report_channel_id AS channelId, discord_anomaly_reports_enabled_at AS enabledAt, time_zone AS timeZone, discord_report_options AS options FROM organization_settings WHERE installation_id = 'primary'").first<{ lateScanMinutes?: number; anomalyLateThresholdMinutes?: number; anomalyEarlyThresholdMinutes?: number; enabled?: number; channelId?: string; enabledAt?: string; timeZone?: string | null; options?: string | null }>();
  if (!settings?.enabled || !settings.channelId || !settings.enabledAt) return;
  const lateScanMinutes = settings.lateScanMinutes ?? 30; const enabledAt = Date.parse(settings.enabledAt);
  if (!Number.isFinite(enabledAt)) return;
  const earliestEnd = new Date(enabledAt - lateScanMinutes * 60_000).toISOString();
  // Only meetings that have ended can be due, so meetings still to come no longer take up the 100 rows.
  const meetings = await db.prepare("SELECT m.id, m.title, m.starts_at AS startsAt, m.ends_at AS endsAt, r.status AS reportStatus, r.attempts AS reportAttempts, r.updated_at AS reportUpdatedAt FROM meetings m LEFT JOIN discord_anomaly_reports r ON r.installation_id = m.installation_id AND r.meeting_id = m.id WHERE m.installation_id = 'primary' AND m.deleted_at IS NULL AND m.is_test = 0 AND m.ends_at IS NOT NULL AND m.ends_at >= ? AND m.ends_at <= ? AND (r.status IS NULL OR (r.status IN ('pending', 'failed') AND r.attempts < ?)) ORDER BY (r.status IS NOT NULL), m.ends_at ASC LIMIT 100").bind(earliestEnd, new Date(now).toISOString(), DISCORD_DELIVERY_MAX_ATTEMPTS).all<{ id: string; title: string; startsAt: string; endsAt: string; reportStatus?: string; reportAttempts?: number; reportUpdatedAt?: string }>();
  if (await deliveryPausedUntil(env) !== null) return;
  const config = await discordConfiguration(env); let attempted = 0;
  for (const meeting of meetings.results ?? []) {
    const cutoff = Date.parse(attendanceClosesAt(meeting.endsAt, lateScanMinutes));
    if (cutoff < enabledAt || cutoff > now) continue;
    if (meeting.reportStatus && !discordDeliveryRetryDue(meeting.reportAttempts, meeting.reportUpdatedAt, now)) continue;
    // Only reports never attempted ask for another slice right away; retries wait for their backoff.
    if (attempted >= DISCORD_ANOMALY_REPORTS_PER_PASS) { if (!meeting.reportStatus) passMore(env); break; }
    if (!(meeting.reportStatus ? passFits(env, DISCORD_ANOMALY_REPORT_COST) : passAllows(env, DISCORD_ANOMALY_REPORT_COST))) break;
    attempted += 1;
    try { await sendDiscordAnomalyReport(env, config, settings.channelId, meeting, { late: settings.anomalyLateThresholdMinutes ?? DEFAULT_ANOMALY_THRESHOLD_MINUTES, early: settings.anomalyEarlyThresholdMinutes ?? DEFAULT_ANOMALY_THRESHOLD_MINUTES }, settings.timeZone || "UTC", parseDiscordReportOptions(settings.options)); } catch (error) { if (error instanceof SchedulerBudgetError) throw error; /* One failed report must not delay other eligible meetings. */ }
  }
}
/** While one pass is posting a tracked message, another that finds it missing waits this long before posting too. */
const DISCORD_TRACKED_MESSAGE_CLAIM_MS = 2 * 60_000;
