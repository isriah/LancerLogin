import { heldForReassignedId } from "./mapping-store.mjs";

// Fingerprint links held for review (ledger N30). A slot mapping whose member no longer fits the active roster signs
// nobody in: a held mapping (mapping-store.mjs rekeyByRoster: the member left and their ID is now someone else's) is
// refused here, and a member who left the roster is refused by the Worker. The kiosk lists those links in its heartbeat
// so an Admin sees them on the Kiosks page and can remove them (the remove_fingerprint_link command, reader-cleanup.mjs).
export const maximumReportedLinks = 50;
export const fingerprintLinkReviewFeature = "fingerprintLinkReview";

const rosterIdentity = value => typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
const memberIdentity = value => typeof value === "string" && value.length > 0 && value.length <= 100 && value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value);

/**
 * The active roster a poll delivered ([{ rosterId, memberId }]), as the link review reads it. Anything malformed gives
 * undefined: the kiosk then reports nothing rather than call every link held.
 */
export function linkReviewRoster(members) {
  if (!Array.isArray(members) || members.length > 10_000) return undefined;
  const rosterIds = new Set(), memberIds = new Set();
  for (const member of members) {
    if (!rosterIdentity(member?.rosterId) || !memberIdentity(member?.memberId)) return undefined;
    rosterIds.add(member.rosterId); memberIds.add(member.memberId);
  }
  return { rosterIds, memberIds };
}

/**
 * Why this mapping is held for review, or undefined when it is not. Only a mapping with a roster identity can be judged:
 * one without (a legacy or imported mapping) is matched by the Worker as a scan is, case-insensitively and through former
 * IDs, which the kiosk cannot repeat, so it is never listed and never removed from the dashboard.
 */
export function linkReviewReason(mapping, roster) {
  if (!mapping || !roster || mapping.rosterId === undefined) return undefined;
  // A member on the active roster is never held, whatever the stored hold says: it is refreshed only by the next poll's
  // rekey, so a member reactivated or given a new ID since keeps their fingerprint.
  if (roster.rosterIds.has(mapping.rosterId)) return undefined;
  return mapping.held === heldForReassignedId ? "id_reassigned" : "not_on_roster";
}

/**
 * The held links, lowest slot first and at most 50: [{ slot, memberId, rosterId, reason }]. Only entries the Worker
 * accepts are listed (a clean member ID, a slot below 1024, each slot once), so one odd mapping never refuses a heartbeat.
 */
export function heldLinks(mappings, roster) {
  if (!roster || !mappings || typeof mappings !== "object") return undefined;
  const seen = new Set();
  return Object.entries(mappings)
    .map(([slot, mapping]) => ({ slot: Number(slot), mapping, reason: linkReviewReason(mapping, roster) }))
    .filter(item => item.reason && Number.isInteger(item.slot) && item.slot >= 0 && item.slot < 1024 && memberIdentity(item.mapping.memberId) && rosterIdentity(item.mapping.rosterId))
    .sort((a, b) => a.slot - b.slot)
    .filter(item => !seen.has(item.slot) && seen.add(item.slot))
    .slice(0, maximumReportedLinks)
    .map(({ slot, mapping, reason }) => ({ slot, memberId: mapping.memberId, rosterId: mapping.rosterId, reason }));
}

/**
 * The link a remove_fingerprint_link command names: { slot, memberId, rosterId }, rosterId null for a mapping without
 * one. Undefined when the arguments are missing or malformed, which a Worker before this release would send.
 */
export function removalTarget(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !["slot", "memberId", "rosterId"].includes(key))) return undefined;
  const rosterId = value.rosterId ?? null;
  if (!Number.isInteger(value.slot) || value.slot < 0 || value.slot >= 1024 || !memberIdentity(value.memberId) || rosterId !== null && !rosterIdentity(rosterId)) return undefined;
  return { slot: value.slot, memberId: value.memberId, rosterId };
}
