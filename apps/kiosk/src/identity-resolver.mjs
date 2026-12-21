import { identityHeldState, identityNotOnRosterState, identityUnknownState, normalizeIdentityMethod } from "./identity-methods.mjs";

const mappedCredentialMethods = new Set(["rfid", "nfc", "qr"]);

// A member ID typed by a person is sent as typed, without a roster identity: the Worker resolves it to whoever holds that
// ID now, which is who the person asked for. A badge or code names the member it was linked to, by roster identity when
// the mapping has one, so its scan still counts for them after their ID changed, even if the old ID was given to someone
// else before this kiosk heard of it (ledger N34 a, b).
export async function resolveIdentityObservation({ method: methodValue, input, credentials, rosterCache }) {
  const method = normalizeIdentityMethod(methodValue);
  if (method === "member_id") {
    const memberId = typeof input?.memberId === "string" ? input.memberId.trim() : "";
    if (!memberId || memberId.length > 100 || /[\u0000-\u001f\u007f]/.test(memberId)) throw new Error("Enter a valid member ID");
    return await rosterCache.has(memberId) ? { status: "identified", memberId, identityKey: `member:${memberId}` } : { status: "unknown", ...identityUnknownState(method) };
  }
  if (!mappedCredentialMethods.has(method)) throw new Error("Use the authentication method selected by the Administrator");
  const mapping = await credentials.resolve(method, input?.credential);
  if (!mapping) return { status: "unknown", ...identityUnknownState(method) };
  if (mapping.held !== undefined) return { status: "unknown", ...identityHeldState(method) };
  const identityKey = `${method}:${mapping.id}`;
  if (mapping.rosterId !== undefined) {
    const { member, rosterIds } = await rosterCache.findByRosterId(mapping.rosterId);
    // The cached roster's ID for this member, which may be newer than the mapping's until the next poll re-keys it.
    if (member) return { status: "identified", memberId: member.memberId, rosterId: mapping.rosterId, identityKey };
    if (rosterIds) {
      // Not on the cached roster. Never the member who holds the mapping's typed ID now.
      return { status: "unknown", ...(await rosterCache.has(mapping.memberId) ? identityHeldState(method) : identityNotOnRosterState(method)) };
    }
    // A roster from a Worker that sends no roster identities: the typed ID decides, as before.
  }
  return await rosterCache.has(mapping.memberId)
    ? { status: "identified", memberId: mapping.memberId, ...(mapping.rosterId !== undefined ? { rosterId: mapping.rosterId } : {}), identityKey }
    : { status: "unknown", ...identityNotOnRosterState(method) };
}
