import "./roster-attendance.css";
import "./mobile-roster-reports.css";
import { attendanceRateText,defaultRosterRates,loadReportAttendance,policyResultText } from "./report-attendance";
import { FormEvent,type ReactNode,useEffect,useRef,useState } from "react";
import { api, ApiError } from "./dashboard-api";
import { useErrorFocus, useModalFocus } from "./modal-focus";
import { saveInTwoSteps } from "./two-step-save.ts";
import { type RosterMember } from "./user-settings";
import { RosterImportPanel } from "./roster-import-panel";
import { labelsForMember, type LabelData } from "./member-labels";
import { LabelChips } from "./label-chip";
import { LabelCsvImport, QuickMemberLabels } from "./member-label-controls";
import { BulkRosterActions, SelectAllShown } from "./bulk-roster-actions";
import { RouteLink,usePath } from "./router";
import { useDashboardLoadingOverlay } from "./loading-overlay";
import { loadReenrollSuggestions, reenrollExplanation, type ReenrollSuggestions } from "./kiosk-reenroll-suggestions";
import { organizationToday, rosterAddedDate } from "./participation-start";
import { DateInput } from "./date-input";

type NewMember={ memberId: string; firstName: string; lastName: string; email: string; discordUserId: string; attendanceRequiredFrom: string; };
// Participation start dates are organization-local, as the API computes them; `timeZone` is the organization's, and a
// missing one is UTC, the API's default.
const emptyMember=(timeZone: string): NewMember => ({ memberId: "",firstName: "",lastName: "",email: "",discordUserId: "",attendanceRequiredFrom: organizationToday(timeZone) });
/** Formats a YYYY-MM-DD day as a local calendar date, so it never shifts a day the way UTC parsing can. */
const readableDay=(value: string) => { const [year,month,day]=value.split("-").map(Number); return year&&month&&day? new Date(year,month-1,day).toLocaleDateString(undefined,{ month: "short",day: "numeric",year: "numeric" }):value; };

/** Shows the effective attendance start date, with a "Custom date" checkbox that reveals a date picker. */
function AttendanceStartField({ idPrefix,summary,value,custom,onCustomChange,onValueChange }: { idPrefix: string; summary: string; value: string; custom: boolean; onCustomChange: (custom: boolean) => void; onValueChange: (value: string) => void; }) {
  const id=(name: string) => `${idPrefix}-${name}`;
  return <div className="attendance-start-field" role="group" aria-label="Attendance required from"><p className="attendance-start-summary" id={id("required-from-summary")}><strong>Attendance required from:</strong> {summary}</p><label className="checkbox-field" htmlFor={id("custom-start")}><input id={id("custom-start")} type="checkbox" checked={custom} aria-describedby={id("required-from-summary")} onChange={(event) => onCustomChange(event.target.checked)} /> Custom date</label>{custom&&<><label htmlFor={id("required-from")}>New start date<DateInput id={id("required-from")} required value={value} aria-describedby={id("required-from-help")} onChange={(event) => onValueChange(event.target.value)} /></label><p id={id("required-from-help")} className="field-help">Meetings before this date won't count against them.</p></>}</div>;
}

/** One-member roster form shared by the Add member dialog and Attendance setup. `compact` leaves out the optional Discord and attendance-start fields. */
export function AddMemberForm({ idPrefix,members,attendanceEnabled,compact=false,timeZone="UTC",onAdded,onBusyChange,secondaryAction }: { idPrefix: string; members: RosterMember[]; attendanceEnabled: boolean; compact?: boolean; timeZone?: string; onAdded: () => Promise<void>; onBusyChange?: (busy: boolean) => void; secondaryAction?: ReactNode; }) {
  const [member,setMember]=useState<NewMember>(() => emptyMember(timeZone)); const [customStart,setCustomStart]=useState(false); const [error,setError]=useState(""); const [busy,setBusyState]=useState(false);
  const errorId=`${idPrefix}-error`; const errorFocus=useErrorFocus(errorId);
  // The member already added by this form when only the attendance start date failed: a retry sends just the date.
  const added=useRef<string | undefined>(undefined);
  const setBusy=(value: boolean) => { setBusyState(value); onBusyChange?.(value); };
  const field=(name: string) => `${idPrefix}-${name}`;
  async function submit(event: FormEvent) {
    event.preventDefault(); setError("");
    if(!added.current&&members.some((current) => current.memberId.toLocaleLowerCase()===member.memberId.trim().toLocaleLowerCase())) { setError("That member ID already exists. Use roster import to update an existing member."); return; }
    if(member.discordUserId&&!/^\d{10,24}$/.test(member.discordUserId)) { setError("Discord ID must contain 10 to 24 digits, or be left blank."); return; }
    setBusy(true);
    try {
      const memberId=member.memberId.trim(); const name=`${member.firstName.trim()} ${member.lastName.trim()}`;
      const body=JSON.stringify({ mode: "merge",members: [{ memberId,firstName: member.firstName.trim(),lastName: member.lastName.trim(),email: member.email.trim()||undefined,discordUserId: member.discordUserId.trim()||undefined }] });
      // An ID that used to be another member's is refused until the Admin agrees to give it to the new member (N34).
      const add=async () => {
        try { await api("/admin/members",{ method: "POST",body }); }
        catch(caught) {
          if(!(caught instanceof ApiError)||caught.code!=="member_id_was_anothers"||!window.confirm(`${caught.message} Give ${memberId} to ${name} anyway?`)) throw caught;
          await api("/admin/members",{ method: "POST",body: JSON.stringify({ ...JSON.parse(body),formerIds: "take" }) });
        }
      };
      await saveInTwoSteps(added,body,add,
        attendanceEnabled&&!compact&&customStart&&member.attendanceRequiredFrom? () => api(`/admin/attendance/members/${encodeURIComponent(memberId)}`,{ method:"PATCH",body:JSON.stringify({ attendanceRequiredFrom:member.attendanceRequiredFrom,expected:null }) }):undefined,
        (message) => `${name} was added to the roster, but the attendance start date was not saved: ${message} Try again to save only the date, or untick Custom date to keep today.`);
      await onAdded(); setMember(emptyMember(timeZone)); setCustomStart(false);
    }
    catch(caught) { setError((caught as Error).message); errorFocus(); }
    finally { setBusy(false); }
  }
  const described=error? errorId:undefined;
  return <form className="add-member-form" onSubmit={submit}><label htmlFor={field("id")}>Member ID<input id={field("id")} required maxLength={80} value={member.memberId} aria-describedby={described} onChange={(event) => setMember({ ...member,memberId: event.target.value })} /></label><div className="form-grid"><label htmlFor={field("first-name")}>First name<input id={field("first-name")} required maxLength={80} autoComplete="off" value={member.firstName} aria-describedby={described} onChange={(event) => setMember({ ...member,firstName: event.target.value })} /></label><label htmlFor={field("last-name")}>Last name<input id={field("last-name")} required maxLength={80} autoComplete="off" value={member.lastName} aria-describedby={described} onChange={(event) => setMember({ ...member,lastName: event.target.value })} /></label></div><label htmlFor={field("email")}>Email <span>(optional)</span><input id={field("email")} type="email" maxLength={254} autoComplete="off" value={member.email} aria-describedby={described} onChange={(event) => setMember({ ...member,email: event.target.value })} /></label>{attendanceEnabled&&!compact&&<AttendanceStartField idPrefix={idPrefix} summary={`${readableDay(organizationToday(timeZone))} (today, when they're added)`} value={member.attendanceRequiredFrom} custom={customStart} onCustomChange={(checked) => { setCustomStart(checked); setMember({ ...member,attendanceRequiredFrom: organizationToday(timeZone) }); }} onValueChange={(value) => setMember({ ...member,attendanceRequiredFrom: value })} />}{!compact&&<label htmlFor={field("discord")}>Discord user ID <span>(optional)</span><input id={field("discord")} inputMode="numeric" pattern="[0-9]{10,24}" value={member.discordUserId} aria-describedby={described} onChange={(event) => setMember({ ...member,discordUserId: event.target.value })} /></label>}{error&&<p id={errorId} className="inline-messages error" role="alert" tabIndex={-1}>{error}</p>}<div className="dialog-actions">{secondaryAction}<button className="primary-button" type="submit" disabled={busy}>{busy? "Adding…":"Add member"}</button></div></form>;
}

function AddMemberDialog({ open,initialMode="member",members,attendanceEnabled,timeZone,onClose,onAdded }: { open: boolean; initialMode?: "member"|"import"; members: RosterMember[]; attendanceEnabled: boolean; timeZone?: string; onClose: () => void; onAdded: () => Promise<void>; }) {
  const [busy,setBusy]=useState(false); const entryMode=initialMode; const dialog=useRef<HTMLDivElement>(null);
  useModalFocus(dialog,open,busy,onClose);
  if(!open) return null;
  return <div className="dialog-backdrop"><div className="member-dialog roster-member-dialog" role="dialog" aria-modal="true" aria-labelledby="add-member-title" tabIndex={-1} ref={dialog}><div className="dialog-heading"><div><h2 id="add-member-title">{entryMode==="member"? "Add roster member":"Import roster"}</h2><p>{entryMode==="member"? "Add one person to the roster.":"Upload a CSV file or paste spreadsheet rows, preview every change, then confirm."}</p></div><button type="button" aria-label={entryMode==="member"? "Close add member dialog":"Close roster import"} disabled={busy} onClick={onClose}>×</button></div>{entryMode==="member"? <AddMemberForm idPrefix="add-member" members={members} attendanceEnabled={attendanceEnabled} timeZone={timeZone} onBusyChange={setBusy} onAdded={async () => { await onAdded(); onClose(); }} />:<div className="embedded-roster-import"><RosterImportPanel embedded members={members} onImported={async () => { await onAdded(); onClose(); }} /></div>}</div></div>;
}

export function EditMemberDialog({ member,labelData,attendanceEnabled,timeZone="UTC",onClose,onSaved,onDeleted,onIdChanged }: { member?: RosterMember; labelData?: LabelData; attendanceEnabled: boolean; timeZone?: string; onClose: () => void; onSaved: () => Promise<void>; onDeleted?: () => void; /** The member's ID was changed: a page addressed by the ID moves to the new one instead of reloading. */ onIdChanged?: (memberId: string) => void; }) {
  const [memberIdText,setMemberIdText]=useState(member?.memberId??"");
  const [firstName,setFirstName]=useState(member?.firstName??""); const [lastName,setLastName]=useState(member?.lastName??""); const [email,setEmail]=useState(member?.email??""); const storedStart=member?.attendanceRequiredFrom||""; const addedDay=rosterAddedDate(member?.rosterAddedAt,timeZone); const effectiveStart=storedStart||addedDay||organizationToday(timeZone); const [requiredFrom,setRequiredFrom]=useState(effectiveStart); const [customStart,setCustomStart]=useState(false); const [active,setActive]=useState(Boolean(member?.active)); const [error,setError]=useState(""); const [busy,setBusy]=useState(false); const dialog=useRef<HTMLDivElement>(null);
  useEffect(() => { setMemberIdText(member?.memberId??""); setFirstName(member?.firstName??""); setLastName(member?.lastName??""); setEmail(member?.email??""); setRequiredFrom(effectiveStart); setCustomStart(false); setActive(Boolean(member?.active)); setError(""); setBusy(false); },[member]);
  const escape=useRef<() => void>(onClose);
  useModalFocus(dialog,Boolean(member),busy,() => escape.current());
  const errorFocus=useErrorFocus("edit-member-error");
  // The details already saved by this dialog when only the attendance start date failed: a retry sends just the date.
  const detailsSaved=useRef<string | undefined>(undefined);
  useEffect(() => { detailsSaved.current=undefined; },[member]);
  if(!member) return null;
  const selected=member;
  const newId=memberIdText.trim(); const idChanged=newId!==selected.memberId;
  // Changing the ID (N34) asks first. An ID that used to be another member's is refused by the server until the Admin
  // agrees to take it over, which is asked once more with that member's name.
  async function saveDetails(body: Record<string,unknown>) {
    const path=`/admin/members/${encodeURIComponent(selected.id)}`;
    try { await api(path,{ method: "PATCH",body: JSON.stringify(body) }); }
    catch(caught) {
      if(!(caught instanceof ApiError)||caught.code!=="member_id_was_anothers"||!window.confirm(`${caught.message} Give ${newId} to ${firstName} ${lastName} anyway?`)) throw caught;
      await api(path,{ method: "PATCH",body: JSON.stringify({ ...body,takeFormerId: true }) });
    }
  }
  // The ID change already reached the server (only the attendance start date failed): the page must follow the new ID
  // however the dialog is left.
  const idSaved=() => idChanged&&detailsSaved.current!==undefined;
  const leave=() => { if(idSaved()&&onIdChanged) onIdChanged(newId); onClose(); };
  escape.current=leave;
  async function submit(event: FormEvent) { event.preventDefault(); if(idChanged&&!idSaved()&&!window.confirm(`Change ${selected.firstName} ${selected.lastName}'s member ID from ${selected.memberId} to ${newId}? Kiosks use the new ID after their next sync. ${selected.memberId} keeps working for scans and roster files until you give it to someone else.`)) return; setError(""); setBusy(true); try { const details={ firstName,lastName,email: email||null,active,...(idChanged? { memberId: newId }:{}) }; const body=JSON.stringify(details); await saveInTwoSteps(detailsSaved,body,() => saveDetails(details),attendanceEnabled&&customStart&&requiredFrom&&requiredFrom!==storedStart? () => api(`/admin/attendance/members/${encodeURIComponent(newId)}`,{ method:"PATCH",body:JSON.stringify({ attendanceRequiredFrom:requiredFrom,expected:storedStart||null }) }):undefined,(message) => `The member's details were saved, but the attendance start date was not: ${message} Save again to retry only the date.`); if(idChanged&&onIdChanged) onIdChanged(newId); else await onSaved(); onClose(); } catch(caught) { setError((caught as Error).message); errorFocus(); } finally { setBusy(false); } }
  async function memberAction(action: "status"|"delete") {
    if(busy) return;
    if(action==="delete"&&!window.confirm(`Permanently delete ${selected.firstName} ${selected.lastName}? This is available only when they have no attendance history.`)) return;
    setError(""); setBusy(true);
    try {
      await api(`/admin/members/${encodeURIComponent(selected.id)}`,action==="delete"?{ method:"DELETE",body:JSON.stringify({ confirmation:`DELETE MEMBER ${selected.memberId}` }) }:{ method:"PATCH",body:JSON.stringify({ active:!selected.active }) });
      if(action==="delete"&&onDeleted) onDeleted(); else await onSaved();
      onClose();
    } catch(caught) { setError((caught as Error).message); errorFocus(); }
    finally { setBusy(false); }
  }
  return <div className="dialog-backdrop"><div className="member-dialog roster-member-dialog" role="dialog" aria-modal="true" aria-labelledby="edit-member-title" tabIndex={-1} ref={dialog}><form onSubmit={submit}><div className="dialog-heading"><div><h2 id="edit-member-title">Edit roster member</h2><p>{selected.memberId}</p></div><button type="button" aria-label="Close member editor" disabled={busy} onClick={leave}>×</button></div><label htmlFor="edit-member-id">Member ID<input id="edit-member-id" required maxLength={80} value={memberIdText} aria-describedby={idChanged? "edit-member-id-note":error? "edit-member-error":undefined} onChange={(event) => setMemberIdText(event.target.value)} /></label>{idChanged&&newId&&<p id="edit-member-id-note" className="edit-member-id-note">Kiosks use the new ID after their next sync. {selected.memberId} keeps working for scans and roster files until you give it to someone else.</p>}<div className="form-grid"><label htmlFor="edit-member-first-name">First name<input id="edit-member-first-name" required value={firstName} aria-describedby={error? "edit-member-error":undefined} onChange={(event) => setFirstName(event.target.value)} /></label><label htmlFor="edit-member-last-name">Last name<input id="edit-member-last-name" required value={lastName} aria-describedby={error? "edit-member-error":undefined} onChange={(event) => setLastName(event.target.value)} /></label></div><label htmlFor="edit-member-email">Email <span>(optional)</span><input id="edit-member-email" type="email" value={email} aria-describedby={error? "edit-member-error":undefined} onChange={(event) => setEmail(event.target.value)} /></label>{attendanceEnabled&&<AttendanceStartField idPrefix="edit-member" summary={storedStart? readableDay(storedStart):addedDay? `${readableDay(addedDay)} (when they were added to the roster)`:"When they were added to the roster"} value={requiredFrom} custom={customStart} onCustomChange={(checked) => { setCustomStart(checked); setRequiredFrom(effectiveStart); }} onValueChange={setRequiredFrom} />}<label className="checkbox-field"><input type="checkbox" checked={active} onChange={(event) => setActive(event.target.checked)} /> Active roster member</label><QuickMemberLabels memberId={selected.id} externalMemberId={selected.memberId} memberName={`${selected.firstName} ${selected.lastName}`} data={labelData} onApplied={onSaved} />{error&&<p id="edit-member-error" className="inline-messages error" role="alert" tabIndex={-1}>{error}</p>}<div className="dialog-actions"><button type="button" disabled={busy} onClick={leave}>Cancel</button><button className="primary-button" type="submit" disabled={busy}>{busy? "Saving…":"Save member"}</button></div><div className="member-lifecycle-actions" role="group" aria-label="Member actions"><button className="ui-button" type="button" disabled={busy} onClick={() => void memberAction("status")}>{selected.active? "Deactivate member":"Activate member"}</button><button className="ui-button ui-button--danger" type="button" disabled={busy} onClick={() => void memberAction("delete")}>Delete member</button></div></form></div></div>;
}

export function RosterPage({ role, attendanceEnabled = true, timeZone }: { role: "admin"|"operator"; attendanceEnabled?: boolean; timeZone?: string }) {
  const { path,navigate }=usePath();
  const [walkthroughReady,setWalkthroughReady]=useState(false);
  const [members,setMembers]=useState<RosterMember[]>([]); const [labelData,setLabelData]=useState<LabelData>(); const [labelFilter,setLabelFilter]=useState(()=>new URLSearchParams(window.location.search).get("label")??""); const [discordConfigured,setDiscordConfigured]=useState(false); const [notice,setNotice]=useState("Loading roster…"); const [addOpen,setAddOpen]=useState(false); const [addMode,setAddMode]=useState<"member"|"import">("member"); const [editing,setEditing]=useState<RosterMember>(); const [bulkMode,setBulkMode]=useState(false); const [labelImportOpen,setLabelImportOpen]=useState(false); const [selectedIds,setSelectedIds]=useState<string[]>([]); const [query,setQuery]=useState(""); const [scope,setScope]=useState<"active"|"all">(()=>new URLSearchParams(window.location.search).get("scope")==="all"?"all":"active"); const [reenroll,setReenroll]=useState<ReenrollSuggestions>(); // "Re-enroll suggested" is a Show choice of its own: active members whose fingerprint should be enrolled again.
  const [fingerprintFilter,setFingerprintFilter]=useState(()=>new URLSearchParams(window.location.search).get("show")==="reenroll"?"reenroll":"");
  const [attendance,setAttendance]=useState<ReturnType<typeof defaultRosterRates>>(); const [attendanceError,setAttendanceError]=useState(false); const [attendanceLoading,setAttendanceLoading]=useState(attendanceEnabled);
  async function loadAttendance() { setAttendanceLoading(true); setAttendanceError(false); try { const result=await loadReportAttendance(api,{ roster: "all", useBaseline: true, detail: "summary" }); setAttendance(defaultRosterRates(result)); } catch { setAttendanceError(true); } finally { setAttendanceLoading(false); } }
  useEffect(() => { if(attendanceEnabled) void loadAttendance(); else setAttendanceLoading(false); },[attendanceEnabled]);
  function attendanceLabel(id: string) { if(!attendanceEnabled) return "Not enabled"; if(attendanceLoading) return "Loading\u2026"; if(attendanceError) return "Unavailable"; const value=attendance?.rates[id]; if(!value||!value.complete) return "Unavailable"; const policies=(value.currentCompliances??[value.currentCompliance]).map(policyResultText).join(" · "); return `Overall: ${attendanceRateText(value.regularAttendance.rate)}${policies?` · ${policies}`:""}`; }
  const [caseConflicts, setCaseConflicts] = useState<string[][]>([]);
  useDashboardLoadingOverlay(notice==="Loading roster…","Loading roster…");
  async function load(message="") {
    const [result,labels,attendanceSettings]=await Promise.all([
      api<{ members: RosterMember[]; discordConfigured?: boolean; memberIdCaseConflicts?: string[][] }>("/admin/members"),
      api<LabelData>("/labels"),
      attendanceEnabled?api<{ members:{ memberId:string;attendanceRequiredFrom?:string|null }[] }>("/admin/attendance/members"):Promise.resolve({members:[]}),
    ]);
    // One request for every flag, in parallel with the roster rather than per member. A failure shows no flags.
    if(attendanceEnabled) void loadReenrollSuggestions().then(setReenroll,() => setReenroll(undefined));
    const attendanceByMember=new Map(attendanceSettings.members.map((item)=>[item.memberId,item.attendanceRequiredFrom]));
    setMembers(result.members.map((member)=>attendanceEnabled?{...member,attendanceRequiredFrom:attendanceByMember.get(member.memberId)??null}:member)); setLabelData(labels); setDiscordConfigured(Boolean(result.discordConfigured)); setCaseConflicts(result.memberIdCaseConflicts ?? []); setNotice(message); setWalkthroughReady(true); if(message) void loadAttendance();
  }
  useEffect(() => { void load().catch((error: Error) => setNotice(error.message)); },[role]);
  useEffect(() => { setSelectedIds([]); }, [query, scope, labelFilter, fingerprintFilter]);
  const selectedMembers=members.filter((member) => selectedIds.includes(member.id));
  const reenrollIds=new Set(reenroll?.members.map((member) => member.rosterId));
  const normalized=query.trim().toLocaleLowerCase(); const shown=members.filter((member) => (scope==="all"||member.active)&&(fingerprintFilter!=="reenroll"||!attendanceEnabled||reenrollIds.has(member.id))&&(!normalized||`${member.firstName} ${member.lastName} ${member.email??""} ${member.memberId} ${member.discordUserId??""}`.toLocaleLowerCase().includes(normalized))&&(!labelFilter||Boolean(labelData&&labelsForMember(labelData,member.id).some((label)=>label.id===labelFilter))));
  return <div className="page-stack roster-page" data-walkthrough-page="roster" data-walkthrough-ready={walkthroughReady ? "true" : undefined} tabIndex={-1}><section className="page-stack" aria-labelledby="roster-title"><div className="page-intro"><h1 id="roster-title">Roster</h1><p>{attendanceEnabled ? "Find member records, review roster status, and open complete attendance history." : "Manage the shared member identities and labels used by Core and every optional module."}</p></div>{notice&&<p className="setup-status" role="status">{notice}</p>}{caseConflicts.length>0&&<div className="ui-status roster-case-conflicts" data-tone="warning" role="status"><strong>Member IDs that differ only by case</strong><p>Member IDs ignore case, so these can't be told apart when someone types one at a kiosk or in Discord: only an exact match finds them. Check which record is the real one and deactivate the other.</p><ul>{caseConflicts.map((ids)=><li key={ids.join("|")}>{ids.join(" and ")}</li>)}</ul></div>}<section className="task-card roster-directory" aria-labelledby="roster-directory-title"><div className="panel-heading"><div><h2 id="roster-directory-title">Roster members</h2><p>{shown.length} shown</p></div>{role==="admin"&&<div className="roster-actions" data-walkthrough="roster-actions"><button className="primary-button" type="button" onClick={() => { setAddMode("member"); setAddOpen(true); }}>Add member</button><ImportMenu onMembers={() => { setAddMode("import"); setAddOpen(true); }} onLabels={() => setLabelImportOpen(true)} /><button className="ui-button" data-walkthrough="roster-bulk" type="button" aria-pressed={bulkMode} onClick={() => { setBulkMode((value) => !value); setSelectedIds([]); }}>{bulkMode ? "Exit bulk edit" : "Bulk edit"}</button></div>}</div><div className="roster-filters" data-walkthrough="roster-filters"><label>Search roster<input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Name, email, or member ID" /></label><label><span className="roster-filter-label"><svg className="roster-filter-icon" aria-hidden="true" viewBox="0 0 24 24"><path d="M4 6h16M7 12h10M10 18h4" /></svg>Show</span><select value={fingerprintFilter||scope} onChange={(event) => { const value=event.target.value; setFingerprintFilter(value==="reenroll"?"reenroll":""); setScope(value==="all"?"all":"active"); }}><option value="active">Active members</option><option value="all">All members</option>{attendanceEnabled&&<option value="reenroll">Re-enroll suggested{reenroll?` (${reenroll.members.length})`:""}</option>}</select></label><label>Label<select value={labelFilter} onChange={(event) => setLabelFilter(event.target.value)}><option value="">All labels</option>{labelData?.labels.filter((label)=>label.active).map((label)=><option key={label.id} value={label.id}>{label.name}</option>)}</select></label></div>{attendanceEnabled&&(attendanceLoading || attendanceError) && <p className="roster-attendance-help" role="status">{attendanceLoading ? "Loading attendance rates…" : "Attendance rates could not be loaded."}</p>}{attendanceEnabled&&attendanceError&&<button className="ui-button" type="button" onClick={() => void loadAttendance()}>Retry attendance rates</button>}<div className="roster-bulk-layout" data-bulk={bulkMode ? "true" : undefined}><div className="roster-bulk-main"><div className="roster-table-scroll" data-walkthrough="roster-list"><div className="roster-list" role="table" aria-label="Roster members"><div className={`roster-row header${discordConfigured? " with-discord":""}${bulkMode ? " bulk-selecting" : ""}`} role="row">{bulkMode && <span role="columnheader"><SelectAllShown shown={shown} selectedIds={selectedIds} onSelectionChange={setSelectedIds} /></span>}<span role="columnheader">Name</span><span role="columnheader">Member ID</span>{discordConfigured&&<span className="roster-discord-id" role="columnheader">Discord ID</span>}<span role="columnheader">Attendance</span><span className="roster-action-cell" role="columnheader">Actions</span></div>{shown.map((current) => <div className={`roster-row${discordConfigured? " with-discord":""}${bulkMode ? " bulk-selecting" : ""}`} role="row" key={current.id}>{bulkMode && <span role="cell"><label className="checkbox-field bulk-select-label"><input className="ui-checkbox" type="checkbox" aria-label={`Select ${current.firstName} ${current.lastName} (${current.memberId})`} checked={selectedIds.includes(current.id)} onChange={(event) => setSelectedIds((old) => event.target.checked ? [...old, current.id] : old.filter((id) => id !== current.id))} /></label></span>}<span className="roster-identity" role="cell"><RouteLink href={`/roster/${encodeURIComponent(current.memberId)}`} currentPath={path} navigate={navigate} className="member-link"><strong>{current.firstName} {current.lastName}</strong><small>{current.email||"No email"}</small>{labelData&&<LabelChips className="roster-label-chips" labels={labelsForMember(labelData,current.id)} empty={<small>No labels</small>} />}</RouteLink>{!current.active&&<span className="ui-status" data-tone="neutral">Inactive</span>}{reenroll&&reenrollIds.has(current.id)&&<span className="ui-status roster-reenroll-badge" data-tone="warning" title={reenrollExplanation(reenroll)}>Re-enroll suggested</span>}</span><code className="roster-member-id" role="cell">{current.memberId}</code>{discordConfigured&&<code className="roster-discord-id" role="cell">{current.discordUserId||"Not linked"}</code>}<span className="roster-attendance-rate" role="cell">{attendanceLabel(current.id)}</span><span className="roster-action-cell" role="cell">{role==="admin"&&<button className="ui-button member-pencil-button" type="button" aria-label={`Edit ${current.firstName} ${current.lastName}`} onClick={() => setEditing(current)}><MemberPencil /></button>}</span></div>)}</div></div>{shown.length===0&&(members.length===0&&walkthroughReady? <div className="empty-state roster-empty-state"><h3>No members yet</h3><p>{role==="admin"? "Add members one at a time, or import a CSV file from your spreadsheet.":"An Admin adds members to the roster."}</p>{role==="admin"&&<div className="roster-actions"><button className="primary-button" type="button" onClick={() => { setAddMode("member"); setAddOpen(true); }}>Add member</button><button className="ui-button" type="button" onClick={() => { setAddMode("import"); setAddOpen(true); }}>Import CSV</button></div>}</div>:<p className="empty-state">No roster members match these filters.</p>)}</div>{bulkMode && <BulkRosterActions selected={selectedMembers} showingInactive={scope==="all"} labels={labelData} onClear={() => setSelectedIds([])} onShowInactive={() => setScope("all")} onApplied={async (message) => { setSelectedIds([]); await load(message); }} />}</div></section></section><AddMemberDialog open={addOpen} initialMode={addMode} onClose={() => setAddOpen(false)} members={members} attendanceEnabled={attendanceEnabled} timeZone={timeZone} onAdded={() => load("Roster member added.")} /><EditMemberDialog member={editing} labelData={labelData} attendanceEnabled={attendanceEnabled} timeZone={timeZone} onClose={() => setEditing(undefined)} onSaved={() => load("Roster member updated.")} /><LabelImportDialog open={labelImportOpen} data={labelData} onClose={() => setLabelImportOpen(false)} onApplied={() => load("Label records updated.")} /></div>;
}

/** Header menu that groups the two spreadsheet imports: roster members and label changes. */
function ImportMenu({ onMembers,onLabels }: { onMembers: () => void; onLabels: () => void; }) {
  const [open,setOpen]=useState(false); const root=useRef<HTMLDivElement>(null); const trigger=useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if(!open) return;
    window.requestAnimationFrame(() => root.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus());
    const outside=(event: PointerEvent) => { if(!root.current?.contains(event.target as Node)) setOpen(false); };
    const key=(event: KeyboardEvent) => {
      if(event.key==="Escape") { setOpen(false); trigger.current?.focus(); return; }
      if(event.key!=="ArrowDown"&&event.key!=="ArrowUp") return;
      const items=Array.from(root.current?.querySelectorAll<HTMLElement>('[role="menuitem"]')??[]); const index=items.indexOf(document.activeElement as HTMLElement);
      event.preventDefault(); items[(index+(event.key==="ArrowDown"?1:items.length-1))%items.length]?.focus();
    };
    document.addEventListener("pointerdown",outside); document.addEventListener("keydown",key);
    return () => { document.removeEventListener("pointerdown",outside); document.removeEventListener("keydown",key); };
  },[open]);
  const choose=(action: () => void) => { setOpen(false); trigger.current?.focus(); action(); };
  return <div className="roster-import-menu" ref={root}><button ref={trigger} className="ui-button" type="button" aria-haspopup="menu" aria-expanded={open} aria-controls="roster-import-menu" onClick={() => setOpen((value) => !value)}>Import <span aria-hidden="true">▾</span></button>{open&&<div className="roster-import-menu-list" id="roster-import-menu" role="menu" aria-label="Import"><button type="button" role="menuitem" onClick={() => choose(onMembers)}>Members from CSV</button><button type="button" role="menuitem" onClick={() => choose(onLabels)}>Labels from CSV</button></div>}</div>;
}

function LabelImportDialog({ open,data,onClose,onApplied }: { open: boolean; data?: LabelData; onClose: () => void; onApplied: () => Promise<void>; }) {
  const dialog=useRef<HTMLDivElement>(null);
  useModalFocus(dialog,open,false,onClose);
  if(!open) return null;
  return <div className="dialog-backdrop"><div className="member-dialog roster-member-dialog label-import-dialog" role="dialog" aria-modal="true" aria-labelledby="label-import-dialog-title" tabIndex={-1} ref={dialog}><div className="dialog-heading"><div><h2 id="label-import-dialog-title">Import labels from CSV</h2><p>Add or remove labels for many members at once. Every change is previewed before it is applied.</p></div><button type="button" aria-label="Close label import" onClick={onClose}>×</button></div><LabelCsvImport data={data} onApplied={onApplied} /></div></div>;
}

export function MemberPencil() { return <svg aria-hidden="true" viewBox="0 0 24 24"><path d="m16 3 5 5-12 12-6 1 1-6L16 3Zm-3 3 5 5" /></svg>; }
