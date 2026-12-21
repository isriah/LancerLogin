import { inactiveAt, inactivePeriodsUpdateSql } from "../member-participation.ts";
import { attendanceDisposition, DEFAULT_ANOMALY_THRESHOLD_MINUTES, meanAnomalousMinutes } from "../attendance-lifecycle.ts";
import { localDate as policyLocalDate, participationStartDate, type PolicyLabel } from "../attendance-policy.ts";
import { type D1Database, type D1Statement } from "../d1-usage.ts";
import { HttpError } from "../http-error.ts";
import { memberIdCaseConflicts } from "../../../../packages/shared/src/member-lookup.mjs";
/** A member ID compared without case, as findMemberById does. */
const memberIdKey = (value: string) => value.trim().toLowerCase();
import { type Env, type MemberInput, type Principal, allInOrder, auditStatement, authorizedRead, parseJson, requireDatabase, requireRole, response, sha256Hex, validEmail, withSession } from "./core.ts";
import { integrationRecord } from "./integration-support.ts";
import { labels } from "./labels.ts";
import { moduleRosterReferences } from "./module-runtime.ts";
import { policyReport } from "./policy-data.ts";

export async function members(request: Request, env: Env): Promise<Response> {
  if (request.method === "GET") {
    const [, [result, discord]] = await authorizedRead(request, env, ["admin", "operator"], () => allInOrder(
      () => requireDatabase(env).prepare("SELECT m.id, m.external_id AS memberId, m.first_name AS firstName, m.last_name AS lastName, m.email, m.discord_user_id AS discordUserId, m.active, m.created_at AS rosterAddedAt, EXISTS(SELECT 1 FROM users u WHERE u.installation_id = m.installation_id AND u.member_id = m.id AND u.active = 1) AS hasDashboardAccess, (SELECT json_group_array(f.external_id) FROM member_former_ids f WHERE f.installation_id = m.installation_id AND f.member_id = m.id) AS formerIdsJson FROM members m WHERE m.installation_id = 'primary' ORDER BY m.last_name, m.first_name").all(),
      () => integrationRecord(env, "discord"),
    ));
    const discordConfigured = Boolean(discord?.verifiedAt && discord.enabled !== 0); // formerIds: the IDs each member had before an Admin changed theirs; the roster import preview matches rows by them.
    const rows = ((result.results ?? []) as { memberId: string; active?: number | boolean; formerIdsJson?: string | null }[]).map(({ formerIdsJson, ...row }) => ({ ...row, formerIds: formerIdsJson ? JSON.parse(formerIdsJson) as string[] : [] }));
    // IDs that differ only by case, saved before IDs ignored case: Roster asks an Admin to rename one of each group.
    return response({ members: rows, discordConfigured, memberIdCaseConflicts: memberIdCaseConflicts(rows.filter((row) => row.active).map((row) => row.memberId)) });
  }
  const principal = await requireRole(request, env, ["admin"]); const db = requireDatabase(env);
  const input = await parseJson<{ members?: MemberInput[]; mode?: "merge" | "replace"; formerIds?: "match" | "take" }>(request); const mode = input.mode ?? "merge";
  if (input.formerIds !== undefined && !["match", "take"].includes(input.formerIds)) throw new HttpError(400, "formerIds must be match or take");
  if (!["merge", "replace"].includes(mode)) throw new HttpError(400, "Roster import mode must be merge or replace");
  if (!Array.isArray(input.members) || !input.members.length || input.members.length > 500) throw new HttpError(400, "Provide between 1 and 500 roster members");
  const seen = new Set<string>(); const errors: string[] = []; const warnings: string[] = [];
  input.members.forEach((member, index) => { const prefix = `Member ${index + 1}`; if (!member.memberId?.trim() || !member.firstName?.trim() || !member.lastName?.trim()) errors.push(`${prefix} requires memberId, firstName, and lastName`); if (member.memberId && seen.has(memberIdKey(member.memberId))) errors.push(`${prefix} duplicates memberId ${member.memberId.trim()} (member IDs ignore case)`); if (member.memberId) seen.add(memberIdKey(member.memberId)); if (member.email && !validEmail(member.email)) errors.push(`${prefix} has an invalid email`); if (member.discordUserId && !/^\d{10,24}$/.test(member.discordUserId)) warnings.push(`${prefix} Discord user ID was ignored; link Discord later from Optional integrations.`); });
  if (errors.length) throw new HttpError(400, "Invalid roster", errors);
  const now = new Date().toISOString();
  // A file written before an Admin changed a member's ID still lists the old one: it updates that member (N34).
  const [existing, formerIds] = await db.batch([
    db.prepare("SELECT external_id AS memberId, active FROM members WHERE installation_id = 'primary'"),
    db.prepare("SELECT f.external_id AS formerId, m.external_id AS memberId, m.first_name || ' ' || m.last_name AS name FROM member_former_ids f JOIN members m ON m.installation_id = f.installation_id AND m.id = f.member_id WHERE f.installation_id = 'primary'"),
  ]) as [{ results?: { memberId: string; active: number }[] }, { results?: { formerId: string; memberId: string; name: string }[] }];
  // A row whose ID is only a member's former ID: the roster import says the file means that member (`match`), Add
  // roster member asks the Admin and then gives the ID to the new member (`take`), and anything else is refused, so a
  // new person never silently overwrites the member who had the ID.
  const formerOwner = new Map((formerIds.results ?? []).map((row) => [memberIdKey(row.formerId), row]));
  const takenFormerIds: string[] = [];
  // Member IDs ignore case: a row whose ID matches a saved member only in case updates that member and keeps its saved
  // capitalization. One that matches two saved members only in case (IDs that differ only by case, from before) is refused.
  const saved = existing.results ?? [];
  input.members.forEach((member, index) => {
    const typed = member.memberId!.trim(); if (saved.some((row) => row.memberId === typed)) return;
    // An active member wins over inactive ones, so deactivating the extra record of a pair settles which one is meant.
    const all = saved.filter((row) => memberIdKey(row.memberId) === memberIdKey(typed)); const active = all.filter((row) => row.active);
    const matching = active.length ? active : all;
    if (matching.length === 1) member.memberId = matching[0]!.memberId;
    else if (!matching.length && formerOwner.has(memberIdKey(typed))) {
      const owner = formerOwner.get(memberIdKey(typed))!;
      if (input.formerIds === "match") member.memberId = owner.memberId;
      else if (input.formerIds === "take") takenFormerIds.push(typed);
      else throw new HttpError(409, `${typed} used to be ${owner.name}'s member ID. Scans and roster files that still use it count for them.`, undefined, "member_id_was_anothers", { formerHolder: owner.name });
    }
    else if (matching.length > 1) errors.push(`Member ${index + 1} ID ${typed} matches ${matching.map((row) => row.memberId).sort().join(" and ")}, which differ only by case. Use the exact ID, or deactivate the extra record in Roster first.`);
  });
  // Two rows can now name one member: one by the current ID and one by a former ID.
  const resolved = new Set<string>();
  input.members.forEach((member, index) => { const key = member.memberId!.trim(); if (resolved.has(key)) errors.push(`Member ${index + 1} is the same member as an earlier row: ${key} is their current member ID.`); resolved.add(key); });
  if (errors.length) throw new HttpError(400, "Invalid roster", errors);
  const importedIds = input.members.map((member) => member.memberId!.trim());
  const incoming = new Set(importedIds); const deactivated = mode === "replace" ? (existing.results ?? []).filter((member) => member.active && !incoming.has(member.memberId)).length : 0;
  const statements: D1Statement[] = mode === "replace" ? [db.prepare(`UPDATE members SET inactive_periods_json = ${inactivePeriodsUpdateSql("0")}, active = 0 WHERE installation_id = 'primary' AND external_id NOT IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(importedIds))] : [];
  // Email and Discord user ID change only to a value the file gives: a missing column, a blank cell or an ignored Discord ID
  // keeps the stored value (the dashboard preview's rosterImportPreviewRow applies the same rule), so a file without them never unlinks anyone.
  if (takenFormerIds.length) statements.push(db.prepare("DELETE FROM member_former_ids WHERE installation_id = 'primary' AND external_id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(takenFormerIds)));
  statements.push(...input.members.map((member) => db.prepare(`INSERT INTO members (id, installation_id, external_id, first_name, last_name, email, discord_user_id, active, created_at) VALUES (?, 'primary', ?, ?, ?, ?, ?, 1, ?) ON CONFLICT(installation_id, external_id) DO UPDATE SET first_name = excluded.first_name, last_name = excluded.last_name, email = COALESCE(excluded.email, members.email), discord_user_id = COALESCE(excluded.discord_user_id, members.discord_user_id), inactive_periods_json = ${inactivePeriodsUpdateSql("1")}, active = 1`).bind(crypto.randomUUID(), member.memberId!.trim(), member.firstName!.trim(), member.lastName!.trim(), member.email?.trim().toLowerCase() || null, member.discordUserId && /^\d{10,24}$/.test(member.discordUserId) ? member.discordUserId.trim() : null, now)));
  statements.push(db.prepare("INSERT INTO audit_log (id, installation_id, actor_user_id, action, target_type, metadata_json, created_at) VALUES (?, 'primary', ?, 'roster.imported', 'member', ?, ?)").bind(crypto.randomUUID(), principal.userId, JSON.stringify({ count: input.members.length, mode, deactivated, ...(takenFormerIds.length ? { tookFormerIds: takenFormerIds } : {}) }), now));
  await db.batch(statements); return response({ imported: input.members.length, deactivated, mode, warnings }, 201);
}
export async function manageMember(request: Request, env: Env, memberId: string): Promise<Response> {
  const principal = await requireRole(request, env, ["admin"]); const db = requireDatabase(env);
  const member = await db.prepare("SELECT id, external_id AS memberId, first_name AS firstName, last_name AS lastName, email, active, created_at AS rosterAddedAt FROM members WHERE installation_id = 'primary' AND id = ?").bind(memberId).first<{ id: string; memberId: string; firstName: string; lastName: string; email?: string; active: number; rosterAddedAt?: string }>();
  if (!member) throw new HttpError(404, "Member not found");
  if (request.method === "DELETE") {
    const input = await parseJson<{ confirmation?: string }>(request);
    if (input.confirmation !== `DELETE MEMBER ${member.memberId}`) throw new HttpError(400, `Type DELETE MEMBER ${member.memberId} exactly to continue`);
    const modules = moduleRosterReferences();
    const references = await db.prepare(`SELECT (SELECT COUNT(*) FROM attendance_events WHERE member_id = ?) + (SELECT COUNT(*) FROM attendance_corrections WHERE member_id = ?)${modules.columns.map(({ table, column }) => ` + (SELECT COUNT(*) FROM ${table} WHERE installation_id='primary' AND ${column} = ?)`).join("")} AS count`).bind(member.id, member.id, ...modules.columns.map(() => member.id)).first<{ count: number }>();
    if (references?.count) throw new HttpError(409, `This member has ${["Attendance", ...modules.labels].join(" or ")} history. Deactivate them instead to preserve the record.`);
    await db.batch([db.prepare("UPDATE users SET member_id = NULL WHERE installation_id = 'primary' AND member_id = ?").bind(member.id), db.prepare("DELETE FROM member_former_ids WHERE installation_id = 'primary' AND member_id = ?").bind(member.id), db.prepare("DELETE FROM members WHERE installation_id = 'primary' AND id = ?").bind(member.id), auditStatement(db, principal, "roster.member_deleted", "member", member.id, { memberId: member.memberId })]);
    return response({ deleted: true, memberId: member.id });
  }
  const input = await parseJson<{ firstName?: string; lastName?: string; email?: string | null; active?: boolean; memberId?: string; takeFormerId?: boolean }>(request);
  const idChange = await memberIdChange(db, principal, member, input);
  if (input.active !== undefined && typeof input.active !== "boolean") throw new HttpError(400, "Active must be a boolean");
  if (input.firstName !== undefined && (!input.firstName.trim() || input.firstName.length > 100)) throw new HttpError(400, "First name must be 1 to 100 characters");
  if (input.lastName !== undefined && (!input.lastName.trim() || input.lastName.length > 100)) throw new HttpError(400, "Last name must be 1 to 100 characters");
  if (input.email !== undefined && input.email !== null && !validEmail(input.email.trim())) throw new HttpError(400, "Email must be valid");
  const save = (statements: D1Statement[]) => db.batch(statements).catch((error: unknown) => {
    // Another Admin gave the same ID to someone else between the check and this write.
    if (idChange && /UNIQUE constraint failed/i.test(String((error as Error)?.message ?? error))) throw new HttpError(409, `${idChange.to} was just given to another member. Reload and try again.`, undefined, "member_id_in_use");
    throw error;
  });
  const next = { memberId: idChange?.to ?? member.memberId, firstName: input.firstName?.trim() ?? member.firstName, lastName: input.lastName?.trim() ?? member.lastName, email: input.email === undefined ? member.email ?? null : input.email?.trim().toLowerCase() || null, active: input.active === undefined ? member.active : input.active ? 1 : 0 };
  await save([
    ...(idChange?.statements ?? []),
    db.prepare(`UPDATE members SET first_name = ?, last_name = ?, email = ?, inactive_periods_json = ${inactivePeriodsUpdateSql("COALESCE(?, active)")}, active = COALESCE(?, active) WHERE installation_id = 'primary' AND id = ?`).bind(next.firstName, next.lastName, next.email, input.active === undefined ? null : Number(input.active), input.active === undefined ? null : Number(input.active), input.active === undefined ? null : Number(input.active), member.id),
    auditStatement(db, principal, "roster.member_updated", "member", member.id, { active: Boolean(next.active) }),
  ]); return response({ member: { ...member, ...next, active: Boolean(next.active) } });
}
/**
 * The statements that change a member's ID (N34), or undefined when the request leaves it alone. The new ID must be
 * unique ignoring case among member IDs. The old ID is remembered in member_former_ids, so a kiosk that has not synced,
 * a member typing from memory and a roster file written earlier still reach this member. An ID that is another member's
 * former ID is refused unless the Admin takes it over (`takeFormerId`), which ends that member's claim on it.
 */
async function memberIdChange(db: D1Database, principal: Principal, member: { id: string; memberId: string }, input: { memberId?: unknown; takeFormerId?: unknown }): Promise<{ to: string; statements: D1Statement[] } | undefined> {
  if (input.memberId === undefined) return undefined;
  const typed = typeof input.memberId === "string" ? input.memberId.trim() : "";
  if (!typed || typed.length > 80 || /[\u0000-\u001f\u007f]/.test(typed)) throw new HttpError(400, "Member ID must be 1 to 80 characters");
  if (typed === member.memberId) return undefined;
  const clash = await db.prepare(`SELECT (SELECT first_name || ' ' || last_name FROM members WHERE installation_id = 'primary' AND id != ?1 AND external_id = ?2 COLLATE NOCASE ORDER BY active DESC LIMIT 1) AS holder,
    (SELECT m.first_name || ' ' || m.last_name FROM member_former_ids f JOIN members m ON m.installation_id = f.installation_id AND m.id = f.member_id WHERE f.installation_id = 'primary' AND f.external_id = ?2 AND f.member_id != ?1) AS formerHolder`).bind(member.id, typed).first<{ holder?: string | null; formerHolder?: string | null }>();
  if (clash?.holder) throw new HttpError(409, `${typed} is already ${clash.holder}'s member ID. Member IDs ignore case.`, undefined, "member_id_in_use");
  if (clash?.formerHolder && input.takeFormerId !== true) throw new HttpError(409, `${typed} used to be ${clash.formerHolder}'s member ID. Scans and roster files that still use it count for them.`, undefined, "member_id_was_anothers", { formerHolder: clash.formerHolder });
  const now = new Date().toISOString(); const caseOnly = memberIdKey(typed) === memberIdKey(member.memberId);
  return { to: typed, statements: [
    // The new ID stops being anyone's former ID: this member's own (changing back) or the one taken over.
    db.prepare("DELETE FROM member_former_ids WHERE installation_id = 'primary' AND external_id = ?").bind(typed),
    // A change of capitals alone leaves nothing to remember: IDs ignore case.
    ...(caseOnly ? [] : [db.prepare("INSERT INTO member_former_ids (installation_id, external_id, member_id, changed_at, changed_by) VALUES ('primary', ?, ?, ?, ?) ON CONFLICT(installation_id, external_id) DO UPDATE SET member_id = excluded.member_id, changed_at = excluded.changed_at, changed_by = excluded.changed_by").bind(member.memberId, member.id, now, principal.userId)]),
    // The unique index compares IDs with their capitals, so two saves of IDs that differ only by case could both pass the
    // check above (ledger N34 e). The batch is one transaction: if another member holds the ID in any case by now, this
    // writes that member's exact ID instead, the unique index refuses it and the whole batch rolls back (`save` answers 409).
    db.prepare("UPDATE members SET external_id = COALESCE((SELECT o.external_id FROM members o WHERE o.installation_id = 'primary' AND o.id != ?2 AND o.external_id = ?1 COLLATE NOCASE LIMIT 1), ?1) WHERE installation_id = 'primary' AND id = ?2").bind(typed, member.id),
    auditStatement(db, principal, "roster.member_id_changed", "member", member.id, { from: member.memberId, to: typed, ...(clash?.formerHolder ? { tookFormerIdOf: clash.formerHolder } : {}) }),
  ] };
}
export async function bulkMemberStatus(request: Request, env: Env, apply: boolean): Promise<Response> {
  const principal = await requireRole(request, env, ["admin"]); const db = requireDatabase(env);
  const input = await parseJson<{ memberIds?: string[]; active?: boolean; previewToken?: string }>(request);
  if (!Array.isArray(input.memberIds) || input.memberIds.length < 1 || input.memberIds.length > 500 || new Set(input.memberIds).size !== input.memberIds.length || input.memberIds.some((id) => typeof id !== "string") || typeof input.active !== "boolean") throw new HttpError(400, "Select 1 to 500 distinct members and an active state");
  const result = await db.prepare("SELECT id, external_id AS memberId, first_name AS firstName, last_name AS lastName, active FROM members WHERE installation_id = 'primary' ORDER BY id").all<{ id: string; memberId: string; firstName: string; lastName: string; active: number }>();
  const byId = new Map((result.results ?? []).map((member) => [member.id, member]));
  const selected = input.memberIds.map((id) => byId.get(id));
  if (selected.some((member) => !member)) throw new HttpError(409, "The roster changed. Select members again before applying.");
  const members = selected as NonNullable<(typeof selected)[number]>[];
  const previewToken = await sha256Hex(JSON.stringify({ selected: members, active: input.active }));
  const changed = members.filter((member) => Boolean(member.active) !== input.active);
  if (!apply) return response({ members: members.map((member) => ({ memberId: member.memberId, name: `${member.firstName} ${member.lastName}`, active: Boolean(member.active), willChange: Boolean(member.active) !== input.active })), changed: changed.length, previewToken });
  if (input.previewToken !== previewToken) throw new HttpError(409, "The roster changed since the preview. Preview again before applying.");
  const now = new Date().toISOString();
  await db.batch([...changed.map((member) => db.prepare(`UPDATE members SET inactive_periods_json = ${inactivePeriodsUpdateSql("?")}, active = ? WHERE installation_id = 'primary' AND id = ? AND active = ?`).bind(Number(input.active), Number(input.active), Number(input.active), member.id, member.active)), db.prepare("INSERT INTO audit_log (id, installation_id, actor_user_id, action, target_type, metadata_json, created_at) VALUES (?, 'primary', ?, 'roster.bulk_status_changed', 'member', ?, ?)").bind(crypto.randomUUID(), principal.userId, JSON.stringify({ memberIds: members.map((member) => member.memberId), active: input.active, changed: changed.length }), now)]);
  return response({ applied: changed.length, selected: members.length, active: input.active });
}
export async function memberHistory(request: Request, env: Env, externalId: string): Promise<Response> {
  await requireRole(request, env, ["admin", "operator"]); const db = requireDatabase(env);
  const [member, settings] = await Promise.all([
    db.prepare("SELECT id, external_id AS memberId, first_name AS firstName, last_name AS lastName, email, discord_user_id AS discordUserId, active, inactive_periods_json AS inactivePeriodsJson, created_at AS rosterAddedAt, attendance_required_from AS attendanceRequiredFrom FROM members WHERE installation_id = 'primary' AND (external_id = ?1 OR id = (SELECT f.member_id FROM member_former_ids f WHERE f.installation_id = 'primary' AND f.external_id = ?1)) ORDER BY external_id = ?1 DESC LIMIT 1").bind(externalId).first<{ id: string; memberId: string; firstName: string; lastName: string; email?: string; discordUserId?: string; active: number; inactivePeriodsJson?: string; rosterAddedAt?: string; attendanceRequiredFrom?: string }>(),
    db.prepare("SELECT anomaly_late_threshold_minutes AS anomalyLateThresholdMinutes, anomaly_early_threshold_minutes AS anomalyEarlyThresholdMinutes, time_zone AS timeZone FROM organization_settings WHERE installation_id = 'primary'").first<{ anomalyLateThresholdMinutes?: number; anomalyEarlyThresholdMinutes?: number; timeZone?: string | null }>(),
  ]);
  if (!member) throw new HttpError(404, "Member not found");
  // Meetings saved before times were stored canonically may hold an offset or no milliseconds; julianday compares them by time.
  // Require check-out is requireCheckOutSql("meeting") written out, so the statement stays one plain string.
  const rows = await db.prepare("SELECT meeting.id AS meetingId, meeting.title, meeting.starts_at AS startsAt, meeting.ends_at AS endsAt, COALESCE(meeting.require_check_out, (SELECT s.require_check_out FROM organization_settings s WHERE s.installation_id = meeting.installation_id), 1) AS requireCheckOut, (SELECT c.disposition FROM attendance_corrections c WHERE c.member_id = ? AND c.meeting_id = meeting.id ORDER BY c.created_at DESC, c.id DESC LIMIT 1) AS correction, (SELECT c.reason FROM attendance_corrections c WHERE c.member_id = ? AND c.meeting_id = meeting.id ORDER BY c.created_at DESC, c.id DESC LIMIT 1) AS reason, (SELECT MIN(e.occurred_at) FROM attendance_events e WHERE e.member_id = ? AND e.meeting_id = meeting.id AND e.action = 'check_in') AS checkedInAt, (SELECT MIN(e.occurred_at) FROM attendance_events e WHERE e.member_id = ? AND e.meeting_id = meeting.id AND e.action = 'check_out') AS checkedOutAt FROM meetings meeting WHERE meeting.installation_id = 'primary' AND meeting.deleted_at IS NULL AND julianday(meeting.ends_at) <= julianday(?) ORDER BY meeting.starts_at DESC").bind(member.id, member.id, member.id, member.id, new Date().toISOString()).all<{ meetingId: string; title: string; startsAt: string; endsAt: string; requireCheckOut: number; correction?: "present" | "absent" | "excused"; reason?: string; checkedInAt?: string; checkedOutAt?: string }>();
  // Organization-local dates on both sides, as the attendance policy compares them.
  const timeZone = settings?.timeZone || "UTC"; const participationStartsOn = participationStartDate(member, timeZone);
  const history = (rows.results ?? []).filter((row) => policyLocalDate(row.startsAt, timeZone) >= participationStartsOn).map((row) => {
    const events = [{ action: "check_in" as const, occurredAt: row.checkedInAt }, ...(row.checkedOutAt ? [{ action: "check_out" as const, occurredAt: row.checkedOutAt }] : [])].filter((event) => event.occurredAt);
    const derived = attendanceDisposition(events, row.correction, row.requireCheckOut);
    const { requireCheckOut: _requireCheckOut, ...visible } = row;
    return { ...visible, disposition: inactiveAt(member.inactivePeriodsJson, row.startsAt) ? "not_required" : derived === "active" ? "absent" : derived };
  });
  const meanAnomalyMinutes = meanAnomalousMinutes(history, settings?.anomalyLateThresholdMinutes ?? DEFAULT_ANOMALY_THRESHOLD_MINUTES, settings?.anomalyEarlyThresholdMinutes ?? DEFAULT_ANOMALY_THRESHOLD_MINUTES);
  const { inactivePeriodsJson: _inactivePeriodsJson, ...memberResponse } = member;
  const [labelResult, policy] = await Promise.all([labels(withSession(request, new Request(request.url, { headers: request.headers })), env), policyReport(db, { meetingType: "all", roster: "all", membership: "current", memberId: member.id, useBaseline: true })]);
  const labelData = await labelResult.json() as { labels: PolicyLabel[]; history: ({ memberId: string; labelId: string; action: string; effectiveDate: string; createdAt: string })[] };
  const ownHistory = labelData.history.filter((item) => item.memberId === member.id);
  const summary = policy.members[0]; const policyRows = new Map(summary?.rows.map((row) => [row.meetingId, row]) ?? []);
  return response({ member: { ...memberResponse, active: Boolean(member.active) }, history: history.map((row) => ({ ...row, eligibility: policyRows.get(row.meetingId)?.eligibility ?? "before_start", audience: policyRows.get(row.meetingId)?.audience ?? "All", policy: policyRows.get(row.meetingId)?.policy ?? "standard" })), meanAnomalyMinutes, labels: labelData.labels, labelHistory: ownHistory, attendancePolicy: summary ?? null });
}
