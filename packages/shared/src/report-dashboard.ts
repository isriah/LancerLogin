// A Reports dashboard: the widgets a person arranged. Widgets are generic types. A data widget names where its numbers come
// from, a data source with its own filters and period, or a saved report whose filters and period it follows, and what to
// calculate. Nothing here names a module, so an installed plugin's report data works in every data widget.

export const dashboardWidgetTypes = ["number", "goal", "bar", "line", "breakdown", "table", "note", "links", "heatmap", "comparison", "activity"] as const;
export type DashboardWidgetType = typeof dashboardWidgetTypes[number];
/** A widget fills `width` twelfths of a row and is `height` steps tall. */
export type DashboardWidgetShape = { width: number; height: number };
export const dashboardColumns = 12, maxDashboardWidgetHeight = 24;
/** The shape each type starts with, and the smallest one that can still be read. */
export const dashboardWidgetShapes: Record<DashboardWidgetType, DashboardWidgetShape & { minWidth: number; minHeight: number }> = {
  number: { width: 4, height: 5, minWidth: 2, minHeight: 4 }, goal: { width: 4, height: 6, minWidth: 3, minHeight: 5 },
  bar: { width: 8, height: 11, minWidth: 4, minHeight: 5 }, line: { width: 8, height: 9, minWidth: 4, minHeight: 6 },
  breakdown: { width: 8, height: 6, minWidth: 3, minHeight: 5 }, table: { width: 8, height: 9, minWidth: 3, minHeight: 5 },
  note: { width: 4, height: 5, minWidth: 2, minHeight: 3 }, links: { width: 4, height: 6, minWidth: 2, minHeight: 4 },
  heatmap: { width: 8, height: 13, minWidth: 5, minHeight: 11 }, comparison: { width: 8, height: 9, minWidth: 4, minHeight: 6 },
  activity: { width: 4, height: 9, minWidth: 3, minHeight: 5 },
};
/** The nearest shape a type can have. */
export function fitDashboardShape(type: DashboardWidgetType, { width, height }: DashboardWidgetShape): DashboardWidgetShape {
  const { minWidth, minHeight } = dashboardWidgetShapes[type];
  return { width: Math.min(dashboardColumns, Math.max(minWidth, width)), height: Math.min(maxDashboardWidgetHeight, Math.max(minHeight, height)) };
}
/** Dashboards saved before widgets could be dragged name one of three widths instead. */
const namedWidths: Record<string, number> = { small: 4, medium: 8, full: 12 };
/** The shape a saved widget has, or undefined when it isn't one. */
export function readDashboardShape(type: DashboardWidgetType, value: { width?: unknown; height?: unknown; size?: unknown }): DashboardWidgetShape | undefined {
  const width = value.width === undefined && typeof value.size === "string" && Object.hasOwn(namedWidths, value.size) ? namedWidths[value.size] : value.width; const height = value.height ?? dashboardWidgetShapes[type].height;
  const whole = (item: unknown, max: number): item is number => Number.isSafeInteger(item) && Number(item) >= 1 && Number(item) <= max;
  return whole(width, dashboardColumns) && whole(height, maxDashboardWidgetHeight) ? fitDashboardShape(type, { width, height }) : undefined;
}

export const maxDashboardWidgets = 12, maxDashboardLayoutLength = 100_000, maxDashboardNoteLength = 2_000, maxDashboardLinks = 12, maxDashboardEvents = 20;
/** The most results a widget may show: bars, or table and activity rows. */
export const maxDashboardResults = 25;

type Column = { key: string; labelId?: string; unit?: string };
export type DashboardMeasure = { calculate: "count" } | { calculate: "total" | "average"; column: Column };
export type DashboardGroup = { column: Column; bucket?: "day" | "week" | "month" };
/** `definition` is a report definition (report-builder.ts), checked by the Worker. */
export type DashboardSource<Definition = unknown> = { type: "dataset"; definition: Definition } | { type: "report"; reportId: string };
export type DashboardLink = { type: "page"; path: string; label: string } | { type: "report"; reportId: string };

type Base<Type extends DashboardWidgetType> = { id: string; type: Type; title: string } & DashboardWidgetShape;
type Data<Type extends DashboardWidgetType, Definition> = Base<Type> & { source: DashboardSource<Definition> };
export type DashboardWidget<Definition = unknown> =
  | Data<"number", Definition> & { measure: DashboardMeasure; compare: boolean }
  | Data<"goal", Definition> & { measure: DashboardMeasure; target: number }
  | Data<"bar", Definition> & { groupBy: DashboardGroup; measure: DashboardMeasure; order: "top" | "bottom"; limit: number; target?: number }
  | Data<"line", Definition> & { groupBy: DashboardGroup; measure: DashboardMeasure }
  /** Either one number split by a field, or several numbers side by side, such as present, absent and excused. */
  | Data<"breakdown", Definition> & { groupBy: DashboardGroup | null; measures: DashboardMeasure[] }
  | Data<"table", Definition> & { limit: number }
  | Data<"heatmap", Definition> & { groupBy: DashboardGroup; measure: DashboardMeasure }
  | Data<"comparison", Definition> & { groupBy: DashboardGroup; measure: DashboardMeasure; against: "previous" | "last_year" }
  | Base<"note"> & { text: string }
  | Base<"links"> & { links: DashboardLink[] }
  | Base<"activity"> & { events: string[]; limit: number };
export type DashboardLayout<Definition = unknown> = { version: 1; widgets: DashboardWidget<Definition>[] };

/** The saved reports a layout names, in widgets and in links. */
export function dashboardReportIds(layout: DashboardLayout): string[] {
  return [...new Set(layout.widgets.flatMap((widget) => widget.type === "links" ? widget.links.flatMap((link) => link.type === "report" ? [link.reportId] : [])
    : "source" in widget && widget.source.type === "report" ? [widget.source.reportId] : []))];
}
