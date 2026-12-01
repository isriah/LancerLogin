import { useEffect, useState } from "react";
import { api } from "./dashboard-api";
import { labelChangesTemplateCsv, labelsForMember, parseLabelChangesCsv, type LabelData } from "./member-labels";
import { InfoHeading } from "./info-tip";
import { LabelChips } from "./label-chip";
import { DiscordSyncReminder } from "./labels-page";
import { policyResultText, type ReportCompliance } from "./report-attendance";
import { DateInput } from "./date-input";

type Change = { memberId: string; label: string; action: "add" | "remove"; effectiveDate: string };
type Preview = { changes: Change[]; impact: { memberId: string; beforeRate: number | null; afterRate: number | null; beforePolicies: ReportCompliance[]; afterPolicies: ReportCompliance[]; affectedCompletedMeetings: number }[]; previewToken: string };
const policyListText = (items: ReportCompliance[]) => items.length ? items.map(policyResultText).join("; ") : "No assigned policy";
const memberText = (memberId: string, names?: Map<string, string>) => names?.get(memberId) ? `${names.get(memberId)} (${memberId})` : memberId;
const singleName = (memberId: string, name?: string) => name?.trim() ? new Map([[memberId, name.trim()]]) : undefined;
const dateHelp = "Blank uses today in the organization time zone.";
function downloadTemplate() {
  const url = URL.createObjectURL(new Blob([labelChangesTemplateCsv], { type: "text/csv;charset=utf-8" })); const link = document.createElement("a");
  link.href = url; link.download = "label-changes-template.csv"; document.body.append(link); link.click(); link.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 0);
}
function LabelPreview({ preview, busy, names, onBack, onApply }: { preview: Preview; busy: boolean; names?: Map<string, string>; onBack: () => void; onApply: () => void }) {
  return <section className="label-change-preview" aria-labelledby="label-preview-title"><h3 id="label-preview-title">Review dated label changes</h3><div className="table-scroll"><table className="data-table"><thead><tr><th scope="col">Member</th><th scope="col">Label</th><th scope="col">Action</th><th scope="col">Effective</th></tr></thead><tbody>{preview.changes.map((change, index) => <tr key={change.memberId + ":" + change.label + ":" + index}><td>{memberText(change.memberId, names)}</td><td>{change.label}</td><td>{change.action}</td><td>{change.effectiveDate}</td></tr>)}</tbody></table></div><p>Historical impact for {preview.impact.length} member records.</p><ul className="compact-list">{preview.impact.map((item) => <li key={item.memberId}><strong>{memberText(item.memberId, names)}</strong>: Overall rate {item.beforeRate===null?"N/A":String(item.beforeRate)+"%"} to {item.afterRate===null?"N/A":String(item.afterRate)+"%"}; policies {policyListText(item.beforePolicies ?? [])} to {policyListText(item.afterPolicies ?? [])}; {item.affectedCompletedMeetings} completed meetings change eligibility</li>)}</ul><div className="dialog-actions"><button className="ui-button" type="button" disabled={busy} onClick={onBack}>Back</button><button className="ui-button ui-button--primary" type="button" disabled={busy} onClick={onApply}>Apply label changes</button></div></section>;
}
/** Names of linked labels touched by applied changes, whose Discord roles may now be out of date. */
export const linkedLabelNames = (changes: { label: string }[], data?: LabelData) => [...new Set(changes.map((change) => change.label.toLocaleLowerCase()))].flatMap((name) => data?.labels.filter((label) => label.discordLinked && label.name.toLocaleLowerCase() === name).map((label) => label.name) ?? []);
function useLabelChanges(onApplied: () => Promise<void>, data?: LabelData) {
  const [linked, setLinked] = useState<string[]>([]);
  const [pending, setPending] = useState<Change[]>([]);
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  async function prepare(changes: Change[]) { setBusy(true); setNotice(""); try { const result = await api<Preview>("/labels/membership/preview", { method: "POST", body: JSON.stringify({ changes }) }); setPending(result.changes); setPreview(result); } catch (error) { setNotice((error as Error).message); } finally { setBusy(false); } }
  async function apply() { if (!preview) return; setBusy(true); try { await api("/labels/membership/apply", { method: "POST", body: JSON.stringify({ changes: pending, previewToken: preview.previewToken }) }); setPreview(undefined); await onApplied(); setNotice(String(pending.length) + " dated label changes applied."); setLinked(linkedLabelNames(pending, data)); } catch (error) { setPreview(undefined); setNotice((error as Error).message); } finally { setBusy(false); } }
  return { preview, setPreview, busy, notice, setNotice, prepare, apply, linked };
}
export function QuickMemberLabels({ memberId, externalMemberId, memberName, data, onApplied }: { memberId: string; externalMemberId: string; memberName?: string; data?: LabelData; onApplied: () => Promise<void> }) {
  const current = data ? labelsForMember(data, memberId) : [];
  const currentIds = current.map((label) => label.id);
  const [selected, setSelected] = useState<string[]>(currentIds);
  const [editing, setEditing] = useState(false);
  const [effectiveDate, setEffectiveDate] = useState("");
  const state = useLabelChanges(onApplied, data);
  useEffect(() => { setSelected(currentIds); setEditing(false); setEffectiveDate(""); state.setPreview(undefined); }, [memberId, data]);
  const changes = data?.labels.filter((label) => selected.includes(label.id) !== currentIds.includes(label.id)).map((label) => ({ memberId: externalMemberId, label: label.name, action: (selected.includes(label.id) ? "add" : "remove") as Change["action"], effectiveDate })) ?? [];
  return <section className="quick-member-labels" aria-labelledby="quick-labels-title"><div className="quick-label-heading"><div><h3 id="quick-labels-title">Member labels</h3><p className="quick-label-current">Current labels: <LabelChips labels={current} empty="None" /></p></div><button className="ui-button" type="button" aria-expanded={editing} aria-controls="quick-label-options" onClick={() => setEditing((value) => !value)}>{editing ? "Done" : "Change labels"}</button></div>{editing && <div id="quick-label-options" className="quick-label-options">{data?.labels.filter((label) => label.active || currentIds.includes(label.id)).map((label) => <label className="checkbox-field" key={label.id}><input type="checkbox" checked={selected.includes(label.id)} onChange={(event) => { setSelected((old) => event.target.checked ? [...old, label.id] : old.filter((id) => id !== label.id)); state.setPreview(undefined); }} />{label.name}</label>)}<label>Effective date <span>(optional)</span><DateInput value={effectiveDate} onChange={(event) => { setEffectiveDate(event.target.value); state.setPreview(undefined); }} /><small>{dateHelp}</small></label></div>}{state.notice && <p className="ui-status" role="status">{state.notice}</p>}<DiscordSyncReminder labels={state.linked} />{editing && <button className="ui-button" type="button" disabled={state.busy || !changes.length} onClick={() => void state.prepare(changes)}>Preview label changes</button>}{state.preview && <LabelPreview preview={state.preview} busy={state.busy} names={singleName(externalMemberId, memberName)} onBack={() => state.setPreview(undefined)} onApply={() => void state.apply()} />}</section>;
}
export function LabelCsvImport({ data, onApplied }: { data?: LabelData; onApplied: () => Promise<void> }) {
  const [csv, setCsv] = useState("memberId,label\n");
  const state = useLabelChanges(onApplied, data);
  return <section className="task-card ui-card member-labels-panel" aria-labelledby="label-import-title"><InfoHeading id="label-import-title" info="Import label changes separately from roster records. Required columns: memberId,label. Optional action defaults to add and optional effectiveDate defaults to today in the organization time zone. Header case, spaces, underscores, hyphens and dots are ignored, and id, Student ID, Label name, Effective date and Date are accepted. Review the resolved values before applying.">Bulk label changes</InfoHeading>{state.notice && <p className="ui-status" role="status">{state.notice}</p>}<DiscordSyncReminder labels={state.linked} /><button className="ui-button" type="button" onClick={downloadTemplate}>Download template</button><label className="file-picker">Label changes CSV file<input type="file" accept=".csv,text/csv" onChange={(event) => { const file = event.target.files?.[0]; if (file) void file.text().then(setCsv).catch(() => state.setNotice("Could not read CSV file.")); }} /></label><label>CSV contents<textarea className="code-textarea" rows={5} value={csv} onChange={(event) => setCsv(event.target.value)} /></label><button className="ui-button ui-button--primary" type="button" disabled={state.busy} onClick={() => { try { void state.prepare(parseLabelChangesCsv(csv)); } catch (error) { state.setNotice((error as Error).message); } }}>Preview CSV import</button>{state.preview && <LabelPreview preview={state.preview} busy={state.busy} onBack={() => state.setPreview(undefined)} onApply={() => void state.apply()} />}</section>;
}
