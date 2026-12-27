// quick-check: covers apps/api/src/report-dashboard.ts apps/api/src/worker/report-dashboard.ts apps/api/migrations/0124_report_dashboards.sql
// Reports dashboards: layout validation, personal copies, the team default, and backup schema 59. Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../apps/api/src/index.ts";
import { createSessionCodec } from "../apps/api/src/runtime-security.ts";
import { defaultReportDefinition } from "../apps/api/src/report-builder.ts";
import { validateDashboardLayout } from "../apps/api/src/report-dashboard.ts";
import { BackupDatabase, backupClient, sessionSecret } from "./fixtures/backup-database.ts";
import { omitContestResubmissionFields } from "./fixtures/backup-versions.ts";

const meetings = { type: "dataset", definition: defaultReportDefinition(false, "attendance.meetings") }, members = { type: "dataset", definition: defaultReportDefinition(false) };
const average = (key: string) => ({ calculate: "average", column: { key } }), total = (key: string) => ({ calculate: "total", column: { key } });
const byDay = { column: { key: "attendance.meeting.date" }, bucket: "day" };
const widgets = [
  { type: "number", source: members, measure: average("attendance.member.regular-rate"), compare: true },
  { type: "goal", source: members, measure: total("attendance.detail.present-count"), target: 40 },
  { type: "bar", source: members, groupBy: { column: { key: "core.member.labels" } }, measure: average("attendance.member.regular-rate"), order: "bottom", limit: 5, target: 80 },
  { type: "line", source: meetings, groupBy: { ...byDay, bucket: "week" }, measure: average("attendance.meeting.rate") },
  { type: "breakdown", source: meetings, groupBy: null, measures: ["present", "absent", "excused"].map((name) => total(`attendance.meeting.${name}`)) },
  { type: "table", source: { type: "report", reportId: "test-report" }, limit: 5 },
  { type: "note", text: "Bring safety glasses.\nThanks!" },
  { type: "links", links: [{ type: "page", path: "/settings/members", label: "Members" }, { type: "report", reportId: "test-report" }] },
  { type: "heatmap", source: meetings, groupBy: byDay, measure: { calculate: "count" } },
  { type: "comparison", source: meetings, groupBy: { ...byDay, bucket: "month" }, measure: average("attendance.meeting.rate"), against: "last_year" },
  { type: "activity", events: ["report.created", "meeting.created"], limit: 10 },
].map((widget, index) => ({ id: `w${index}`, title: `Test widget ${index}`, width: 4, height: 9, ...widget }));
const layout = (...items: unknown[]) => ({ version: 1, widgets: items });
const note = (id = "n", text = "Test note") => ({ id, type: "note", title: "Test note", width: 8, height: 5, text });

test("a layout holds every widget type and drops fields it doesn't know", () => {
  const { layout: saved, errors } = validateDashboardLayout(layout(...widgets.map((widget) => ({ ...widget, onclick: "x" }))));
  assert.deepEqual(errors, []); assert.deepEqual(saved!.widgets.map((widget) => widget.type), widgets.map((widget) => widget.type));
  assert.equal(JSON.stringify(saved).includes("onclick"), false);
  assert.deepEqual(validateDashboardLayout(JSON.parse(JSON.stringify(saved))).layout, saved, "a saved layout reads back unchanged");
});

test("a dashboard saved with named sizes keeps its widths, and no widget is smaller than it can be read", () => {
  const shapes = (...items: unknown[]) => validateDashboardLayout(layout(...items)).layout!.widgets.map(({ width, height }) => [width, height]);
  const named = (size: string, index: number) => { const { width: _width, height: _height, ...rest } = widgets[index]! as Record<string, unknown>; return { ...rest, size }; };
  assert.deepEqual(shapes(named("small", 0), named("medium", 3), named("full", 5)), [[4, 5], [8, 9], [12, 9]]);
  assert.deepEqual(shapes({ ...widgets[3], width: 1, height: 1 }), [[4, 6]]); assert.equal(JSON.stringify(validateDashboardLayout(layout(named("small", 0))).layout).includes("size"), false);
});

test("deleted labels and missing modules never block saving the other widgets", () => {
  const definition = { ...defaultReportDefinition(false), labelIds: ["deleted-label"] };
  assert.ok(validateDashboardLayout(layout({ ...widgets[0], source: { type: "dataset", definition } })).layout);
  assert.ok(validateDashboardLayout(layout({ ...widgets[1], source: { type: "dataset", definition: { ...definition, dataset: "removed-plugin.entries" } }, measure: total("removed-plugin.entry.minutes") })).layout);
});

test("a field an update or uninstalled plugin took away fails its card, not the dashboard", () => {
  const combined = { ...defaultReportDefinition(false, "core.combined-members"), visitLabelIds: ["test"], visitLabelMatch: "any", period: { type: "baseline", module: "removed-plugin" } };
  const gone = { ...widgets[0], source: { type: "dataset", definition: { ...combined, columns: [...combined.columns, { key: "removed.member.minutes", unit: "hours" }] } }, measure: { calculate: "total", column: { key: "removed.member.minutes", unit: "hours" } } };
  assert.ok(validateDashboardLayout(layout(gone)).errors.length, "it can't be saved as new"); const kept = validateDashboardLayout(layout(gone, note()), { stored: true }); assert.deepEqual(kept.errors, []); assert.equal(kept.layout!.widgets.length, 2);
  assert.deepEqual(validateDashboardLayout(JSON.parse(JSON.stringify(kept.layout)), { stored: true }).layout, kept.layout);
  const saved = kept.layout!.widgets; assert.equal(validateDashboardLayout(layout({ ...gone, title: "Renamed", width: 12, height: 10 }, note("new")), { kept: saved }).layout?.widgets.length, 2, "it can be saved again");
  assert.ok(validateDashboardLayout(layout({ ...gone, measure: { calculate: "total", column: { key: "removed.member.other" } } }), { kept: saved }).errors.length, "but not changed");
  for (const change of [{ columns: [] }, { columns: "x" }, { labelIds: [1] }, { period: null }, { sort: null }, { extra: { a: 1 } }, { columnFilters: [{}] }]) assert.ok(validateDashboardLayout(layout({ ...gone, source: { type: "dataset", definition: { ...gone.source.definition, ...change } } }), { stored: true }).errors.length, JSON.stringify(change));
});

test("layouts that couldn't work, or could leave LancerLogin, are refused", () => {
  const refused = (widget: unknown) => assert.ok(validateDashboardLayout(layout(widget)).errors.length, JSON.stringify(widget).slice(0, 200));
  for (const path of ["https://example.test", "//example.test", "javascript:alert(1)", "/a/../b", "/a?b=c", "reports", "/\\example.test"]) refused({ ...widgets[7], links: [{ type: "page", path, label: "Test" }] });
  for (const change of [{ type: "html" }, { width: undefined }, { width: 13 }, { width: 2.5 }, { height: 0 }, { height: 25 }, { width: undefined, size: "huge" }, { title: " " }, { title: "a\u0000" }, { id: "../x" }, { source: { type: "report", reportId: "a'b" } }, { source: undefined }, { measure: total("attendance.member.regular-rate") }]) refused({ ...widgets[0], ...change });
  refused({ ...widgets[1], target: 0 }); refused({ ...widgets[2], limit: 26 }); refused({ ...widgets[3], source: members, groupBy: { column: { key: "core.member.name" } } }); refused({ ...widgets[3], groupBy: null });
  refused({ ...widgets[4], measures: [total("attendance.meeting.present")] }); refused({ ...widgets[4], measures: [average("attendance.meeting.present"), average("attendance.meeting.absent")] });
  refused({ ...widgets[8], groupBy: { ...byDay, bucket: "week" } }); refused(note("n", "x".repeat(2001))); refused({ ...widgets[10], events: ["DROP TABLE"] });
  for (const value of [null, [], { version: 2, widgets: [] }, layout(...Array.from({ length: 13 }, (_, index) => note(`n${index}`))), layout(note(), note())]) assert.ok(validateDashboardLayout(value).errors.length);
  assert.deepEqual(validateDashboardLayout(layout()).layout, layout(), "a dashboard may be empty");
});

async function setup() {
  const db = new BackupDatabase(); const env = { DB: db, SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, APP_MODE: "configured" };
  const as = (userId: string, role: "admin" | "operator") => async (method: string, path = "/reports/dashboard", body?: unknown) => {
    const cookie = "lancerlogin_session=" + await createSessionCodec(sessionSecret).issue({ userId, role });
    const result = await worker.fetch(new Request("https://fixture.test" + path, { method, headers: { cookie, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }), env as never);
    return { status: result.status, body: await result.json() as any };
  };
  const report = (id: string, owner: string, scope: string, name: string) => db.raw.prepare("INSERT INTO saved_report_views(id,installation_id,owner_user_id,scope,name,definition_json,created_by,updated_by,created_at,updated_at) VALUES (?,'primary',?,?,?,?,?,?,'2026-10-01','2026-10-01')").run(id, owner, scope, name, JSON.stringify(defaultReportDefinition(false)), owner, owner);
  return { db, admin: as("admin", "admin"), operator: as("operator", "operator"), report };
}

test("a personal dashboard belongs to one person, never overwrites a newer save, and resets", async (t) => {
  const { db, admin, operator } = await setup(); t.after(() => db.raw.close());
  assert.deepEqual((await operator("GET")).body, { personal: null, team: null, canSetDefault: false });
  const first = await operator("PUT", undefined, { layout: layout(note()), revision: 0 }); assert.equal(first.status, 200); const opened = first.body.personal.revision;
  assert.equal((await admin("GET")).body.personal, null);
  // Another tab that also started with no saved dashboard, then one holding an old revision.
  assert.equal((await operator("PUT", undefined, { layout: layout(), revision: 0 })).status, 409);
  const second = (await operator("PUT", undefined, { layout: layout(note(), note("n2")), revision: opened })).body.personal.revision; assert.ok(second > opened);
  const stale = await operator("PUT", undefined, { layout: layout(), revision: opened }); assert.deepEqual([stale.status, stale.body.code], [409, "report_dashboard_changed"]);
  assert.equal((await operator("DELETE", `/reports/dashboard?revision=${opened}`)).status, 409); assert.equal((await operator("DELETE")).status, 400);
  assert.equal((await operator("GET")).body.personal.layout.widgets.length, 2);
  assert.equal((await operator("DELETE", `/reports/dashboard?revision=${second}`)).body.personal, null);
  // A page still open from before the reset can't replace or remove the dashboard saved after it.
  await new Promise((resolve) => setTimeout(resolve, 5)); assert.equal((await operator("PUT", undefined, { layout: layout(note("new")), revision: 0 })).status, 200);
  for (const old of [opened, second]) { assert.equal((await operator("PUT", undefined, { layout: layout(), revision: old })).status, 409); assert.equal((await operator("DELETE", `/reports/dashboard?revision=${old}`)).status, 409); }
  assert.equal((await operator("PUT", undefined, { layout: layout({ ...note(), type: "html" }), revision: 0 })).status, 400);
});

test("only an Admin sets the team default, personal copies keep their layout, and both are audited or private", async (t) => {
  const { db, admin, operator } = await setup(); t.after(() => db.raw.close());
  assert.equal((await operator("PUT", "/reports/dashboard/team", { layout: layout(), revision: 0 })).status, 403);
  assert.equal((await operator("DELETE", "/reports/dashboard/team?revision=1")).status, 403);
  await operator("PUT", undefined, { layout: layout(note()), revision: 0 });
  assert.equal((await admin("PUT", "/reports/dashboard/team", { layout: layout(note("a"), note("b")), revision: 0 })).status, 200);
  const seen = (await operator("GET")).body; assert.equal(seen.personal.layout.widgets.length, 1); assert.equal(seen.team.layout.widgets.length, 2);
  assert.equal((await admin("PUT", "/reports/dashboard/team", { layout: layout(), revision: 0 })).status, 409);
  assert.equal((await admin("DELETE", `/reports/dashboard/team?revision=${seen.team.revision}`)).body.team, null);
  assert.deepEqual(db.rows("SELECT action FROM audit_log WHERE target_type='report_dashboard' ORDER BY rowid").map((row) => row.action), ["report.dashboard_default_updated", "report.dashboard_default_removed"]);
  db.raw.exec("DELETE FROM users WHERE id='operator'"); assert.equal(db.count("SELECT COUNT(*) AS n FROM report_dashboards"), 0);
});

test("the team default refuses private reports and never names someone else's", async (t) => {
  const { db, admin, report } = await setup(); t.after(() => db.raw.close());
  report("mine", "admin", "personal", "Test private report"); report("theirs", "operator", "personal", "Test secret report"); report("shared", "operator", "shared", "Test shared report");
  const table = (reportId: string) => ({ ...widgets[5], id: reportId, source: { type: "report", reportId } });
  const links = { ...widgets[7], links: [{ type: "report", reportId: "gone" }] };
  const refused = await admin("PUT", "/reports/dashboard/team", { layout: layout(table("mine"), table("theirs"), table("shared"), links), revision: 0 });
  assert.equal(refused.status, 400); assert.equal(refused.body.code, "report_dashboard_private_reports");
  assert.match(JSON.stringify(refused.body), /Test private report/); assert.doesNotMatch(JSON.stringify(refused.body), /secret|Test shared/);
  assert.equal((await admin("PUT", "/reports/dashboard/team", { layout: layout(table("shared")), revision: 0 })).status, 200);
  const many = layout(...Array.from({ length: 11 }, (_, index) => ({ ...links, id: `many${index}`, links: Array.from({ length: 12 }, (_, link) => ({ type: "report", reportId: `gone-${index}-${link}` })) })));
  // D1 allows 100 bound parameters in a query, which SQLite here does not enforce.
  const prepare = db.prepare.bind(db); let most = 0; db.prepare = ((sql: string) => { const statement = prepare(sql), bind = statement.bind.bind(statement); statement.bind = (...values: unknown[]) => { most = Math.max(most, values.length); return bind(...values); }; return statement; }) as typeof db.prepare;
  assert.equal((await admin("PUT", "/reports/dashboard/team", { layout: many, revision: 0 })).status, 400); assert.ok(most > 0 && most <= 100, `${most} parameters`);
  assert.equal((await admin("PUT", undefined, { layout: layout(table("mine"), links), revision: 0 })).status, 200, "a personal dashboard may use private reports");
});

test("schema 59 backups carry dashboards, older ones restore none, and altered ones are refused", async (t) => {
  const { db, admin, operator } = await setup(); t.after(() => db.raw.close()); const client = backupClient(worker, db);
  await operator("PUT", undefined, { layout: layout(...widgets), revision: 0 }); await admin("PUT", "/reports/dashboard/team", { layout: layout(note()), revision: 0 });
  const rows = () => db.rows("SELECT * FROM report_dashboards ORDER BY id"); const saved = rows(); assert.equal(saved.length, 2);
  const backup = await client.backup("installation"); assert.equal(backup.schemaVersion, 59); assert.deepEqual(backup.tables.report_dashboards.sort((a: any, b: any) => a.id < b.id ? -1 : 1), saved);
  for (const scope of ["meetings", "roster"] as const) assert.equal("report_dashboards" in (await client.backup(scope)).tables, false);
  for (const change of [
    (row: any) => { row.layout_json = "{"; }, (row: any) => { row.layout_json = JSON.stringify(layout({ ...note(), type: "html" })); }, (row: any) => { row.id = "user:admin"; }, (row: any) => { row.owner_user_id = "nobody"; row.id = "user:nobody"; },
    (row: any) => { row.revision = 0; }, (row: any) => { row.updated_by = "nobody"; }, (row: any) => { row.installation_id = "other"; },
  ]) { const altered = structuredClone(backup); change(altered.tables.report_dashboards[1]); assert.equal((await client.restore(altered)).status, 400, change.toString()); }
  const twice = structuredClone(backup); twice.tables.report_dashboards.push(twice.tables.report_dashboards[0]); assert.equal((await client.restore(twice)).status, 400);
  assert.deepEqual(rows(), saved, "a refused restore changes nothing");
  const lost = structuredClone(backup), row = lost.tables.report_dashboards.find((item: any) => item.id === "user:operator"); row.layout_json = row.layout_json.replaceAll("attendance.member.regular-rate", "attendance.member.removed-rate");
  const partial = await client.restore(lost); assert.equal(partial.status, 200, await partial.clone().text()); assert.match(String(rows().find((item) => item.id === "user:operator")!.layout_json), /removed-rate/);
  db.raw.exec("DELETE FROM report_dashboards");
  const restored = await client.restore(backup); assert.equal(restored.status, 200, await restored.clone().text()); assert.deepEqual(rows(), saved);
  const older = structuredClone(backup); older.schemaVersion = 58; omitContestResubmissionFields(older);
  const legacy = await client.restore(older); assert.equal(legacy.status, 200, await legacy.clone().text()); assert.deepEqual(rows(), []);
});
