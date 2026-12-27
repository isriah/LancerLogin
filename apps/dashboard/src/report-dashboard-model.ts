import { dashboardActivityEvents } from "../../../packages/shared/src/report-dashboard-activity.ts";
import { dashboardColumns, dashboardWidgetShapes, fitDashboardShape, type DashboardLayout, type DashboardLink, type DashboardMeasure, type DashboardSource, type DashboardWidget, type DashboardWidgetShape, type DashboardWidgetType } from "../../../packages/shared/src/report-dashboard.ts";
import { baselineStarted, definitionBaseline } from "./report-baselines.ts";
import { membersDataset, reportTypes } from "./member-report-types.ts";
import { cloneReportDefinition, emptyModuleFilterSelections, moduleFilterSelection, reportColumnLabel, type ReportCatalog, type ReportColumn, type ReportDataset, type ReportDefinition, type ReportDurationUnit, type SavedReport } from "./saved-reports.ts";

export type Widget = DashboardWidget<ReportDefinition>;
export type Layout = DashboardLayout<ReportDefinition>;
export type Field = ReportDataset["fields"][number];
export type SummaryBody = { definition: ReportDefinition; summary: { groupBy: unknown; measures: DashboardMeasure[]; sort?: { by: "group" | "value"; direction: "asc" | "desc" }; limit?: number } };
export type SummaryValue = { value: number | null; text: string };
export type SummaryResult = {
  state: "ready" | "paused"; pausedReasons: string[]; warnings: string[]; resolvedPeriod: { from?: string; to: string };
  summary: { measures: { label: string; format: "number" | "percent" | "duration" }[]; total: SummaryValue[]; groups: { key: string; label: string; href?: string; values: SummaryValue[] }[]; groupCount: number; rowCount: number } | null;
};

/** The activity a person may choose: everything for an Admin, and Attendance's only with access to it. */
export const activityChoices = (catalog: Pick<ReportCatalog, "role" | "attendanceAvailable">) => dashboardActivityEvents.filter((event) => (!event.admin || catalog.role === "admin") && (!event.attendance || catalog.attendanceAvailable));
export type DashboardPage = readonly [path: string, label: string];
/** Where a link goes for this person: its page as the menu names it, their own Settings page, a saved report, or nowhere they can open. */
export function linkTarget(link: DashboardLink, pages: readonly DashboardPage[], reports: readonly SavedReport[]): { label: string; href?: string } {
  if (link.type === "report") { const report = reports.find((item) => item.id === link.reportId); return report ? { label: report.name, href: `/reports/view/${encodeURIComponent(report.id)}` } : { label: "Unavailable report" }; }
  const page = pages.find(([path]) => path === link.path) ?? (link.path.startsWith("/settings/") ? pages.find(([path]) => path.startsWith("/settings/")) : undefined);
  return page ? { label: page[1], href: page[0] } : { label: link.label };
}

/** Pasted text as the API stores it: no tabs or other control characters, and line breaks only in a note. */
export function cleanText(value: string, lines = false): string {
  const text = value.replace(/\r\n?|[\u000b\u000c]/g, "\n").replace(/[\u0000-\u0009\u000e-\u001f\u007f]/g, " ").trim();
  return lines ? text : text.replace(/\n/g, " ");
}

/** What each type is for, in the order the Add widget dialog lists them. */
export const widgetTypeInfo: Record<DashboardWidgetType, { label: string; description: string }> = {
  number: { label: "Number", description: "One total, count or average." },
  goal: { label: "Goal", description: "Progress toward a target you type." },
  bar: { label: "Bar chart", description: "The highest or lowest results, side by side." },
  line: { label: "Line chart", description: "How a number changes over time." },
  breakdown: { label: "Breakdown", description: "The parts that make up a total." },
  table: { label: "Table", description: "The first rows of a report." },
  heatmap: { label: "Calendar", description: "Busy and quiet days, one month at a time." },
  comparison: { label: "Comparison chart", description: "This period beside an earlier one." },
  note: { label: "Note", description: "Text you write." },
  links: { label: "Links", description: "Shortcuts to LancerLogin pages and saved reports." },
  activity: { label: "Activity feed", description: "Recent changes made in LancerLogin." },
};
/** Types that show text, shortcuts or changes instead of report data. */
export const contentWidgetTypes: readonly DashboardWidgetType[] = ["note", "links", "activity"];
export const dataWidgetTypes: readonly DashboardWidgetType[] = ["number", "goal", "bar", "line", "breakdown", "table", "heatmap", "comparison"];

const usable = (field: Field) => field.available && !field.requiresLabel;
export const measureFields = (dataset: ReportDataset | undefined, calculate: "total" | "average") => (dataset?.fields ?? []).filter((field) => usable(field) && field.valueType === "number" && field.summarizable !== false && (calculate === "average" || !field.ratio));
/** Fields a chart can group by, the source's own first column (such as a member's name) first. A row's internal ID means nothing to a reader. */
export function groupFields(dataset: ReportDataset | undefined, dates = false): Field[] {
  const fields = (dataset?.fields ?? []).filter((field) => usable(field) && field.kind === "dimension" && field.id !== dataset!.rowIdentity && (dates ? field.valueType === "date" && field.sortable : field.sortable || field.multiple));
  const first = dataset?.defaultColumns[0]; return [...fields.filter((field) => field.id === first), ...fields.filter((field) => field.id !== first)];
}

/** A data source's own name. The separate member sources are one "Members" source here, as in the report builder. */
export const dashboardSources = (catalog: ReportCatalog) => reportTypes(catalog).filter((dataset) => dataset.available);
export function sourceDataset(catalog: ReportCatalog, datasetId: string): ReportDataset | undefined {
  const dataset = catalog.datasets.find((item) => item.id === datasetId);
  return dataset?.rowIdentity === "core.member.identity" ? membersDataset(catalog) : dataset;
}

/** A definition for a widget: a source with no filters, over its baseline where one has started. */
export function widgetDefinition(catalog: ReportCatalog, datasetId: string, period?: ReportDefinition["period"]): ReportDefinition {
  const dataset = catalog.datasets.find((item) => item.id === datasetId)!;
  const column = (key: string): ReportColumn => { const unit = dataset.fields.find((field) => field.id === key)?.defaultDurationUnit; return unit ? { key, unit } : { key }; };
  const definition: ReportDefinition = {
    ...cloneReportDefinition(catalog.defaultDefinition), version: 2, dataset: dataset.id, groupBy: [...dataset.groupBy], period: { type: "all" }, roster: "active", meetingType: "all", labelIds: [], labelMatch: "any", ...emptyModuleFilterSelections(catalog.reportFilters), membership: "current",
    columns: dataset.defaultColumns.filter((key) => dataset.fields.find((field) => field.id === key)?.available !== false).map(column), columnFilters: [], sort: { column: column(dataset.defaultSort.field), direction: dataset.defaultSort.direction },
  };
  if (!dataset.filters.includes("period")) return definition;
  if (period) definition.period = period;
  else if (baselineStarted(definitionBaseline(catalog, { ...definition, period: { type: "baseline" } })?.startsOn, catalog.today)) definition.period = { type: "baseline" };
  return definition;
}

/**
 * A Members widget reads every module's member fields. One that uses a single module's asks that module's own source
 * instead: the answer is the same, and the Worker does much less.
 */
export function narrowMemberDefinition(catalog: ReportCatalog, definition: ReportDefinition, columns: readonly ReportColumn[]): ReportDefinition {
  const combined = membersDataset(catalog); if (!combined || definition.dataset !== combined.id) return definition;
  const used = [...columns, definition.sort.column, ...definition.columns, ...(definition.columnFilters ?? []).map((filter) => filter.column)].map((column) => column.key);
  const activeFilters = [...(definition.period.type === "all" ? [] : ["period"]), ...(definition.meetingType === "all" ? [] : ["meeting-type"]), ...(definition.labelIds.length ? ["labels", ...(definition.membership === "historical" ? ["membership"] : [])] : []), ...catalog.reportFilters.filter((filter) => moduleFilterSelection(definition, filter).ids.length).map((filter) => filter.id)];
  const sources = new Set(used.map((key) => combined.fields.find((field) => field.id === key)?.sourceDataset).filter((id) => id && id !== "core.members"));
  const own = sources.size === 1 ? catalog.datasets.find((dataset) => dataset.id === [...sources][0]) : undefined;
  if (!own || definition.period.type === "baseline" && definition.period.module && definition.period.module !== own.baselineModule) return definition;
  if (!own.filters.includes("roster") || activeFilters.some((filter) => !own.filters.includes(filter)) || used.some((key) => !own.fields.some((field) => field.id === key))) return definition;
  return { ...definition, dataset: own.id, groupBy: [...own.groupBy], period: definition.period.type === "baseline" ? { type: "baseline" } : definition.period };
}

const attendance = "attendance.members", meetings = "attendance.meetings";
const rate: DashboardMeasure = { calculate: "average", column: { key: "attendance.member.regular-rate" } };
const meetingRate: DashboardMeasure = { calculate: "average", column: { key: "attendance.meeting.rate" } };
const meetingDate = (bucket: "day" | "week" | "month") => ({ column: { key: "attendance.meeting.date" }, bucket });
type NewWidget = Widget extends infer Item ? Item extends Widget ? Omit<Item, "id"> : never : never;
export type StartingPoint = { id: string; description: string; widget: NewWidget };

const shape = <Type extends DashboardWidgetType>(type: Type, { width, height }: Partial<DashboardWidgetShape> = {}) => ({ type, width: width ?? dashboardWidgetShapes[type].width, height: height ?? dashboardWidgetShapes[type].height });
/** Ready-made widgets for the sources this person can open. Each opens in the same editor and stays editable. */
export function startingPoints(catalog: ReportCatalog): StartingPoint[] {
  const points: StartingPoint[] = []; const available = (id: string) => catalog.datasets.some((dataset) => dataset.id === id && dataset.available);
  const from = (id: string, period?: ReportDefinition["period"]): DashboardSource<ReportDefinition> => ({ type: "dataset", definition: widgetDefinition(catalog, id, period) });
  if (available(attendance)) {
    const below = widgetDefinition(catalog, attendance); below.columns = [{ key: "core.member.name" }, { key: "attendance.member.assigned-policies" }];
    below.sort = { column: { key: "core.member.name" }, direction: "asc" }; below.columnFilters = [{ column: { key: "attendance.member.assigned-policies" }, operator: "contains", value: "Below target" }];
    points.push(
      { id: "below-target", description: "Members whose recent attendance is under a label's target.", widget: { ...shape("table"), title: "Below target", source: { type: "dataset", definition: below }, limit: 10 } },
      { id: "team-rate", description: "Meetings attended as a share of the meetings that counted.", widget: { ...shape("number", { height: 9 }), title: "Team attendance rate", source: from(attendance), measure: rate, compare: false } },
      { id: "attendance-ranking", description: "The members with the highest overall rate.", widget: { ...shape("bar", { width: 12 }), title: "Highest attendance", source: from(attendance), groupBy: { column: { key: "core.member.name" } }, measure: rate, order: "top", limit: 10 } },
    );
  }
  if (available(meetings)) {
    const upcoming = widgetDefinition(catalog, meetings, { type: "upcoming" }); upcoming.columns = [{ key: "attendance.meeting.title" }, { key: "attendance.meeting.date" }, { key: "attendance.meeting.start" }];
    upcoming.sort = { column: { key: "attendance.meeting.date" }, direction: "asc" };
    points.push(
      { id: "rate-trend", description: "The team's attendance rate for each week.", widget: { ...shape("line"), title: "Attendance rate by week", source: from(meetings), groupBy: meetingDate("week"), measure: meetingRate } },
      { id: "upcoming-meetings", description: "The next meetings on the calendar.", widget: { ...shape("table", { width: 4 }), title: "Upcoming meetings", source: { type: "dataset", definition: upcoming }, limit: 5 } },
      { id: "outcomes", description: "Present, absent and excused, as parts of the whole.", widget: { ...shape("breakdown"), title: "Attendance outcomes", source: from(meetings), groupBy: null, measures: ["present", "absent", "excused"].map((name) => ({ calculate: "total", column: { key: `attendance.meeting.${name}` } })) } },
      { id: "meeting-calendar", description: "How many members attended on each day.", widget: { ...shape("heatmap"), title: "Attendance calendar", source: from(meetings, { type: "all" }), groupBy: meetingDate("day"), measure: { calculate: "total", column: { key: "attendance.meeting.present" } } } },
      { id: "month-comparison", description: "This month's attendance rate beside last month's.", widget: { ...shape("comparison"), title: "This month and last month", source: from(meetings, { type: "current_month" }), groupBy: meetingDate("week"), measure: meetingRate, against: "previous" } },
    );
  }
  // One total for every other module, from its own report fields: its hours when it records time, or else its records.
  const seen = new Set<string>(["roster.manage"]); for (const dataset of catalog.datasets) if (dataset.id === attendance || dataset.id === meetings) seen.add(dataset.capability);
  const combined = membersDataset(catalog); const isMember = (dataset: ReportDataset) => dataset.rowIdentity === "core.member.identity";
  for (const dataset of [...catalog.datasets].sort((a, b) => Number(isMember(b)) - Number(isMember(a)))) {
    if (!dataset.available || dataset.id === combined?.id || dataset.id === "core.members" || seen.has(dataset.capability)) continue;
    const field = measureFields(dataset, "total").find((item) => item.durationUnits);
    if (!field && isMember(dataset)) continue;
    seen.add(dataset.capability);
    const unit: ReportDurationUnit | undefined = field?.durationUnits ? "hours" : undefined; const name = field ? reportColumnLabel({ key: field.id, unit }, field.label) : dataset.label;
    points.push({ id: `total-${dataset.id}`, description: field ? `Everything recorded in ${dataset.label.replace(/^Members - /, "")}.` : dataset.description, widget: { ...shape("number"), title: `${field ? "Total" : "Number of"} ${name.charAt(0).toLowerCase()}${name.slice(1)}`.slice(0, 80), source: from(dataset.id), measure: field ? { calculate: "total", column: { key: field.id, ...(unit ? { unit } : {}) } } : { calculate: "count" }, compare: false } });
  }
  return points;
}

/** The dashboard everyone sees until an Admin sets a team default: what needs action first. */
export function builtInLayout(catalog: ReportCatalog): Layout {
  const points = startingPoints(catalog); const wanted = ["below-target", "team-rate", "rate-trend", "upcoming-meetings", "attendance-ranking"];
  const chosen = catalog.attendanceAvailable ? wanted.flatMap((id) => points.find((point) => point.id === id) ?? []) : points.filter((point) => point.id.startsWith("total-")).slice(0, 6);
  return { version: 1, widgets: chosen.map((point) => ({ ...point.widget, id: point.id.replace(/[^A-Za-z0-9_-]/g, "-") }) as Widget) };
}

/** The definition a widget reads: its own, or its saved report's current one. Undefined when that report can't be opened. */
export function widgetSourceDefinition(source: DashboardSource<ReportDefinition>, reports: readonly SavedReport[]): ReportDefinition | undefined {
  return source.type === "dataset" ? source.definition : reports.find((report) => report.id === source.reportId)?.definition;
}

const utc = (date: string) => new Date(`${date}T12:00:00.000Z`); const iso = (date: Date) => date.toISOString().slice(0, 10);
export const addDays = (date: string, days: number) => { const next = utc(date); next.setUTCDate(next.getUTCDate() + days); return iso(next); };
/** The same day some months away, or that month's last day when it is shorter. */
export function addMonths(date: string, months: number): string {
  const [year, month, day] = date.split("-").map(Number); const first = new Date(Date.UTC(year!, month! - 1 + months, 1, 12)); const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0, 12)).getUTCDate();
  first.setUTCDate(Math.min(day!, last)); return iso(first);
}
export const monthEnd = (month: string) => addDays(addMonths(`${month}-01`, 1), -1);

/** Whether a period has an earlier one of the same length: all history and a baseline have nothing before them. */
export const hasPreviousPeriod = (period: ReportDefinition["period"]) => !["all", "baseline", "upcoming"].includes(period.type);
export const hasLastYear = (period: ReportDefinition["period"]) => !["all", "upcoming"].includes(period.type);
/** The earlier dates a period is compared with. A month so far is compared with the same days of the month before. */
export function earlierPeriod(period: ReportDefinition["period"], from: string, to: string, against: "previous" | "last_year"): { from: string; to: string } {
  if (against === "last_year" || period.type === "current_year") return { from: addMonths(from, -12), to: addMonths(to, -12) };
  if (period.type === "current_month") return { from: addMonths(from, -1), to: addMonths(to, -1) };
  if (period.type === "last_month") { const start = addMonths(from, -1); return { from: start, to: addDays(from, -1) }; }
  const days = Math.round((utc(to).getTime() - utc(from).getTime()) / 86_400_000) + 1; return { from: addDays(from, -days), to: addDays(from, -1) };
}
export function bucketStart(date: string, bucket: "day" | "week" | "month"): string {
  if (bucket === "month") return `${date.slice(0, 7)}-01`; if (bucket === "day") return date;
  return addDays(date, -((utc(date).getUTCDay() + 6) % 7));
}
/** How many days, weeks or months a group is after the first one of its period, so two periods line up. */
export function bucketIndex(from: string, key: string, bucket: "day" | "week" | "month"): number {
  const start = bucketStart(from, bucket);
  if (bucket === "month") return (Number(key.slice(0, 4)) - Number(start.slice(0, 4))) * 12 + Number(key.slice(5, 7)) - Number(start.slice(5, 7));
  return Math.round((utc(key).getTime() - utc(start).getTime()) / 86_400_000 / (bucket === "week" ? 7 : 1));
}
export function bucketLabel(key: string, bucket: "day" | "week" | "month" | undefined): string {
  if (!bucket || !/^\d{4}-\d{2}-\d{2}$/.test(key)) return key;
  return utc(key).toLocaleDateString(undefined, { timeZone: "UTC", ...(bucket === "month" ? { month: "short", year: "numeric" } : { month: "short", day: "numeric" }) });
}

/** "4 points higher than the previous period" for rates, and a plain difference for everything else. */
export function changeText(current: number | null, earlier: number | null, format: "number" | "percent" | "duration"): string {
  if (current === null || earlier === null) return "Nothing to compare in the previous period";
  const difference = Math.round((current - earlier) * 100) / 100; if (!difference) return "Same as the previous period";
  const size = Math.abs(difference); return `${size.toLocaleString()}${format === "percent" ? size === 1 ? " point" : " points" : ""} ${difference > 0 ? "higher" : "lower"} than the previous period`;
}

/** Whole percentages that add up to 100, giving the rounding left over to the parts that lost most. */
export function shares(values: readonly number[]): number[] {
  const total = values.reduce((sum, value) => sum + value, 0); if (total <= 0) return values.map(() => 0);
  const exact = values.map((value) => value / total * 100); const result = exact.map(Math.floor); let left = 100 - result.reduce((sum, value) => sum + value, 0);
  for (const { index } of exact.map((value, index) => ({ index, lost: value - Math.floor(value) })).sort((a, b) => b.lost - a.lost)) { if (!left) break; result[index]! += 1; left -= 1; }
  return result;
}

/** A widget moved one place earlier or later. */
export function moveWidget(widgets: readonly Widget[], id: string, by: -1 | 1): Widget[] {
  const index = widgets.findIndex((widget) => widget.id === id), target = index + by; if (index < 0 || target < 0 || target >= widgets.length) return [...widgets];
  const next = [...widgets]; [next[index], next[target]] = [next[target]!, next[index]!]; return next;
}

export type Place = { column: number; row: number };
/** Where each widget goes, counted from zero: in order, along a row until one doesn't fit, and up under a shorter neighbor when there is room. */
export function placeWidgets(shapes: readonly DashboardWidgetShape[], columns = dashboardColumns): Place[] {
  const placed: (Place & DashboardWidgetShape)[] = []; let row = 0, column = 0;
  for (const { width: wanted, height } of shapes) {
    const width = Math.min(columns, wanted);
    while (column + width > columns || placed.some((item) => column < item.column + item.width && item.column < column + width && row < item.row + item.height && item.row < row + height)) { column += 1; if (column + width > columns) { column = 0; row += 1; } }
    placed.push({ column, row, width, height }); column += width;
  }
  return placed.map(({ column, row }) => ({ column, row }));
}
/** The order that puts a dragged widget nearest to where it is held. `at` is its top left corner, in columns and height steps, and `columnSize` is one column's width in height steps. */
export function dropWidget(widgets: readonly Widget[], id: string, at: Place, columnSize: number, columns = dashboardColumns): Widget[] {
  const held = widgets.find((widget) => widget.id === id); if (!held) return [...widgets]; const others = widgets.filter((widget) => widget.id !== id);
  let best = widgets.indexOf(held), least = Infinity; const from = best;
  for (const index of [from, ...widgets.keys()]) {
    const place = placeWidgets([...others.slice(0, index), held, ...others.slice(index)], columns)[index]!; const distance = Math.hypot((place.column - at.column) * columnSize, place.row - at.row);
    if (distance < least - 1e-6) { least = distance; best = index; }
  }
  return [...others.slice(0, best), held, ...others.slice(best)];
}
/** The widget a pointer is over one side of, in columns and height steps. Its middle third means above or below, not beside. */
export function besideTarget(widgets: readonly Widget[], id: string, at: Place): { target: string; side: "left" | "right" } | undefined {
  const places = placeWidgets(widgets), index = widgets.findIndex((widget, item) => { const place = places[item]!; return at.column >= place.column && at.column < place.column + widget.width && at.row >= place.row && at.row < place.row + widget.height; });
  const widget = widgets[index]; if (!widget || widget.id === id) return undefined;
  const across = (at.column - places[index]!.column) / widget.width; return across < 1 / 3 ? { target: widget.id, side: "left" } : across > 2 / 3 ? { target: widget.id, side: "right" } : undefined;
}
/**
 * A dragged widget put on the same line as another, on one side of it. Widths stay when they fit. Otherwise the two share the
 * other's room, and the rest of the line gives way only when they'd be too narrow. Undefined when the line has no room left.
 */
export function dropBeside(widgets: readonly Widget[], id: string, target: string, side: "left" | "right"): Widget[] | undefined {
  const held = widgets.find((widget) => widget.id === id), beside = widgets.findIndex((widget) => widget.id === target); if (!held || beside < 0 || id === target) return undefined;
  const places = placeWidgets(widgets), row = places[beside]!.row, least = (widget: Widget) => dashboardWidgetShapes[widget.type].minWidth;
  const line = widgets.filter((widget, item) => widget.id !== id && places[item]!.row <= row && row < places[item]!.row + widget.height); const starts = widgets.filter((widget, item) => widget.id !== id && places[item]!.row === row).map((widget) => widget.id);
  const widths = new Map(widgets.map((widget) => [widget.id, widget.width])); const free = dashboardColumns - line.reduce((sum, widget) => sum + widget.width, 0);
  if (held.width > free) {
    const other = widgets[beside]!; let room = other.width + free;
    while (room < least(other) + least(held)) {
      const giver = line.filter((widget) => widget.id !== target && widths.get(widget.id)! > least(widget)).sort((a, b) => widths.get(b.id)! - widths.get(a.id)!)[0]; if (!giver) return undefined;
      widths.set(giver.id, widths.get(giver.id)! - 1); room += 1;
    }
    const width = Math.min(room - least(other), Math.max(least(held), Math.min(held.width, Math.floor(room / 2)))); widths.set(id, width); widths.set(target, room - width);
  }
  const order = widgets.filter((widget) => widget.id !== id); order.splice(order.findIndex((widget) => widget.id === target) + (side === "right" ? 1 : 0), 0, held);
  // A gap on the line above would pull this line up, so the widget before that gap fills it.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const next = order.map((widget) => ({ ...widget, width: widths.get(widget.id)! })), spots = placeWidgets(next); const spot = (item: string) => spots[next.findIndex((widget) => widget.id === item)]!;
    const [first, second] = side === "left" ? [id, target] : [target, id];
    if (spot(first).row === spot(second).row && spot(first).column + widths.get(first)! === spot(second).column && starts.every((item) => spot(item).row === spot(target).row)) return next;
    const lead = next.findIndex((widget) => widget.id === id || starts.includes(widget.id)), at = spots[lead]!;
    const gap = next.find((widget, item) => item < lead && spots[item]!.column + widget.width === at.column && spots[item]!.row <= at.row && at.row < spots[item]!.row + widget.height); if (!gap) return undefined;
    widths.set(gap.id, gap.width + dashboardColumns - at.column);
  }
  return undefined;
}
/**
 * A widget with one side border moved. Widgets that share the border give or take the room, so the row stays full. When they
 * can't get any narrower they keep their width and move down instead.
 */
export function resizeWidget(widgets: readonly Widget[], id: string, side: "left" | "right", by: number): Widget[] {
  const places = placeWidgets(widgets), index = widgets.findIndex((widget) => widget.id === id); if (index < 0 || !by) return [...widgets];
  const edge = places[index]!.column + (side === "right" ? widgets[index]!.width : 0); const grow = side === "right" ? by : -by;
  const before = new Set<number>(), after = new Set<number>(); (side === "right" ? before : after).add(index);
  const level = (a: number, b: number) => places[a]!.row < places[b]!.row + widgets[b]!.height && places[b]!.row < places[a]!.row + widgets[a]!.height;
  for (let size = 0; size !== before.size + after.size;) { size = before.size + after.size; for (const item of widgets.keys()) {
    if (places[item]!.column === edge && [...before].some((other) => level(item, other))) after.add(item);
    if (places[item]!.column + widgets[item]!.width === edge && [...after].some((other) => level(item, other))) before.add(item);
  } }
  const change = new Map<number, number>([...[...before].map((item) => [item, by] as const), ...[...after].map((item) => [item, -by] as const)]);
  const fits = [...change].every(([item, amount]) => { const width = widgets[item]!.width + amount; return width <= dashboardColumns && width >= dashboardWidgetShapes[widgets[item]!.type].minWidth; });
  return widgets.map((widget, item) => { const amount = fits ? change.get(item) ?? 0 : item === index ? grow : 0; return amount ? { ...widget, ...fitDashboardShape(widget.type, { width: widget.width + amount, height: widget.height }) } : widget; });
}
export const resizeWidgetHeight = (widgets: readonly Widget[], id: string, by: number): Widget[] => widgets.map((widget) => widget.id === id ? { ...widget, ...fitDashboardShape(widget.type, { width: widget.width, height: widget.height + by }) } : widget);
