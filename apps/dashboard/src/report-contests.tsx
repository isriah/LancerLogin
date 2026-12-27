import { useEffect, useState } from "react";
import { contestsChangedEvent } from "./contest-review-list";
import { api } from "./dashboard-api";
import { countText } from "./report-view";

type Contest = { meetingId: string; memberId: string; firstName: string; lastName: string; meetingTitle: string; status: "open" | "approved" | "rejected" | "reviewed"; createdAt: string };

/** Open attendance contests, above the dashboard while any wait for review. */
export function ReportContests() {
  const [contests, setContests] = useState<Contest[]>([]); const [error, setError] = useState(""); const [notice, setNotice] = useState("");
  const [attempt, setAttempt] = useState(0); const [open, setOpen] = useState(false); const [reviewing, setReviewing] = useState<Contest>(); const [note, setNote] = useState(""); const [reviewError, setReviewError] = useState(""); const [busy, setBusy] = useState(false);
  // A contest reviewed from the header's indicator leaves this list too, and the other way around.
  useEffect(() => {
    let active = true;
    const load = () => { void api<{ contests: Contest[] }>("/discord/contests").then((review) => { if (active) { setContests(review.contests.filter((item) => item.status === "open")); setError(""); } }).catch((failure: Error) => { if (active) setError(failure.message); }); };
    load(); window.addEventListener(contestsChangedEvent, load); return () => { active = false; window.removeEventListener(contestsChangedEvent, load); };
  }, [attempt]);
  async function resolve(resolution: "approved" | "rejected" | "reviewed") {
    if (!reviewing || busy) return; setBusy(true);
    try { await api("/discord/contests/resolve", { method: "POST", body: JSON.stringify({ meetingId: reviewing.meetingId, memberId: reviewing.memberId, createdAt: reviewing.createdAt, resolution, reviewNote: note.trim() }) }); setReviewing(undefined); setNote(""); setContests((current) => current.filter((item) => item !== reviewing)); setNotice(`Contest ${resolution}.`); window.dispatchEvent(new Event(contestsChangedEvent)); }
    catch (failure) { setReviewError((failure as Error).message); } finally { setBusy(false); }
  }
  return <>
    {error && <p className="setup-status" role="status">Contest review unavailable: {error} <button className="ui-button" type="button" onClick={() => setAttempt(attempt + 1)}>Try again</button></p>}
    {notice && <p className="setup-status" role="status">{notice}</p>}
    {contests.length > 0 && <section className="task-card ui-card contest-report" aria-labelledby="report-contests-title"><div className="dashboard-notice"><h2 id="report-contests-title">Contests awaiting review</h2><span className="ui-status" data-tone="warning">{countText(contests.length, "open contest")}</span><button className="ui-button" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Hide contests" : "Review contests"}</button></div>
      {open && <div className="contest-list">{contests.map((contest) => <article key={`${contest.meetingId}:${contest.memberId}`}><strong>{contest.firstName} {contest.lastName}</strong><span>{contest.meetingTitle}</span><small>Submitted {new Date(contest.createdAt).toLocaleString()}</small><button className="ui-button" type="button" onClick={() => { setReviewing(contest); setNote(""); setReviewError(""); }}>Review contest</button></article>)}</div>}</section>}
    {reviewing && <section className="task-card ui-card contest-review" aria-labelledby="contest-review-title"><div className="panel-heading"><div><h2 id="contest-review-title">Review contest</h2><p>{reviewing.firstName} {reviewing.lastName} · {reviewing.meetingTitle}</p></div><button className="ui-button" type="button" onClick={() => setReviewing(undefined)} disabled={busy}>Close</button></div><label>Review note (optional)<textarea value={note} maxLength={500} aria-invalid={Boolean(reviewError)} aria-describedby={reviewError ? "contest-review-error" : undefined} onChange={(event) => { setNote(event.target.value); setReviewError(""); }} /></label>{reviewError && <p id="contest-review-error" className="inline-messages error" role="alert">{reviewError}</p>}<div className="report-actions"><button className="ui-button" type="button" disabled={busy} onClick={() => void resolve("reviewed")}>Keep attendance</button><button className="ui-button" type="button" disabled={busy} onClick={() => void resolve("rejected")}>Reject contest</button><button className="primary-button" type="button" disabled={busy} onClick={() => void resolve("approved")}>Approve and mark present</button></div></section>}
  </>;
}
