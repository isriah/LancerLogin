import { reportDatasetDefinition, validateReportDefinition, type NormalizedReportDefinition } from "./report-builder.ts";
import { parseReportSummary } from "./report-summary.ts";
import {
  dashboardWidgetTypes, maxDashboardEvents, maxDashboardLayoutLength, maxDashboardLinks, maxDashboardNoteLength, maxDashboardResults, maxDashboardWidgets, readDashboardShape,
  type DashboardGroup, type DashboardLayout, type DashboardLink, type DashboardMeasure, type DashboardSource, type DashboardWidget, type DashboardWidgetType,
} from "../../../packages/shared/src/report-dashboard.ts";

type Definition = NormalizedReportDefinition;
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown, max: number) => typeof value === "string" && value.trim() && value.trim().length <= max && !/[\u0000-\u001f\u007f]/.test(value) ? value.trim() : undefined;
const identifier = (value: unknown) => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value) ? value : undefined;
const whole = (value: unknown, max: number) => Number.isSafeInteger(value) && Number(value) >= 1 && Number(value) <= max ? Number(value) : undefined;
const target = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 1_000_000_000 ? value : undefined;
/** A page of this app: a path of plain segments, so a link can never leave LancerLogin or run a script. */
const pagePath = (value: unknown) => typeof value === "string" && value.length <= 200 && /^(?:\/[A-Za-z0-9][A-Za-z0-9_-]*)+$/.test(value) ? value : undefined;
const datasetId = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;
const fieldId = /^[a-z][A-Za-z0-9]*(?:[.-][A-Za-z0-9]+)*$/;

/** A field reference kept as stored: its data source isn't in this build, or is only known once the saved report is read. */
function storedColumn(value: unknown): { key: string; labelId?: string; unit?: string } | undefined {
  if (!isRecord(value) || typeof value.key !== "string" || value.key.length > 120 || !fieldId.test(value.key)) return undefined;
  if (value.labelId !== undefined && (typeof value.labelId !== "string" || !value.labelId || value.labelId.length > 120) || value.unit !== undefined && !["minutes", "hours", "hours_minutes"].includes(String(value.unit))) return undefined;
  return { key: value.key, ...(value.labelId ? { labelId: value.labelId as string } : {}), ...(value.unit ? { unit: value.unit as string } : {}) };
}
function storedMeasure(value: unknown): DashboardMeasure | undefined {
  if (!isRecord(value)) return undefined;
  if (value.calculate === "count") return { calculate: "count" };
  const column = storedColumn(value.column);
  return column && (value.calculate === "total" || value.calculate === "average") ? { calculate: value.calculate, column } : undefined;
}
function storedGroup(value: unknown): DashboardGroup | undefined {
  if (!isRecord(value)) return undefined; const column = storedColumn(value.column);
  if (!column || value.bucket !== undefined && !["day", "week", "month"].includes(String(value.bucket))) return undefined;
  return { column, ...(value.bucket ? { bucket: value.bucket as "day" | "week" | "month" } : {}) };
}

/**
 * A definition that has a report's shape, whatever its fields are. Its module, or one field of a source that is still here,
 * may not be in this build. Only the module knows those, so the card reports them and the rest of the dashboard still loads.
 */
function storedDefinition(value: Record<string, unknown>): Definition | undefined {
  const words = (items: unknown, max: number) => Array.isArray(items) && items.length <= max && items.every((item) => typeof item === "string" && item.length <= 120);
  const filters = value.columnFilters ?? [], sort = value.sort, known = new Set(["version", "dataset", "groupBy", "period", "roster", "meetingType", "labelIds", "labelMatch", "membership", "columns", "columnFilters", "sort"]);
  const shaped = value.version === 2 && typeof value.dataset === "string" && value.dataset.length <= 120 && datasetId.test(value.dataset) && words(value.groupBy, 8) && words(value.labelIds, 25)
    && isRecord(value.period) && Object.values(value.period).every((item) => typeof item === "string" || typeof item === "number") && typeof value.period.type === "string"
    && [value.roster, value.meetingType, value.labelMatch, value.membership].every((item) => typeof item === "string" && item.length <= 40)
    && Array.isArray(value.columns) && value.columns.length >= 1 && value.columns.length <= 32 && value.columns.every(storedColumn)
    && isRecord(sort) && Boolean(storedColumn(sort.column)) && (sort.direction === "asc" || sort.direction === "desc")
    && Array.isArray(filters) && filters.length <= 16 && filters.every((filter) => isRecord(filter) && storedColumn(filter.column) && [filter.operator, filter.value, filter.upperValue ?? ""].every((item) => typeof item === "string" && item.length <= 100))
    // Everything else is a module filter: its chosen option IDs and whether they match any or all.
    && Object.entries(value).every(([key, item]) => known.has(key) || typeof item === "string" && item.length <= 120 || words(item, 25));
  return shaped ? { ...value, columnFilters: filters } as unknown as Definition : undefined;
}

function parseSource(value: unknown, stored: boolean, errors: string[]): DashboardSource<Definition> | undefined {
  if (isRecord(value) && value.type === "report") { const reportId = identifier(value.reportId); if (reportId) return { type: "report", reportId }; }
  if (isRecord(value) && value.type === "dataset" && isRecord(value.definition)) {
    const definition = value.definition;
    // A module that isn't installed keeps its widgets, so they work again when it returns. The card says it is unavailable.
    const kept = storedDefinition(definition); if (kept && !reportDatasetDefinition(kept.dataset)) return { type: "dataset", definition: kept };
    // Deleted labels and filter options only warn, so they never block saving the rest of the dashboard.
    const validation = validateReportDefinition(definition, [], { allowMissingLabels: true });
    if (validation.definition && !validation.errors.length) return { type: "dataset", definition: validation.definition };
    if (stored && kept) return { type: "dataset", definition: kept };
    errors.push(...validation.errors); return undefined;
  }
  errors.push("Choose where this widget's data comes from."); return undefined;
}

/** What a data widget calculates, checked against its source's fields when the source is one this build knows. */
function parseCalculation(source: DashboardSource<Definition> | undefined, groupBy: unknown, measures: unknown[], needs: "none" | "group" | "date" | "optional", stored: boolean, errors: string[]): { groupBy: DashboardGroup | null; measures: DashboardMeasure[] } | undefined {
  const group = groupBy === undefined || groupBy === null ? null : storedGroup(groupBy); const parsed = measures.map(storedMeasure);
  if (group === undefined || needs === "none" && group || (needs === "group" || needs === "date") && !group) { errors.push(needs === "date" ? "Choose a date to group by." : "Choose what to group by."); return undefined; }
  if (!parsed.length || parsed.some((measure) => !measure)) { errors.push("Choose what to calculate."); return undefined; }
  if (needs === "date" && !group?.bucket) { errors.push("Choose whether dates group by day, week or month."); return undefined; }
  const dataset = source?.type === "dataset" ? reportDatasetDefinition(source.definition.dataset) : undefined;
  if (dataset) {
    const checked = parseReportSummary({ groupBy: group, measures: parsed }, dataset, new Set(), { allowMissingLabels: true });
    if (checked.summary) return { groupBy: checked.summary.groupBy, measures: checked.summary.measures };
    if (!stored) { errors.push(...checked.errors); return undefined; }
  }
  return { groupBy: group, measures: parsed as DashboardMeasure[] };
}

function parseWidget(value: unknown, stored: boolean, errors: string[]): DashboardWidget<Definition> | undefined {
  if (!isRecord(value)) { errors.push("A widget is invalid."); return undefined; }
  const found: string[] = []; const id = identifier(value.id); const title = text(value.title, 80);
  const type = dashboardWidgetTypes.includes(value.type as DashboardWidgetType) ? value.type as DashboardWidgetType : undefined;
  const shape = type && readDashboardShape(type, value);
  if (!id || !type || !shape) found.push("The widget is invalid.");
  if (!title) found.push("Enter a title of up to 80 characters.");
  const base = { id: id!, title: title!, ...shape! }; let widget: DashboardWidget<Definition> | undefined;
  const fail = (message: string) => { found.push(message); return undefined; };
  if (type === "note") {
    const note = typeof value.text === "string" ? value.text.replaceAll("\r\n", "\n").trim() : "";
    widget = note && note.length <= maxDashboardNoteLength && !/[\u0000-\u0009\u000b-\u001f\u007f]/.test(note) ? { ...base, type, text: note } : fail(`Enter a note of up to ${maxDashboardNoteLength} characters.`);
  } else if (type === "links") {
    const inputs = Array.isArray(value.links) ? value.links : [];
    const links = inputs.flatMap((link): DashboardLink[] => {
      if (!isRecord(link)) return [];
      if (link.type === "report") { const reportId = identifier(link.reportId); return reportId ? [{ type: "report", reportId }] : []; }
      const path = pagePath(link.path), label = text(link.label, 80); return link.type === "page" && path && label ? [{ type: "page", path, label }] : [];
    });
    widget = links.length && links.length === inputs.length && links.length <= maxDashboardLinks ? { ...base, type, links } : fail(`Choose 1 to ${maxDashboardLinks} LancerLogin pages or saved reports.`);
  } else if (type === "activity") {
    const events = Array.isArray(value.events) ? value.events : []; const limit = whole(value.limit, maxDashboardResults);
    widget = limit && events.length >= 1 && events.length <= maxDashboardEvents && new Set(events).size === events.length && events.every((event) => typeof event === "string" && event.length <= 60 && /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/.test(event)) ? { ...base, type, events: events as string[], limit } : fail("Choose which activity to show and how many entries.");
  } else if (type) {
    const source = parseSource(value.source, stored, found); const limit = whole(value.limit, maxDashboardResults);
    if (type === "table") widget = !limit ? fail(`Show between 1 and ${maxDashboardResults} rows.`) : source && { ...base, type, source, limit };
    else if (type === "breakdown") {
      const measures = Array.isArray(value.measures) ? value.measures : []; const grouped = value.groupBy !== undefined && value.groupBy !== null;
      if (grouped ? measures.length !== 1 : measures.length < 2 || measures.length > 6) fail("Split one number by a field, or choose 2 to 6 numbers to compare.");
      else {
        const calculation = parseCalculation(source, value.groupBy, measures, "optional", stored, found);
        // Parts of a whole must add up, which averages and percentages don't.
        if (calculation?.measures.some((measure) => measure.calculate === "average")) fail("A breakdown needs totals or counts.");
        else if (source && calculation) widget = { ...base, type, source, ...calculation };
      }
    } else {
      const needs = type === "number" || type === "goal" ? "none" : type === "bar" ? "group" : "date";
      const calculation = parseCalculation(source, value.groupBy, [value.measure], needs, stored, found); const measure = calculation?.measures[0]; const groupBy = calculation?.groupBy; const goal = target(value.target);
      if (source && measure) {
        if (type === "number") widget = { ...base, type, source, measure, compare: value.compare === true };
        else if (type === "goal") widget = goal === undefined ? fail("Enter a target above zero.") : { ...base, type, source, measure, target: goal };
        else if (type === "bar") {
          if (value.order !== "top" && value.order !== "bottom" || !limit) fail(`Show the top or bottom 1 to ${maxDashboardResults} results.`);
          else if (value.target !== undefined && value.target !== null && goal === undefined) fail("Enter a target above zero, or leave it empty.");
          else widget = { ...base, type, source, groupBy: groupBy!, measure, order: value.order, limit, ...(goal === undefined ? {} : { target: goal }) };
        } else if (type === "line") widget = { ...base, type, source, groupBy: groupBy!, measure };
        else if (type === "heatmap") widget = groupBy!.bucket !== "day" ? fail("A calendar needs one value for each day.") : { ...base, type, source, groupBy: groupBy!, measure };
        else widget = value.against !== "previous" && value.against !== "last_year" ? fail("Choose what to compare with.") : { ...base, type, source, groupBy: groupBy!, measure, against: value.against };
      }
    }
  }
  if (found.length) { errors.push(...[...new Set(found)].map((message) => title ? `${title}: ${message}` : message)); return undefined; }
  return widget;
}

/** What a widget shows, without its name and shape. */
const widgetData = (widget: DashboardWidget<Definition>) => JSON.stringify({ ...widget, title: "", width: 0, height: 0 });

/**
 * Check a dashboard layout and return it holding only known fields. Which reports exist and who can open them isn't checked:
 * a report can be deleted or made private at any time, so its card says so when the dashboard loads.
 * `stored` is for a layout saved earlier or held in a backup: an update or an uninstalled plugin can take away a field it
 * uses, which must not lose the dashboard or refuse the backup. Only its shape is checked then.
 * `kept` holds the widgets already saved: one whose data didn't change is accepted the same way, so a missing plugin never
 * stops someone saving the rest of their dashboard.
 */
export function validateDashboardLayout(value: unknown, { stored = false, kept = [] }: { stored?: boolean; kept?: readonly DashboardWidget<Definition>[] } = {}): { layout?: DashboardLayout<Definition>; errors: string[] } {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.widgets)) return { errors: ["The dashboard is invalid."] };
  if (value.widgets.length > maxDashboardWidgets) return { errors: [`A dashboard can have up to ${maxDashboardWidgets} widgets.`] };
  const errors: string[] = []; const saved = new Set(kept.map(widgetData));
  const widgets = value.widgets.flatMap((item) => {
    const found: string[] = []; const widget = parseWidget(item, stored, found); if (widget) return widget;
    const again = saved.size ? parseWidget(item, true, []) : undefined; if (again && saved.has(widgetData(again))) return again;
    errors.push(...found); return [];
  });
  if (!errors.length && new Set(widgets.map((widget) => widget.id)).size !== widgets.length) errors.push("Two widgets have the same ID.");
  const layout: DashboardLayout<Definition> = { version: 1, widgets };
  if (!errors.length && JSON.stringify(layout).length > maxDashboardLayoutLength) errors.push("This dashboard is too large to save. Remove a widget or some of its filters.");
  return errors.length ? { errors } : { layout, errors };
}
