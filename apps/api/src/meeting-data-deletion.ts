// Deleting a meeting's attendance data, when an Admin asks for it. Deleting a meeting normally only hides it
// (meetings.deleted_at) and keeps its history. With this, the scans, corrections, contests and the notice records
// LancerLogin kept for that meeting are removed for good. The meeting row itself stays hidden, so the calendar work
// queued for its deletion still runs and other tables' references to it stay valid; it can no longer be restored
// (meeting-deletion.ts refuses to undo a deletion that includes one of these meetings).
import type { D1Database, D1Statement } from "./d1-usage.ts";

/** A subquery selecting meeting IDs, with its bound values, as the calendar queue's targets are written. */
export type MeetingTarget = { sql: string; values: readonly unknown[] };

/** The audit action written for each meeting whose data was deleted. Undo looks for it. */
export const meetingDataDeletedAction = "meeting.data_deleted";

// Every Core table that holds what happened at one meeting. Calendar mappings and queued calendar operations are not
// here: they remove the meeting's calendar events and clear themselves. Order does not matter; none references another.
// The Discord absence notice is handled apart (below): a notice still posted in Discord has to be removed there first.
// Left in place on purpose: audit_log rows written when a correction or contest was handled (the audit trail), and the
// kiosk scan diagnostics keyed by kiosk event, which prune themselves.
const meetingDataTables = ["attendance_events", "attendance_corrections", "discord_attendance_contests", "discord_anomaly_reports"] as const;

// A notice whose messages are still in Discord: one was posted and not yet deleted there, whatever the notice's status. A
// long notice that failed after its first message is `failed` or `pending` with a message (N25). The notice job finds
// the messages to delete through this row and its recipients, so they stay until it has removed them (purgedNoticeCleanup).
const liveNotice = "n.message_id IS NOT NULL AND n.deleted_at IS NULL";
const hasLiveNotice = (table: string, extra = "") => `EXISTS (SELECT 1 FROM discord_attendance_notifications n WHERE n.installation_id = 'primary' AND n.meeting_id = ${table}.meeting_id AND ${liveNotice}${extra})`;
// The notice job only deletes messages in the channel Discord is configured for now.
const reachable = " AND (n.channel_id IS NULL OR n.channel_id = ?)";
// Purged and still deleted. A meetings restore from an older backup can bring the meeting back while its audit row
// stays, and a live meeting's notice records must be kept or the notice would be posted again.
const purged = (column: string) => `EXISTS (SELECT 1 FROM audit_log a WHERE a.installation_id = 'primary' AND a.action = '${meetingDataDeletedAction}' AND a.target_id = ${column})
    AND EXISTS (SELECT 1 FROM meetings pm WHERE pm.installation_id = 'primary' AND pm.id = ${column} AND pm.deleted_at IS NOT NULL)`;

/**
 * After the notice job has deleted a notice's messages from Discord: if the meeting's data was deleted, remove the
 * notice's own records too. For any other meeting these statements change nothing.
 */
export function purgedNoticeCleanup(db: D1Database, meetingId: string): D1Statement[] {
  return ["discord_attendance_recipients", "discord_attendance_notifications"].map((table) => db.prepare(`DELETE FROM ${table} WHERE installation_id = 'primary' AND meeting_id = ? AND ${purged(`${table}.meeting_id`)}
    AND NOT ${hasLiveNotice(table)}`).bind(meetingId));
}

const count = (table: string, alias: string, extra = "") => `(SELECT COUNT(*) FROM ${table} x WHERE x.installation_id = 'primary' AND x.meeting_id = ${alias}.id${extra})`;
const has = (table: string, alias: string) => `EXISTS (SELECT 1 FROM ${table} x WHERE x.installation_id = 'primary' AND x.meeting_id = ${alias}.id)`;
// The missed-meeting email records of a meeting, keyed "missed:<meeting>:<member>" (worker/email.ts). A key range, so the
// (installation_id, provider, delivery_key) unique index finds them; ";" is the character after ":".
const missedEmails = (alias: string) => `FROM integration_deliveries d WHERE d.installation_id = 'primary' AND d.provider IN ('resend', 'discord')
    AND d.delivery_key >= 'missed:' || ${alias}.id || ':' AND d.delivery_key < 'missed:' || ${alias}.id || ';'`;

/**
 * The IDs of meetings whose data was deleted. Uncorrelated, so SQLite reads the audit log once per query instead of
 * once per meeting (audit_log has no index on its action); the restore guard in meeting-deletion.ts reads it the same
 * way. `except` leaves out the audit rows one deletion is writing in its own batch (its actor and time, both bound).
 */
export const dataDeletedIds = (except = false) => `(SELECT target_id FROM audit_log WHERE installation_id = 'primary' AND action = '${meetingDataDeletedAction}' AND target_id IS NOT NULL${except ? " AND NOT (actor_user_id = ? AND created_at = ?)" : ""})`;

/**
 * SQL for "meeting `alias` was deleted, its data was not deleted yet, and it still has some of the data a deletion
 * removes". A meeting whose data was deleted is left out even while its absence notice waits for the notice job: that
 * notice is already on its way out.
 */
export const deletedWithData = (alias: string) => `${alias}.deleted_at IS NOT NULL
    AND ${alias}.id NOT IN ${dataDeletedIds()}
    AND (${["attendance_events", "attendance_corrections", "discord_attendance_contests", "discord_attendance_notifications", "discord_anomaly_reports"].map((table) => has(table, alias)).join(" OR ")} OR EXISTS (SELECT 1 ${missedEmails(alias)}))`;

/** The records a deletion removes that the counts do not show: the anomaly report and the missed-meeting email records. */
export const otherRecords = (alias: string) => `(${count("discord_anomaly_reports", alias)} + (SELECT COUNT(*) ${missedEmails(alias)}))`;

/** The counts of one meeting, as a JSON object in SQL (the shape of MeetingDataSummary). */
export const countsJson = (alias: string) => `json_object('scans', ${count("attendance_events", alias)}, 'corrections', ${count("attendance_corrections", alias)}, 'contests', ${count("discord_attendance_contests", alias)}, 'openContests', ${count("discord_attendance_contests", alias, " AND x.status = 'open'")}, 'notices', ${count("discord_attendance_notifications", alias)})`;

export type MeetingDataSummary = { scans: number; corrections: number; contests: number; openContests: number; notices: number };

/** What deleting these meetings' data would remove, summed. */
export async function meetingDataSummary(db: D1Database, target: MeetingTarget): Promise<MeetingDataSummary> {
  const rows = await db.prepare(`SELECT ${countsJson("m")} AS counts FROM meetings m WHERE m.installation_id = 'primary' AND m.id IN (${target.sql})`).bind(...target.values).all<{ counts: string }>();
  const total: MeetingDataSummary = { scans: 0, corrections: 0, contests: 0, openContests: 0, notices: 0 };
  for (const row of rows.results ?? []) { const counts = JSON.parse(row.counts) as MeetingDataSummary; for (const key of Object.keys(total) as (keyof MeetingDataSummary)[]) total[key] += Number(counts[key] ?? 0); }
  return total;
}

/**
 * The statements that delete the targeted meetings' data, for the caller's batch. The first writes one audit row per
 * meeting with the counts it is about to remove (no names or member IDs); it has to run before the deletes.
 * `noticeChannelId` is the channel the notice job can delete from, or null when it cannot run at all (Discord off,
 * unverified or unreadable): notices it could never reach are deleted here, not left waiting for it.
 */
export function meetingDataDeletionStatements(db: D1Database, actorUserId: string, target: MeetingTarget, now: string, noticeChannelId: string | null): D1Statement[] {
  const audit = db.prepare(`INSERT INTO audit_log (id, installation_id, actor_user_id, action, target_type, target_id, metadata_json, created_at)
    SELECT lower(hex(randomblob(16))), 'primary', ?, '${meetingDataDeletedAction}', 'meeting', m.id, ${countsJson("m")}, ? FROM meetings m WHERE m.installation_id = 'primary' AND m.id IN (${target.sql})
    RETURNING metadata_json AS counts`).bind(actorUserId, now, ...target.values);
  // The record that a member was emailed about missing this meeting is keyed "missed:<meeting>:<member>" (worker/email.ts).
  const missedEmails = db.prepare(`DELETE FROM integration_deliveries WHERE installation_id = 'primary' AND EXISTS (SELECT 1 FROM meetings m WHERE m.installation_id = 'primary' AND m.id IN (${target.sql})
    AND substr(integration_deliveries.delivery_key, 1, length(m.id) + 8) = 'missed:' || m.id || ':')`).bind(...target.values);
  // A notice still posted in Discord expires now, so the notice job deletes its messages and thread on its next pass and
  // then drops these records. Notices with nothing left in Discord go at once. The recipients go last: both checks read
  // the notification rows.
  // With no channel the job can reach, the comparison below is never true, so every notice counts as settled.
  const kept = noticeChannelId === null ? " AND 0" : reachable; const keptValues = noticeChannelId === null ? [] : [noticeChannelId];
  const expireNotice = db.prepare(`UPDATE discord_attendance_notifications AS n SET expires_at = ?, updated_at = ? WHERE n.installation_id = 'primary' AND n.meeting_id IN (${target.sql}) AND ${liveNotice}${kept}`).bind(now, now, ...target.values, ...keptValues);
  const settledNotices = db.prepare(`DELETE FROM discord_attendance_notifications AS n WHERE n.installation_id = 'primary' AND n.meeting_id IN (${target.sql}) AND NOT (${liveNotice}${kept})`).bind(...target.values, ...keptValues);
  const settledRecipients = db.prepare(`DELETE FROM discord_attendance_recipients WHERE installation_id = 'primary' AND meeting_id IN (${target.sql}) AND NOT ${hasLiveNotice("discord_attendance_recipients", kept)}`).bind(...target.values, ...keptValues);
  return [audit, ...meetingDataTables.map((table) => db.prepare(`DELETE FROM ${table} WHERE installation_id = 'primary' AND meeting_id IN (${target.sql})`).bind(...target.values)), missedEmails, expireNotice, settledNotices, settledRecipients];
}
