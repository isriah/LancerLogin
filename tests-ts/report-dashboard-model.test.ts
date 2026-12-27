// quick-check: covers apps/dashboard/src/report-dashboard-model.ts packages/shared/src/walkthrough.ts
// The Reports dashboard's own choices: ready-made widgets, the built-in layout and comparison periods. Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../apps/api/src/index.ts";
import { createSessionCodec } from "../apps/api/src/runtime-security.ts";
import { BackupDatabase, sessionSecret } from "./fixtures/backup-database.ts";
import { validateDashboardLayout } from "../apps/api/src/report-dashboard.ts";
import { validWalkthroughProgress } from "../packages/shared/src/walkthrough.ts";
import { activityChoices, addMonths, besideTarget, bucketIndex, builtInLayout, changeText, cleanText, dropBeside, dropWidget, earlierPeriod, groupFields, linkTarget, moveWidget, narrowMemberDefinition, placeWidgets, resizeWidget, resizeWidgetHeight, shares, startingPoints, widgetDefinition, type Widget } from "../apps/dashboard/src/report-dashboard-model.ts";
import type { ReportCatalog } from "../apps/dashboard/src/saved-reports.ts";

const db = new BackupDatabase(); test.after(() => db.raw.close());
const cookie = "lancerlogin_session=" + await createSessionCodec(sessionSecret).issue({ userId: "admin", role: "admin" });
const catalog = await (await worker.fetch(new Request("https://fixture.test/reports/catalog", { headers: { cookie } }), { DB: db, SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, APP_MODE: "configured" } as never)).json() as ReportCatalog;

test("every ready-made widget is one the API accepts, and the built-in dashboard puts what needs action first", () => {
  const points = startingPoints(catalog); assert.ok(points.length >= 8); assert.equal(new Set(points.map((point) => point.id)).size, points.length);
  const { layout, errors } = validateDashboardLayout({ version: 1, widgets: points.slice(0, 12).map((point) => ({ ...point.widget, id: point.id })) });
  assert.deepEqual(errors, []); assert.equal(layout!.widgets.length, Math.min(12, points.length));
  const builtIn = builtInLayout(catalog); assert.deepEqual(validateDashboardLayout(builtIn).errors, []);
  assert.deepEqual(builtIn.widgets.map((widget) => widget.id), ["below-target", "team-rate", "rate-trend", "upcoming-meetings", "attendance-ranking"]);
});

test("each other module gets one total from its own fields, in hours when it records time", () => {
  const field = (id: string, extra = {}) => ({ id, label: "Test minutes", group: "Test", kind: "measure" as const, valueType: "number" as const, sortable: true, available: true, requiresLabel: false, filterOperators: [], ...extra });
  const plugin = { ...catalog.datasets.find((dataset) => dataset.id === "attendance.meetings")!, id: "test.entries", label: "Test entries", capability: "test.manage", rowIdentity: "test.entry.id", fields: [field("test.entry.count"), field("test.entry.minutes", { durationUnits: ["minutes", "hours"] })], defaultColumns: ["test.entry.count"], defaultSort: { field: "test.entry.count", direction: "asc" as const } };
  const points = startingPoints({ ...catalog, attendanceAvailable: false, datasets: [plugin as never, { ...plugin, id: "test.other", label: "Test other" } as never] });
  assert.deepEqual(points.map((point) => point.widget.title), ["Total test hours"]); assert.deepEqual((points[0]!.widget as any).measure, { calculate: "total", column: { key: "test.entry.minutes", unit: "hours" } });
  assert.deepEqual(builtInLayout({ ...catalog, attendanceAvailable: false, datasets: [plugin as never] }).widgets.map((widget) => widget.title), ["Total test hours"]);
});

test("charts group by names, never a row's internal ID", () => {
  for (const dataset of catalog.datasets) assert.ok(!groupFields(dataset).some((field) => field.id === dataset.rowIdentity), dataset.id);
  assert.equal(groupFields(catalog.datasets.find((dataset) => dataset.id === "attendance.members"))[0]!.id, "core.member.name");
});

test("a Members widget that uses one module's fields asks that module alone", () => {
  const combined = catalog.datasets.find((dataset) => dataset.id === "core.combined-members"); if (!combined) return;
  const definition = { ...widgetDefinition(catalog, combined.id, { type: "all" }), columns: [{ key: "core.member.name" }], sort: { column: { key: "core.member.name" }, direction: "asc" as const } };
  assert.equal(narrowMemberDefinition(catalog, definition, [{ key: "attendance.member.regular-rate" }]).dataset, "attendance.members");
  assert.equal(narrowMemberDefinition(catalog, definition, [{ key: "core.member.status" }]).dataset, combined.id);
});

test("comparisons use the same dates of an earlier period, across short months and years", () => {
  assert.deepEqual(earlierPeriod({ type: "current_month" }, "2026-03-01", "2026-03-31", "previous"), { from: "2026-02-01", to: "2026-02-28" });
  assert.deepEqual(earlierPeriod({ type: "last_month" }, "2026-03-01", "2026-03-31", "previous"), { from: "2026-02-01", to: "2026-02-28" });
  assert.deepEqual(earlierPeriod({ type: "last_days", days: 7 }, "2026-12-26", "2027-01-01", "previous"), { from: "2026-12-19", to: "2026-12-25" });
  assert.deepEqual(earlierPeriod({ type: "current_year" }, "2026-01-01", "2026-12-27", "previous"), { from: "2025-01-01", to: "2025-12-27" });
  assert.deepEqual(earlierPeriod({ type: "fixed", from: "2028-02-29", to: "2028-03-05" }, "2028-02-29", "2028-03-05", "last_year"), { from: "2027-02-28", to: "2027-03-05" });
  assert.equal(addMonths("2026-12-31", 2), "2027-02-28");
  // Weeks start on Monday, as the API groups them.
  assert.equal(bucketIndex("2026-12-01", "2026-11-30", "week"), 0); assert.equal(bucketIndex("2026-12-01", "2026-12-14", "week"), 2); assert.equal(bucketIndex("2026-11-15", "2027-01-01", "month"), 2);
});

test("percentages add up to 100, and changes read as sentences", () => {
  assert.deepEqual(shares([1, 1, 1]), [34, 33, 33]); assert.deepEqual(shares([0, 0]), [0, 0]); assert.equal(shares([210, 131, 12]).reduce((a, b) => a + b), 100);
  assert.equal(changeText(54, 50, "percent"), "4 points higher than the previous period"); assert.equal(changeText(3, 5.5, "number"), "2.5 lower than the previous period");
  assert.equal(changeText(3, 3, "number"), "Same as the previous period"); assert.equal(changeText(3, null, "number"), "Nothing to compare in the previous period");
});

test("links open only what this person can, and activity choices follow their role", () => {
  const pages = [["/dashboard", "Meetings"], ["/settings/session", "Settings"]] as const; const reports = [{ id: "r1", name: "Test report" }] as never;
  assert.deepEqual(linkTarget({ type: "page", path: "/dashboard", label: "Old name" }, pages, reports), { label: "Meetings", href: "/dashboard" });
  // An Admin's Settings page isn't an Operator's, so the link opens their own.
  assert.deepEqual(linkTarget({ type: "page", path: "/settings/organization", label: "Settings" }, pages, reports), { label: "Settings", href: "/settings/session" });
  assert.deepEqual(linkTarget({ type: "page", path: "/kiosks", label: "Kiosks" }, pages, reports), { label: "Kiosks" });
  assert.deepEqual(linkTarget({ type: "report", reportId: "r1" }, pages, reports), { label: "Test report", href: "/reports/view/r1" });
  assert.deepEqual(linkTarget({ type: "report", reportId: "r2" }, pages, reports), { label: "Unavailable report" });
  const operator = activityChoices({ role: "operator", attendanceAvailable: false }); assert.ok(operator.length && operator.every((event) => !event.admin && !event.attendance)); assert.ok(activityChoices({ role: "admin", attendanceAvailable: true }).some((event) => event.admin));
});

test("pasted titles and notes lose the control characters the API refuses", () => {
  const pasted = "Test\tline one\vline two\r\nline three\u0007\u007f"; const text = cleanText(pasted, true), title = cleanText(pasted);
  assert.equal(text, "Test line one\nline two\nline three"); assert.equal(title, "Test line one line two line three");
  assert.deepEqual(validateDashboardLayout({ version: 1, widgets: [{ id: "n", type: "note", title, width: 4, height: 5, text }] }).errors, []);
});

test("widgets move one place and stop at the ends", () => {
  const widgets = ["a", "b", "c"].map((id) => ({ id })) as Widget[]; const ids = (items: Widget[]) => items.map((item) => item.id).join("");
  assert.equal(ids(moveWidget(widgets, "b", -1)), "bac"); assert.equal(ids(moveWidget(widgets, "c", 1)), "abc"); assert.equal(ids(moveWidget(widgets, "a", -1)), "abc");
});

const card = (id: string, width: number, height = 6) => ({ id, type: "table", width, height }) as Widget; const spots = (items: Widget[]) => placeWidgets(items).map(({ column, row }) => `${column},${row}`).join(" "); const sizes = (items: Widget[]) => items.map((item) => `${item.id}${item.width}`).join(" ");

test("widgets fill a row in order, and stack beside a taller one", () => {
  assert.equal(spots([card("a", 8, 12), card("b", 4), card("c", 4), card("d", 12)]), "0,0 8,0 8,6 0,12"); assert.equal(spots([card("a", 8), card("b", 8), card("c", 4)]), "0,0 0,6 8,6");
  assert.deepEqual(placeWidgets([card("a", 8), card("b", 4)], 1), [{ column: 0, row: 0 }, { column: 0, row: 6 }], "a phone has one column");
  // Whatever the shapes, nothing overlaps or leaves the grid.
  let seed = 7; const next = (most: number) => { seed = seed * 48271 % 2147483647; return 1 + seed % most; };
  for (let round = 0; round < 200; round += 1) { const items = Array.from({ length: 12 }, (_, index) => card(String(index), next(12), next(24))), places = placeWidgets(items); items.forEach((a, i) => { assert.ok(places[i]!.column + a.width <= 12); items.slice(0, i).forEach((b, j) => assert.ok(places[i]!.column >= places[j]!.column + b.width || places[j]!.column >= places[i]!.column + a.width || places[i]!.row >= places[j]!.row + b.height || places[j]!.row >= places[i]!.row + a.height)); }); }
});

test("a dragged widget lands nearest to where it is held", () => {
  const items = [card("a", 4), card("b", 4), card("c", 4), card("d", 12)]; const order = (id: string, column: number, row: number) => dropWidget(items, id, { column, row }, 2).map((item) => item.id).join("");
  assert.equal(order("a", 0.4, 0.5), "abcd"); assert.equal(order("a", 7.6, 0), "bcad"); assert.equal(order("c", 0.3, 0.2), "cabd"); assert.equal(order("d", 0, -1), "dabc"); assert.equal(order("a", 0, 14), "bcda");
});

test("a widget dropped beside another shares its line, and both narrow to fit", () => {
  const beside = (items: Widget[], id: string, target: string, side: "left" | "right") => { const next = dropBeside(items, id, target, side); return next && `${sizes(next)} | ${spots(next)}`; };
  assert.equal(beside([card("a", 12), card("b", 12)], "b", "a", "right"), "a6 b6 | 0,0 6,0"); assert.equal(beside([card("a", 12), card("b", 12)], "b", "a", "left"), "b6 a6 | 0,0 6,0"); assert.equal(beside([card("a", 12), card("b", 4)], "b", "a", "right"), "a8 b4 | 0,0 8,0");
  assert.equal(beside([card("a", 4), card("b", 8), card("c", 12)], "a", "b", "right"), "b8 a4 c12 | 0,0 8,0 0,6", "widths that fit stay"); assert.equal(beside([card("a", 4), card("b", 12), card("c", 4)], "c", "a", "right"), "a4 c4 b12 | 0,0 4,0 0,6");
  assert.equal(beside([card("a", 8), card("b", 4), card("c", 12)], "c", "b", "left"), "a6 c3 b3 | 0,0 6,0 9,0", "the rest of the line gives way"); assert.equal(beside([card("a", 3), card("b", 3), card("c", 3), card("d", 3), card("e", 12)], "e", "b", "left"), undefined, "no room left");
  assert.equal(beside([card("a", 4), card("b", 8), card("c", 12)], "a", "c", "left"), "b12 a4 c8 | 0,0 0,6 4,6", "the line it left stays full"); assert.equal(beside([card("a", 8, 12), card("b", 4), card("c", 4), card("d", 12)], "d", "c", "right"), "a6 b4 c3 d3 | 0,0 6,0 6,6 9,6", "beside a taller widget");
  const items = [card("a", 12), card("b", 6), card("c", 6)]; const over = (column: number, row: number) => besideTarget(items, "c", { column, row }); assert.deepEqual(over(1, 0.5), { target: "a", side: "left" }); assert.deepEqual(over(11, 5), { target: "a", side: "right" }); assert.equal(over(6, 2), undefined); assert.equal(over(7, 7), undefined); assert.equal(over(3, 40), undefined);
  // Whatever the shapes, a shared line keeps every widget at a width it can have.
  let seed = 11; const roll = (most: number) => { seed = seed * 48271 % 2147483647; return seed % most; }; let shared = 0;
  for (let round = 0; round < 300; round += 1) { const all = Array.from({ length: 8 }, (_, index) => card(String(index), 3 + roll(10), 5 + roll(12))); const id = roll(8), target = (id + 1 + roll(7)) % 8; const next = dropBeside(all, String(id), String(target), roll(2) ? "left" : "right"); if (!next) continue; shared += 1; assert.deepEqual(next.map((item) => item.id).sort(), all.map((item) => item.id)); assert.ok(next.every((item) => item.width >= 3 && item.width <= 12)); const at = placeWidgets(next); assert.equal(at[next.findIndex((item) => item.id === String(id))]!.row, at[next.findIndex((item) => item.id === String(target))]!.row); }
  assert.ok(shared > 100, String(shared));
});

test("a shared border gives one widget what the other loses, until that one can't get narrower", () => {
  const items = [card("a", 8), card("b", 4)]; assert.equal(sizes(resizeWidget(items, "a", "right", -2)), "a6 b6"); assert.equal(sizes(resizeWidget(items, "b", "left", -2)), "a6 b6"); assert.equal(sizes(resizeWidget(items, "a", "right", 1)), "a9 b3");
  assert.equal(sizes(resizeWidget(items, "a", "right", 4)), "a12 b4"); assert.equal(sizes(resizeWidget(items, "b", "left", -8)), "a8 b12"); assert.equal(sizes(resizeWidget([card("a", 4)], "a", "right", -3)), "a3");
  // Every widget along the border moves with it, stacked ones included, and others don't.
  assert.equal(sizes(resizeWidget([card("a", 8, 12), card("b", 4), card("c", 4), card("d", 8)], "a", "right", -1)), "a7 b5 c5 d8"); assert.equal(sizes(resizeWidget([card("a", 8, 12), card("b", 4), card("c", 4)], "c", "left", 1)), "a9 b3 c3");
  assert.equal(resizeWidgetHeight(items, "a", -9)[0]!.height, 5); assert.equal(resizeWidgetHeight(items, "a", 90)[0]!.height, 24);
});

test("walkthrough progress saved on a removed Overview step stays valid, in the dashboard and in backups", () => {
  for (const stepId of ["filters", "leaderboard", "trend", "widgets", "customize"]) assert.ok(validWalkthroughProgress({ pageId: "reports", version: 1, status: "in_progress", stepId }), stepId);
  assert.equal(validWalkthroughProgress({ pageId: "reports", version: 1, status: "in_progress", stepId: "other" }), false);
});
