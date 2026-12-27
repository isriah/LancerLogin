import "./mobile-meetings-outreach.css";
import { FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { api } from "./dashboard-api";
import { useModalFocus } from "./modal-focus";
import { useTimeFieldTab } from "./use-time-field-tab";
import type { MemberLabel } from "./member-labels";
import { formForMeeting, initialMeetingForm, meetingClockMinutes, meetingDurationMinutes, meetingTimestamps, moveMeetingStart, dateAfterDays, type MeetingForm } from "./meeting-form";
import { DateInput } from "./date-input";
export { addMinutes, dateAfterDays, formForMeeting, initialMeetingForm, localInput, meetingTimestamps, splitLocal, type MeetingForm } from "./meeting-form";

export type Frequency = "daily" | "weekly" | "biweekly" | "monthly";
export type MeetingWeightCategory = { id: string; name: string; weight: number; minimumDurationMinutes?: number | null; position: number; active: boolean | number };
export type Meeting = { id: string; title: string; startsAt: string; endsAt: string; attendanceClosesAt: string; required: boolean | number; notes?: string | null; isTest?: boolean | number; seriesId?: string | null; recurrenceFrequency?: Frequency | null; recurrenceUntil?: string | null; recurrenceSequence?: number | null; weightCategoryId?: string | null; weightCategoryName?: string | null; attendanceWeight?: number; audienceMode?: "all" | "labels"; audienceLabelIds?: string[]; requireCheckOut?: boolean | null; checkOutRequired?: boolean; discordCheckIn?: DiscordCheckInMode | null; discordCheckInMode?: DiscordCheckInMode; discordCheckInMessageProblem?: string | null; attendanceOpensAt?: string };
export type DiscordCheckInMode = "off" | "on" | "code";
const discordCheckInLabels: Record<DiscordCheckInMode, string> = { off: "Off", on: "On", code: "On with a meeting code" };
export type CalendarSync = { synced: number; queued: number; failed: number };
export type DiscordCalendarSync = CalendarSync & { skipped: number };
export type CalendarDelivery = { google_calendar: CalendarSync; discord: DiscordCalendarSync };
export type MeetingDeletion = { meetingIds: string[]; deletedAt: string };
// `deletion` is absent when the attendance data went with the meeting: that cannot be undone.
export type PendingMeetingDeletion = { deletion?: MeetingDeletion; message: string; scope: "occurrence" | "future" | "selection"; calendarSync?: CalendarSync; calendarDelivery?: CalendarDelivery };
export const frequencyLabel = (value?: Frequency | null) => value === "biweekly" ? "Every two weeks" : value ? `${value[0].toUpperCase()}${value.slice(1)}` : "One time";
export const calendarSyncMessage = (sync?: CalendarSync) => !sync ? "" : sync.failed ? " Google Calendar could not be reached; LancerLogin will retry automatically." : sync.queued ? " Google Calendar delivery is waiting and will retry automatically." : sync.synced ? " Google Calendar was updated." : "";
export const calendarDeliveryMessage = (delivery?: CalendarDelivery, fallback?: CalendarSync) => {
  if (!delivery) return calendarSyncMessage(fallback);
  const parts: string[] = [];
  const google = delivery.google_calendar; const discord = delivery.discord;
  if (google.failed) parts.push("Google Calendar needs another attempt"); else if (google.queued) parts.push("Google Calendar is queued"); else if (google.synced) parts.push("Google Calendar updated");
  if (discord.failed) parts.push("Discord needs another attempt"); else if (discord.queued) parts.push("Discord is queued"); else if (discord.synced) parts.push("Discord updated");
  return parts.length ? ` Calendar delivery: ${parts.join("; ")}.` : "";
};
const weightLabel = (category: Pick<MeetingWeightCategory, "name" | "weight">) => `${category.name} (${category.weight}×)`;
export function MeetingFields({ value, onChange, categories = [], currentMeeting, initialFocus = false }: { value: MeetingForm; onChange: (value: MeetingForm) => void; categories?: MeetingWeightCategory[]; currentMeeting?: Meeting; initialFocus?: boolean }) {
  const [labels, setLabels] = useState<MemberLabel[]>([]); const startTab = useTimeFieldTab(); const endTab = useTimeFieldTab();
  const [checkOutDefault, setCheckOutDefault] = useState<boolean>(); const [discordDefault, setDiscordDefault] = useState<DiscordCheckInMode>();
  useEffect(() => { void api<{ labels: MemberLabel[] }>("/labels").then((result) => setLabels(result.labels)).catch(() => undefined); }, []);
  useEffect(() => { void api<{ requireCheckOut: boolean; discordCheckIn?: DiscordCheckInMode }>("/meeting-defaults").then((result) => { setCheckOutDefault(result.requireCheckOut); setDiscordDefault(result.discordCheckIn); }).catch(() => undefined); }, []);
  const checkOutChoice = value.requireCheckOut === null ? "default" : value.requireCheckOut ? "required" : "optional";
  const duration = meetingDurationMinutes(value); const span = meetingClockMinutes(value); const lastDuration = useRef(span);
  if (Number.isFinite(span) && span > 0) lastDuration.current = span;
  const changeStart = (startTime: string) => onChange(moveMeetingStart(value, { startTime }, lastDuration.current));
  const changeDate = (date: string) => onChange(moveMeetingStart(value, { date }, lastDuration.current));
  const automatic = categories.find((category) => category.minimumDurationMinutes != null && Math.round(duration) >= category.minimumDurationMinutes);
  const selected = value.weightCategoryId === undefined ? "automatic" : value.weightCategoryId === null ? "default" : value.weightCategoryId;
  const retiredCurrent = currentMeeting?.weightCategoryId && !categories.some((category) => category.id === currentMeeting.weightCategoryId) ? currentMeeting : undefined;
  return <>
    <div className="walkthrough-field-group" data-walkthrough="meeting-essentials"><label>Title<input data-modal-initial-focus={initialFocus ? "true" : undefined} required maxLength={120} value={value.title} onChange={(event) => onChange({ ...value, title: event.target.value })} /></label>
    <div className="meeting-date-time-grid"><div className="meeting-time-grid"><label>Date<DateInput required value={value.date} onChange={(event) => changeDate(event.target.value)} /></label><label>End date<DateInput required min={value.date} value={value.endDate} onChange={(event) => onChange({ ...value, endDate: event.target.value })} /></label></div><div className="meeting-time-grid"><label>Start time<input required type="time" value={value.startTime} {...startTab} onChange={(event) => changeStart(event.target.value)} /></label><label>End time<input required type="time" value={value.endTime} {...endTab} onChange={(event) => onChange({ ...value, endTime: event.target.value })} /></label></div></div>
    <label><span className="meeting-notes-label">Notes <span>(optional)</span></span><textarea className="ui-control" rows={4} maxLength={2000} value={value.notes} onChange={(event) => onChange({ ...value, notes: event.target.value })} /></label>
    </div><div className="walkthrough-field-group" data-walkthrough="meeting-attendance"><label>Attendance weight<select className="ui-control ui-native-select" value={selected} aria-describedby="meeting-weight-help" onChange={(event) => onChange({ ...value, weightCategoryId: event.target.value === "automatic" ? undefined : event.target.value === "default" ? null : event.target.value })}><option value="automatic">Automatic ({automatic ? weightLabel(automatic) : "default 1×"})</option><option value="default">Default (1×)</option>{categories.map((category) => <option key={category.id} value={category.id}>{weightLabel(category)}{category.minimumDurationMinutes ? ` · ${category.minimumDurationMinutes}+ min` : ""}</option>)}{retiredCurrent && <option value={retiredCurrent.weightCategoryId!}>{retiredCurrent.weightCategoryName ?? "Retired category"} ({retiredCurrent.attendanceWeight ?? 1}×, retired)</option>}</select><span id="meeting-weight-help" className="field-help">Automatic uses the first matching active rule. You can choose any active category or the default weight.</span></label>
    <div className="inline-options"><label><input type="checkbox" checked={value.required} onChange={(event) => onChange({ ...value, required: event.target.checked })} /> Attendance required</label></div>
    <fieldset className="meeting-audience"><legend>Meeting audience</legend><div className="inline-options"><label><input type="radio" name="meeting-audience" checked={value.audienceMode === "all"} onChange={() => onChange({ ...value, audienceMode: "all", audienceLabelIds: [] })} /> All members</label><label><input type="radio" name="meeting-audience" checked={value.audienceMode === "labels"} onChange={() => onChange({ ...value, audienceMode: "labels" })} /> Selected labels</label></div>{value.audienceMode === "labels" && <div className="meeting-audience-options">{labels.filter((label) => label.active || value.audienceLabelIds.includes(label.id)).map((label) => <label key={label.id} className="checkbox-field"><input type="checkbox" checked={value.audienceLabelIds.includes(label.id)} onChange={(event) => onChange({ ...value, audienceLabelIds: event.target.checked ? [...value.audienceLabelIds, label.id] : value.audienceLabelIds.filter((id) => id !== label.id) })} /> {label.name}</label>)}{!labels.length && <p>No labels are available. Create one in Settings → Attendance first.</p>}</div>}<p className="field-help">Members with any selected label are in this meeting's audience. Other members may scan as guests without attendance credit.</p></fieldset>
    <fieldset className="meeting-audience meeting-check-out"><legend>Check-out</legend><div className="inline-options">
      <label><input type="radio" name="meeting-check-out" checked={checkOutChoice === "default"} onChange={() => onChange({ ...value, requireCheckOut: null })} /> Use default{checkOutDefault === undefined ? "" : checkOutDefault ? " (Required)" : " (Not required)"}</label>
      <label><input type="radio" name="meeting-check-out" checked={checkOutChoice === "required"} onChange={() => onChange({ ...value, requireCheckOut: true })} /> Required</label>
      <label><input type="radio" name="meeting-check-out" checked={checkOutChoice === "optional"} onChange={() => onChange({ ...value, requireCheckOut: false })} /> Not required</label>
    </div><p className="field-help">When check-out is not required, a check-in alone counts as present. Members can still check out, and their times are kept.</p></fieldset>
    <fieldset className="meeting-audience meeting-discord-check-in"><legend>Discord check-in</legend><div className="inline-options">
      <label><input type="radio" name="meeting-discord-check-in" checked={value.discordCheckIn === null} onChange={() => onChange({ ...value, discordCheckIn: null })} /> Use default{discordDefault ? ` (${discordCheckInLabels[discordDefault]})` : ""}</label>
      {(["off", "on", "code"] as const).map((mode) => <label key={mode}><input type="radio" name="meeting-discord-check-in" checked={value.discordCheckIn === mode} onChange={() => onChange({ ...value, discordCheckIn: mode })} /> {discordCheckInLabels[mode]}</label>)}
    </div><p className="field-help">While attendance is open, a message in the attendance channel has Check in and Check out buttons for paired members. /checkin and /checkout work too. With a meeting code, they also type the code shown on this meeting's page, so only people at the meeting or on the call can check in.</p></fieldset></div>
  </>;
}

export function ManagementDialog({ titleId, title, description, busy, onClose, children }: { titleId: string; title: string; description: string; busy: boolean; onClose: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLElement>(null);
  useModalFocus(dialog, true, busy, onClose);
  const descriptionId = `${titleId}-description`;
  return <div className="dialog-backdrop"><section ref={dialog} className="meeting-management-dialog ui-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={descriptionId} aria-busy={busy} tabIndex={-1}>
    <div className="dialog-heading"><div><h2 id={titleId}>{title}</h2><p id={descriptionId}>{description}</p></div><button type="button" aria-label={`Close ${title.toLocaleLowerCase()}`} disabled={busy} onClick={onClose}>×</button></div>
    {children}
  </section></div>;
}

export function MeetingEditDialog({ meeting, onClose, onSaved }: { meeting: Meeting; onClose: () => void; onSaved: (message: string) => Promise<void> }) {
  const [form, setForm] = useState(() => formForMeeting(meeting)); const [weightTouched, setWeightTouched] = useState(false); const [categories, setCategories] = useState<MeetingWeightCategory[]>([]); const [categoryNotice, setCategoryNotice] = useState(""); const [scope, setScope] = useState<"occurrence" | "future">("occurrence"); const [error, setError] = useState(""); const [busy, setBusy] = useState(false); const errorAlert = useRef<HTMLParagraphElement>(null);
  const [impact, setImpact] = useState<{ previewToken: string; changed: boolean; completed: boolean; impact: { memberId: string; beforeRate: number | null; afterRate: number | null; affectedCompletedMeetings: number }[] }>();
  useEffect(() => { void api<{ categories: MeetingWeightCategory[] }>("/meeting-weight-categories").then((result) => setCategories(result.categories)).catch(() => setCategoryNotice("Weight categories are unavailable. The meeting's current saved weight remains selected.")); }, []);
  useEffect(() => { if (error) errorAlert.current?.focus(); }, [error]);
  async function save(event: FormEvent) { event.preventDefault(); setError(""); setBusy(true); try { const { weightCategoryId: _savedWeight, ...unchangedForm } = form; const body = { ...(weightTouched ? form : unchangedForm), meetingId: meeting.id, ...meetingTimestamps(form) }; if (scope === "occurrence" && !impact) { const result = await api<{ previewToken: string; changed: boolean; completed: boolean; impact: { memberId: string; beforeRate: number | null; afterRate: number | null; affectedCompletedMeetings: number }[] }>(`/meetings/${encodeURIComponent(meeting.id)}/impact`, { method: "POST", body: JSON.stringify(body) }); if (result.changed && result.completed) { setImpact(result); return; } } const result = scope === "future" && meeting.seriesId ? await api<{ calendarSync?: CalendarSync; calendarDelivery?: CalendarDelivery }>(`/meeting-series/${encodeURIComponent(meeting.seriesId)}`, { method: "PATCH", body: JSON.stringify(body) }) : await api<{ calendarSync?: CalendarSync; calendarDelivery?: CalendarDelivery }>(`/meetings/${encodeURIComponent(meeting.id)}`, { method: "PATCH", body: JSON.stringify({ ...body, impactToken: impact?.previewToken }) }); await onSaved(`${scope === "future" ? "This and future series occurrences were updated." : "Meeting occurrence updated."}${calendarDeliveryMessage(result.calendarDelivery, result.calendarSync)}`); onClose(); } catch (caught) { setImpact(undefined); setError((caught as Error).message); } finally { setBusy(false); } }
  return <ManagementDialog titleId="edit-meeting-title" title="Edit meeting" description={meeting.seriesId ? "Update this occurrence or apply the change to the rest of its series." : "Update this meeting."} busy={busy} onClose={onClose}><form className="meeting-edit-form" onSubmit={save}><MeetingFields value={form} onChange={(next) => { if (next.weightCategoryId !== form.weightCategoryId) setWeightTouched(true); setForm(next); setImpact(undefined); }} categories={categories} currentMeeting={meeting} initialFocus />{categoryNotice && <p className="inline-messages" role="status">{categoryNotice}</p>}{meeting.seriesId && Date.parse(meeting.attendanceClosesAt)>Date.now() && <fieldset><legend>Apply changes to</legend><div className="inline-options"><label><input type="radio" name="edit-scope" checked={scope === "occurrence"} onChange={() => setScope("occurrence")} /> This occurrence only</label><label><input type="radio" name="edit-scope" checked={scope === "future"} onChange={() => { setScope("future"); setImpact(undefined); }} /> This and future occurrences</label></div></fieldset>}{impact && <div className="inline-messages warning" role="status"><strong>Historical attendance impact</strong><p>{impact.impact.length} member attendance records change. Review before confirming.</p><ul>{impact.impact.map((item)=><li key={item.memberId}>{item.memberId}: {item.beforeRate===null?"No target":`${item.beforeRate}%`} to {item.afterRate===null?"No target":`${item.afterRate}%`} · {item.affectedCompletedMeetings} completed meeting{item.affectedCompletedMeetings===1?"":"s"} changed eligibility</li>)}</ul></div>}{error && <p ref={errorAlert} className="inline-messages error" role="alert" tabIndex={-1}>{error}</p>}<div className="dialog-actions"><button type="button" disabled={busy} onClick={onClose}>Cancel</button><button className="primary-button" type="submit" disabled={busy}>{busy ? "Saving…" : impact ? "Confirm impact and save" : "Save meeting"}</button></div></form></ManagementDialog>;
}

export function MeetingDuplicateDialog({ meeting, onClose, onCreated }: { meeting: Meeting; onClose: () => void; onCreated: (message: string) => Promise<void> }) {
  const baseDate = initialMeetingForm().date; const [form, setForm] = useState(() => formForMeeting(meeting, true)); const [categories, setCategories] = useState<MeetingWeightCategory[]>([]); const [categoryNotice, setCategoryNotice] = useState(""); const [frequency, setFrequency] = useState<"once" | Frequency>(meeting.recurrenceFrequency ?? "once"); const [seriesUntil, setSeriesUntil] = useState(() => meeting.recurrenceFrequency && meeting.recurrenceUntil ? dateAfterDays(baseDate, Math.max(1, Math.round((Date.parse(meeting.recurrenceUntil) - Date.parse(meeting.startsAt)) / 86_400_000))) : ""); const [error, setError] = useState(""); const [busy, setBusy] = useState(false); const errorAlert = useRef<HTMLParagraphElement>(null);
  useEffect(() => { void api<{ categories: MeetingWeightCategory[] }>("/meeting-weight-categories").then((result) => setCategories(result.categories)).catch(() => setCategoryNotice("Weight categories are unavailable. This copy will use the default automatic choice.")); }, []);
  useEffect(() => { if (error) errorAlert.current?.focus(); }, [error]);
  async function create(event: FormEvent) { event.preventDefault(); setError(""); setBusy(true); try { const recurrence = frequency === "once" ? undefined : { frequency, until: new Date(`${seriesUntil}T23:59:59`).toISOString() }; const result = await api<{ meetings: unknown[]; calendarSync?: CalendarSync; calendarDelivery?: CalendarDelivery }>("/meetings", { method: "POST", body: JSON.stringify({ ...form, ...meetingTimestamps(form), recurrence }) }); await onCreated(`${result.meetings.length} ${result.meetings.length === 1 ? "meeting" : "meetings"} duplicated.${calendarDeliveryMessage(result.calendarDelivery, result.calendarSync)}`); onClose(); } catch (caught) { setError((caught as Error).message); } finally { setBusy(false); } }
  return <ManagementDialog titleId="duplicate-meeting-title" title="Duplicate meeting" description={`Start a new meeting or series from ${meeting.title}.`} busy={busy} onClose={onClose}><form className="meeting-create-form" onSubmit={create}><MeetingFields value={form} onChange={setForm} categories={categories} initialFocus />{categoryNotice && <p className="inline-messages" role="status">{categoryNotice}</p>}<div className="form-grid"><label>Frequency<select value={frequency} onChange={(event) => setFrequency(event.target.value as "once" | Frequency)}><option value="once">One time</option><option value="daily">Daily</option><option value="weekly">Weekly</option><option value="biweekly">Every two weeks</option><option value="monthly">Monthly</option></select></label>{frequency !== "once" && <label>Series end date<DateInput required value={seriesUntil} min={form.date} onChange={(event) => setSeriesUntil(event.target.value)} /></label>}</div>{error && <p ref={errorAlert} className="inline-messages error" role="alert" tabIndex={-1}>{error}</p>}<div className="dialog-actions"><button type="button" disabled={busy} onClick={onClose}>Cancel</button><button className="primary-button" type="submit" disabled={busy}>{busy ? "Duplicating…" : frequency === "once" ? "Duplicate meeting" : "Duplicate recurring series"}</button></div></form></ManagementDialog>;
}

export type MeetingDataCounts = { scans: number; corrections: number; contests: number; openContests: number; notices: number };
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
/** What deleting a meeting's attendance data removes, as the list both delete dialogs show. */
export function MeetingDataCountList({ counts }: { counts: MeetingDataCounts }) {
  return <ul className="meeting-data-counts"><li>{plural(counts.scans, "scan")} and {plural(counts.corrections, "correction")}</li><li>{plural(counts.contests, "contest")}{counts.openContests ? ` (${counts.openContests} still open)` : ""}</li><li>{plural(counts.notices, "absence notice")} LancerLogin recorded</li></ul>;
}
export const meetingDataWarning = "This cannot be undone. The attendance data listed is removed for good and the meeting cannot be restored. An absence notice still posted in Discord is removed from Discord within a few minutes. Backups made before now still contain the data.";

/**
 * Deleting a meeting keeps its attendance history and offers Undo. An Admin can also tick "Also delete this meeting's
 * attendance data": the dialog then shows what would go, asks for DELETE to be typed, and the deletion is permanent.
 */
export function MeetingDeleteDialog({ meeting, meetings, role = "operator", onClose, onDeleted }: { meeting: Meeting; meetings: Meeting[]; role?: "admin" | "operator"; onClose: () => void; onDeleted: (deletion: PendingMeetingDeletion) => void }) {
  const [busy, setBusy] = useState(false); const [error, setError] = useState(""); const errorAlert = useRef<HTMLParagraphElement>(null); const future = meeting.seriesId ? meetings.filter((item) => item.seriesId === meeting.seriesId && Date.parse(item.startsAt) >= Date.parse(meeting.startsAt)) : [];
  useEffect(() => { if (error) errorAlert.current?.focus(); }, [error]);
  const deleting = useRef(false); const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [withData, setWithData] = useState(false); const [typed, setTyped] = useState("");
  const [counts, setCounts] = useState<{ occurrence?: MeetingDataCounts; future?: MeetingDataCounts }>({}); const [countsError, setCountsError] = useState("");
  useEffect(() => {
    if (!withData) return; let current = true; setCountsError("");
    const read = (scope: "occurrence" | "future") => api<MeetingDataCounts>(`/meetings/${encodeURIComponent(meeting.id)}/data?scope=${scope}`);
    Promise.all([read("occurrence"), meeting.seriesId ? read("future") : Promise.resolve(undefined)]).then(([occurrence, rest]) => { if (current) setCounts({ occurrence, future: rest }); }, (caught: Error) => { if (current) setCountsError(`What would be deleted could not be counted: ${caught.message}`); });
    return () => { current = false; };
  }, [withData, meeting.id, meeting.seriesId]);
  const confirmed = !withData || typed === "DELETE";
  async function remove(scope: "occurrence" | "future") {
    if (deleting.current || !confirmed) return; deleting.current = true; setError(""); setBusy(true);
    try {
      const result = await api<{ deletion?: MeetingDeletion; dataDeleted?: boolean; calendarSync?: CalendarSync; calendarDelivery?: CalendarDelivery }>(`/meetings/${encodeURIComponent(meeting.id)}`, { method: "DELETE", body: JSON.stringify(withData ? { scope, deleteData: true, confirmation: typed } : { scope }) });
      const what = scope === "future" ? "This and future series occurrences were deleted" : `${meeting.title} was deleted`;
      if (mounted.current) onDeleted({ deletion: result.deletion, message: withData ? `${what} with ${scope === "future" ? "their" : "its"} attendance data. This cannot be undone.` : `${what}.`, scope, calendarSync: result.calendarSync, calendarDelivery: result.calendarDelivery });
    } catch (caught) { if (mounted.current) { setError((caught as Error).message); deleting.current = false; setBusy(false); } }
  }
  const suffix = withData ? " and its data" : ""; const futureSuffix = withData ? " and their data" : "";
  return <ManagementDialog titleId="delete-meeting-title" title="Delete meeting" description={meeting.seriesId ? "Choose what to delete from this recurring series. Attendance history is kept unless you choose to delete it." : role === "admin" ? "Attendance history is kept unless you choose to delete it below." : "Attendance history is retained for audit."} busy={busy} onClose={onClose}>{meeting.seriesId && <ul className="future-meeting-list">{future.map((item) => <li key={item.id}>{new Date(item.startsAt).toLocaleDateString()} · {item.title}</li>)}</ul>}
    {role === "admin" && <div className="meeting-data-delete">
      <label className="checkbox-field"><input className="ui-checkbox" type="checkbox" checked={withData} disabled={busy} onChange={(event) => { setWithData(event.target.checked); setTyped(""); setError(""); }} />Also delete this meeting's attendance data</label>
      {withData && <>
        {countsError && <p className="inline-messages error" role="alert">{countsError}</p>}
        {counts.occurrence && <><p className="field-help">{meeting.seriesId ? "This meeting:" : "This removes:"}</p><MeetingDataCountList counts={counts.occurrence} /></>}
        {counts.future && <><p className="field-help">This and future meetings:</p><MeetingDataCountList counts={counts.future} /></>}
        <p className="ui-status" data-tone="warning" role="status">{meetingDataWarning}</p>
        <label htmlFor="delete-meeting-data-confirmation">Type DELETE to confirm<input id="delete-meeting-data-confirmation" className="ui-control" type="text" autoComplete="off" autoCapitalize="characters" spellCheck={false} value={typed} disabled={busy} onChange={(event) => setTyped(event.target.value)} /></label>
      </>}
    </div>}
    {error && <p ref={errorAlert} className="inline-messages error" role="alert" tabIndex={-1}>{error}</p>}<div className="dialog-actions"><button type="button" disabled={busy} onClick={onClose}>Cancel</button><button className="danger-button" type="button" disabled={busy || !confirmed} onClick={() => void remove("occurrence")}>{busy ? "Deleting…" : `Delete this meeting${suffix}`}</button>{meeting.seriesId && <button className="danger-button" type="button" disabled={busy || !confirmed} onClick={() => void remove("future")}>Delete this and future meetings{futureSuffix}</button>}</div></ManagementDialog>;
}
