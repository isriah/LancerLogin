import { formatHoursMinutes, parseReportColumn, reportColumnId, reportColumnLabel, type NormalizedReportDefinition, type ReportColumn, type ReportResultRow } from "./report-builder.ts";
import type { ReportDatasetDefinition, ReportFieldDefinition } from "../../../packages/shared/src/module-platform.ts";
import { preciseRate } from "../../../packages/shared/src/attendance-label-sets.ts";

/** Dates group into calendar days, weeks starting Monday (as weekly attendance policies count them) or months. */
export type SummaryBucket = "day" | "week" | "month";
export type SummaryMeasure = { calculate: "count" } | { calculate: "total" | "average"; column: ReportColumn };
export type ReportSummaryRequest = { groupBy: { column: ReportColumn; bucket?: SummaryBucket } | null; measures: SummaryMeasure[]; sort: { by: "group" | "value"; direction: "asc" | "desc" }; limit: number };
export type SummaryValue = { value: number | null; text: string };
export type ReportSummary = {
  measures: { label: string; format: "number" | "percent" | "duration" }[];
  /** The whole result, before `limit`. A row with several labels counts once here and once under each label. */
  total: SummaryValue[];
  groups: { key: string; label: string; href?: string; values: SummaryValue[] }[];
  groupCount: number;
  rowCount: number;
};

export const maxSummaryMeasures = 6, maxSummaryGroups = 100;
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Validate what to group by and calculate against the dataset's own field declarations. */
export function parseReportSummary(value: unknown, dataset: ReportDatasetDefinition, labelIds: ReadonlySet<string>, { allowMissingLabels = false } = {}): { summary?: ReportSummaryRequest; errors: string[] } {
  if (!isRecord(value)) return { errors: ["Choose what to calculate."] };
  const errors: string[] = []; const field = (column?: ReportColumn) => column && dataset.fields.find((item) => item.id === column.key);
  const parse = (column: unknown) => parseReportColumn(column, dataset, false, new Set(labelIds), allowMissingLabels, []);
  let groupBy: ReportSummaryRequest["groupBy"] = null;
  if (value.groupBy !== undefined && value.groupBy !== null) {
    const input = isRecord(value.groupBy) ? value.groupBy : {}; const column = parse(input.column); const item = field(column);
    const dated = item?.valueType === "date"; const bucket = input.bucket ?? (dated ? "day" : undefined);
    if (!column || !item || item.kind !== "dimension" || !item.sortable && !item.multiple) errors.push("Choose a field this source can group by.");
    else if (dated ? !["day", "week", "month"].includes(String(bucket)) : bucket !== undefined) errors.push("Choose whether dates group by day, week or month.");
    else groupBy = { column, ...(dated ? { bucket: bucket as SummaryBucket } : {}) };
  }
  const inputs = Array.isArray(value.measures) ? value.measures : [];
  const measures = inputs.slice(0, maxSummaryMeasures).flatMap((input): SummaryMeasure[] => {
    if (!isRecord(input)) return [];
    if (input.calculate === "count") return [{ calculate: "count" }];
    const column = parse(input.column); const item = field(column);
    // A percentage has a rate for the whole group, but no total.
    if (!column || !item || item.valueType !== "number" || item.summarizable === false || input.calculate !== "average" && (input.calculate !== "total" || item.ratio)) return [];
    return [{ calculate: input.calculate, column }];
  });
  if (!inputs.length || measures.length !== inputs.length) errors.push("Choose a number this source can total, average or count.");
  const sort = value.sort === undefined ? { by: "group", direction: "asc" } : value.sort; const limit = value.limit ?? maxSummaryGroups;
  if (!isRecord(sort) || !["group", "value"].includes(String(sort.by)) || !["asc", "desc"].includes(String(sort.direction))) errors.push("Choose how to order the results.");
  if (!Number.isSafeInteger(limit) || Number(limit) < 1 || Number(limit) > maxSummaryGroups) errors.push(`Show between 1 and ${maxSummaryGroups} results.`);
  return errors.length ? { errors } : { errors, summary: { groupBy, measures, sort: sort as ReportSummaryRequest["sort"], limit: Number(limit) } };
}

/** The columns a summary reads, so a projection computes their cells. */
export function summaryColumns(summary: ReportSummaryRequest, dataset: ReportDatasetDefinition): ReportColumn[] {
  const columns = summary.measures.flatMap((measure) => {
    if (measure.calculate === "count") return [];
    const ratio = dataset.fields.find((field) => field.id === measure.column.key)?.ratio;
    return ratio ? [{ key: ratio.of }, { key: ratio.over }] : [measure.column];
  });
  return summary.groupBy ? [summary.groupBy.column, ...columns] : columns;
}

type Sum = { sum: number; over: number; values: number };
type Group = { key: string; label: string; href?: string; mixed?: boolean; rows: number; sums: Sum[] };

const shift = (date: string, days: number) => { const value = new Date(`${date}T12:00:00.000Z`); value.setUTCDate(value.getUTCDate() + days); return value.toISOString().slice(0, 10); };
export function summaryBucketStart(date: string, bucket: SummaryBucket): string {
  if (bucket === "month") return `${date.slice(0, 7)}-01`;
  if (bucket === "day") return date;
  const day = new Date(`${date}T12:00:00.000Z`).getUTCDay();
  return shift(date, day === 0 ? -6 : 1 - day);
}
const nextBucket = (start: string, bucket: SummaryBucket) => bucket === "day" ? shift(start, 1) : bucket === "week" ? shift(start, 7) : summaryBucketStart(shift(start, 31), "month");

/** Group finished report rows and calculate each measure. Reads nothing: access, period and filters were applied to `rows`. */
export function summarizeReportRows(rows: readonly ReportResultRow[], summary: ReportSummaryRequest, dataset: ReportDatasetDefinition, labelNames: Map<string, string>, recentDays?: number): ReportSummary {
  const fields = new Map(dataset.fields.map((field) => [field.id, field] as const));
  const measures = summary.measures.map((measure) => {
    if (measure.calculate === "count") return { calculate: "count" as const, format: "number" as const, label: "Count" };
    const field: ReportFieldDefinition = fields.get(measure.column.key)!; const id = reportColumnId(measure.column);
    return { calculate: measure.calculate, id, ratio: field.ratio, unit: measure.column.unit, format: field.ratio ? "percent" as const : field.durationUnits ? "duration" as const : "number" as const, label: reportColumnLabel(measure.column, labelNames, recentDays) };
  });
  const empty = (): Sum[] => measures.map(() => ({ sum: 0, over: 0, values: 0 }));
  const add = (target: { rows: number; sums: Sum[] }, row: ReportResultRow) => {
    target.rows += 1;
    measures.forEach((measure, index) => {
      if (measure.calculate === "count") return;
      const sum = target.sums[index]!; const cell = row.cells[measure.ratio?.of ?? measure.id];
      const value = cell?.minutes ?? cell?.sortValue; const over = measure.ratio ? row.cells[measure.ratio.over]?.sortValue : 0;
      if (typeof value !== "number" || typeof over !== "number") return;
      sum.sum += value; sum.over += over; sum.values += 1;
    });
  };
  const result = (target: { rows: number; sums: Sum[] }): SummaryValue[] => measures.map((measure, index) => {
    if (measure.calculate === "count") return { value: target.rows, text: String(target.rows) };
    const sum = target.sums[index]!;
    const exact = measure.ratio ? preciseRate(sum.sum, sum.over) : measure.calculate === "total" ? sum.sum : sum.values ? sum.sum / sum.values : null;
    if (exact === null) return { value: null, text: "" };
    if (measure.format === "percent") return { value: exact, text: `${exact}%` };
    if (measure.unit === "hours_minutes") return { value: Math.round(exact), text: formatHoursMinutes(exact) };
    const value = Math.round((measure.unit === "hours" ? exact / 60 : exact) * 100) / 100;
    return { value, text: value.toLocaleString("en-US") };
  });

  const total = { rows: 0, sums: empty() }; const groups = new Map<string, Group>(); const by = summary.groupBy;
  const groupField = by && fields.get(by.column.key); const groupId = by && reportColumnId(by.column);
  for (const row of rows) {
    add(total, row);
    if (!by || !groupField || !groupId) continue;
    const cell = row.cells[groupId]; let members: { key: string; label: string }[];
    if (by.bucket) {
      const date = /^\d{4}-\d{2}-\d{2}/.exec(typeof cell?.sortValue === "string" ? cell.sortValue : cell?.text ?? "")?.[0];
      // A row without a date has no place on a time axis; it still counts in the total.
      if (!date) continue;
      const start = summaryBucketStart(date, by.bucket); members = [{ key: start, label: start }];
    } else if (!cell || cell.empty || !cell.text.trim()) members = [{ key: "", label: "None" }];
    else if (groupField.multiple) members = [...new Set(cell.text.split("; "))].map((label) => ({ key: label, label }));
    // Members who share a name have different sort values, which include their member ID.
    else members = [{ key: String(cell.sortValue ?? cell.text), label: cell.text }];
    for (const member of members) {
      let group = groups.get(member.key);
      if (!group) groups.set(member.key, group = { ...member, href: row.href, rows: 0, sums: empty() });
      else if (group.href !== row.href) group.mixed = true;
      add(group, row);
    }
  }
  const direction = summary.sort.direction === "asc" ? 1 : -1;
  let ordered: Group[];
  if (by?.bucket) {
    ordered = [...groups.values()].sort((left, right) => left.key < right.key ? -1 : 1);
    // Keep the axis even: a month with nothing recorded shows as zero, or as a gap for averages and rates. The newest periods are kept.
    if (ordered.length) {
      const filled: Group[] = []; const last = ordered.at(-1)!.key;
      const starts: string[] = [];
      for (let start = ordered[0]!.key; start <= last && starts.length < 5000; start = nextBucket(start, by.bucket)) starts.push(start);
      for (const start of starts.slice(-summary.limit)) filled.push(groups.get(start) ?? { key: start, label: start, rows: 0, sums: empty() });
      ordered = filled;
    }
    if (direction < 0) ordered.reverse();
  } else {
    const value = new Map<Group, number | null>([...groups.values()].map((group) => [group, result(group)[0]!.value]));
    ordered = [...groups.values()].sort((left, right) => {
      if (summary.sort.by === "value") {
        const a = value.get(left)!, b = value.get(right)!;
        if (a === null !== (b === null)) return a === null ? 1 : -1;
        if (a !== null && b !== null && a !== b) return (a - b) * direction;
        return left.key.localeCompare(right.key);
      }
      return left.key.localeCompare(right.key) * direction;
    }).slice(0, summary.limit);
  }
  return {
    measures: measures.map(({ label, format }) => ({ label, format })), total: result(total),
    groups: ordered.map((group) => ({ key: group.key, label: group.label, ...(group.href && !group.mixed && !by?.bucket && !groupField?.multiple ? { href: group.href } : {}), values: result(group) })),
    groupCount: groups.size, rowCount: rows.length,
  };
}

/** A definition whose columns are only what the summary and the definition's own filters and sort need, so a run computes no more. */
export function summaryDefinition(definition: NormalizedReportDefinition, summary: ReportSummaryRequest, dataset: ReportDatasetDefinition): NormalizedReportDefinition {
  const identity = definition.columns[0]!; const wanted = [identity, definition.sort.column, ...summaryColumns(summary, dataset)]; const seen = new Set<string>();
  // A column the report already shows keeps its unit, because the report's filters on it use that unit.
  const shown = new Map(definition.columns.map((column) => [reportColumnId(column), column]));
  return { ...definition, columns: wanted.flatMap((column) => { const id = reportColumnId(column); if (seen.has(id)) return []; seen.add(id); return [shown.get(id) ?? column]; }) };
}
