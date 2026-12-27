import { useMemo, useRef, useState } from "react";
import { dashboardActivityEvents, defaultDashboardActivity } from "../../../packages/shared/src/report-dashboard-activity.ts";
import { dashboardWidgetShapes, fitDashboardShape, maxDashboardLinks, maxDashboardNoteLength, maxDashboardResults, type DashboardGroup, type DashboardLink, type DashboardMeasure, type DashboardWidgetType } from "../../../packages/shared/src/report-dashboard.ts";
import { DateInput } from "./date-input";
import { useModalFocus } from "./modal-focus";
import { baselinePeriodText, baselineStarted, definitionBaseline } from "./report-baselines";
import { installationToday, reportColumnFilterText, reportPeriodChoice, reportPeriodFromChoice, reportPeriodOptionsFor } from "./report-view";
import { cloneReportDefinition, moduleFilterSelection, reportColumnId, reportColumnLabel, type ReportCatalog, type ReportColumn, type ReportDataset, type ReportDefinition, type SavedReport } from "./saved-reports";
import { activityChoices, cleanText, contentWidgetTypes, dashboardSources, dataWidgetTypes, groupFields, hasLastYear, hasPreviousPeriod, linkTarget, measureFields, narrowMemberDefinition, sourceDataset, startingPoints, widgetDefinition, widgetSourceDefinition, widgetTypeInfo, type StartingPoint, type Widget } from "./report-dashboard-model";
import { WidgetBody, type WidgetContext } from "./report-dashboard-widgets";

type Calculate = "count" | "total" | "average";
type Draft = {
  id: string; type: DashboardWidgetType; title: string; width: number; height: number; source: string; definition: ReportDefinition | undefined;
  calculate: Calculate; field: string; unit?: "minutes" | "hours"; group: string; bucket: "day" | "week" | "month"; parts: string[]; split: "field" | "numbers";
  order: "top" | "bottom"; limit: string; target: string; compare: boolean; against: "previous" | "last_year";
  text: string; links: DashboardLink[]; events: string[];
};
const reportSource = (id: string) => `report:${id}`; const datasetSource = (id: string) => `dataset:${id}`;
const dated: readonly DashboardWidgetType[] = ["line", "heatmap", "comparison"];
const readUnit = (unit?: string) => unit === "minutes" ? "minutes" as const : unit ? "hours" as const : undefined;

function draftFrom(widget: Widget, catalog: ReportCatalog): Draft {
  const base: Draft = { id: widget.id, type: widget.type, title: widget.title, width: widget.width, height: widget.height, source: "", definition: undefined, calculate: "count", field: "", group: "", bucket: "week", parts: [], split: "field", order: "top", limit: "10", target: "", compare: false, against: "previous", text: "", links: [], events: [] };
  if (widget.type === "note") base.text = widget.text; if (widget.type === "links") base.links = widget.links; if (widget.type === "activity") { base.events = widget.events; base.limit = String(widget.limit); }
  if (!("source" in widget)) return base;
  if (widget.source.type === "report") base.source = reportSource(widget.source.reportId);
  else { const definition = cloneReportDefinition(widget.source.definition); const dataset = sourceDataset(catalog, definition.dataset); if (dataset && dataset.id !== definition.dataset) { definition.dataset = dataset.id; definition.groupBy = [...dataset.groupBy]; } base.definition = definition; base.source = datasetSource(definition.dataset); }
  const measures: DashboardMeasure[] = "measures" in widget ? widget.measures : "measure" in widget ? [widget.measure] : [];
  const first = measures[0]; if (first) { base.calculate = first.calculate; if (first.calculate !== "count") { base.field = first.column.key; base.unit = readUnit(first.column.unit); } }
  const group = "groupBy" in widget ? widget.groupBy : undefined; if (group) { base.group = group.column.key; base.bucket = group.bucket ?? "week"; }
  if (widget.type === "breakdown" && !widget.groupBy) { base.split = "numbers"; base.parts = measures.flatMap((measure) => measure.calculate === "count" ? [] : [measure.column.key]); }
  if ("limit" in widget) base.limit = String(widget.limit); if ("target" in widget && widget.target !== undefined) base.target = String(widget.target);
  if (widget.type === "number") base.compare = widget.compare; if (widget.type === "comparison") base.against = widget.against; if (widget.type === "bar") base.order = widget.order;
  return base;
}

/** What a draft reads: a data source's own definition, or a saved report's. */
function draftSource(draft: Draft, catalog: ReportCatalog, reports: SavedReport[]): { definition?: ReportDefinition; dataset?: ReportDataset } {
  const definition = draft.source.startsWith("report:") ? widgetSourceDefinition({ type: "report", reportId: draft.source.slice(7) }, reports) : draft.definition;
  const dataset = definition && (draft.source.startsWith("report:") ? catalog.datasets.find((item) => item.id === definition.dataset) : sourceDataset(catalog, definition.dataset));
  return { definition, dataset: dataset?.available ? dataset : undefined };
}

/** Keep a draft's choices to ones its source and type can answer, so the form never offers a chart that can't be drawn. */
function settle(draft: Draft, catalog: ReportCatalog, reports: SavedReport[]): Draft {
  const { dataset, definition } = draftSource(draft, catalog, reports); if (!dataset || !definition) return draft; const next = { ...draft };
  if (next.type === "breakdown" && next.calculate === "average") next.calculate = "total";
  if (next.calculate !== "count" && !measureFields(dataset, next.calculate).some((field) => field.id === next.field)) {
    const field = measureFields(dataset, next.calculate)[0] ?? undefined; if (field) { next.field = field.id; next.unit = field.durationUnits ? "hours" : undefined; } else { next.calculate = "count"; next.field = ""; next.unit = undefined; }
  }
  const field = dataset.fields.find((item) => item.id === next.field); next.unit = field?.durationUnits ? next.unit ?? "hours" : undefined;
  const groups = groupFields(dataset, dated.includes(next.type)); if (!groups.some((item) => item.id === next.group)) next.group = groups[0]?.id ?? "";
  if (next.type === "heatmap") next.bucket = "day";
  const totals = measureFields(dataset, "total"); next.parts = next.parts.filter((id) => totals.some((item) => item.id === id)); if (next.split === "numbers" && totals.length < 2) next.split = "field"; if (next.split === "field" && !groups.length) next.split = "numbers";
  if (!hasPreviousPeriod(definition.period)) { next.compare = false; if (hasLastYear(definition.period)) next.against = "last_year"; }
  return next;
}

/** The widget a draft describes, or what is still missing. */
function finish(draft: Draft, catalog: ReportCatalog, reports: SavedReport[]): { widget?: Widget; problem?: string } {
  const title = cleanText(draft.title);
  if (contentWidgetTypes.includes(draft.type)) {
    const base = { id: draft.id, title: title || "Widget", ...fitDashboardShape(draft.type, draft) }, text = cleanText(draft.text, true), limit = Number(draft.limit); const problem = title ? undefined : "Enter a title.";
    if (draft.type === "note") return text ? { widget: { ...base, type: "note", text }, problem } : { problem: "Enter your note." };
    if (draft.type === "links") return draft.links.length ? { widget: { ...base, type: "links", links: draft.links }, problem } : { problem: "Choose at least one page or report." };
    if (!draft.events.length) return { problem: "Choose at least one kind of activity." };
    if (!Number.isInteger(limit) || limit < 1 || limit > maxDashboardResults) return { problem: `Show between 1 and ${maxDashboardResults} entries.` };
    return { widget: { ...base, type: "activity", events: draft.events, limit }, problem };
  }
  const { definition, dataset } = draftSource(draft, catalog, reports);
  if (!definition || !dataset) return { problem: "Choose where the data comes from." };
  if (definition.period.type === "fixed" && (!definition.period.from || !definition.period.to || definition.period.from > definition.period.to)) return { problem: "Choose an end date on or after the start date." };
  const column = (key: string): ReportColumn => { const field = dataset.fields.find((item) => item.id === key); return field?.durationUnits ? { key, unit: draft.unit ?? "hours" } : { key }; };
  const measure: DashboardMeasure = draft.calculate === "count" ? { calculate: "count" } : { calculate: draft.calculate, column: column(draft.field) };
  const groupField = dataset.fields.find((item) => item.id === draft.group); const group: DashboardGroup = { column: { key: draft.group }, ...(groupField?.valueType === "date" ? { bucket: draft.type === "heatmap" ? "day" as const : draft.bucket } : {}) };
  const numbers = draft.type === "breakdown" && draft.split === "numbers"; const parts = draft.parts.map((key): DashboardMeasure => ({ calculate: "total", column: column(key) }));
  const measures = numbers ? parts : [measure]; const grouped = draft.type === "bar" || dated.includes(draft.type) || draft.type === "breakdown" && !numbers;
  if (numbers && (parts.length < 2 || parts.length > 6)) return { problem: "Choose 2 to 6 numbers to compare." };
  if (grouped && !groupField) return { problem: dated.includes(draft.type) ? "This source has no dates to show over time. Choose another source or widget type." : "This source has nothing to group by." };
  const used = draft.type === "table" ? [] : [...measures.flatMap((item) => item.calculate === "count" ? [] : [item.column as ReportColumn]), ...(grouped ? [group.column as ReportColumn] : [])];
  const source = draft.source.startsWith("report:") ? { type: "report" as const, reportId: draft.source.slice(7) } : { type: "dataset" as const, definition: narrowMemberDefinition(catalog, slimColumns(definition, dataset, draft.type), used) };
  const base = { id: draft.id, title: title || "Widget", ...fitDashboardShape(draft.type, draft), source }; const limit = Number(draft.limit), target = Number(draft.target);
  if ((draft.type === "bar" || draft.type === "table") && (!Number.isInteger(limit) || limit < 1 || limit > maxDashboardResults)) return { problem: `Show between 1 and ${maxDashboardResults} results.` };
  if (draft.type === "goal" ? !(target > 0) : draft.type === "bar" && draft.target.trim() !== "" && !(target > 0)) return { problem: "Enter a target above zero." };
  const widget: Widget | undefined = draft.type === "number" ? { ...base, type: "number", measure, compare: draft.compare } : draft.type === "goal" ? { ...base, type: "goal", measure, target }
    : draft.type === "bar" ? { ...base, type: "bar", groupBy: group, measure, order: draft.order, limit, ...(draft.target.trim() ? { target } : {}) } : draft.type === "line" ? { ...base, type: "line", groupBy: group, measure }
    : draft.type === "breakdown" ? { ...base, type: "breakdown", groupBy: numbers ? null : group, measures } : draft.type === "table" ? { ...base, type: "table", limit }
    : draft.type === "heatmap" ? { ...base, type: "heatmap", groupBy: group, measure } : draft.type === "comparison" ? { ...base, type: "comparison", groupBy: group, measure, against: draft.against } : undefined;
  return widget ? { widget, problem: title ? undefined : "Enter a title." } : { problem: "Choose a widget type." };
}
/** Charts never show the definition's columns, so they keep only the first; a table keeps the ones it lists. */
function slimColumns(definition: ReportDefinition, dataset: ReportDataset, type: DashboardWidgetType): ReportDefinition {
  if (type === "table") return definition; const first = { key: dataset.defaultColumns[0]! };
  return { ...definition, columns: [first], sort: { column: first, direction: "asc" } };
}

function newDraft(type: DashboardWidgetType, catalog: ReportCatalog, reports: SavedReport[]): Draft {
  if (contentWidgetTypes.includes(type)) { const offered = new Set(activityChoices(catalog).map((event) => event.id)); return { ...draftFrom({ id: crypto.randomUUID(), type: "note", title: widgetTypeInfo[type].label, width: dashboardWidgetShapes[type].width, height: dashboardWidgetShapes[type].height, text: "" }, catalog), type, events: defaultDashboardActivity.filter((id) => offered.has(id)) }; }
  const sources = dashboardSources(catalog); const dates = (dataset: ReportDataset) => groupFields(dataset, true);
  // A chart over time starts from records that happen on a date, such as meetings, before one where a date is a detail.
  const dataset = (dated.includes(type) ? sources.find((item) => dates(item).some((field) => item.defaultColumns.includes(field.id))) ?? sources.find((item) => dates(item).length) : undefined) ?? sources[0];
  const draft: Draft = { id: crypto.randomUUID(), type, title: widgetTypeInfo[type].label, width: dashboardWidgetShapes[type].width, height: dashboardWidgetShapes[type].height, source: dataset ? datasetSource(dataset.id) : "", definition: dataset && widgetDefinition(catalog, dataset.id, type === "comparison" ? { type: "current_month" } : undefined), calculate: type === "table" ? "count" : "total", field: "", group: "", bucket: "week", parts: [], split: "field", order: "top", limit: "10", target: "", compare: false, against: "previous", text: "", links: [], events: [] };
  return settle(draft, catalog, reports);
}

/** Add or change one widget. Nothing reaches the dashboard until Add widget or Done, or the server until the dashboard is saved. */
export function WidgetDialog({ widget, context, onDone, onCancel }: { widget?: Widget; context: WidgetContext; onDone: (widget: Widget) => void; onCancel: () => void }) {
  const { catalog, reports } = context; const dialog = useRef<HTMLElement>(null); useModalFocus(dialog, true, false, onCancel);
  const [draft, setDraft] = useState<Draft | undefined>(() => widget && settle(draftFrom(widget, catalog), catalog, reports)); const points = useMemo(() => startingPoints(catalog), [catalog]);
  const change = (values: Partial<Draft>) => setDraft((current) => current && settle({ ...current, ...values }, catalog, reports));
  const startFrom = (point: StartingPoint) => setDraft(settle(draftFrom({ ...point.widget, id: crypto.randomUUID() } as Widget, catalog), catalog, reports));
  const result = draft && finish(draft, catalog, reports);
  return <div className="dialog-backdrop"><section ref={dialog} className="ui-dialog dashboard-widget-dialog" role="dialog" aria-modal="true" aria-labelledby="dashboard-widget-title" tabIndex={-1}>
    <div className="dashboard-dialog-heading"><h2 id="dashboard-widget-title">{widget ? `Edit ${widget.title}` : draft ? "Add widget" : "Choose a widget"}</h2><button className="ui-button" type="button" onClick={onCancel}>Cancel</button></div>
    {!draft ? <>
      {points.length > 0 && <><h3>Ready-made</h3><div className="dashboard-choices">{points.map((point) => <button className="dashboard-choice" type="button" key={point.id} onClick={() => startFrom(point)}><strong>{point.widget.title}</strong><span>{point.description}</span><small>{widgetTypeInfo[point.widget.type].label}</small></button>)}</div></>}
      <h3>Build your own</h3><div className="dashboard-choices">{[...dataWidgetTypes, ...contentWidgetTypes].map((type) => <button className="dashboard-choice" type="button" key={type} onClick={() => setDraft(newDraft(type, catalog, reports))}><strong>{widgetTypeInfo[type].label}</strong><span>{widgetTypeInfo[type].description}</span></button>)}</div>
    </> : <form className="dashboard-widget-form" onSubmit={(event) => { event.preventDefault(); if (result?.widget && !result.problem) onDone(result.widget); }}>
      <div className="dashboard-widget-fields">{contentWidgetTypes.includes(draft.type) ? <ContentFields draft={draft} change={change} context={context} /> : <DraftFields draft={draft} change={change} catalog={catalog} reports={reports} />}</div>
      <section className="dashboard-widget-preview" aria-label="Preview"><h3>Preview</h3><article className="ui-card dashboard-widget"><h4>{draft.title.trim() || "Widget"}</h4>{result?.widget ? <WidgetBody widget={result.widget} context={context} /> : <p className="dashboard-widget-message">{result?.problem}</p>}</article></section>
      <div className="dialog-actions">{result?.problem && <p className="ui-status" data-tone="warning" role="status">{result.problem}</p>}{!widget && <button className="ui-button" type="button" onClick={() => setDraft(undefined)}>Back</button>}<button className="ui-button ui-button--primary" type="submit" disabled={!result?.widget || Boolean(result.problem)}>{widget ? "Done" : "Add widget"}</button></div>
    </form>}
  </section></div>;
}

/** Note, Links and Activity feed: what they show is chosen here, not read from a report. */
function ContentFields({ draft, change, context }: { draft: Draft; change: (values: Partial<Draft>) => void; context: WidgetContext }) {
  const { catalog, reports, pages } = context; const same = (a: DashboardLink, b: DashboardLink) => a.type === "page" ? b.type === "page" && a.path === b.path : b.type === "report" && a.reportId === b.reportId;
  const linkChoices = (legend: string, items: { link: DashboardLink; label: string }[]) => items.length > 0 && <fieldset><legend>{legend}</legend><div className="report-column-options">{items.map(({ link, label }) => { const checked = draft.links.some((item) => same(item, link)); return <label className="report-column-option" key={link.type === "page" ? link.path : link.reportId}><input type="checkbox" checked={checked} disabled={!checked && draft.links.length >= maxDashboardLinks} onChange={(event) => change({ links: event.target.checked ? [...draft.links, link] : draft.links.filter((item) => !same(item, link)) })} /><span>{label}</span></label>; })}</div></fieldset>;
  const pageLinks = pages.map(([path, label]) => ({ link: { type: "page" as const, path, label }, label })), reportLinks = reports.map((report) => ({ link: { type: "report" as const, reportId: report.id }, label: `${report.name}${report.scope === "personal" ? " (private)" : ""}` }));
  const otherLinks = draft.links.filter((link) => ![...pageLinks, ...reportLinks].some((item) => same(item.link, link))).map((link) => ({ link, label: linkTarget(link, pages, reports).label }));
  // Choices someone else made that this person can't see stay until they are unticked.
  const offered = activityChoices(catalog); const others = draft.events.filter((id) => !offered.some((event) => event.id === id)).map((id) => ({ id, group: "Not shown to you", label: dashboardActivityEvents.find((event) => event.id === id)?.label ?? "Unavailable activity" }));
  const events = [...offered, ...others]; const groups = [...new Set(events.map((event) => event.group))];
  return <>
    <label>Title<input value={draft.title} maxLength={80} required data-modal-initial-focus onChange={(event) => change({ title: event.target.value })} /></label>
    {draft.type === "note" && <label>Note<textarea value={draft.text} rows={8} maxLength={maxDashboardNoteLength} onChange={(event) => change({ text: event.target.value })} /></label>}
    {draft.type === "links" && <><p className="report-field-help">Links appear in the order you choose them.</p>{linkChoices("Unavailable", otherLinks)}{linkChoices("Pages", pageLinks)}{linkChoices("Saved reports", reportLinks)}</>}
    {draft.type === "activity" && <><label>Entries<input type="number" min={1} max={maxDashboardResults} value={draft.limit} onChange={(event) => change({ limit: event.target.value })} /></label>
      {groups.map((group) => <fieldset key={group}><legend>{group}</legend><div className="report-column-options">{events.filter((event) => event.group === group).map((event) => <label className="report-column-option" key={event.id}><input type="checkbox" checked={draft.events.includes(event.id)} onChange={(input) => change({ events: input.target.checked ? [...draft.events, event.id] : draft.events.filter((id) => id !== event.id) })} /><span>{event.label}</span></label>)}</div></fieldset>)}</>}
  </>;
}

function DraftFields({ draft, change, catalog, reports }: { draft: Draft; change: (values: Partial<Draft>) => void; catalog: ReportCatalog; reports: SavedReport[] }) {
  const { definition, dataset } = draftSource(draft, catalog, reports); const own = draft.source.startsWith("dataset:"); const sources = dashboardSources(catalog);
  const setDefinition = (values: Partial<ReportDefinition>) => { if (draft.definition) change({ definition: { ...draft.definition, ...values } }); };
  const listed = sources.some((item) => datasetSource(item.id) === draft.source) || reports.some((report) => reportSource(report.id) === draft.source);
  const chooseSource = (source: string) => change({ source, definition: source.startsWith("dataset:") ? widgetDefinition(catalog, source.slice(8), draft.type === "comparison" ? { type: "current_month" } : undefined) : undefined });
  const fields = dataset && draft.calculate !== "count" ? measureFields(dataset, draft.calculate) : []; const field = dataset?.fields.find((item) => item.id === draft.field);
  const groups = groupFields(dataset, dated.includes(draft.type)); const group = groups.find((item) => item.id === draft.group); const totals = measureFields(dataset, "total"); const numbers = draft.type === "breakdown" && draft.split === "numbers";
  return <>
    <label>Title<input value={draft.title} maxLength={80} required data-modal-initial-focus onChange={(event) => change({ title: event.target.value })} /></label>
    <label>Type<select value={draft.type} onChange={(event) => { const type = event.target.value as DashboardWidgetType, usual = dashboardWidgetShapes[draft.type]; const { width, height } = draft.width === usual.width && draft.height === usual.height ? dashboardWidgetShapes[type] : draft; change({ type, width, height }); }}>{dataWidgetTypes.map((type) => <option key={type} value={type}>{widgetTypeInfo[type].label}</option>)}</select></label>
    <label>Data<select value={draft.source} onChange={(event) => chooseSource(event.target.value)}>{!listed && <option value={draft.source}>{draft.source ? "Unavailable source" : "Choose a source"}</option>}<optgroup label="Data sources">{sources.map((item) => <option key={item.id} value={datasetSource(item.id)}>{item.label}</option>)}</optgroup>{reports.length > 0 && <optgroup label="Saved reports">{reports.map((report) => <option key={report.id} value={reportSource(report.id)}>{report.name}{report.scope === "personal" ? " (private)" : ""}</option>)}</optgroup>}</select></label>
    {!own && definition && <p className="report-field-help">{draft.type === "heatmap" ? "This widget follows the report's filters." : "This widget follows the report's filters and period."}</p>}
    {dataset && draft.type === "breakdown" && <label>Show<select value={draft.split} onChange={(event) => change({ split: event.target.value as Draft["split"] })}><option value="field" disabled={!groups.length}>One number, split by a field</option><option value="numbers" disabled={totals.length < 2}>Several numbers side by side</option></select></label>}
    {dataset && numbers && <fieldset><legend>Numbers</legend><div className="report-column-options">{totals.map((item) => <label className="report-column-option" key={item.id}><input type="checkbox" checked={draft.parts.includes(item.id)} disabled={!draft.parts.includes(item.id) && draft.parts.length >= 6} onChange={(event) => change({ parts: event.target.checked ? [...draft.parts, item.id] : draft.parts.filter((id) => id !== item.id) })} /><span>{item.label}<small>{item.group}</small></span></label>)}</div></fieldset>}
    {dataset && draft.type !== "table" && !numbers && <div className="dashboard-field-row"><label>Calculate<select value={draft.calculate} onChange={(event) => change({ calculate: event.target.value as Calculate })}><option value="total" disabled={!totals.length}>Total</option><option value="count">Count of rows</option>{draft.type !== "breakdown" && <option value="average" disabled={!measureFields(dataset, "average").length}>Average or rate</option>}</select></label>
      {draft.calculate !== "count" && <label>Of<select value={draft.field} onChange={(event) => change({ field: event.target.value, unit: undefined })}>{fields.map((item) => <option key={item.id} value={item.id}>{reportColumnLabel({ key: item.id, unit: item.durationUnits ? item.id === draft.field ? draft.unit : "hours" : undefined }, item.label)}</option>)}</select></label>}
      {field?.durationUnits && draft.calculate !== "count" && <label>Unit<select value={draft.unit ?? "hours"} onChange={(event) => change({ unit: event.target.value as "minutes" | "hours" })}><option value="hours">Hours</option><option value="minutes">Minutes</option></select></label>}</div>}
    {dataset && (draft.type === "bar" || dated.includes(draft.type) || draft.type === "breakdown" && !numbers) && <div className="dashboard-field-row"><label>{dated.includes(draft.type) ? "Date" : draft.type === "bar" ? "One bar for each" : "Split by"}<select value={draft.group} onChange={(event) => change({ group: event.target.value })}>{!groups.length && <option value="">No dates in this source</option>}{groups.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
      {group?.valueType === "date" && draft.type !== "heatmap" && <label>Group dates by<select value={draft.bucket} onChange={(event) => change({ bucket: event.target.value as Draft["bucket"] })}><option value="day">Day</option><option value="week">Week</option><option value="month">Month</option></select></label>}</div>}
    {(draft.type === "bar" || draft.type === "table") && <div className="dashboard-field-row">{draft.type === "bar" && <label>Show the<select value={draft.order} onChange={(event) => change({ order: event.target.value as "top" | "bottom" })}><option value="top">Highest</option><option value="bottom">Lowest</option></select></label>}<label>{draft.type === "bar" ? "How many" : "Rows"}<input type="number" min={1} max={maxDashboardResults} value={draft.limit} onChange={(event) => change({ limit: event.target.value })} /></label></div>}
    {(draft.type === "goal" || draft.type === "bar") && <label>{draft.type === "goal" ? "Target" : "Target line (optional)"}<input type="number" min={0} step="any" value={draft.target} onChange={(event) => change({ target: event.target.value })} /></label>}
    {draft.type === "number" && definition && <label className="dashboard-check"><input type="checkbox" checked={draft.compare} disabled={!hasPreviousPeriod(definition.period)} onChange={(event) => change({ compare: event.target.checked })} /><span>Show the change from the previous period<small>{hasPreviousPeriod(definition.period) ? "" : "Choose a shorter period, such as Current month, to compare."}</small></span></label>}
    {draft.type === "comparison" && definition && <label>Compare with<select value={draft.against} onChange={(event) => change({ against: event.target.value as Draft["against"] })}><option value="previous" disabled={!hasPreviousPeriod(definition.period)}>Previous period</option><option value="last_year" disabled={!hasLastYear(definition.period)}>Same dates last year</option></select></label>}
    {own && dataset && draft.definition && <SourceFilters draft={draft} definition={draft.definition} dataset={dataset} catalog={catalog} setDefinition={setDefinition} />}
  </>;
}

function SourceFilters({ draft, definition, dataset, catalog, setDefinition }: { draft: Draft; definition: ReportDefinition; dataset: ReportDataset; catalog: ReportCatalog; setDefinition: (values: Partial<ReportDefinition>) => void }) {
  const supports = new Set(dataset.filters); const period = definition.period; const baseline = definitionBaseline(catalog, { ...definition, period: { type: "baseline" } });
  const names = new Map(catalog.columns.map((column) => [column.key, column.label])); const labelNames = new Map(catalog.labels.map((label) => [label.id, label.name]));
  const toggle = (ids: string[], id: string, on: boolean) => on ? [...ids, id] : ids.filter((item) => item !== id);
  const options = (legend: string, noun: string, items: { id: string; name: string }[], ids: string[], set: (ids: string[]) => void) => { const missing = ids.filter((id) => !items.some((item) => item.id === id)).map((id) => ({ id, name: `Unavailable ${noun}` })); return items.length + missing.length > 0 && <fieldset><legend>{legend}</legend><div className="report-column-options dashboard-filter-options">{[...missing, ...items].map((item) => <label className="report-column-option" key={item.id}><input type="checkbox" checked={ids.includes(item.id)} disabled={!ids.includes(item.id) && ids.length >= 25} onChange={(event) => set(toggle(ids, item.id, event.target.checked))} /><span>{item.name}</span></label>)}</div></fieldset>; };
  const moduleFilters = catalog.reportFilters.filter((filter) => supports.has(filter.id)); const filters = definition.columnFilters ?? [];
  const active = definition.labelIds.length + filters.length + Number(definition.roster === "all") + Number(definition.meetingType !== "all") + moduleFilters.reduce((sum, filter) => sum + moduleFilterSelection(definition, filter).ids.length, 0);
  return <>
    {supports.has("period") && draft.type !== "heatmap" && <div className="dashboard-field-row"><label>Period<select value={reportPeriodChoice(period)} onChange={(event) => setDefinition({ period: reportPeriodFromChoice(event.target.value, catalog.today ?? installationToday(catalog.timeZone), period) })}>{reportPeriodOptionsFor(dataset).map(([value, label]) => <option key={value} value={value} disabled={value === "baseline" && !baselineStarted(baseline?.startsOn, catalog.today)}>{value === "baseline" ? baselinePeriodText(baseline) : label}</option>)}</select></label>
      {period.type === "fixed" && <><label>From<DateInput value={period.from} onChange={(event) => setDefinition({ period: { ...period, from: event.target.value } })} /></label><label>To<DateInput value={period.to} onChange={(event) => setDefinition({ period: { ...period, to: event.target.value } })} /></label></>}</div>}
    <details className="dashboard-filters" open={active > 0 || undefined}><summary>Filters{active ? ` (${active})` : ""}</summary><div>
      {supports.has("roster") && <label>Members<select value={definition.roster} onChange={(event) => setDefinition({ roster: event.target.value as "active" | "all" })}><option value="active">Active members</option><option value="all">All members</option></select></label>}
      {supports.has("meeting-type") && <label>Meetings<select value={definition.meetingType} onChange={(event) => setDefinition({ meetingType: event.target.value as ReportDefinition["meetingType"] })}><option value="all">All meetings</option><option value="required">Required meetings</option><option value="optional">Optional meetings</option></select></label>}
      {supports.has("labels") && options("Labels", "label", catalog.labels.filter((label) => label.active), definition.labelIds, (labelIds) => setDefinition({ labelIds }))}
      {moduleFilters.map((filter) => <div key={filter.id}>{options(filter.label, filter.optionLabel, filter.options.filter((option) => !option.archived), moduleFilterSelection(definition, filter).ids, (ids) => setDefinition({ [filter.selectionKey]: ids }))}</div>)}
      {filters.length > 0 && <ul className="dashboard-filter-chips">{filters.map((filter) => { const label = `${names.get(filter.column.key) ?? "Field"}${filter.column.labelId ? ` (${labelNames.get(filter.column.labelId) ?? "unavailable label"})` : ""}`; const text = reportColumnFilterText(label, filter); return <li key={reportColumnId(filter.column)}><span>{text}</span><button className="ui-button" type="button" aria-label={`Remove filter: ${text}`} onClick={() => setDefinition({ columnFilters: filters.filter((item) => item !== filter) })}>Remove</button></li>; })}</ul>}
      <p className="report-field-help">To filter by any other field{draft.type === "table" ? " or choose columns" : ""}, save a report and choose it under Data.</p>
    </div></details>
  </>;
}
