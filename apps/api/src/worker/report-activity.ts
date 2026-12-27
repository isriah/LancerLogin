// GET /reports/activity: recent audit log entries as readable sentences, for a Reports dashboard's Activity feed.
import { dashboardActivityEvents, type DashboardActivity } from "../../../../packages/shared/src/report-dashboard-activity.ts";
import { maxDashboardEvents, maxDashboardResults } from "../../../../packages/shared/src/report-dashboard.ts";
import { coalescingDatabase } from "../d1-coalesce.ts";
import { HttpError } from "../http-error.ts";
import { type Env, requireDatabase, requireRole, response } from "./core.ts";
import { accessibleReportDatasets } from "./reports.ts";

/** How far back a feed looks: the log's newest entries. It has no index by action, so this keeps each read small. */
const activityWindow = 2_000;
type Entry = { id: string; actorId: string | null; actorName: string | null; username: string | null; email: string | null; actorRole: string | null; action: string; targetId: string | null; metadata: string; createdAt: string };
type Named = { id: string; name: string; path: string | null };
const providers: Record<string, string> = { discord: "Discord", google: "Google", google_calendar: "Google Calendar", resend: "Resend", notion: "Notion", github: "GitHub" };
const count = (value: unknown, noun: string) => { const number = Number(value); return Number.isFinite(number) && number > 0 ? `${number.toLocaleString("en-US")} ${number === 1 ? noun : `${noun}s`}` : `${noun}s`; };
const word = (value: unknown) => typeof value === "string" && value ? value : undefined;

export async function reportActivity(request: Request, env: Env): Promise<Response> {
  const principal = await requireRole(request, env, ["admin", "operator"]); const query = new URL(request.url).searchParams;
  const ids = [...new Set((query.get("events") ?? "").split(",").filter(Boolean))], limit = Number(query.get("limit"));
  if (!ids.length || ids.length > maxDashboardEvents || !Number.isInteger(limit) || limit < 1 || limit > maxDashboardResults) throw new HttpError(400, `Choose which activity to show and 1 to ${maxDashboardResults} entries`);
  const admin = principal.role === "admin"; const db = coalescingDatabase(requireDatabase(env)); const chosen = dashboardActivityEvents.filter((event) => ids.includes(event.id));
  const attendance = chosen.some((event) => event.attendance) && (await accessibleReportDatasets(db, principal)).has("attendance.members");
  const visible = chosen.filter((event) => (!event.admin || admin) && (!event.attendance || attendance));
  const answer: DashboardActivity = { entries: [], omitted: visible.length < ids.length }; if (!visible.length) return response(answer);

  // A private report's name is only for its owner. Entries from a shared report stay after it is made private.
  const { results } = await db.prepare(`SELECT a.id, a.actor_user_id AS actorId, m.first_name || ' ' || m.last_name AS actorName, u.local_username AS username, u.email, u.role AS actorRole, a.action, a.target_id AS targetId, a.metadata_json AS metadata, a.created_at AS createdAt
    FROM (SELECT rowid AS sequence, * FROM audit_log ORDER BY rowid DESC LIMIT ${activityWindow}) a LEFT JOIN users u ON u.id = a.actor_user_id LEFT JOIN members m ON m.id = u.member_id
    WHERE a.installation_id = 'primary' AND a.action IN (SELECT value FROM json_each(?))
      AND (a.action NOT IN ('report.created', 'report.updated', 'report.deleted') OR json_extract(a.metadata_json, '$.scope') = 'shared' OR a.actor_user_id = ?)
      -- A bulk change that found nothing left to change is logged too.
      AND COALESCE(CASE WHEN json_valid(a.metadata_json) THEN CASE a.action WHEN 'meetings.bulk_deleted' THEN json_extract(a.metadata_json, '$.deleted') WHEN 'roster.bulk_status_changed' THEN json_extract(a.metadata_json, '$.changed') END END, 1) <> 0
    ORDER BY a.created_at DESC, a.sequence DESC LIMIT ?`).bind(JSON.stringify(visible.flatMap((event) => event.actions)), principal.userId, limit).all<Entry>();
  const entries = (results ?? []).map((entry) => { let details: Record<string, unknown> = {}; try { const value: unknown = JSON.parse(entry.metadata); if (value && typeof value === "object") details = value as Record<string, unknown>; } catch { /* An unreadable entry still says what happened. */ } return { ...entry, details }; });

  // The log holds IDs, not names, so names are read as they are now and a deleted record has none.
  const wanted = JSON.stringify([...new Set(entries.flatMap(({ targetId, details }) => { const changes = Array.isArray(details.changes) ? details.changes as Record<string, unknown>[] : []; return [targetId, details.memberId, details.meetingId, details.fromMeetingId, ...(changes.length === 1 ? [changes[0]!.memberId, changes[0]!.labelId] : [])]; }).filter((id): id is string => typeof id === "string"))]);
  const names = async (sql: string) => new Map(((await db.prepare(sql).bind(wanted).all<Named>()).results ?? []).map((row) => [row.id, row]));
  const [members, meetings, labels, kiosks, users] = await Promise.all([
    names("SELECT id, first_name || ' ' || last_name AS name, external_id AS path FROM members WHERE installation_id = 'primary' AND id IN (SELECT value FROM json_each(?))"),
    names("SELECT id, title AS name, CASE WHEN deleted_at IS NULL THEN id END AS path FROM meetings WHERE installation_id = 'primary' AND id IN (SELECT value FROM json_each(?))"),
    names("SELECT id, name, NULL AS path FROM member_labels WHERE installation_id = 'primary' AND id IN (SELECT value FROM json_each(?))"),
    names("SELECT id, name, NULL AS path FROM kiosks WHERE installation_id = 'primary' AND id IN (SELECT value FROM json_each(?))"),
    names("SELECT u.id, COALESCE(m.first_name || ' ' || m.last_name, u.local_username, u.email) AS name, NULL AS path FROM users u LEFT JOIN members m ON m.id = u.member_id WHERE u.installation_id = 'primary' AND u.id IN (SELECT value FROM json_each(?))"),
  ]);

  answer.entries = entries.map(({ id, actorId, actorName, username, email, actorRole, action, targetId, details, createdAt }) => {
    const target = targetId ?? "", one = (items: Map<string, Named>, key: unknown, fallback: string) => items.get(String(key))?.name ?? fallback;
    const member = (key: unknown) => one(members, key, "a former member"), meeting = (key: unknown) => { const name = one(meetings, key, ""); return name ? `“${name}”` : "a deleted meeting"; }; const the = (noun: string, key: unknown) => meetings.has(String(key)) ? `the ${noun} ${meeting(key)}` : "a deleted meeting";
    const memberLink = (key: unknown) => { const path = members.get(String(key))?.path; return path ? `/roster/${encodeURIComponent(path)}` : undefined; };
    const meetingLink = (key: unknown) => { const path = meetings.get(String(key))?.path; return path ? `/meetings/${encodeURIComponent(path)}` : undefined; };
    const label = one(labels, target, ""), kiosk = one(kiosks, target, "a removed kiosk"), user = one(users, target, "a former user"), report = word(details.name) ? `the report “${details.name}”` : "a report", provider = providers[target];
    const changes = Array.isArray(details.changes) ? details.changes as Record<string, unknown>[] : [];
    const sentences: Record<string, () => [string, string?]> = {
      "meeting.created": () => Number(details.occurrences) > 1 ? [`added ${count(details.occurrences, "meeting")}, starting with ${meeting(target)}`, meetingLink(target)] : [`added ${the("meeting", target)}`, meetingLink(target)],
      "meetings.imported": () => ["imported meetings from a file"],
      "meeting.updated": () => [`changed ${the("meeting", target)}`, meetingLink(target)],
      "meeting.series_updated": () => [`changed ${the("series", details.fromMeetingId)}`, meetingLink(details.fromMeetingId)],
      "meeting.restored": () => Number(details.restored) > 1 ? [`restored ${count(details.restored, "meeting")}`] : [`restored ${the("meeting", target)}`, meetingLink(target)],
      "meeting.series_restored": () => [`restored ${count(details.restored, "meeting")} in the series ${meeting(target)}`, meetingLink(target)],
      "meeting.deleted": () => [meetings.has(target) ? `deleted ${the("meeting", target)}` : "deleted a meeting"],
      "meeting.series_deleted": () => [`deleted ${count(details.deleted, "meeting")} in a series`],
      "meetings.bulk_deleted": () => [`deleted ${count(details.deleted, "meeting")}`],
      "attendance.corrected": () => [`marked ${member(details.memberId)} ${["present", "absent", "excused"].includes(String(details.disposition)) ? details.disposition : "differently"} for ${meeting(details.meetingId)}`, meetingLink(details.meetingId)],
      "attendance.member_meeting_cleared": () => [`cleared ${member(details.memberId)}'s attendance for ${meeting(target)}`, meetingLink(target)],
      "discord.contest_resolved": () => [`${details.resolution === "approved" ? "approved" : "rejected"} ${member(target)}'s contest for ${meeting(details.meetingId)}`, meetingLink(details.meetingId)],
      "attendance_policy.changed": () => [label ? `changed the attendance policy for ${label}` : "changed an attendance policy"],
      "attendance.rules_updated": () => ["changed the attendance rules"],
      "attendance.member_setting_updated": () => [`changed ${member(target)}'s attendance settings`, memberLink(target)],
      "label.target_added": () => ["added a weekly attendance target"],
      "label.target_removed": () => ["removed a weekly attendance target"],
      "roster.imported": () => [`added or updated ${count(details.count, "member")}`],
      "roster.member_updated": () => [`updated ${member(target)}`, memberLink(target)],
      "roster.member_id_changed": () => [`changed ${member(target)}'s member ID`, memberLink(target)],
      "roster.bulk_status_changed": () => [`marked ${count(details.changed, "member")} ${details.active ? "active" : "inactive"}`],
      "roster.member_deleted": () => ["deleted a member"],
      "label.created": () => [label || word(details.name) ? `added the label ${label || details.name}` : "added a label"],
      "label.updated": () => [label ? `changed the label ${label}` : "changed a label"],
      "label.membership_changed": () => changes.length === 1 ? [`${changes[0]!.action === "remove" ? "removed" : "added"} ${one(labels, changes[0]!.labelId, "a label")} ${changes[0]!.action === "remove" ? "from" : "to"} ${member(changes[0]!.memberId)}`, memberLink(changes[0]!.memberId)] : [`made ${count(changes.length, "label change")}`],
      "report.created": () => [`created ${report}`], "report.updated": () => [`changed ${report}`], "report.deleted": () => [`deleted ${report}`],
      "report.dashboard_default_updated": () => ["changed the team default dashboard"], "report.dashboard_default_removed": () => ["removed the team default dashboard"],
      "user.created": () => [`added the user ${user}`], "user.updated": () => [`changed the user ${user}`], "modules.assignments_updated": () => [`changed which modules ${user} can use`],
      "member_pin.set": () => [`${actorId ? "set" : "saved"} a kiosk PIN for ${member(target)}`, memberLink(target)], "member_pin.reset": () => [`reset ${member(target)}'s kiosk PIN`, memberLink(target)], "member_pin.locked": () => [`locked ${member(target)}'s kiosk PIN after too many wrong tries`, memberLink(target)],
      "kiosk.paired": () => [`paired ${kiosk}`], "kiosk.renamed": () => [`renamed a kiosk to ${word(details.name) ?? kiosk}`], "kiosk.retired": () => [`removed ${one(kiosks, target, "a kiosk")}`], "kiosk.authentication_method_updated": () => [`changed how members check in at ${kiosk}`],
      "integration.saved": () => [provider ? `saved the ${provider} connection` : "saved an integration"], "integration.rotated": () => [provider ? `replaced the ${provider} credentials` : "replaced an integration's credentials"], "integration.verified": () => [`verified ${provider ?? "an integration"}`], "integration.removed": () => [`disconnected ${provider ?? "an integration"}`],
      "data.backup_exported": () => ["downloaded a backup"], "data.backup_restored": () => ["restored a backup"], "data.attendance_deleted": () => ["deleted all attendance data"], "data.roster_deleted": () => ["deleted the roster"],
    };
    const [text, href] = sentences[action]?.() ?? ["made a change"];
    // Operators don't see email addresses, which may be all a Google user has, or a username chosen in first-Admin setup.
    const actor = !actorId ? "LancerLogin" : actorName ?? (username && (admin || !username.includes("@")) ? username : admin && email ? email : actorRole === "operator" ? "An Operator" : actorRole === "admin" ? "An Admin" : "A former user");
    return { id, at: createdAt, text: `${actor} ${text}`, ...(href ? { href } : {}) };
  });
  return response(answer);
}
