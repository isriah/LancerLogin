import { PencilIcon } from "./mobile-calendar";
import { visiblePoll } from "./visible-poll";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "./dashboard-api";
import { ContestReviewList, type Contest } from "./contest-review-list";
import { useDashboardLoadingOverlay } from "./loading-overlay";
import { MeetingDeleteDialog, MeetingDuplicateDialog, MeetingEditDialog, type Meeting, type PendingMeetingDeletion } from "./meeting-management";
import { handoffMeetingDeletion } from "./meeting-deletion-undo";
import { RouteLink, usePath } from "./router";
import { InfoHeading } from "./info-tip";
import { AttendanceSourceTag, DiscordCheckInCode, DiscordCheckInMessageProblem } from "./discord-check-in-code";
import { ModuleSlot, ModuleSlotData } from "./module-slots";
import { AttendanceMarkStatus, AttendanceNoteForm, useAttendanceMarks, type MarkDisposition } from "./attendance-mark-note";

type Frequency = NonNullable<Meeting["recurrenceFrequency"]>;
type AttendanceRow = {
  memberId: string;
  externalId: string;
  firstName: string;
  lastName: string;
  discordUserId?: string;
  checkedInVia?: string | null;
  checkedOutVia?: string | null;
  disposition: "present" | "active" | "absent" | "excused" | "not_required" | "upcoming";
  checkedInAt?: string;
  checkedOutAt?: string;
  reason?: string;
  eligibility?: string;
  policy?: string;
  rateEligible?: boolean;
};
type Lifecycle = "upcoming" | "in_progress" | "late_scan_window" | "past";
type CalendarProviderResult = { provider: "google_calendar" | "discord"; synced: number; queued: number; skipped?: number; failed: number };

const frequencyLabel = (value?: Frequency | null) => value === "biweekly" ? "Every two weeks" : value ? `${value[0].toUpperCase()}${value.slice(1)}` : "One time";
const lifecycleFor = (meeting: Meeting, now = Date.now()): Lifecycle => now < Date.parse(meeting.startsAt) ? "upcoming" : now <= Date.parse(meeting.endsAt) ? "in_progress" : now <= Date.parse(meeting.attendanceClosesAt) ? "late_scan_window" : "past";
const lifecycleLabel = (lifecycle: Lifecycle) => lifecycle === "in_progress" ? "In progress" : lifecycle === "late_scan_window" ? "Late scan window" : lifecycle[0].toUpperCase() + lifecycle.slice(1);
const formatScanTime = (value?: string) => value ? new Date(value).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "Not recorded";

type Capabilities = { discord: { configured: boolean }; google_calendar?: { configured: boolean } };

// What is still waiting, said only where it helps: always where the five-minute cron delivers the queue (a few events a pass), and for a long queue elsewhere.
const calendarBacklogNote = (scheduler: string | undefined, queues: { label: string; waiting?: number; perPass?: number }[]) => queues.filter((queue) => queue.waiting && (scheduler === "cron" || queue.waiting > (queue.perPass ?? 5) * 4)).map((queue) => scheduler === "cron" ? ` ${queue.label} has ${queue.waiting} waiting, and this installation sends ${queue.perPass ?? "a few"} every five minutes.` : ` ${queue.label} has ${queue.waiting} waiting.`).join("");
/** `readIntegrations` returns the app shell's shared capabilities read, which never rejects (a failed read gives the last known capabilities, or every integration off before any are known), so this page does not request its own copy. */
export function AttendanceWorkspace({ meetingId, role, readIntegrations }: { meetingId: string; role: "admin" | "operator"; readIntegrations: () => Promise<Capabilities> }) {
  const { path, navigate } = usePath();
  const [meetings, setMeetings] = useState<Meeting[]>([]);
  const [loadedMeeting, setMeeting] = useState<Meeting>();
  const meeting = loadedMeeting?.id === meetingId ? loadedMeeting : undefined;
  const [loadState, setLoadState] = useState({ meetingId, loading: true });
  const loading = loadState.meetingId !== meetingId || loadState.loading;
  const [expandedAttendance, setExpandedAttendance] = useState<string[]>([]);
  const [rows, setRows] = useState<AttendanceRow[]>([]);
  const [audience, setAudience] = useState("All");
  const [contests, setContests] = useState<Contest[]>([]);
  const [discordConfigured, setDiscordConfigured] = useState(false);
  const [calendarProviders, setCalendarProviders] = useState<Array<"google_calendar" | "discord">>([]);
  const [calendarNotice, setCalendarNotice] = useState("");
  const [calendarNoticeTone, setCalendarNoticeTone] = useState<"neutral" | "success" | "error">("neutral");
  const [calendarBusy, setCalendarBusy] = useState(false);
  const [discordNotice, setDiscordNotice] = useState("");
  const [discordNoticeTone, setDiscordNoticeTone] = useState<"neutral" | "success" | "error">("neutral");
  const [discordBusy, setDiscordBusy] = useState<"calendar" | "absence">();
  const [notice, setNotice] = useState("Loading meeting…");
  const [memberNotices, setMemberNotices] = useState<Record<string, string>>({});
  const attendanceMarks = useAttendanceMarks();
  const [managementAction, setManagementAction] = useState<"edit" | "duplicate" | "delete">();
  const [clock, setClock] = useState(() => Date.now());
  const loadSequence = useRef(0);
  useEffect(() => { setExpandedAttendance([]); attendanceMarks.reset(); }, [meetingId]);
  useDashboardLoadingOverlay(loading, "Loading meeting…");

  async function attendanceFor(id = meetingId) { return api<{ attendance: AttendanceRow[]; audience: string }>(`/attendance?meetingId=${encodeURIComponent(id)}`); }
  async function refreshAttendance(id = meetingId) { const result = await attendanceFor(id); setRows(result.attendance); setAudience(result.audience ?? "All"); }

  async function load(): Promise<boolean> {
    const sequence = ++loadSequence.current;
    // A load superseded in the same task (a route change, or Strict Mode's remount in development) sends nothing.
    await Promise.resolve(); if (sequence !== loadSequence.current) return false;
    // Every request starts at once from the route's meeting id. The meeting's own answer decides which error the page shows, so the others wait as handled promises until then.
    const meetingRequest = api<{ meeting: Meeting }>(`/meetings/${encodeURIComponent(meetingId)}`);
    const attendanceRequest = attendanceFor(meetingId);
    const capabilitiesRequest = readIntegrations();
    const contestRequest = capabilitiesRequest.then((capabilities) => capabilities.discord.configured ? api<{ contests: Contest[] }>(`/discord/contests?meetingId=${encodeURIComponent(meetingId)}`) : { contests: [] });
    attendanceRequest.catch(() => undefined); contestRequest.catch(() => undefined);
    const requested = (await meetingRequest).meeting;
    const [attendance, contestResult, capabilities] = await Promise.all([attendanceRequest, contestRequest, capabilitiesRequest]);
    if (sequence !== loadSequence.current) return false;
    const discordAvailable = capabilities.discord.configured;
    setMemberNotices({});
    setMeeting(requested);
    setRows(attendance.attendance);
    setAudience(attendance.audience ?? "All");
    setContests(contestResult.contests.filter((contest) => contest.status === "open"));
    setDiscordConfigured(discordAvailable);
    setCalendarProviders([...(capabilities.google_calendar?.configured ? ["google_calendar" as const] : []), ...(discordAvailable ? ["discord" as const] : [])]);
    setCalendarNotice("");
    setDiscordNotice("");
    setClock(Date.now());
    setNotice("");
    return true;
  }

  useEffect(() => {
    let current = true;
    setLoadState({ meetingId, loading: true });
    setNotice("Loading meeting…");
    setMeeting(undefined);
    setRows([]);
    setContests([]);
    setDiscordNotice("");
    void load().then(loaded => { if (current && loaded) setLoadState({ meetingId, loading: false }); }).catch((error: Error) => { if (current) { setNotice(error.message); setLoadState({ meetingId, loading: false }); } });
    return () => { current = false; loadSequence.current += 1; };
  }, [meetingId]);

  const lifecycle = useMemo(() => meeting ? lifecycleFor(meeting, clock) : undefined, [meeting, clock]);
  useEffect(() => {
    if (!meeting || !lifecycle) return;
    if (lifecycle === "in_progress" || lifecycle === "late_scan_window") {
      const stop = visiblePoll(async () => {
        await refreshAttendance(meeting.id);
        setClock(Date.now());
      }, 30_000, (error) => setNotice(error.message));
      const endsTimer = window.setTimeout(() => setClock(Date.now()), Math.max(0, Date.parse(meeting.endsAt) - Date.now() + 1));
      const closesTimer = window.setTimeout(() => setClock(Date.now()), Math.max(0, Date.parse(meeting.attendanceClosesAt) - Date.now() + 1));
      return () => { stop(); window.clearTimeout(endsTimer); window.clearTimeout(closesTimer); };
    }
    if (lifecycle === "upcoming") {
      const opensTimer = window.setTimeout(() => setClock(Date.now()), Math.min(2_147_000_000, Math.max(0, Date.parse(meeting.startsAt) - Date.now() + 1)));
      return () => window.clearTimeout(opensTimer);
    }
  }, [meeting?.id, meeting?.startsAt, meeting?.attendanceClosesAt, lifecycle, clock]);
  // Only the delete dialog's series preview uses the full meeting list, so it loads when that dialog opens instead of before the page renders.
  const deletingSeries = managementAction === "delete" && Boolean(meeting?.seriesId);
  useEffect(() => {
    if (!deletingSeries) return;
    let active = true;
    void api<{ meetings: Meeting[] }>("/meetings").then((result) => { if (active) setMeetings([...result.meetings].sort((left, right) => Date.parse(left.startsAt) - Date.parse(right.startsAt))); }).catch(() => undefined);
    return () => { active = false; };
  }, [deletingSeries]);

  function memberNotice(memberId: string, message: string) {
    setMemberNotices((current) => ({ ...current, [memberId]: message }));
    window.setTimeout(() => setMemberNotices((current) => { const next = { ...current }; delete next[memberId]; return next; }), 5000);
  }
  // One click saves the mark with no note; the row then offers "Add a note" (attendance-mark-note.tsx).
  async function correct(row: AttendanceRow, disposition: MarkDisposition) {
    try {
      await api("/attendance/corrections", { method: "POST", body: JSON.stringify({ memberId: row.memberId, meetingId, disposition, reason: "" }) });
      attendanceMarks.marked(row.memberId, disposition);
      await refreshAttendance();
    } catch (error) { memberNotice(row.memberId, (error as Error).message); }
  }
  /** Saves the note as a correction with the same outcome, which is how a reason is recorded. */
  async function saveNote(row: AttendanceRow, note: string) {
    const mark = attendanceMarks.marks[row.memberId];
    if (!mark) return;
    if (note !== mark.note) {
      await api("/attendance/corrections", { method: "POST", body: JSON.stringify({ memberId: row.memberId, meetingId, disposition: mark.disposition, reason: note }) });
      await refreshAttendance().catch(() => undefined);
    }
    attendanceMarks.close(row.memberId, note);
  }
  async function clear(row: AttendanceRow) {
    if (!window.confirm(`Clear all recorded attendance for ${row.firstName} ${row.lastName} in this meeting?`)) return;
    try {
      const result = await api<{ cleared: number }>("/attendance/cleanup", { method: "POST", body: JSON.stringify({ memberId: row.memberId, meetingId, confirmation: "CLEAR ATTENDANCE" }) });
      attendanceMarks.forget(row.memberId);
      await refreshAttendance();
      memberNotice(row.memberId, result.cleared ? "Attendance records cleared." : "No attendance records needed clearing.");
    } catch (error) { memberNotice(row.memberId, (error as Error).message); }
  }
  async function syncCalendars() {
    if (!meeting) return;
    setCalendarBusy(true); setCalendarNotice("Queuing this meeting for the configured calendars…"); setCalendarNoticeTone("neutral");
    try {
      const result = await api<{ scheduler?: string; providers: (CalendarProviderResult & { waiting?: number; perPass?: number })[] }>("/calendars/sync", { method: "POST", body: JSON.stringify({ meetingId: meeting.id }) });
      // The server queues the change and the background scheduler sends it, so a result is normally "queued", not "updated".
      const labels = result.providers.map((provider) => `${provider.provider === "google_calendar" ? "Google Calendar" : "Discord"}: ${[provider.synced ? `${provider.synced} updated` : "", provider.queued ? `${provider.queued} queued` : "", provider.skipped ? `${provider.skipped} skipped` : "", provider.failed ? `${provider.failed} need attention` : ""].filter(Boolean).join(", ") || "nothing to send"}`);
      setCalendarNotice(`${labels.join(" · ")}${result.providers.some((provider) => provider.queued) ? `. Queued changes are sent in the background, soonest meetings first.${calendarBacklogNote(result.scheduler, result.providers.map((provider) => ({ label: provider.provider === "google_calendar" ? "Google Calendar" : "Discord", waiting: provider.waiting, perPass: provider.perPass })))}` : ""}`); setCalendarNoticeTone(result.providers.some((provider) => provider.failed) ? "error" : "success");
    } catch (error) { setCalendarNotice((error as Error).message); setCalendarNoticeTone("error"); }
    finally { setCalendarBusy(false); }
  }
  async function notifyDiscordAbsences() {
    if (!meeting) return;
    setDiscordBusy("absence"); setDiscordNotice(attendanceOpen ? "Sending the Discord check-in reminder…" : "Sending the Discord absence notice…"); setDiscordNoticeTone("neutral");
    try {
      // The server decides which one it sends: a reminder while attendance is open, the absence notice once it has closed.
      const result = await api<{ posted: boolean; linkedMissingCount: number; reminder?: boolean }>("/discord/missing", { method: "POST", body: JSON.stringify({ meetingId: meeting.id }) });
      const members = `${result.linkedMissingCount} linked member${result.linkedMissingCount === 1 ? "" : "s"}`;
      setDiscordNotice(result.reminder
        ? result.posted ? `Reminder sent to ${members} who ${result.linkedMissingCount === 1 ? "hasn't" : "haven't"} checked in. The absence notice still posts when attendance closes.` : "Every linked member this meeting is required for has checked in."
        : result.posted ? `Discord absence notice sent to ${members}.` : "No linked absent members need a Discord notice."); setDiscordNoticeTone("success");
    } catch (error) { setDiscordNotice((error as Error).message); setDiscordNoticeTone("error"); }
    finally { setDiscordBusy(undefined); }
  }
  async function managementComplete(message: string) { await load(); setNotice(message); }
  function deleted(deletion: PendingMeetingDeletion) { handoffMeetingDeletion(deletion); navigate("/dashboard"); }

  const recurrence = meeting?.recurrenceFrequency
    ? `${frequencyLabel(meeting.recurrenceFrequency)}${meeting.recurrenceSequence ? ` · Occurrence ${meeting.recurrenceSequence}` : ""}${meeting.recurrenceUntil ? ` · Through ${new Date(meeting.recurrenceUntil).toLocaleDateString()}` : ""}`
    : "One time";
  const absenceEligible = Boolean(meeting?.required && clock >= Date.parse(meeting.startsAt));
  // Until attendance closes the Discord button sends a check-in reminder instead of the absence notice (N35).
  const attendanceOpen = Boolean(meeting && clock < Date.parse(meeting.attendanceClosesAt));
  const integrationActions = (calendarProviders.length > 0 || discordConfigured) && <span className="meeting-actions-buttons" role="group" aria-label="Meeting actions" data-walkthrough="meeting-integrations">{calendarProviders.length > 0 && <button className="primary-button" type="button" disabled={calendarBusy} onClick={() => void syncCalendars()}>{calendarBusy ? "Syncing calendars…" : "Sync configured calendars"}</button>}{discordConfigured && <button className="ui-button" type="button" disabled={!absenceEligible || Boolean(discordBusy)} onClick={() => void notifyDiscordAbsences()}>{discordBusy === "absence" ? "Sending…" : attendanceOpen ? "Send Discord check-in reminder" : "Send Discord absence notice"}</button>}</span>;

  return <ModuleSlotData id="attendance.meeting-workspace" props={{ meeting }}><section className="attendance-workspace meeting-detail-workspace" aria-labelledby="meeting-detail-title" data-walkthrough-page="meeting" data-walkthrough-ready={meeting ? "true" : undefined} tabIndex={-1}>
    <nav className="meeting-detail-navigation" aria-label="Meeting detail navigation" data-walkthrough="meeting-navigation">
      <button type="button" onClick={() => navigate("/dashboard")}>Back to Dashboard</button>

    </nav>
    {loading ? <section className="empty-page ui-card" aria-busy="true"><h1 id="meeting-detail-title">Loading meeting</h1><p className="ui-status" role="status">Loading meeting…</p></section> : meeting ? <>
      <header className="meeting-detail-heading" data-walkthrough="meeting-management"><div><span className={`meeting-lifecycle ${lifecycle}`}>{lifecycleLabel(lifecycle!)}</span><h1 id="meeting-detail-title">{meeting.title}</h1></div><div className="meeting-detail-actions"><button type="button" onClick={() => setManagementAction("edit")}>Edit</button><button type="button" onClick={() => setManagementAction("duplicate")}>Duplicate</button><details className="meeting-more-actions"><summary>More</summary><div className="meeting-more-panel"><button className="danger-button" type="button" onClick={() => setManagementAction("delete")}>Delete meeting</button>{integrationActions}</div></details></div></header>
      <ModuleSlot id="attendance.meeting-detail-panel" props={{ meetingId: meeting.id, navigate }} />
      <dl className="meeting-summary ui-card" aria-label="Meeting summary" data-walkthrough="meeting-summary">
        <div><dt>Date</dt><dd>{new Date(meeting.startsAt).toLocaleDateString()}</dd></div>
        <div><dt>Time</dt><dd>{new Date(meeting.startsAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}–{new Date(meeting.endsAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</dd></div>
        <div><dt>Attendance</dt><dd>{meeting.required ? "Required" : "Optional"}</dd></div><div><dt>Audience</dt><dd>{audience}</dd></div>
        <div><dt>Weight</dt><dd>{meeting.weightCategoryName ? `${meeting.weightCategoryName} · ` : ""}{meeting.attendanceWeight ?? 1}×</dd></div>
        <div><dt>Recurrence</dt><dd>{recurrence}</dd></div>
        <div className="meeting-summary-notes"><dt>Notes</dt><dd>{meeting.notes || "No notes"}</dd></div>
      </dl>
      {calendarNotice && <p className="meeting-discord-notice ui-status" data-tone={calendarNoticeTone} role="status" aria-live="polite">{calendarNotice}</p>}{discordNotice && <p className="meeting-discord-notice ui-status" data-tone={discordNoticeTone} role="status" aria-live="polite">{discordNotice}</p>}
      {discordConfigured && contests.length > 0 && <section className="task-card meeting-contests ui-card" aria-labelledby="meeting-contests-title" data-walkthrough="meeting-contests"><div className="panel-heading"><InfoHeading id="meeting-contests-title" info="Review requests submitted for this meeting.">Attendance contests</InfoHeading><span className="progress-count">{contests.length} open</span></div><ContestReviewList contests={contests} admin={role === "admin"} onBulkResolved={(accepted, resolution) => { const keys = new Set(accepted.map(contest => JSON.stringify([contest.meetingId, contest.memberId]))); setContests(current => current.filter(contest => !keys.has(JSON.stringify([contest.meetingId, contest.memberId])))); setDiscordNotice(`${accepted.length} contests ${resolution}.`); setDiscordNoticeTone("success"); if (resolution === "approved") void refreshAttendance(meeting.id).catch((error: Error) => setNotice(error.message)); }} onResolved={(resolution, contest) => { setContests((current) => current.filter((item) => item.meetingId !== contest.meetingId || item.memberId !== contest.memberId)); setDiscordNotice(`Contest ${resolution}.`); setDiscordNoticeTone("success"); if (resolution === "approved") void refreshAttendance(meeting.id).catch((error: Error) => setNotice(error.message)); }} /></section>}
      <div className="attendance-utilities"><span role="status" aria-live="polite">{notice}</span></div>
      <DiscordCheckInMessageProblem key={meeting.id} meeting={meeting} clock={clock} onPosted={() => void load()} />
      <DiscordCheckInCode meeting={meeting} clock={clock} />
      <section className="attendance-card ui-card" aria-labelledby="meeting-attendance-title" data-walkthrough="meeting-attendance"><div className="panel-heading"><h2 id="meeting-attendance-title">Attendance</h2><span className="progress-count">{rows.filter((row) => row.disposition === "present").length} present</span></div>{rows.length ? <div className="attendance-table" role="table" aria-label="Meeting attendance"><div className="attendance-row header" role="row"><span role="columnheader">Member</span><span role="columnheader">Scan times</span><span role="columnheader">Status</span><span role="columnheader">Actions</span></div>{rows.map((row) => <div className={`attendance-row${expandedAttendance.includes(row.memberId) ? " corrections-expanded" : ""}`} role="row" key={row.memberId}><span role="cell"><RouteLink className="attendance-member-link" href={`/roster/${encodeURIComponent(row.externalId)}`} currentPath={path} navigate={navigate}><strong>{row.firstName} {row.lastName}</strong></RouteLink><small>{row.externalId} · {row.eligibility?.replace("_"," ")??"required"}{row.rateEligible?" · rate eligible":""}</small>{memberNotices[row.memberId] && <small className="member-action-notice" role="status">{memberNotices[row.memberId]}</small>}{attendanceMarks.marks[row.memberId] && <AttendanceMarkStatus mark={attendanceMarks.marks[row.memberId]!} onEdit={() => attendanceMarks.edit(row.memberId)} />}</span><div role="cell"><dl className="attendance-scan-times"><div><dt>Check-in</dt><dd>{row.checkedInAt ? <><time dateTime={row.checkedInAt}>{formatScanTime(row.checkedInAt)}</time> <AttendanceSourceTag via={row.checkedInVia} /></> : formatScanTime()}</dd></div><div><dt>Check-out</dt><dd>{row.checkedOutAt ? <><time dateTime={row.checkedOutAt}>{formatScanTime(row.checkedOutAt)}</time> <AttendanceSourceTag via={row.checkedOutVia} /></> : formatScanTime()}</dd></div></dl></div><span role="cell" className={`attendance-state ${row.disposition}`}>{row.disposition === "active" ? "Active · not checked out" : row.disposition === "not_required" ? "Not required" : row.disposition}</span><span role="cell" className="attendance-correction-cell"><button className="ui-button compact-pencil attendance-correction-toggle" type="button" aria-label={`Adjust attendance for ${row.firstName} ${row.lastName}`} aria-expanded={expandedAttendance.includes(row.memberId)} aria-controls={`attendance-corrections-${row.memberId}`} onClick={() => setExpandedAttendance(current => current.includes(row.memberId) ? current.filter(id => id !== row.memberId) : [...current, row.memberId])}><PencilIcon /></button><span id={`attendance-corrections-${row.memberId}`} className="correction-actions" hidden={!expandedAttendance.includes(row.memberId)} data-walkthrough="meeting-corrections"><button type="button" disabled={row.disposition === "present"} onClick={() => void correct(row, "present")}>Present</button><button type="button" disabled={row.disposition === "excused"} onClick={() => void correct(row, "excused")}>Excuse</button><button type="button" disabled={row.disposition === "absent"} onClick={() => void correct(row, "absent")}>Absent</button>{role === "admin" && <button type="button" disabled={row.disposition === "not_required"} onClick={() => void clear(row)}>Clear</button>}</span></span>{attendanceMarks.marks[row.memberId]?.editing && <AttendanceNoteForm label={`Note for marking ${row.firstName} ${row.lastName} ${attendanceMarks.marks[row.memberId]!.disposition}`} mark={attendanceMarks.marks[row.memberId]!} onSave={(note) => saveNote(row, note)} onCancel={() => attendanceMarks.close(row.memberId)} />}</div>)}</div> : <p className="empty-state">No active roster records are available.</p>}</section>
      {managementAction === "edit" && <MeetingEditDialog meeting={meeting} onClose={() => setManagementAction(undefined)} onSaved={managementComplete} />}
      {managementAction === "duplicate" && <MeetingDuplicateDialog meeting={meeting} onClose={() => setManagementAction(undefined)} onCreated={managementComplete} />}
      {managementAction === "delete" && <MeetingDeleteDialog meeting={meeting} meetings={meetings} role={role} onClose={() => setManagementAction(undefined)} onDeleted={deleted} />}
    </> : <section className="empty-page ui-card"><h1 id="meeting-detail-title">Meeting unavailable</h1><p className="ui-status" data-tone="error" role="status">{notice}</p><p>The meeting may have been removed, or the link may be incorrect. Choose another meeting or return to Dashboard.</p></section>}
  </section></ModuleSlotData>;
}
