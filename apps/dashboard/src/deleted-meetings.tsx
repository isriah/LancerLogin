import { useEffect, useRef, useState } from "react";
import { api } from "./dashboard-api";
import { contestsChangedEvent } from "./contest-review-list";
import { ManagementDialog, MeetingDataCountList, meetingDataWarning, type MeetingDataCounts } from "./meeting-management";

/**
 * Who sees the Deleted meetings card. Admins only for now: the server's routes behind it are Admin-only too. The
 * maintainer reviews role access separately (ledger N27), so this is the one place to change.
 */
export const canSeeDeletedMeetings = (role: "admin" | "operator" | undefined): boolean => role === "admin";

export type DeletedMeeting = { id: string; title: string; startsAt: string; deletedAt: string; seriesId: string | null; counts: MeetingDataCounts; otherRecords?: number };
type SeriesCounts = MeetingDataCounts & { meetings: number };

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const day = (value: string) => new Date(value).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
// Each request deletes at most 25 meetings' data (seriesDataDeletionCap on the server); a series has at most 500.
const seriesRounds = 25;

/**
 * Meetings that were deleted with their attendance data kept, and still have some. An Admin deletes that data here.
 * `undoable` is the deletion time of the deletion the Dashboard still offers Undo for: its meetings stay off this list,
 * and out of a series deletion, until that Undo is gone.
 */
export function DeletedMeetings({ undoable }: { undoable?: string }) {
  const [meetings, setMeetings] = useState<DeletedMeeting[]>([]); const [more, setMore] = useState(false);
  const [error, setError] = useState(""); const [notice, setNotice] = useState(""); const [open, setOpen] = useState<DeletedMeeting>();
  const [revision, setRevision] = useState(0); const reading = useRef(0);
  useEffect(() => {
    const read = ++reading.current;
    api<{ meetings: DeletedMeeting[]; more: boolean }>(`/meetings/deleted-with-data${undoable ? `?undoable=${encodeURIComponent(undoable)}` : ""}`)
      .then((result) => { if (read === reading.current) { setMeetings(result.meetings); setMore(result.more); setError(""); } })
      .catch((caught: Error) => { if (read === reading.current) setError(`Deleted meetings could not be loaded: ${caught.message}`); });
  }, [undoable, revision]);
  if (!meetings.length && !error && !notice) return null;
  return <section className="task-card deleted-meetings ui-card" aria-labelledby="deleted-meetings-title">
    <div className="card-intro"><h2 id="deleted-meetings-title">Deleted meetings</h2><p>Deleting a meeting keeps its attendance data. These deleted meetings still have some. Delete a meeting's data to remove it for good.</p></div>
    {notice && <p className="ui-status" data-tone="success" role="status">{notice}</p>}
    {error && <p className="ui-status" data-tone="error" role="alert">{error}</p>}
    {meetings.length > 0 && <details open>
      <summary>Deleted meetings ({meetings.length}{more ? "+" : ""})</summary>
      <ul className="deleted-meeting-list">{meetings.map((meeting) => <li key={meeting.id} className="deleted-meeting">
        <div>
          <div className="deleted-meeting-title"><strong>{meeting.title}</strong><span className="status-pill ui-status">Meeting deleted</span>{meeting.counts.openContests > 0 && <span className="status-pill ui-status" data-tone="warning">{plural(meeting.counts.openContests, "open contest")}</span>}</div>
          <p className="deleted-meeting-meta"><span>{day(meeting.startsAt)}</span><span>Deleted {day(meeting.deletedAt)}</span><span><b>{plural(meeting.counts.scans, "scan")}</b>, {plural(meeting.counts.corrections, "correction")}{meeting.counts.contests ? `, ${plural(meeting.counts.contests, "contest")}` : ""}{meeting.counts.notices ? `, ${plural(meeting.counts.notices, "absence notice")}` : ""}{meeting.otherRecords ? `, ${plural(meeting.otherRecords, "other record")}` : ""}</span></p>
        </div>
        <button className="ui-button ui-button--danger" type="button" aria-label={`Delete data of ${meeting.title}, ${day(meeting.startsAt)}`} onClick={() => { setNotice(""); setOpen(meeting); }}>Delete data</button>
      </li>)}</ul>
      {more && <p className="field-help">Showing the {meetings.length} most recently deleted. Delete some of their data to see the rest.</p>}
    </details>}
    {open && <DeletedMeetingDataDialog meeting={open} undoable={undoable} onClose={() => setOpen(undefined)} onChanged={() => setRevision((value) => value + 1)} onDeleted={(message) => { setOpen(undefined); setNotice(message); setRevision((value) => value + 1); }} />}
  </section>;
}

function DeletedMeetingDataDialog({ meeting, undoable, onClose, onChanged, onDeleted }: { meeting: DeletedMeeting; undoable?: string; onClose: () => void; onChanged: () => void; onDeleted: (message: string) => void }) {
  const [scope, setScope] = useState<"occurrence" | "series">("occurrence");
  const [counts, setCounts] = useState<{ occurrence?: MeetingDataCounts; series?: SeriesCounts }>({}); const [countsError, setCountsError] = useState("");
  const [typed, setTyped] = useState(""); const [busy, setBusy] = useState(false); const [done, setDone] = useState(0); const [error, setError] = useState("");
  const deleting = useRef(false); const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    let current = true; const path = `/meetings/${encodeURIComponent(meeting.id)}/data`;
    Promise.all([api<MeetingDataCounts>(path), meeting.seriesId ? api<SeriesCounts>(`${path}?scope=series${undoable ? `&undoable=${encodeURIComponent(undoable)}` : ""}`) : Promise.resolve(undefined)])
      .then(([occurrence, series]) => { if (current) setCounts({ occurrence, series }); }, (caught: Error) => { if (current) setCountsError(`What would be deleted could not be counted: ${caught.message}`); });
    return () => { current = false; };
  }, [meeting.id, meeting.seriesId, undoable]);
  const shown = scope === "series" ? counts.series : counts.occurrence;
  async function remove() {
    if (deleting.current || typed !== "DELETE") return; deleting.current = true; setBusy(true); setError(""); setDone(0);
    const path = `/meetings/${encodeURIComponent(meeting.id)}/delete-data`;
    let total = 0;
    try {
      if (scope === "occurrence") {
        await api(path, { method: "POST", body: JSON.stringify({ confirmation: typed }) });
        window.dispatchEvent(new Event(contestsChangedEvent));
        if (mounted.current) onDeleted(`The attendance data of ${meeting.title} was deleted.`);
        return;
      }
      // Each request deletes the next meetings' data in one atomic batch and says how many still have some.
      let remaining = 0;
      for (let round = 0; round < seriesRounds; round += 1) {
        const result = await api<{ meetings: number; remaining: number }>(path, { method: "POST", body: JSON.stringify({ confirmation: typed, scope: "series", ...(undoable ? { undoable } : {}) }) });
        total += result.meetings; remaining = result.remaining; if (mounted.current) setDone(total);
        if (!remaining || !result.meetings) break;
      }
      window.dispatchEvent(new Event(contestsChangedEvent));
      if (mounted.current) onDeleted(`The attendance data of ${plural(total, "deleted meeting")} in this series was deleted.${remaining ? ` ${plural(remaining, "meeting")} still ${remaining === 1 ? "has" : "have"} data; choose Delete data again.` : ""}`);
    } catch (caught) {
      if (!mounted.current) return;
      setError(total ? `The data of ${plural(total, "meeting")} was deleted, then this failed: ${(caught as Error).message}` : (caught as Error).message);
      if (total) { window.dispatchEvent(new Event(contestsChangedEvent)); onChanged(); }
    } finally { deleting.current = false; if (mounted.current) setBusy(false); }
  }
  const action = scope === "series" ? "Delete the series' data" : "Delete this meeting's data";
  return <ManagementDialog titleId="deleted-meeting-data-title" title="Delete meeting data" description={`${meeting.title} · ${day(meeting.startsAt)}. The meeting is already deleted; this removes the attendance data it kept.`} busy={busy} onClose={onClose}>
    <div className="meeting-data-delete">
      {meeting.seriesId && <fieldset disabled={busy}><legend>Delete the data of</legend>
        <label><input type="radio" name="deleted-meeting-data-scope" checked={scope === "occurrence"} onChange={() => setScope("occurrence")} />This meeting only</label>
        <label><input type="radio" name="deleted-meeting-data-scope" checked={scope === "series"} onChange={() => setScope("series")} />Every deleted meeting in this series{counts.series ? ` (${counts.series.meetings})` : ""}</label>
      </fieldset>}
      {countsError && <p className="inline-messages error" role="alert">{countsError}</p>}
      {shown && <><p className="field-help">{scope === "series" && counts.series ? `This removes, from ${plural(counts.series.meetings, "deleted meeting")}:` : "This removes:"}</p><MeetingDataCountList counts={shown} /></>}
      {scope === "occurrence" && meeting.otherRecords ? <p className="field-help">Also {plural(meeting.otherRecords, "other record")}: the anomaly report and the records of missed-meeting emails.</p> : null}
      <p className="ui-status" data-tone="warning" role="status">{meetingDataWarning}</p>
      <label htmlFor="deleted-meeting-data-confirmation">Type DELETE to confirm<input id="deleted-meeting-data-confirmation" className="ui-control" type="text" autoComplete="off" autoCapitalize="characters" spellCheck={false} value={typed} disabled={busy} onChange={(event) => setTyped(event.target.value)} /></label>
    </div>
    {error && <p className="inline-messages error" role="alert">{error}</p>}
    <div className="dialog-actions"><button className="ui-button" type="button" disabled={busy} onClick={onClose}>Cancel</button><button className="ui-button ui-button--danger" type="button" disabled={busy || typed !== "DELETE" || (scope === "series" && !counts.series?.meetings)} onClick={() => void remove()}>{busy ? scope === "series" && done ? `Deleting… (${done} done)` : "Deleting…" : action}</button></div>
  </ManagementDialog>;
}
