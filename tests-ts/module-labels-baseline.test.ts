// SDK 1.11.0: every roster label for a module setting, a module's reporting start date, and report datasets that use
// another module's reporting start date (`baselineModule`). Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import { listLabels } from "../apps/api/src/core-roster-projection.ts";
import { reportingStartDate } from "../apps/api/src/core-installation-projection.ts";
import { captureModuleServiceDatabase } from "../apps/api/src/module-database-scope.ts";
import { createModuleRegistry, type ModuleDefinition, type ReportDatasetDefinition } from "../packages/shared/src/module-platform.ts";
import { InstallationSeed, TestD1Database } from "./fixtures/d1-database.ts";

class Database extends TestD1Database {
  constructor() {
    super({ seed: new InstallationSeed("2026-01-01T00:00:00.000Z").users("admin").organization("America/Los_Angeles")
      .members({ id: "member-a", externalId: "TSA", firstName: "Test Student", lastName: "A", attendanceRequiredFrom: "2026-01-01" })
      .modules({ id: "attendance", phase: "enabled", setupVersion: 2, setupComplete: true }, { id: "carpool", phase: "enabled", setupVersion: 1, setupComplete: true })
      .add(`INSERT INTO member_labels(id,installation_id,name,active,created_at) VALUES
          ('label-mech','primary','Test Mechanical',1,'2026-01-01T00:00:00.000Z'),
          ('label-exempt','primary','Test Chores exempt',1,'2026-01-01T00:00:00.000Z'),
          ('label-old','primary','test archived',0,'2026-01-01T00:00:00.000Z');
        INSERT INTO member_label_changes(id,installation_id,member_id,label_id,action,effective_date,created_at) VALUES
          ('change-1','primary','member-a','label-mech','add','2026-01-01','2026-01-01T00:00:00.000Z');`) });
  }
}

/** A calling module's job database, as Core's scheduler captures it. */
const callerDb = (db: Database) => captureModuleServiceDatabase(db, "carpool", 1);

test("listLabels returns every label, including ones nobody holds and archived ones, ordered by name", async () => {
  const labels = await listLabels(callerDb(new Database()), "primary");
  assert.deepEqual(labels, [
    { id: "label-old", name: "test archived", active: false, color: null, discordRole: null },
    { id: "label-exempt", name: "Test Chores exempt", active: true, color: null, discordRole: null },
    { id: "label-mech", name: "Test Mechanical", active: true, color: null, discordRole: null },
  ]);
});

test("reportingStartDate reads Attendance's date or a module's own, and null when unset", async () => {
  const db = new Database();
  assert.equal(await reportingStartDate(callerDb(db), "primary", "attendance"), null);
  assert.equal(await reportingStartDate(callerDb(db), "primary", "outreach"), null);
  await db.prepare("UPDATE organization_settings SET attendance_reporting_starts_on='2026-09-07' WHERE installation_id='primary'").run();
  await db.prepare("INSERT INTO module_report_baselines(installation_id,module_id,starts_on,revision,updated_at) VALUES ('primary','outreach','2026-08-15',1,'2026-08-01T00:00:00.000Z')").run();
  assert.equal(await reportingStartDate(callerDb(db), "primary", "attendance"), "2026-09-07");
  assert.equal(await reportingStartDate(callerDb(db), "primary", "outreach"), "2026-08-15");
});

function module(id: string, reportDatasets: ReportDatasetDefinition[]): ModuleDefinition {
  const prefix = `${id.replaceAll("-", "_")}_`;
  return {
    id, label: `Synthetic ${id}`, description: `Synthetic ${id} module`, contractVersion: 1, available: true, dependencies: [],
    capabilities: [{ id: `${id}.manage`, label: `Manage ${id}`, operator: true }], navigation: [], settings: [], setup: { version: 1, steps: [] }, jobs: [], discordCommands: [], apiRoutes: [],
    tablePrefix: prefix, persistence: { tables: [], sharedFields: [], transientAuthority: [] }, backup: { version: 1, tables: [] }, lifecycle: { cleanupTargets: [`${prefix}records`] }, deletedData: [],
    reportDatasets,
  };
}
const dataset = (owner: string, extra: Partial<ReportDatasetDefinition> = {}): ReportDatasetDefinition => ({
  id: `${owner}.rows`, label: `Synthetic ${owner} rows`, description: "Synthetic rows", rowIdentity: `${owner}.row`, capability: `${owner}.manage`,
  fields: [{ id: `${owner}.row`, label: "Row", group: "Row", kind: "dimension", valueType: "text", sortable: true, filterOperators: [] }],
  filters: ["period"], groupBy: [], defaultColumns: [`${owner}.row`], defaultSort: { field: `${owner}.row`, direction: "asc" }, relationships: [],
  ...extra,
});

test("a report dataset can use another module's reporting start date only when that module dates its own reports", () => {
  const lender = module("lender", [dataset("lender")]);
  const registry = createModuleRegistry([lender, module("borrower", [dataset("borrower", { baselineModule: "lender" })])]);
  assert.equal(registry.reportDatasetOwner("borrower.rows")?.id, "borrower");
  // Naming the owner itself is the same as leaving it out.
  assert.ok(createModuleRegistry([module("borrower", [dataset("borrower", { baselineModule: "borrower" })])]));
  const refused: [ModuleDefinition[], RegExp][] = [
    // No period filter, so there is no baseline period to share.
    [[lender, module("borrower", [dataset("borrower", { filters: [], baselineModule: "lender" })])], /Invalid report dataset baseline module/],
    [[lender, module("borrower", [dataset("borrower", { baselineModule: "Not An Id" })])], /Invalid report dataset baseline module/],
    // The lender is missing, has no dated dataset, or borrows a date itself.
    [[module("borrower", [dataset("borrower", { baselineModule: "lender" })])], /must own a dated report dataset/],
    [[module("lender", [dataset("lender", { filters: [] })]), module("borrower", [dataset("borrower", { baselineModule: "lender" })])], /must own a dated report dataset/],
    [[module("third", [dataset("third")]), module("lender", [dataset("lender", { baselineModule: "third" })]), module("borrower", [dataset("borrower", { baselineModule: "lender" })])], /must own a dated report dataset/],
  ];
  for (const [modules, message] of refused) assert.throws(() => createModuleRegistry(modules), message);
});
