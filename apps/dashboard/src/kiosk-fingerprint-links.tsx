import { useEffect, useRef, useState } from "react";
import { api } from "./dashboard-api";
import { askedAgo } from "./kiosk-pin-requests";
import "./kiosk-pins.css";

/**
 * Fingerprint links a Pi kiosk holds for review (ledger N30), as GET /admin/kiosks lists them. The kiosk sends the slot,
 * member ID, roster identity and reason; the Worker adds the names it can resolve and whether a removal is waiting.
 */
export type FingerprintLinkReview = {
  slot: number; memberId: string; rosterId: string | null; reason: "id_reassigned" | "not_on_roster";
  memberName?: string; ownerName?: string; removal?: { state: "pending" } | { state: "failed"; message: string | null };
};
/** The id of the Manage kiosk card, which the Kiosks list pill links to. */
export const kioskFingerprintLinksCardId = "kiosk-fingerprint-links";

/** "2 fingerprint links to review", "1 fingerprint link to review". */
export const fingerprintLinkCountText = (count: number) => `${count} fingerprint ${count === 1 ? "link" : "links"} to review`;
/** The Kiosks page's Needs attention line. */
export const fingerprintLinkSummary = (count: number) => count === 1
  ? "1 fingerprint link is held for review. That member can't sign in with a fingerprint on this kiosk until the link is removed and they re-enroll."
  : `${count} fingerprint links are held for review. Those members can't sign in with a fingerprint on this kiosk until the links are removed and they re-enroll.`;

/** Who the link names: "Test Student A (former ID 1042)", or the member ID alone when the Worker knows no name. */
export function fingerprintLinkMember(link: FingerprintLinkReview) {
  if (!link.memberName) return `Member ID ${link.memberId}`;
  return `${link.memberName} (${link.reason === "id_reassigned" ? "former ID" : "ID"} ${link.memberId})`;
}
/**
 * Why the kiosk holds it. For id_reassigned the member's ID is on another active record, which may be someone else or the
 * same person deleted and added again (a new record), so the reason says only that; who has the ID now is labelled after.
 */
export function fingerprintLinkReason(link: FingerprintLinkReview) {
  return link.reason === "id_reassigned"
    ? `Held because ${link.memberName ?? `member ID ${link.memberId}`} is no longer on the roster under the same record. Remove the link, then re-enroll.${link.ownerName ? ` ID ${link.memberId} is now ${link.ownerName}'s.` : ""}`
    : `Held because ${link.memberName ?? `member ID ${link.memberId}`} is no longer on the roster.`;
}

/**
 * Manage kiosk > Fingerprint links to review: one row per held link, with Remove link for Admins. Removing queues the
 * kiosk's remove_fingerprint_link command for that exact link; the row then shows the removal as waiting until the
 * kiosk's next heartbeat no longer lists it. Renders nothing while the kiosk holds no link.
 */
export function KioskFingerprintLinks({ kioskId, kioskName, links, reportedAt, canRemove, onNotice, onQueued }: {
  kioskId: string; kioskName: string; links: FingerprintLinkReview[]; reportedAt?: string; canRemove: boolean;
  onNotice: (message: string, tone: "success" | "error") => void; onQueued: () => void;
}) {
  const [busy, setBusy] = useState<number>();
  // Queued here and not yet listed as pending by the next refresh.
  const [queued, setQueued] = useState<Set<string>>(new Set());
  const card = useRef<HTMLElement>(null);
  const key = (link: FingerprintLinkReview) => JSON.stringify([link.slot, link.memberId, link.rosterId]);
  // Every refresh says for itself which removals are waiting.
  useEffect(() => { setQueued(new Set()); }, [links]);
  const shown = links.length > 0;
  // The Kiosks list pill opens this card.
  useEffect(() => { if (shown && window.location.hash === `#${kioskFingerprintLinksCardId}`) card.current?.scrollIntoView({ block: "nearest" }); }, [shown]);
  if (!shown) return null;

  async function remove(link: FingerprintLinkReview) {
    if (busy !== undefined) return;
    if (!window.confirm(`Remove the fingerprint link in slot ${link.slot} (${fingerprintLinkMember(link)}) on ${kioskName}? The kiosk erases that fingerprint from its reader. It cannot be recovered, and the member re-enrolls to use a fingerprint again.`)) return;
    setBusy(link.slot);
    try {
      await api(`/admin/kiosks/${encodeURIComponent(kioskId)}/commands`, { method: "POST", body: JSON.stringify({ command: "remove_fingerprint_link", link: { slot: link.slot, memberId: link.memberId, rosterId: link.rosterId } }) });
      setQueued(current => new Set(current).add(key(link)));
      onNotice(`Removing the link in slot ${link.slot}. ${kioskName} erases it the next time it syncs, normally within five seconds.`, "success");
      onQueued();
    } catch (error) { onNotice((error as Error).message, "error"); }
    finally { setBusy(undefined); }
  }

  return <article id={kioskFingerprintLinksCardId} ref={card} className="task-card ui-card kiosk-pin-requests kiosk-fingerprint-links" aria-labelledby="kiosk-fingerprint-links-title">
    <div className="kiosk-pin-card-heading"><h2 id="kiosk-fingerprint-links-title">Fingerprint links to review</h2><span className="status-pill ui-status" data-tone="warning">{links.length} held</span></div>
    <p className="kiosk-pin-hint">The kiosk stopped using these reader slots because the member they were linked to changed. A held slot never signs anyone in. Remove the link, then the member re-enrolls their fingerprint.</p>
    <ul className="kiosk-pin-request-list">{links.map(link => {
      const pending = link.removal?.state === "pending" || queued.has(key(link)) && link.removal?.state !== "failed";
      const failed = link.removal?.state === "failed" ? link.removal : undefined;
      return <li className="kiosk-pin-request" key={key(link)} data-slot={link.slot}>
        <div className="kiosk-pin-request-member">
          <strong><span className="kiosk-fingerprint-slot">Slot {link.slot}</span>{fingerprintLinkMember(link)}</strong>
          <small>{fingerprintLinkReason(link)}</small>
          {pending && <small className="kiosk-fingerprint-link-pending">Removal waiting for the kiosk.</small>}
          {!pending && failed && <small className="kiosk-fingerprint-link-failed" role="status">The kiosk did not remove it{failed.message ? `: ${failed.message}` : "."}</small>}
        </div>
        {canRemove && <div className="kiosk-pin-request-actions">
          <button className="ui-button" type="button" disabled={pending || busy !== undefined} aria-label={pending ? `Removal of slot ${link.slot} is waiting for the kiosk` : `Remove link in slot ${link.slot}`} onClick={() => void remove(link)}>{pending ? "Removal pending" : busy === link.slot ? "Removing…" : "Remove link"}</button>
        </div>}
      </li>;
    })}</ul>
    <p className="kiosk-pin-hint">{reportedAt ? `Reported by the kiosk ${askedAgo(reportedAt)}. ` : ""}Removing a link erases that slot's fingerprint from the reader the next time the kiosk syncs.{canRemove ? "" : " Only Administrators can remove links."}</p>
  </article>;
}
