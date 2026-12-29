// quick-check: covers apps/api/src/worker/policy-data.ts apps/api/src/worker/module-runtime.ts apps/api/src/worker/reports.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "../apps/api/src/index.ts";
import { defaultReportDefinition } from "../apps/api/src/report-builder.ts";
import { reportInstallation } from "./fixtures/report-query-budget.ts";

const day = 86_400_000;
type Row = { id: string; cells: Record<string, { text: string }> };

/** Meetings from last season to next week, with attendance that differs by age, so older ones would change a wrong answer. */
async function installation() {
  const { db, json } = await reportInstallation(worker as never, ["attendance"]);
  const insert = db.raw.prepare("INSERT INTO meetings(id,installation_id,title,starts_at,ends_at,created_by,created_at,required) VALUES (?,'primary',?,?,?,'admin','2026-01-01',1)");
  const event = db.raw.prepare("INSERT INTO attendance_events(id,installation_id,member_id,meeting_id,source,occurred_at,action) VALUES (?,'primary',?,?,'manual',?,?)");
  const now = Date.now();
  for (const ago of [200, 120, 60, 40, 32, 31, 30, 29, 28, 20, 12, 8, 7, 6, 5, 4, 3, 2, 1, 0.5, -0.5, -1, -2, -5, -9]) {
    const start = now - ago * day, id = `recent-${ago}`;
    insert.run(id, `Test Meeting ${ago}`, new Date(start).toISOString(), new Date(start + 7_200_000).toISOString());
    // Student A came to every old meeting and few recent ones; Student B the other way round.
    if (ago > 0) for (const member of ago > 30 ? ["ma"] : ago % 4 === 0 ? ["ma", "mb"] : ["mb"]) {
      event.run(`${id}-${member}-in`, member, id, new Date(start).toISOString(), "check_in");
      event.run(`${id}-${member}-out`, member, id, new Date(start + 7_200_000).toISOString(), "check_out");
    }
  }
  const base = { ...defaultReportDefinition(false, "attendance.members"), period: { type: "all" } };
  return { db, json, base };
}
const standing = [{ key: "core.member.name" }, { key: "core.member.labels" }, { key: "attendance.member.required-from" }, { key: "attendance.member.assigned-policies" }, ...["result", "status", "target", "excused", "period", "type"].flatMap((name) => ["robotics", "build", "crew"].map((labelId) => ({ key: `attendance.policy.official-${name}`, labelId })))];

test("a report of current standing reads recent meetings only and gives the same rows as the whole season's", async () => {
  const { db, json, base } = await installation();
  for (const recentDays of [1, 7, 30, 45]) {
    db.raw.exec(`UPDATE organization_settings SET attendance_recent_days=${recentDays}`);
    for (const filter of [{}, { labelIds: ["robotics"] }, { labelIds: ["crew"], roster: "all" }, { period: { type: "last_days", days: 7 } }, { meetingType: "optional" }]) {
      const definition = { ...base, ...filter, columns: standing };
      const fast = await json("/reports/query", { definition, pageSize: "all" });
      // One column from the report period makes the same report read everything.
      const full = await json("/reports/query", { definition: { ...definition, columns: [...standing, { key: "attendance.member.regular-rate" }] } });
      assert.equal(fast.state, "ready");
      const rate = full.columns.at(-1).id;
      const expected = (full.rows as Row[]).map((row) => { const cells = { ...row.cells }; delete cells[rate]; return { ...row, cells }; });
      assert.ok(expected.length, JSON.stringify(filter));
      assert.deepEqual(fast.rows, expected, `${recentDays} days, ${JSON.stringify(filter)}`);
    }
  }
});

test("the Below target widget's report finds the member under target, and a later scan shows at once", async () => {
  const { db, json, base } = await installation();
  const definition = { ...base, columns: [{ key: "core.member.name" }, { key: "attendance.member.assigned-policies" }], columnFilters: [{ column: { key: "attendance.member.assigned-policies" }, operator: "contains", value: "Below target" }] };
  const names = async () => ((await json("/reports/query", { definition })).rows as Row[]).map((row) => row.id);
  assert.deepEqual(await names(), ["ma"]);
  db.raw.exec("UPDATE label_attendance_rules SET threshold_percent=1 WHERE rule_type='weighted_percentage'");
  assert.deepEqual(await names(), []);
});
