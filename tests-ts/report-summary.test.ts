// quick-check: covers apps/api/src/report-summary.ts apps/api/src/report-meetings.ts
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../apps/api/src/index.ts";
import { defaultReportDefinition, formatReportCellForColumn, reportDatasetDefinition, type ReportCell, type ReportResultRow } from "../apps/api/src/report-builder.ts";
import { parseReportSummary, summarizeReportRows, summaryBucketStart } from "../apps/api/src/report-summary.ts";
import { reportInstallation, reportQueryBudget } from "./fixtures/report-query-budget.ts";

const members = reportDatasetDefinition("attendance.members")!; const meetings = reportDatasetDefinition("attendance.meetings")!;
const number = (value: number): ReportCell => ({ text: String(value), sortValue: value });
const row = (id: string, cells: Record<string, ReportCell>): ReportResultRow => ({ id, label: id, href: `/roster/${id}`, cells });
const request = (dataset: typeof members, value: unknown) => { const parsed = parseReportSummary(value, dataset, new Set(["robotics"])); assert.deepEqual(parsed.errors, []); return parsed.summary!; };
const rate = { calculate: "average", column: { key: "attendance.member.regular-rate" } };

test("a group's rate divides its summed meetings instead of averaging percentages", () => {
  const rows = [
    row("a", { "core.member.labels": { text: "Test Build; Test Code", sortValue: null }, "attendance.member.weighted-present": number(1), "attendance.member.weighted-eligible": number(1) }),
    row("b", { "core.member.labels": { text: "Test Build", sortValue: null }, "attendance.member.weighted-present": number(5), "attendance.member.weighted-eligible": number(10) }),
    row("c", { "core.member.labels": { text: "None", sortValue: null, empty: true }, "attendance.member.weighted-present": number(0), "attendance.member.weighted-eligible": number(0) }),
  ];
  const result = summarizeReportRows(rows, request(members, { groupBy: { column: { key: "core.member.labels" } }, measures: [rate, { calculate: "count" }], sort: { by: "value", direction: "desc" } }), members, new Map());
  assert.deepEqual(result.groups.map((group) => [group.label, ...group.values.map((value) => value.text)]), [["Test Code", "100%", "1"], ["Test Build", "54.5%", "2"], ["None", "", "1"]]);
  // The member with two labels counts once in the total.
  assert.deepEqual(result.total.map((value) => value.value), [54.5, 3]);
  assert.equal(result.measures[0]!.format, "percent");
});

test("members who share a name stay apart, keep their link, and the smallest values can come first", () => {
  const member = (id: string, present: number) => row(id, { "core.member.name": { text: "Test Student", sortValue: `Student\u0000Test\u0000${id}` }, "attendance.detail.present-count": number(present) });
  const result = summarizeReportRows([member("a", 5), member("b", 2), member("c", 9)], request(members, { groupBy: { column: { key: "core.member.name" } }, measures: [{ calculate: "total", column: { key: "attendance.detail.present-count" } }], sort: { by: "value", direction: "asc" }, limit: 2 }), members, new Map());
  assert.deepEqual(result.groups.map((group) => [group.href, group.values[0]!.value]), [["/roster/b", 2], ["/roster/a", 5]]);
  assert.equal(result.groupCount, 3); assert.equal(result.total[0]!.value, 16);
});

test("dates group by day, Monday week or month, fill empty periods and keep the newest", () => {
  assert.deepEqual(["2026-12-27", "2026-12-28", "2027-01-01"].map((date) => summaryBucketStart(date, "week")), ["2026-12-21", "2026-12-28", "2026-12-28"]);
  const meeting = (id: string, date: string, present: number) => row(id, { "attendance.meeting.date": { text: date, sortValue: date }, "attendance.meeting.present": number(present) });
  const rows = [meeting("a", "2026-10-31", 3), meeting("b", "2027-01-31", 4), meeting("c", "2026-10-01", 1)];
  const ask = (limit: number) => summarizeReportRows(rows, request(meetings, { groupBy: { column: { key: "attendance.meeting.date" }, bucket: "month" }, measures: [{ calculate: "total", column: { key: "attendance.meeting.present" } }, { calculate: "average", column: { key: "attendance.meeting.present" } }], limit }), meetings, new Map()).groups.map((group) => [group.key, group.values[0]!.value, group.values[1]!.value]);
  assert.deepEqual(ask(12), [["2026-10-01", 4, 2], ["2026-11-01", 0, null], ["2026-12-01", 0, null], ["2027-01-01", 4, 4]]);
  assert.deepEqual(ask(2).map(([key]) => key), ["2026-12-01", "2027-01-01"]);
});

test("durations total their exact minutes, not the rounded hours each row shows", () => {
  const dataset = { ...meetings, fields: [...meetings.fields, { id: "test.minutes", label: "Minutes", group: "Test", kind: "measure" as const, valueType: "number" as const, sortable: true, filterOperators: [], durationUnits: ["minutes", "hours", "hours_minutes"] as const, defaultDurationUnit: "hours" as const }] };
  const cell = { ...formatReportCellForColumn({ key: "test.minutes", unit: "hours" }, number(20)), minutes: 20, sortValue: 0.33, text: "0.33" };
  const rows = ["a", "b", "c"].map((id) => row(id, { "test.minutes": cell }));
  const total = (unit: string) => summarizeReportRows(rows, request(dataset, { measures: [{ calculate: "total", column: { key: "test.minutes", unit } }] }), dataset, new Map());
  assert.equal(total("hours").total[0]!.text, "1"); assert.equal(total("hours_minutes").total[0]!.text, "1:00");
});

test("an empty result has no groups, a zero total and no average", () => {
  const result = summarizeReportRows([], request(meetings, { groupBy: { column: { key: "attendance.meeting.date" }, bucket: "week" }, measures: [{ calculate: "count" }, { calculate: "average", column: { key: "attendance.meeting.present" } }] }), meetings, new Map());
  assert.deepEqual(result.groups, []); assert.deepEqual(result.total, [{ value: 0, text: "0" }, { value: null, text: "" }]);
});

test("requests that would mislead or cost too much are refused", () => {
  const bad = (value: unknown) => parseReportSummary(value, members, new Set(["robotics"])).errors.length;
  const count = { calculate: "count" };
  assert.equal(bad({ measures: [count] }), 0);
  assert.ok(bad(undefined)); assert.ok(bad({ measures: [] })); assert.ok(bad({ measures: Array(7).fill(count) }));
  assert.ok(bad({ measures: [{ ...rate, calculate: "total" }] }), "a percentage has no total");
  assert.ok(bad({ measures: [{ calculate: "average", column: { key: "attendance.label.rate", labelId: "robotics" } }] }), "a label's own rate can't be averaged");
  assert.ok(bad({ measures: [{ calculate: "total", column: { key: "core.member.name" } }] }));
  assert.ok(bad({ measures: [count], groupBy: { column: { key: "attendance.member.regular-rate" } } }));
  assert.ok(bad({ measures: [count], groupBy: { column: { key: "attendance.member.required-from" }, bucket: "year" } }));
  assert.ok(bad({ measures: [count], limit: 101 })); assert.ok(bad({ measures: [count], sort: { by: "sql", direction: "asc" } }));
});

test("the Worker groups real attendance, lists meetings and stays within the query budget", async () => {
  const installation = await reportInstallation(worker, ["attendance"]);
  try {
    const all = { period: { type: "all" as const } };
    const definition = { ...defaultReportDefinition(false, "attendance.meetings"), ...all };
    const table = await installation.json("/reports/query", { definition });
    assert.deepEqual(table.rows.map((item: ReportResultRow) => [item.label, item.cells["attendance.meeting.rate"]!.text, item.cells["attendance.meeting.present"]!.text, item.cells["attendance.meeting.absent"]!.text, item.cells["attendance.meeting.excused"]!.text]), [["Test Meeting 2", "0%", "0", "2", "1"], ["Test Meeting 1", "33.3%", "1", "2", "0"]]);
    const byDate = { definition, summary: { groupBy: { column: { key: "attendance.meeting.date" }, bucket: "month" }, measures: [{ calculate: "average", column: { key: "attendance.meeting.rate" } }] } };
    const summary = await installation.measure("/reports/summary", byDate);
    const teamRate = await installation.json("/reports/summary", { definition: { ...defaultReportDefinition(false), ...all }, summary: { measures: [rate] } });
    // The team's rate is the same number whether it is read by meeting or by member.
    assert.equal(JSON.parse(summary.body).summary.total[0].value, teamRate.summary.total[0].value);
    assert.ok(summary.queries <= reportQueryBudget, String(summary.queries));
    // A column filter still applies when the summary doesn't show its column.
    const filtered = await installation.json("/reports/summary", { definition: { ...defaultReportDefinition(false), ...all, columnFilters: [{ column: { key: "core.member.id" }, operator: "equals", value: "T-A" }] }, summary: { measures: [{ calculate: "count" }] } });
    assert.equal(filtered.summary.total[0].value, 1);
    assert.equal((await installation.call("/reports/summary", { definition, summary: { measures: [] } })).status, 400);

    // Labels and current-standing columns read the same with and without the evaluation a summary can skip.
    const labels = await installation.json("/reports/summary", { definition: { ...defaultReportDefinition(false), ...all }, summary: { groupBy: { column: { key: "core.member.labels" } }, measures: [{ calculate: "count" }] } });
    assert.deepEqual(labels.summary.groups.map((group: any) => [group.label, group.values[0].value]), [["None", 1], ["Test Build Team", 1], ["Test Mentors", 1], ["Test Outreach Crew", 1], ["Test Robotics Class", 1]]);
    const below = await installation.json("/reports/summary", { definition: { ...defaultReportDefinition(false), ...all, columnFilters: [{ column: { key: "attendance.member.assigned-policies" }, operator: "not_empty", value: "" }] }, summary: { measures: [{ calculate: "count" }] } });
    assert.equal(below.summary.total[0].value, 2);

    const start = new Date(Date.now() + 86_400_000 * 3).toISOString(), end = new Date(Date.now() + 86_400_000 * 3 + 3_600_000).toISOString();
    installation.db.raw.exec(`INSERT INTO meetings(id,installation_id,title,starts_at,ends_at,created_by,created_at) VALUES ('meet-next','primary','Test Next Meeting','${start}','${end}','admin','2026-10-01T00:00:00.000Z')`);
    const upcoming = await installation.json("/reports/query", { definition: { ...definition, period: { type: "upcoming" } } });
    assert.deepEqual(upcoming.rows.map((item: ReportResultRow) => [item.label, item.href, item.cells["attendance.meeting.rate"]!.text]), [["Test Next Meeting", "/meetings/meet-next", ""]]);
    assert.equal((await installation.call("/reports/query", { definition: { ...defaultReportDefinition(false), period: { type: "upcoming" } } })).status, 400);
  } finally { installation.db.raw.close(); }
});

test("a source the user can't open pauses the summary instead of showing zero", async () => {
  const installation = await reportInstallation(worker, ["attendance"]);
  try {
    installation.db.raw.exec("UPDATE platform_modules SET setup_complete=0 WHERE module_id='attendance'");
    const result = await installation.json("/reports/summary", { definition: defaultReportDefinition(false, "attendance.meetings"), summary: { measures: [{ calculate: "count" }] } });
    assert.equal(result.state, "paused"); assert.equal(result.summary, null); assert.ok(result.pausedReasons.length);
  } finally { installation.db.raw.close(); }
});
