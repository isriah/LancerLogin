// Fingerprint links a Raspberry Pi kiosk holds for review (ledger N30), from 2.1.0. The kiosk stops using a reader slot
// whose member link no longer fits the roster, and lists those links in its heartbeat as attention.fingerprintLinkReview,
// once the Worker has said it accepts the field (heartbeat `features`). The list is kept in kiosks.fingerprint_link_review
// and shown on the Kiosks page; an Admin removes a link with the `remove_fingerprint_link` kiosk command.
//
// - id_reassigned: the member left the active roster and their member ID now belongs to another member. Held links
//   always carry the rosterId the fingerprint was enrolled under.
// - not_on_roster: the member left the active roster.
//
// The kiosk sends IDs only. Names are resolved here, with one bounded query for every kiosk on the page.
import type { D1Database } from "./d1-usage.ts";
import { HttpError } from "./http-error.ts";

export const fingerprintLinkReviewFeature = "fingerprintLinkReview";
export const maximumFingerprintLinkReview = 50;
// A kiosk never sends more than 50; a longer list is not a kiosk's and refuses the heartbeat.
const maximumFingerprintLinkReviewSent = 200;
const maximumSlot = 1023;
const reasons = new Set(["id_reassigned", "not_on_roster"]);

export type FingerprintLinkReason = "id_reassigned" | "not_on_roster";
export type FingerprintLink = { slot: number; memberId: string; rosterId: string | null; reason: FingerprintLinkReason };
/** The link a `remove_fingerprint_link` command names, as stored in kiosk_commands.command_arguments. */
export type FingerprintLinkIdentity = { slot: number; memberId: string; rosterId: string | null };

const record = (value: unknown): Record<string, unknown> | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const validSlot = (value: unknown): value is number => Number.isInteger(value) && Number(value) >= 0 && Number(value) <= maximumSlot;
// The same member ID and roster identity rules the kiosk applies to its mappings (mapping-store.mjs, kiosk-poll.mjs).
const validMemberId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 100 && value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value);
const validRosterId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(value);

function link(value: unknown): FingerprintLink | undefined {
  const input = record(value);
  if (!input || Object.keys(input).some(key => !["slot", "memberId", "rosterId", "reason"].includes(key))) return undefined;
  const rosterId = input.rosterId === undefined || input.rosterId === null ? null : input.rosterId;
  if (!validSlot(input.slot) || !validMemberId(input.memberId) || rosterId !== null && !validRosterId(rosterId) || typeof input.reason !== "string" || !reasons.has(input.reason)) return undefined;
  // A link is held for a reassigned ID only when the kiosk knows whose fingerprint it is.
  if (input.reason === "id_reassigned" && rosterId === null) return undefined;
  return { slot: input.slot, memberId: input.memberId, rosterId, reason: input.reason as FingerprintLinkReason };
}

function links(value: unknown): FingerprintLink[] | undefined {
  if (!Array.isArray(value) || value.length > maximumFingerprintLinkReview) return undefined;
  const result: FingerprintLink[] = [], slots = new Set<number>();
  for (const item of value) {
    const parsed = link(item);
    if (!parsed || slots.has(parsed.slot)) return undefined;
    slots.add(parsed.slot); result.push(parsed);
  }
  return result;
}

/**
 * The heartbeat's attention.fingerprintLinkReview. The field is optional, so a bad entry never refuses the heartbeat
 * (a kiosk whose heartbeats fail shows as offline): each entry is validated strictly and an invalid one, or a repeated
 * slot, is dropped, and at most 50 are kept. Undefined, leaving the stored list as it was, when the field is absent or
 * not a list. Only a list longer than any kiosk sends is refused.
 */
export function heartbeatFingerprintLinkReview(value: unknown): FingerprintLink[] | undefined {
  if (!Array.isArray(value)) return undefined;
  if (value.length > maximumFingerprintLinkReviewSent) throw new HttpError(400, "Invalid kiosk attention details");
  const result: FingerprintLink[] = [], slots = new Set<number>();
  for (const item of value) {
    const parsed = link(item);
    if (!parsed || slots.has(parsed.slot)) continue;
    slots.add(parsed.slot); result.push(parsed);
    if (result.length === maximumFingerprintLinkReview) break;
  }
  return result;
}

/** The column value: NULL when the kiosk holds nothing. Only used when the kiosk sent the field. */
export function fingerprintLinkReviewColumn(value: FingerprintLink[]): string | null {
  return value.length ? JSON.stringify(value) : null;
}

/**
 * Of these member IDs, the ones a scan would resolve to an active member (attendance.ts: by member record, member ID in
 * any case, or a former ID). A link without a roster identity whose member ID still resolves is working, whatever the
 * kiosk thinks, so it is never listed or removed. One bounded read; nothing when there are no IDs.
 */
export async function activeLegacyMemberIds(db: D1Database, memberIds: readonly string[]): Promise<Set<string>> {
  if (!memberIds.length) return new Set();
  const rows = await db.prepare(`SELECT j.value AS memberId FROM json_each(?1) j WHERE
      EXISTS (SELECT 1 FROM members m WHERE m.installation_id = 'primary' AND m.active = 1 AND (m.id = j.value OR m.external_id = j.value COLLATE NOCASE))
      OR EXISTS (SELECT 1 FROM member_former_ids f JOIN members m ON m.installation_id = f.installation_id AND m.id = f.member_id WHERE f.installation_id = 'primary' AND m.active = 1 AND f.external_id = j.value)`)
    .bind(JSON.stringify([...new Set(memberIds)].slice(0, 400))).all<{ memberId: string }>();
  return new Set((rows.results ?? []).map(row => row.memberId));
}

/** The stored column, revalidated so a damaged value shows nothing. */
export function storedFingerprintLinkReview(value: unknown): FingerprintLink[] | null {
  if (typeof value !== "string") return null;
  try { const parsed = links(JSON.parse(value)); return parsed?.length ? parsed : null; } catch { return null; }
}

/** The link an Admin asks to remove: { slot, memberId, rosterId } exactly, rosterId null for a link without one. */
export function fingerprintLinkIdentity(value: unknown): FingerprintLinkIdentity | undefined {
  const input = record(value);
  if (!input || Object.keys(input).some(key => !["slot", "memberId", "rosterId"].includes(key))) return undefined;
  const rosterId = input.rosterId === undefined || input.rosterId === null ? null : input.rosterId;
  if (!validSlot(input.slot) || !validMemberId(input.memberId) || rosterId !== null && !validRosterId(rosterId)) return undefined;
  return { slot: input.slot, memberId: input.memberId, rosterId };
}

/** The command arguments, in one fixed key order so that equal links store equal text. */
export const fingerprintLinkArguments = (identity: FingerprintLinkIdentity) => JSON.stringify({ slot: identity.slot, memberId: identity.memberId, rosterId: identity.rosterId });
export const sameFingerprintLink = (a: FingerprintLinkIdentity, b: FingerprintLinkIdentity) => a.slot === b.slot && a.memberId === b.memberId && a.rosterId === b.rosterId;

export type FingerprintLinkRemoval = { state: "pending" } | { state: "failed"; message: string | null };
export type ListedFingerprintLink = FingerprintLink & { memberName?: string; ownerName?: string; removal?: FingerprintLinkRemoval };
type KioskRow = { id: string; lastSeenAt?: unknown; fingerprintLinkReview?: unknown };
const name = (row: { firstName?: unknown; lastName?: unknown }) => [row.firstName, row.lastName].filter(part => typeof part === "string" && part.trim()).join(" ").trim() || undefined;

/**
 * The links each kiosk holds, for GET /admin/kiosks, with the names of the members involved and any removal an Admin
 * asked for. Costs nothing when no kiosk holds a link, otherwise two bounded reads for the whole page:
 * - names: the enrolled member by rosterId, and for a reassigned ID the active member who has it now (or had it, from
 *   member_former_ids);
 * - removals: remove_fingerprint_link commands from the last 15 minutes, the time a command waits to be collected.
 *   A removal is pending while its command waits, and after it succeeded until the kiosk's next heartbeat drops the link.
 */
export async function listFingerprintLinkReviews(db: D1Database, kiosks: readonly KioskRow[], now = Date.now()): Promise<Map<string, ListedFingerprintLink[]>> {
  const stored = new Map<string, FingerprintLink[]>();
  for (const kiosk of kiosks) { const value = storedFingerprintLinkReview(kiosk.fingerprintLinkReview); if (value) stored.set(kiosk.id, value); }
  const result = new Map<string, ListedFingerprintLink[]>();
  if (!stored.size) return result;
  const working = await activeLegacyMemberIds(db, [...stored.values()].flat().filter(item => item.rosterId === null).map(item => item.memberId));
  const held = new Map<string, FingerprintLink[]>();
  for (const [kioskId, items] of stored) {
    const kept = items.filter(item => item.rosterId !== null || !working.has(item.memberId));
    if (kept.length) held.set(kioskId, kept);
  }
  if (!held.size) return result;
  const all = [...held.values()].flat();
  const rosterIds = [...new Set(all.flatMap(item => item.rosterId ? [item.rosterId] : []))];
  const reassigned = [...new Set(all.filter(item => item.reason === "id_reassigned").map(item => item.memberId))];
  const since = new Date(now - 15 * 60_000).toISOString();
  const [people, commands] = await Promise.all([
    db.prepare(`SELECT 'roster' AS kind, id AS key, first_name AS firstName, last_name AS lastName, 0 AS rank FROM members WHERE installation_id = 'primary' AND id IN (SELECT value FROM json_each(?1))
      UNION ALL SELECT 'owner', external_id, first_name, last_name, 0 FROM members WHERE installation_id = 'primary' AND active = 1 AND external_id IN (SELECT value FROM json_each(?2))
      UNION ALL SELECT 'owner', f.external_id, m.first_name, m.last_name, 1 FROM member_former_ids f JOIN members m ON m.installation_id = f.installation_id AND m.id = f.member_id WHERE f.installation_id = 'primary' AND m.active = 1 AND f.external_id IN (SELECT value FROM json_each(?2))
      ORDER BY rank LIMIT 400`).bind(JSON.stringify(rosterIds), JSON.stringify(reassigned)).all<{ kind: string; key: string; firstName?: string; lastName?: string }>(),
    db.prepare("SELECT kiosk_id AS kioskId, command_arguments AS arguments, completed_at AS completedAt, success, result_message AS message FROM kiosk_commands WHERE installation_id = 'primary' AND created_at >= ? AND command_type = 'remove_fingerprint_link' ORDER BY created_at DESC LIMIT 200")
      .bind(since).all<{ kioskId: string; arguments?: string | null; completedAt?: string | null; success?: number | null; message?: string | null }>(),
  ]);
  const members = new Map<string, string>(), owners = new Map<string, string>();
  for (const row of people.results ?? []) {
    const text = name(row); if (!text) continue;
    const target = row.kind === "roster" ? members : owners, key = row.kind === "roster" ? row.key : String(row.key).toLowerCase();
    if (!target.has(key)) target.set(key, text);
  }
  const lastSeen = new Map(kiosks.map(kiosk => [kiosk.id, typeof kiosk.lastSeenAt === "string" ? kiosk.lastSeenAt : ""]));
  for (const [kioskId, items] of held) {
    result.set(kioskId, items.map(item => {
      const listed: ListedFingerprintLink = { ...item };
      const memberName = item.rosterId ? members.get(item.rosterId) : undefined;
      if (memberName) listed.memberName = memberName;
      const ownerName = item.reason === "id_reassigned" ? owners.get(item.memberId.toLowerCase()) : undefined;
      if (ownerName) listed.ownerName = ownerName;
      // The newest command for this link decides.
      const command = (commands.results ?? []).find(row => {
        if (row.kioskId !== kioskId || typeof row.arguments !== "string") return false;
        try { const identity = fingerprintLinkIdentity(JSON.parse(row.arguments)); return Boolean(identity && sameFingerprintLink(identity, item)); } catch { return false; }
      });
      if (command && !command.completedAt) listed.removal = { state: "pending" };
      else if (command && Number(command.success) === 1 && String(command.completedAt) >= (lastSeen.get(kioskId) ?? "")) listed.removal = { state: "pending" };
      else if (command && Number(command.success) === 0) listed.removal = { state: "failed", message: command.message ?? null };
      return listed;
    }));
  }
  return result;
}
