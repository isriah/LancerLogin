import type { D1Database } from "./d1-usage.ts";
import { HttpError } from "./http-error.ts";
import { validDate } from "./attendance-policy.ts";

/** Stable, installation-scoped Core projection for optional modules. */
export function listActiveRosterIdentities(db: D1Database, installationId: string) {
  return db.prepare("SELECT id,external_id AS externalId,first_name AS firstName,last_name AS lastName,email FROM members WHERE installation_id=? AND active=1 ORDER BY last_name,first_name,id LIMIT 500").bind(installationId).all<{ id: string; externalId: string; firstName: string; lastName: string; email: string | null }>();
}

export async function activeRosterIdentity(db: D1Database, installationId: string, memberId: string) {
  return db.prepare("SELECT id,external_id AS externalId,first_name AS firstName,last_name AS lastName,email FROM members WHERE installation_id=? AND id=? AND active=1").bind(installationId, memberId).first<{ id: string; externalId: string; firstName: string; lastName: string; email: string | null }>();
}

/**
 * An active member found by a member ID someone typed (SDK 1.19.0). `externalId` is the member's current ID; `formerId`
 * is true when the typed ID is one the member had before an Admin changed it.
 */
export type TypedRosterIdentity = { id: string; externalId: string; firstName: string; lastName: string; email: string | null; formerId: boolean };

/** At most this many typed IDs per call. */
const typedIdLimit = 500;

/**
 * The active members typed member IDs name, by Core's rules (SDK 1.19.0): IDs ignore case, the member who holds an ID
 * now always wins over one who held it before, and a former ID (kept when an Admin changes a member's ID) still names
 * that member. An ID held now only by an inactive member, or that names two members differing only by case, finds no
 * one. Returns a map from each typed ID, exactly as given, to its member; IDs that find no one are left out. At most 500
 * IDs; blank ones are ignored. One D1 batch, no matter how many IDs.
 */
export async function activeRosterIdentitiesByTypedIds(db: D1Database, installationId: string, typedIds: readonly string[]): Promise<Map<string, TypedRosterIdentity>> {
  const ids = [...new Set(typedIds.filter((value) => typeof value === "string" && value.trim() !== ""))];
  if (ids.length > typedIdLimit) throw new HttpError(400, `Look up at most ${typedIdLimit} member IDs at a time`);
  const found = new Map<string, TypedRosterIdentity>();
  if (!ids.length) return found;
  type Row = { id: string; externalId: string; firstName: string; lastName: string; email: string | null; active: number; formerId: string | null };
  const json = JSON.stringify(ids);
  const columns = "m.id,m.external_id AS externalId,m.first_name AS firstName,m.last_name AS lastName,m.email,m.active";
  const [current, former] = await db.batch([
    db.prepare(`SELECT ${columns},NULL AS formerId FROM members m WHERE m.installation_id=? AND m.external_id COLLATE NOCASE IN (SELECT value FROM json_each(?))`).bind(installationId, json),
    // member_former_ids.external_id is COLLATE NOCASE, so this comparison ignores case.
    db.prepare(`SELECT ${columns},f.external_id AS formerId FROM member_former_ids f JOIN members m ON m.installation_id=f.installation_id AND m.id=f.member_id WHERE f.installation_id=? AND f.external_id IN (SELECT value FROM json_each(?))`).bind(installationId, json),
  ]) as [{ results?: Row[] }, { results?: Row[] }];
  const identity = (row: Row, formerId: boolean): TypedRosterIdentity => ({ id: row.id, externalId: row.externalId, firstName: row.firstName, lastName: row.lastName, email: row.email ?? null, formerId });
  for (const typed of ids) {
    const lower = typed.toLowerCase();
    const holders = (current.results ?? []).filter((row) => row.externalId.toLowerCase() === lower);
    const exact = holders.find((row) => row.externalId === typed);
    // A current holder decides the answer, active or not: an inactive holder of the ID finds no one.
    const holder = exact ?? (holders.length === 1 ? holders[0] : undefined);
    if (holder) { if (Number(holder.active) === 1) found.set(typed, identity(holder, false)); continue; }
    if (holders.length) continue;
    const formerHolders = (former.results ?? []).filter((row) => String(row.formerId).toLowerCase() === lower);
    if (formerHolders.length === 1 && Number(formerHolders[0]!.active) === 1) found.set(typed, identity(formerHolders[0]!, true));
  }
  return found;
}

/** The active member one typed member ID names, by the rules of `activeRosterIdentitiesByTypedIds`, or null. One D1 batch. */
export async function activeRosterIdentityByTypedId(db: D1Database, installationId: string, typedId: string): Promise<TypedRosterIdentity | null> {
  if (typeof typedId !== "string" || typedId.trim() === "") return null;
  return (await activeRosterIdentitiesByTypedIds(db, installationId, [typedId])).get(typedId) ?? null;
}

/** The active member a Discord account is linked to, or null. A Discord account is linked to one member at most. */
export async function activeRosterIdentityForDiscord(db: D1Database, installationId: string, discordUserId: string) {
  if (!/^\d{10,24}$/.test(discordUserId)) return null;
  return db.prepare("SELECT id,external_id AS externalId,first_name AS firstName,last_name AS lastName FROM members WHERE installation_id=? AND discord_user_id=? AND active=1").bind(installationId, discordUserId).first<{ id: string; externalId: string; firstName: string; lastName: string }>();
}

/**
 * One roster label (SDK 1.11.0). `active` is false for a label an Admin archived: it keeps its history but is not offered.
 * `color` (SDK 1.14.0) is the linked Discord role's color as `#rrggbb`, or null when the label has no linked role or the
 * role has no color. Show it with `LabelChip` from `@lancerlogin/module-sdk/dashboard`, never as text color.
 * `discordRole` (SDK 1.20.0) is the Discord role an Admin linked to the label, or null when none is linked: use its `id` to
 * ping the role. The label, not the role, says who is in the group; `name` is the role's name when Core last saved the link.
 */
export type RosterLabel = { id: string; name: string; active: boolean; color: string | null; discordRole: { id: string; name: string; guildId: string } | null };

/**
 * Every roster label of the installation, including labels no member holds yet, ordered by name (at most 500). For a
 * module setting that refers to labels: store the ID, which survives a rename. One D1 query.
 */
export async function listLabels(db: D1Database, installationId: string): Promise<RosterLabel[]> {
  const rows = await db.prepare("SELECT l.id,l.name,l.active,CASE WHEN x.role_color>0 THEN printf('#%06x',x.role_color) END AS color,x.role_id AS roleId,x.role_name AS roleName,x.guild_id AS guildId FROM member_labels l LEFT JOIN discord_label_role_mappings x ON x.installation_id=l.installation_id AND x.label_id=l.id WHERE l.installation_id=? ORDER BY l.name COLLATE NOCASE,l.id LIMIT 500").bind(installationId).all<{ id: string; name: string; active: number; color: string | null; roleId: string | null; roleName: string | null; guildId: string | null }>();
  return (rows.results ?? []).map((row) => ({ id: row.id, name: row.name, active: Number(row.active) === 1, color: row.color ?? null, discordRole: row.roleId ? { id: row.roleId, name: row.roleName ?? "", guildId: row.guildId ?? "" } : null }));
}

/** One dated label change with the label's name, in the order changes take effect (effective date, then creation, then id). */
export type NamedLabelChange = { memberId: string; labelId: string; labelName: string; action: "add" | "remove" };

/**
 * Core's label fold: replay each member's dated label changes in effective order and keep the labels still added.
 * Pass only changes effective on or before the date in question, ordered by effective_date, created_at, id.
 * Returns member ID to (label ID to label name).
 */
export function foldMemberLabels(changes: readonly NamedLabelChange[]): Map<string, Map<string, string>> {
  const labels = new Map<string, Map<string, string>>();
  for (const change of changes) {
    const current = labels.get(change.memberId) ?? new Map<string, string>();
    if (change.action === "add") current.set(change.labelId, change.labelName); else current.delete(change.labelId);
    labels.set(change.memberId, current);
  }
  return labels;
}

/** Label changes of the installation's active members effective on or before `localDate`, in Core's fold order. */
export function activeMemberLabelChangesStatement(db: D1Database, installationId: string, localDate: string) {
  return db.prepare(`SELECT c.member_id AS memberId,c.label_id AS labelId,l.name AS labelName,c.action FROM member_label_changes c
    JOIN member_labels l ON l.installation_id=c.installation_id AND l.id=c.label_id
    JOIN members m ON m.installation_id=c.installation_id AND m.id=c.member_id AND m.active=1
    WHERE c.installation_id=? AND c.effective_date<=? ORDER BY c.effective_date,c.created_at,c.id`).bind(installationId, localDate);
}

export type ActiveRosterMemberWithLabels = { id: string; externalId: string; firstName: string; lastName: string; email: string | null; discordUserId: string | null; labels: { id: string; name: string }[] };

/**
 * Active members (at most 500, like `listActiveRosterIdentities`) with the labels in effect on the organization-local
 * date `localDate` (YYYY-MM-DD), folded as member-level reports fold them. Labels are sorted by name. One D1 query.
 */
export async function listActiveRosterWithLabels(db: D1Database, installationId: string, localDate: string): Promise<ActiveRosterMemberWithLabels[]> {
  if (!validDate(localDate)) throw new HttpError(400, "localDate must be a YYYY-MM-DD date");
  const [members, changes] = await Promise.all([
    db.prepare("SELECT id,external_id AS externalId,first_name AS firstName,last_name AS lastName,email,discord_user_id AS discordUserId FROM members WHERE installation_id=? AND active=1 ORDER BY last_name,first_name,id LIMIT 500").bind(installationId).all<Omit<ActiveRosterMemberWithLabels, "labels">>(),
    activeMemberLabelChangesStatement(db, installationId, localDate).all<NamedLabelChange>(),
  ]);
  const folded = foldMemberLabels(changes.results ?? []);
  return (members.results ?? []).map((member) => ({
    ...member,
    labels: [...(folded.get(member.id) ?? new Map<string, string>())].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
  }));
}
