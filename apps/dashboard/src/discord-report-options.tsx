import { useState } from "react";
import { createPortal } from "react-dom";
import { ReportChoiceFilter } from "./report-filter-popover";

export type DiscordReportOptions = { present: boolean; absent: boolean; excused: boolean; anomalies: boolean; groupByLabels: boolean; groupLabelIds: string[]; showTimes: boolean; markDiscord: boolean };
export const defaultDiscordReportOptions: DiscordReportOptions = { present: false, absent: false, excused: false, anomalies: true, groupByLabels: false, groupLabelIds: [], showTimes: true, markDiscord: true };
type Label = { id: string; name: string; active?: boolean | number };

const sections = [
  { key: "present", name: "Present", help: "Members who attended" },
  { key: "absent", name: "Absent", help: "Members the meeting was required for who didn't attend" },
  { key: "excused", name: "Excused", help: "Members excused from this meeting" },
  { key: "anomalies", name: "Anomalies", help: "Late arrivals and early departures" },
] as const;

/**
 * The private attendance report's options: its sections, grouping by labels the Admin picks (with the Reports label
 * picker, in a dialog so its form sits outside the settings form) and how much each line says.
 */
export function DiscordReportOptionsFields({ value, labels, onChange }: { value: DiscordReportOptions; labels: Label[]; onChange: (next: DiscordReportOptions) => void }) {
  const [picking, setPicking] = useState(false);
  const names = new Map(labels.map((label) => [label.id, label.name]));
  const set = (patch: Partial<DiscordReportOptions>) => onChange({ ...value, ...patch });
  return <>
    <fieldset className="discord-report-options"><legend>Sections</legend>
      {sections.map((section) => <label className="ui-checkbox" key={section.key}><input className="ui-checkbox" type="checkbox" checked={value[section.key]} onChange={(event) => set({ [section.key]: event.target.checked })} /><span>{section.name} <small className="field-help">{section.help}</small></span></label>)}
      {!sections.some((section) => value[section.key]) && <p className="ui-status" data-tone="warning" role="status">With no section chosen, no report is sent.</p>}
    </fieldset>
    <fieldset className="discord-report-options"><legend>Grouping</legend>
      <label className="ui-checkbox"><input className="ui-checkbox" type="checkbox" checked={value.groupByLabels} onChange={(event) => set({ groupByLabels: event.target.checked })} /><span>Group by label</span></label>
      {value.groupByLabels && <div className="discord-report-labels">
        <ul className="discord-report-label-chips" aria-label="Labels to group by">{value.groupLabelIds.map((id) => <li className="label-chip discord-report-label-chip" key={id}>{names.get(id) ?? "Unavailable label"}<button type="button" aria-label={`Remove ${names.get(id) ?? "unavailable label"}`} onClick={() => set({ groupLabelIds: value.groupLabelIds.filter((item) => item !== id) })}>×</button></li>)}</ul>
        <button type="button" onClick={() => setPicking(true)}>{value.groupLabelIds.length ? "Add or remove labels…" : "Add labels…"}</button>
        <p className="field-help">Members appear under each chosen label they hold. Anyone with none of them is listed under <b>Other</b>.</p>
      </div>}
    </fieldset>
    <fieldset className="discord-report-options"><legend>Details for each person</legend>
      <label className="ui-checkbox"><input className="ui-checkbox" type="checkbox" checked={value.showTimes} onChange={(event) => set({ showTimes: event.target.checked })} /><span>Show check-in and check-out times</span></label>
      <label className="ui-checkbox"><input className="ui-checkbox" type="checkbox" checked={value.markDiscord} onChange={(event) => set({ markDiscord: event.target.checked })} /><span>Mark Discord check-ins</span></label>
      <p className="field-help">With both off, the report lists names and member IDs only.</p>
    </fieldset>
    {picking && createPortal(<div className="dialog-backdrop" onClick={(event) => { if (event.target === event.currentTarget) setPicking(false); }}><section className="ui-dialog report-filter-popover discord-report-label-picker" role="dialog" aria-modal="true" aria-label="Labels to group by">
      <ReportChoiceFilter title="Labels" noun="label" showMatch={false} options={labels.map((label) => ({ id: label.id, name: label.name, note: label.active === false || label.active === 0 ? "Retired" : undefined }))} missingIds={value.groupLabelIds.filter((id) => !names.has(id))} missingName="Unavailable label" selected={value.groupLabelIds} match="any" onApply={(ids) => { set({ groupLabelIds: ids }); setPicking(false); }} />
      <div className="dialog-actions"><button type="button" onClick={() => setPicking(false)}>Cancel</button></div>
    </section></div>, document.querySelector(".app") ?? document.body)}
  </>;
}
