import { useEffect, useRef, useState } from "react";
import { api } from "./dashboard-api";
import "./mobile-roster-reports.css";
import { EditMemberDialog, MemberPencil } from "./roster-page";
import { RouteLink, usePath } from "./router";
import { useDashboardLoadingOverlay } from "./loading-overlay";
import type { RosterMember } from "./user-settings";
import type { MemberLabel, LabelHistory, LabelData } from "./member-labels";
import { attendanceRateText, policyHistoryText, policyResultText, type ReportMember } from "./report-attendance";
import { InfoHeading, InfoTip } from "./info-tip";
import { attendanceTerms } from "../../../packages/shared/src/attendance-terms.ts";
import { memberOverallExplanation, memberPolicyExplanation, statusTone, type CalcGroup } from "../../../packages/shared/src/attendance-label-sets.ts";
import { MemberKioskPin } from "./member-kiosk-pin";
import { AttendanceMarkStatus, AttendanceNoteForm, useAttendanceMarks } from "./attendance-mark-note";
import { dismissReenrollSuggestion, loadReenrollSuggestions, reenrollExplanation, type ReenrollSuggestion, type ReenrollSuggestions } from "./kiosk-reenroll-suggestions";

type HistoryRow = { meetingId: string; title: string; startsAt: string; endsAt: string; checkedInAt?: string; checkedOutAt?: string; reason?: string; disposition: "present" | "absent" | "excused" | "not_required"; eligibility?: string; audience?: string; policy?: string };
type Detail = { member: RosterMember; history: HistoryRow[]; meanAnomalyMinutes: number | null; labels: MemberLabel[]; labelHistory: LabelHistory[]; attendancePolicy: ReportMember | null };
const formatTime = (value?: string) => value ? new Date(value).toLocaleString() : "Not recorded";

/** "How these rates are calculated": each of the member's rates in one sentence, then its steps with their own numbers. */
function RateExplanations({ policy }: { policy: ReportMember }) {
  const groups: CalcGroup[] = [memberOverallExplanation(policy.regularAttendance), ...(policy.currentCompliances ?? [policy.currentCompliance]).filter((item) => item.labelId).map((item) => memberPolicyExplanation(item))];
  return <details className="calc-disclosure"><summary>How these rates are calculated</summary><div className="calc-groups">{groups.map((group, index) => <section key={`${group.title}-${index}`} aria-labelledby={`calc-group-${index}`}><h3 id={`calc-group-${index}`}>{group.title}</h3><p>{group.summary}</p>{group.steps.length > 0 && <ol className="calc-steps">{group.steps.map((step) => <li key={step.label} className={step.result ? "calc-result" : undefined}><span>{step.label}</span>{group.statusLabel === step.value && group.status ? <span className="ui-status" data-tone={statusTone(group.status)}>{step.value}</span> : <b>{step.value}</b>}</li>)}</ol>}</section>)}</div></details>;
}

export function MemberDetailPage({ role, memberId, discordEnabled, debugMode, timeZone }: { role: "admin" | "operator"; memberId: string; discordEnabled: boolean; debugMode: boolean; timeZone?: string }) {
  const { path, navigate } = usePath();
  const [detail, setDetail] = useState<Detail>(); const [labelData, setLabelData] = useState<LabelData>(); const [notice, setNotice] = useState("Loading member history…"); const [editing, setEditing] = useState(false);
  const [historyNotices, setHistoryNotices] = useState<Record<string, string>>({});
  const [savingMeetingId, setSavingMeetingId] = useState<string>();
  const attendanceMarks = useAttendanceMarks();
  const activeMember = useRef(memberId);
  activeMember.current = memberId;
  // Loaded beside the member history so a missing or older endpoint never delays or blocks the page.
  const [reenroll, setReenroll] = useState<{ suggestions: ReenrollSuggestions; member?: ReenrollSuggestion }>(); const [reenrollNotice, setReenrollNotice] = useState(""); const [dismissing, setDismissing] = useState(false);
  const rosterId = detail?.member.id;
  useEffect(() => { setReenroll(undefined); setReenrollNotice(""); if (!rosterId) return; let current = true; loadReenrollSuggestions().then((suggestions) => { if (current) setReenroll({ suggestions, member: suggestions.members.find((item) => item.rosterId === rosterId) }); }, () => undefined); return () => { current = false; }; }, [rosterId]);
  async function dismissReenroll() {
    if (!rosterId || dismissing) return;
    setDismissing(true); setReenrollNotice("");
    try { const suggestions = await dismissReenrollSuggestion(rosterId); if (activeMember.current === memberId) { setReenroll({ suggestions, member: suggestions.members.find((item) => item.rosterId === rosterId) }); setReenrollNotice("Suggestion dismissed. It returns if their next five scans also read weakly."); } }
    catch (error) { if (activeMember.current === memberId) setReenrollNotice((error as Error).message); }
    finally { setDismissing(false); }
  }
  useDashboardLoadingOverlay(notice === "Loading member history…", "Loading member history…");
  async function load(message = "") { const [result, labels] = await Promise.all([api<Detail>(`/admin/members/${encodeURIComponent(memberId)}/history`), api<LabelData>("/labels")]); if (activeMember.current !== memberId) return; setDetail({ ...result, meanAnomalyMinutes: result.meanAnomalyMinutes ?? null }); setLabelData(labels); setNotice(message); }
  useEffect(() => { setDetail(undefined); setEditing(false); setHistoryNotices({}); attendanceMarks.reset(); setSavingMeetingId(undefined); setNotice("Loading member history…"); void load().catch((error: Error) => { if (activeMember.current === memberId) setNotice(error.message); }); }, [memberId]);
  function historyNotice(meetingId: string, message: string) {
    setHistoryNotices((current) => ({ ...current, [meetingId]: message }));
  }
  async function changeAttendance(row: HistoryRow, disposition: "present" | "absent" | "excused" | "clear") {
    if (!detail || savingMeetingId || (disposition === "clear" && role !== "admin")) return;
    const member = detail.member;
    // Present, Excuse and Absent save at once with no note; the row then offers "Add a note" (attendance-mark-note.tsx).
    if (disposition === "clear" && !window.confirm(`Clear all recorded attendance for ${member.firstName} ${member.lastName} in ${row.title}?`)) return;
    setSavingMeetingId(row.meetingId);
    historyNotice(row.meetingId, "Saving attendance…");
    try {
      let message = "";
      if (disposition === "clear") {
        const result = await api<{ cleared: number }>("/attendance/cleanup", { method: "POST", body: JSON.stringify({ memberId: member.id, meetingId: row.meetingId, confirmation: "CLEAR ATTENDANCE" }) });
        message = result.cleared ? "Attendance records cleared." : "No attendance records needed clearing.";
        attendanceMarks.forget(row.meetingId);
      } else {
        await api("/attendance/corrections", { method: "POST", body: JSON.stringify({ memberId: member.id, meetingId: row.meetingId, disposition, reason: "" }) });
      }
      if (activeMember.current !== memberId) return;
      await load();
      if (activeMember.current !== memberId) return;
      // The mark replaces "Saving attendance…" once the history shows the new outcome.
      historyNotice(row.meetingId, message);
      if (disposition !== "clear") attendanceMarks.marked(row.meetingId, disposition);
    } catch (error) {
      if (activeMember.current === memberId) historyNotice(row.meetingId, (error as Error).message);
    } finally {
      if (activeMember.current === memberId) setSavingMeetingId(undefined);
    }
  }
  /** Saves the note as a correction with the same outcome; the Outcome column then shows it. */
  async function saveHistoryNote(row: HistoryRow, note: string) {
    const mark = attendanceMarks.marks[row.meetingId];
    if (!detail || !mark) return;
    if (note !== mark.note) {
      await api("/attendance/corrections", { method: "POST", body: JSON.stringify({ memberId: detail.member.id, meetingId: row.meetingId, disposition: mark.disposition, reason: note }) });
      if (activeMember.current === memberId) await load().catch(() => undefined);
    }
    attendanceMarks.close(row.meetingId, note);
  }
  const policies = detail?.attendancePolicy ? detail.attendancePolicy.currentCompliances ?? [detail.attendancePolicy.currentCompliance] : [];
  return <section className="page-stack member-detail-page" aria-labelledby="member-detail-title" data-walkthrough-page="member" data-walkthrough-ready={detail ? "true" : undefined} tabIndex={-1}>
    <RouteLink href="/roster" currentPath={path} navigate={navigate} className="back-link member-roster-link">← Roster</RouteLink>
    <div className="page-intro"><h1 id="member-detail-title">{detail ? `${detail.member.firstName} ${detail.member.lastName}` : "Member detail"}</h1>{detail && <p>{detail.member.memberId}</p>}</div>
    {notice && <p className="setup-status" role="status">{notice}</p>}
    {detail ? <>
      <article className="task-card member-profile-card" data-walkthrough="member-profile"><div className="panel-heading"><div><h2>Member profile</h2><span className="ui-status" data-tone={detail.member.active ? "success" : "neutral"}>{detail.member.active ? "Active roster member" : "Inactive roster member"}</span>{reenroll?.member && <> <span className="ui-status member-reenroll-badge" data-tone="warning" title={reenrollExplanation(reenroll.suggestions)}>Re-enroll suggested</span></>}</div>{role === "admin" && <div className="member-profile-actions" role="group" aria-label="Member actions" data-walkthrough="member-actions"><button className="ui-button member-pencil-button" type="button" aria-label={`Edit ${detail.member.firstName} ${detail.member.lastName}`} onClick={() => setEditing(true)}><MemberPencil /></button></div>}</div>
        <dl className="member-profile-details"><div><dt>Email</dt><dd>{detail.member.email || "No email on file"}</dd></div><div><dt>Attendance required from</dt><dd>{detail.member.attendanceRequiredFrom || "Roster-added date"}</dd></div><div data-walkthrough="member-labels"><dt>Current labels</dt><dd>{detail.labels.filter((label) => detail.attendancePolicy?.currentLabelIds.includes(label.id)).map((label) => label.name).join(", ") || "No labels"}</dd></div><div data-walkthrough="member-policies"><dt className="term-with-info">Overall rate<InfoTip label="About Overall rate">{attendanceTerms.overallRate.definition}</InfoTip></dt><dd>{detail.attendancePolicy ? `${attendanceRateText(detail.attendancePolicy.regularAttendance.preciseRate ?? detail.attendancePolicy.regularAttendance.rate)} · ${detail.attendancePolicy.regularAttendance.from ?? "First eligible meeting"} to ${detail.attendancePolicy.regularAttendance.to}` : "N/A"}</dd></div><div data-walkthrough="member-policies"><dt className="term-with-info">Attendance policies<InfoTip label="About attendance policies">{`${attendanceTerms.attendanceRate.definition} Each result covers the dates shown.`}</InfoTip></dt><dd>{policies.length ? <ul className="inline-policy-list">{policies.map((policy) => <li key={policy.labelId ?? "none"}>{policyResultText(policy)}{policy.status !== "no_rule" ? ` · ${policy.from} to ${policy.to}` : ""}</li>)}</ul> : "No assigned policy"}</dd></div><div><dt>Mean anomalous time</dt><dd>{detail.meanAnomalyMinutes === null ? "No anomalous scans" : `${detail.meanAnomalyMinutes} minutes`}</dd></div>{discordEnabled && <div><dt>Discord identity</dt><dd>{detail.member.discordUserId ? <code>{detail.member.discordUserId}</code> : <span className="member-discord-unlinked">Not linked</span>}</dd></div>}</dl>
        {detail.attendancePolicy && <RateExplanations policy={detail.attendancePolicy} />}
        {reenroll?.member && <div className="member-reenroll-suggestion" role="group" aria-label="Fingerprint re-enrollment"><p className="ui-status" data-tone="warning">Fingerprint reading weakly. {reenrollExplanation(reenroll.suggestions)} Middle score {reenroll.member.medianScore}.</p>{role === "admin" && <button className="ui-button" type="button" disabled={dismissing} onClick={() => void dismissReenroll()}>{dismissing ? "Dismissing…" : "Dismiss"}</button>}</div>}
        {reenrollNotice && <p className="setup-status" role="status">{reenrollNotice}</p>}
        {detail.attendancePolicy?.belowTargetWeeks.length ? <p className="ui-status" data-tone="warning" role="status">Weeks below target: {detail.attendancePolicy.belowTargetWeeks.map((week) => week.weekStartsOn).join(", ")}</p> : null}
      </article>
      <MemberKioskPin rosterId={detail.member.id} memberName={`${detail.member.firstName} ${detail.member.lastName}`} />
      {debugMode && detail.attendancePolicy?.historySummaries.length ? <section className="task-card ui-card" aria-labelledby="member-policy-history-title"><h2 id="member-policy-history-title">Current label attendance history</h2><ul className="compact-list">{detail.attendancePolicy.historySummaries.map((item) => <li key={item.ruleId}>{policyHistoryText(item)} · {item.startsOn ?? "Standing"} to {item.endsOn ?? "ongoing"}</li>)}</ul></section> : null}
      {debugMode && <section className="task-card ui-card" aria-labelledby="member-label-history-title"><h2 id="member-label-history-title">Label history</h2>{detail.labelHistory.length ? <ul className="compact-list">{detail.labelHistory.map((change) => <li key={change.id}>{change.effectiveDate}: {change.action} {detail.labels.find((label) => label.id === change.labelId)?.name ?? "retired label"}{change.source === "discord" && " · From Discord"}</li>)}</ul> : <p>No dated label changes.</p>}</section>}
      <section className="task-card member-history-card" aria-labelledby="member-attendance-history-title" data-walkthrough="member-history">
        <div className="panel-heading"><InfoHeading id="member-attendance-history-title" info="Every completed meeting, including check-in/check-out timestamps and absence or excuse outcomes.">Complete attendance history</InfoHeading><span className="progress-count">{detail.history.length} meetings</span></div>
        {detail.history.length ? <div className="member-history-scroll"><div className="member-history" role="table" aria-label="Complete attendance history">
          <div className="member-history-row header" role="row"><span role="columnheader">Meeting</span><span role="columnheader">Check-in</span><span role="columnheader">Check-out</span><span role="columnheader">Outcome</span><span role="columnheader">Actions</span></div>
          {detail.history.map((row) => <div className="member-history-row" role="row" key={row.meetingId} aria-busy={savingMeetingId === row.meetingId}>
            <span role="cell" className="member-history-meeting"><strong>{row.meetingId ? <RouteLink href={`/meetings/${encodeURIComponent(row.meetingId)}`} currentPath={path} navigate={navigate} className="member-history-meeting-link">{row.title}</RouteLink> : row.title}</strong><small>{new Date(row.startsAt).toLocaleString()} · Audience: {row.audience ?? "All"}</small></span>
            <span role="cell" className="member-history-check-in">{formatTime(row.checkedInAt)}</span>
            <span role="cell" className="member-history-check-out">{formatTime(row.checkedOutAt)}</span>
            <span role="cell" className="member-history-outcome"><strong className={`attendance-state ${row.disposition}`}>{row.disposition.replace("_", " ")}</strong><small>{row.eligibility?.replace("_", " ") ?? "required"} · {row.policy ?? "standard"}</small>{row.reason && <small>{row.reason}</small>}</span>
            <div role="cell" className="member-history-action-cell">
              <details className="member-history-correction"><summary aria-label={`Correct attendance for ${row.title}`}><MemberPencil /></summary><div className="member-attendance-actions" role="group" aria-label={`Attendance actions for ${row.title}`}>
                <button className="ui-button" type="button" disabled={Boolean(savingMeetingId) || row.disposition === "present"} onClick={() => void changeAttendance(row, "present")}>Present</button>
                <button className="ui-button" type="button" disabled={Boolean(savingMeetingId) || row.disposition === "excused"} onClick={() => void changeAttendance(row, "excused")}>Excuse</button>
                <button className="ui-button" type="button" disabled={Boolean(savingMeetingId) || row.disposition === "absent"} onClick={() => void changeAttendance(row, "absent")}>Absent</button>
                {role === "admin" && <button className="ui-button ui-button--danger" type="button" disabled={Boolean(savingMeetingId) || row.disposition === "not_required"} onClick={() => void changeAttendance(row, "clear")}>Clear</button>}
              </div></details>
              {historyNotices[row.meetingId] && <small role="status">{historyNotices[row.meetingId]}</small>}
              {attendanceMarks.marks[row.meetingId] && savingMeetingId !== row.meetingId && <AttendanceMarkStatus mark={attendanceMarks.marks[row.meetingId]!} showNote={false} onEdit={() => attendanceMarks.edit(row.meetingId)} />}
            </div>
            {attendanceMarks.marks[row.meetingId]?.editing && <AttendanceNoteForm label={`Note for marking ${detail.member.firstName} ${attendanceMarks.marks[row.meetingId]!.disposition} in ${row.title}`} mark={attendanceMarks.marks[row.meetingId]!} onSave={(note) => saveHistoryNote(row, note)} onCancel={() => attendanceMarks.close(row.meetingId)} />}
          </div>)}
        </div></div> : <p className="empty-state">No completed meetings are available for this member yet.</p>}
      </section>
      <EditMemberDialog member={editing ? detail.member : undefined} labelData={labelData} attendanceEnabled timeZone={timeZone} onDeleted={() => navigate("/roster")} onClose={() => setEditing(false)} onSaved={async () => { await load("Member updated."); }} onIdChanged={(newId) => navigate(`/roster/${encodeURIComponent(newId)}`)} />
    </> : notice !== "Loading member history…" && <section className="task-card empty-page" aria-labelledby="member-unavailable-title"><h2 id="member-unavailable-title">Member unavailable</h2><p>This roster record could not be loaded. It may have been removed or the link may be out of date.</p><RouteLink href="/roster" currentPath={path} navigate={navigate}>Return to roster</RouteLink></section>}
  </section>;
}
