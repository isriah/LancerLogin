// Kiosk scan reviews (ledger N34 a): a refused fingerprint, badge or code scan names the roster member it was for. The
// Worker adds who that member is now (rosterMember), since the typed member ID may name someone else by the time an Admin
// reviews the scan.
export type ScanReviewMember = { memberId: string; name: string; active: boolean };
/** Who a reviewed scan was for: the linked roster member when the kiosk named one, otherwise the typed member ID. */
export function scanReviewMember(record: { memberId: string; rosterId?: string; rosterMember?: ScanReviewMember }) {
  const member = record.rosterMember;
  if (!record.rosterId) return { summary: `Member ${record.memberId}`, linked: undefined };
  if (!member) return { summary: `Member ${record.memberId}`, linked: "No longer in the roster" };
  const who = `${member.name || "Unnamed member"} (ID ${member.memberId})`;
  return { summary: `Member ${who}`, linked: `${who}${member.active ? "" : ", not active"}${member.memberId === record.memberId ? "" : `. Scanned as ID ${record.memberId}`}` };
}
