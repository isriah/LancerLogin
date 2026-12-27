// Module backup adapter contract and the plugin-free backup envelope.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../apps/api/src/index.ts";
import { bundledModuleRegistry, createModuleRegistry, firstPartyModules, type ModuleDefinition } from "../packages/shared/src/module-platform.ts";
import { createApiModuleSet, externalModuleIds, type ApiModuleContribution, type ModuleBackupAdapter } from "../apps/api/src/module-contributions.ts";
import { installedApiModules } from "../apps/api/src/installed-api-modules.ts";
import { clearExternalModuleStatements, externalBackupModules, ModuleRestoreRefusal, parseExternalModuleSection, planExternalModuleRestore, prepareIncludedModule } from "../apps/api/src/module-backup.ts";
import { HttpError } from "../apps/api/src/http-error.ts";
import { extractedModuleOwnership, extractedModuleTables } from "../apps/api/src/extracted-modules.ts";
import { BackupDatabase, backupClient, sessionSecret } from "./fixtures/backup-database.ts";
import { encryptIntegration } from "../apps/api/src/integration-crypto.ts";
import { listNotionPeopleAccounts } from "../apps/api/src/core-notion-people-projection.ts";
import { omitContestResubmissionFields } from "./fixtures/backup-versions.ts";
import { syntheticAddonModule, syntheticNotesModule } from "./fixtures/synthetic-plugin/external-manifests.ts";
import { syntheticAddonApiModule, syntheticNotesApiModule } from "./fixtures/synthetic-plugin/external-modules.ts";

// The envelope Core exports now, at schema 59.
const golden = JSON.parse(readFileSync(new URL("./fixtures/first-party-backup-envelope.json", import.meta.url), "utf8"));
// The envelope Core exported at schema 58, before Reports dashboards joined installation backups.
const schema58Golden = JSON.parse(readFileSync(new URL("./fixtures/first-party-backup-envelope-schema-58.json", import.meta.url), "utf8"));
// Core tables added after the schema 58 envelope: Reports dashboards (schema 59, migration 0124).
const schema59 = (envelope: any) => ({ ...envelope, ownership: { ...envelope.ownership, core: { ...envelope.ownership.core, tables: envelope.ownership.core.tables.filter((table: string) => table !== "report_dashboards") } }, tables: envelope.tables.filter((table: string) => table !== "report_dashboards") });
// The envelope Core exported at schema 57, before the attendance report's options joined Attendance's organization settings.
const schema57Golden = JSON.parse(readFileSync(new URL("./fixtures/first-party-backup-envelope-schema-57.json", import.meta.url), "utf8"));
// The envelope Core exported at schema 56, before Discord check-in joined Attendance's organization settings.
const schema56Golden = JSON.parse(readFileSync(new URL("./fixtures/first-party-backup-envelope-schema-56.json", import.meta.url), "utf8"));
const withoutOrganizationColumn = (column: string) => (envelope: any) => ({ ...envelope, ownership: { ...envelope.ownership, modules: envelope.ownership.modules.map((module: any) => ({ ...module, sharedFields: module.sharedFields.map((field: any) => field.table === "organization_settings" ? { ...field, columns: field.columns.filter((name: string) => name !== column) } : field) })) } });
// Fields added after the schema 56 envelope: the organization's Discord check-in default (schema 57, migration 0115).
const schema57 = withoutOrganizationColumn("discord_check_in");
// Fields added after the schema 57 envelope: the attendance report's options (schema 58, migration 0116).
const schema58 = withoutOrganizationColumn("discord_report_options");
// The envelope Core exported at schema 55, before Require check-out joined Attendance's organization settings.
const schema55Golden = JSON.parse(readFileSync(new URL("./fixtures/first-party-backup-envelope-schema-55.json", import.meta.url), "utf8"));
// Fields added after the schema 55 envelope: the organization's Require check-out (schema 56, migration 0114). Each
// meeting's own choice is a column of meetings, which the envelope does not list.
const schema56 = (envelope: any) => ({ ...envelope, ownership: { ...envelope.ownership, modules: envelope.ownership.modules.map((module: any) => ({ ...module, sharedFields: module.sharedFields.map((field: any) => field.table === "organization_settings" ? { ...field, columns: field.columns.filter((column: string) => column !== "require_check_out") } : field) })) } });
// The envelope Core exported at schema 54, before people matching's settings joined installation backups.
const schema54Golden = JSON.parse(readFileSync(new URL("./fixtures/first-party-backup-envelope-schema-54.json", import.meta.url), "utf8"));
// The envelope Core exported at schema 53, before each module's Notion comment name joined installation backups.
const schema53Golden = JSON.parse(readFileSync(new URL("./fixtures/first-party-backup-envelope-schema-53.json", import.meta.url), "utf8"));
// The envelope Core exported at schemas 51 and 52, before Core's Notion connection joined installation backups. Schema 52
// added two kiosk columns (migration 0100), which ownership metadata does not list, so its envelope is the schema 51 one.
const schema52Golden = JSON.parse(readFileSync(new URL("./fixtures/first-party-backup-envelope-schema-52.json", import.meta.url), "utf8"));
// The envelope Core exported at schema 50, before the early arrival allowance joined installation backups.
const schema50Golden = JSON.parse(readFileSync(new URL("./fixtures/first-party-backup-envelope-schema-50.json", import.meta.url), "utf8"));
// The envelope Core exported at schema 49, before each module's reporting start date joined installation backups.
const schema49Golden = JSON.parse(readFileSync(new URL("./fixtures/first-party-backup-envelope-schema-49.json", import.meta.url), "utf8"));
// The envelope Core exported at schema 48, before Core's FIRST credentials joined installation backups.
const schema48Golden = JSON.parse(readFileSync(new URL("./fixtures/first-party-backup-envelope-schema-48.json", import.meta.url), "utf8"));
// The envelope Core exported at schema 47, before the browser simulator was removed.
const schema47Golden = JSON.parse(readFileSync(new URL("./fixtures/first-party-backup-envelope-schema-47.json", import.meta.url), "utf8"));
// The envelope Core exported at schemas 41 and 42, while Carpool and Outreach were first-party.
const historicalGolden = JSON.parse(readFileSync(new URL("./fixtures/first-party-backup-envelope-schema-42.json", import.meta.url), "utf8"));
// The envelope Core exported at schema 43, while Outreach was first-party.
const schema43Golden = JSON.parse(readFileSync(new URL("./fixtures/first-party-backup-envelope-schema-43.json", import.meta.url), "utf8"));
// Core tables added after the schema 44 envelope: member PINs (schema 47).
const schema44 = (envelope: any) => ({ ...envelope, ownership: { ...envelope.ownership, core: { ...envelope.ownership.core, tables: envelope.ownership.core.tables.filter((table: string) => table !== "member_pins") } }, tables: envelope.tables.filter((table: string) => table !== "member_pins") });
// Tables removed after the schema 47 envelope: the browser simulator's sessions (schema 48, migration 0092).
const schema48 = (envelope: any) => ({ ...envelope, ownership: { ...envelope.ownership, modules: envelope.ownership.modules.map((module: { tables: string[] }) => ({ ...module, tables: module.tables.filter((table) => table !== "simulated_kiosk_sessions") })) }, tables: envelope.tables.filter((table: string) => table !== "simulated_kiosk_sessions") });
// Core tables added after the schema 48 envelope: the FIRST connection's credentials (schema 49, migration 0093).
// Core tables added after the schema 49 envelope: each module's reporting start date (schema 50, migration 0096).
const schema50 = (envelope: any) => ({ ...envelope, ownership: { ...envelope.ownership, core: { ...envelope.ownership.core, tables: envelope.ownership.core.tables.filter((table: string) => table !== "module_report_baselines") } }, tables: envelope.tables.filter((table: string) => table !== "module_report_baselines") });
// Attendance fields added after the schema 50 envelope: the early arrival allowance (schema 51, migration 0099).
const schema51 = (envelope: any) => ({ ...envelope, ownership: { ...envelope.ownership, modules: envelope.ownership.modules.map((module: { sharedFields: { table: string; columns: string[] }[] }) => ({ ...module, sharedFields: module.sharedFields.map((field) => ({ ...field, columns: field.columns.filter((column) => column !== "early_scan_minutes") })) })) } });
// Core tables added after the schema 52 envelope: the Notion connection and each module's chosen databases (schema 53, migration 0108).
const notionTables = ["notion_connection", "notion_bindings"];
const schema53 = (envelope: any) => ({ ...envelope, ownership: { ...envelope.ownership, core: { ...envelope.ownership.core, tables: envelope.ownership.core.tables.filter((table: string) => !notionTables.includes(table)) } }, tables: envelope.tables.filter((table: string) => !notionTables.includes(table)) });
// Core tables added after the schema 53 envelope: the name on each module's Notion comments (schema 54, migration 0109).
const schema54 = (envelope: any) => ({ ...envelope, ownership: { ...envelope.ownership, core: { ...envelope.ownership.core, tables: envelope.ownership.core.tables.filter((table: string) => table !== "notion_comment_names") } }, tables: envelope.tables.filter((table: string) => table !== "notion_comment_names") });
// Core tables added after the schema 54 envelope: people matching's settings (schema 55, migration 0110).
const schema55 = (envelope: any) => ({ ...envelope, ownership: { ...envelope.ownership, core: { ...envelope.ownership.core, tables: envelope.ownership.core.tables.filter((table: string) => table !== "notion_people_settings") } }, tables: envelope.tables.filter((table: string) => table !== "notion_people_settings") });
const schema49 = (envelope: any) => ({ ...envelope, ownership: { ...envelope.ownership, core: { ...envelope.ownership.core, tables: envelope.ownership.core.tables.filter((table: string) => table !== "first_credentials") } }, tables: envelope.tables.filter((table: string) => table !== "first_credentials") });
const without = (envelope: any, moduleId: string, prefix: string) => ({ ...envelope, ownership: { ...envelope.ownership, modules: envelope.ownership.modules.filter((module: { id: string }) => module.id !== moduleId) }, tables: envelope.tables.filter((table: string) => !table.startsWith(prefix)) });
const pluginRegistry = createModuleRegistry([...firstPartyModules, syntheticNotesModule, syntheticAddonModule]);
const pluginIds: ReadonlySet<string> = new Set(["synthetic-notes", "synthetic-addon"]);
const attendanceRuntime = { jobs: Object.fromEntries(bundledModuleRegistry.get("attendance")!.jobs.map((job) => [job.id, async () => undefined])), reports: Object.fromEntries((bundledModuleRegistry.get("attendance")!.reportDatasets ?? []).map((dataset) => [dataset.id, async () => []])) };
const firstParty = installedApiModules.map((module) => module.moduleId === "attendance" ? { ...module, ...attendanceRuntime } : module) as ApiModuleContribution<unknown>[];
const notesAdapter = syntheticNotesApiModule.backup!;

function compose(notes: Partial<ApiModuleContribution<unknown>> = {}, manifest: Partial<ModuleDefinition> = {}) {
  const registry = createModuleRegistry([...firstPartyModules, { ...syntheticNotesModule, ...manifest }, syntheticAddonModule]);
  return createApiModuleSet(registry, [...firstParty, { ...syntheticNotesApiModule, ...notes }, syntheticAddonApiModule], { externalModuleIds: pluginIds });
}
const withAdapter = (changes: Partial<ModuleBackupAdapter>) => ({ backup: { ...notesAdapter, ...changes } });

test("plugin-free builds keep the first-party backup envelope and an empty plugin section", async (t) => {
  assert.equal(externalModuleIds.size, 0);
  assert.deepEqual(firstPartyModules.map((module) => module.id), ["attendance"]);
  assert.deepEqual(bundledModuleRegistry.modules.map((module) => module.id), ["attendance"]);
  const db = new BackupDatabase(); t.after(() => db.raw.close()); const client = backupClient(worker, db);
  for (const scope of ["meetings", "roster", "installation"] as const) {
    const backup = await client.backup(scope);
    assert.equal(backup.schemaVersion, 59);
    assert.deepEqual(backup.ownership, golden[scope].ownership, `${scope} ownership matches the schema 59 envelope`);
    assert.deepEqual(Object.keys(backup.tables), golden[scope].tables);
    // Schema 43 differs from the schema 41 and 42 envelope only by Carpool, and schema 44 from schema 43 only by Outreach:
    // each moved into a plugin with its own section. Schema 48 differs from schema 47 only by the simulator's sessions, and
    // schema 49 from schema 48 only by the FIRST credentials, schema 50 from schema 49 only by the reporting start dates, and
    // schema 51 from schema 50 only by the early arrival allowance, and schema 53 from schema 52 only by the Notion tables, and
    // schema 54 from schema 53 only by the Notion comment names, and schema 55 from schema 54 only by people matching's settings, and schema 56 from schema 55 only by Require check-out, and schema 57 from schema 56 only by Discord check-in, and schema 58 from schema 57 only by the attendance report's options, and schema 59 from schema 58 only by Reports dashboards.
    assert.deepEqual(without(historicalGolden[scope], "carpool", "carpool_"), schema43Golden[scope]);
    assert.deepEqual(without(schema43Golden[scope], "hour-tracking", "hours_"), schema44(schema47Golden[scope]));
    assert.deepEqual(schema48(schema47Golden[scope]), schema48Golden[scope]);
    assert.deepEqual(schema49(schema49Golden[scope]), schema48Golden[scope]);
    assert.deepEqual(schema50(schema50Golden[scope]), schema49Golden[scope]);
    assert.deepEqual(schema51(schema52Golden[scope]), schema50Golden[scope]);
    assert.deepEqual(schema53(schema53Golden[scope]), schema52Golden[scope]);
    assert.deepEqual(schema54(schema54Golden[scope]), schema53Golden[scope]);
    assert.deepEqual(schema55(schema55Golden[scope]), schema54Golden[scope]);
    assert.deepEqual(schema56(schema56Golden[scope]), schema55Golden[scope]);
    assert.deepEqual(schema57(schema57Golden[scope]), schema56Golden[scope]);
    assert.deepEqual(schema58(schema58Golden[scope]), schema57Golden[scope]);
    assert.deepEqual(schema59(golden[scope]), schema58Golden[scope]);
    // Core still recognizes the historical metadata and Core-section tables of both modules exactly.
    assert.deepEqual(historicalGolden[scope].ownership.modules.slice(1), extractedModuleOwnership(scope, 42));
    assert.deepEqual(schema43Golden[scope].ownership.modules.slice(1), extractedModuleOwnership(scope, 43));
    assert.deepEqual(historicalGolden[scope].tables.filter((table: string) => table.startsWith("hours_") || table.startsWith("carpool_")), extractedModuleTables(scope, 42));
    assert.deepEqual(schema43Golden[scope].tables.filter((table: string) => table.startsWith("hours_")), extractedModuleTables(scope, 43));
    assert.deepEqual(backup.externalModules, scope === "installation" ? [] : undefined);
  }
  const restored = await client.restore(await client.backup("installation")); assert.equal(restored.status, 200, await restored.clone().text());
});

test("a schema 47 installation backup restores and ignores its browser simulator session", async (t) => {
  const db = new BackupDatabase(); t.after(() => db.raw.close()); const client = backupClient(worker, db);
  assert.equal(db.count("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='simulated_kiosk_sessions'"), 0, "migration 0092 drops the table");
  const backup = await client.backup("installation");
  backup.schemaVersion = 47; omitContestResubmissionFields(backup);
  assert.deepEqual(backup.ownership, schema47Golden.installation.ownership, "the shaped archive carries the schema 47 ownership");
  assert.deepEqual(Object.keys(backup.tables).sort(), [...schema47Golden.installation.tables].sort());
  backup.tables.pairing_codes.push({ id: "simulator-code", installation_id: "primary", code_hash: "simulator-hash", expires_at: "2026-01-01T00:00:00.000Z", redeemed_at: "2026-01-01T00:00:00.000Z", created_by: "admin", created_at: "2026-01-01T00:00:00.000Z", purpose: "simulator", kiosk_kind: "pi", kiosk_name: null });
  backup.tables.simulated_kiosk_sessions.push({ installation_id: "primary", pairing_code_id: "simulator-code", name: "Browser simulator", active: 1, online: 1, last_seen_at: "2026-01-01T00:00:00.000Z", created_by: "admin", created_at: "2026-01-01T00:00:00.000Z" });
  const restored = await client.restore(backup); assert.equal(restored.status, 200, await restored.clone().text());
  assert.equal(db.count("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='simulated_kiosk_sessions'"), 0);
  assert.equal(db.count("SELECT COUNT(*) AS n FROM members WHERE external_id='001'"), 1, "the rest of the backup restores");
  // A schema 47 archive without the simulator's table is incomplete, as it always was.
  const incomplete = structuredClone(backup); delete incomplete.tables.simulated_kiosk_sessions;
  assert.equal((await client.restore(incomplete)).status, 400);
});

test("schema 50 installation backups carry the FIRST credential; older backups restore without one", async (t) => {
  const db = new BackupDatabase(); t.after(() => db.raw.close()); const client = backupClient(worker, db);
  const encrypted = await encryptIntegration({ token: "synthetic-frc-token" }, sessionSecret);
  db.raw.prepare("INSERT INTO first_credentials(installation_id,program,username,ciphertext,iv,checked_at,updated_at) VALUES('primary','FRC','test-frc-user',?,?,'2026-10-31T00:00:00.000Z','2026-10-31T00:00:00.000Z')").run(encrypted.ciphertext, encrypted.iv);
  db.raw.exec("INSERT INTO first_team_cache(installation_id,program,number,name,location,season,source,checked_ms) VALUES('primary','FRC','321','Test Robotics A','Testville, PA',2026,'events-api',1); INSERT INTO first_seasons VALUES('primary','FRC',2026,1); INSERT INTO first_requests VALUES('primary','events-api','synthetic',1)");
  const credential = db.rows("SELECT * FROM first_credentials")[0];
  const backup = await client.backup("installation");
  assert.equal(backup.schemaVersion, 59);
  assert.deepEqual(backup.tables.first_credentials, [credential]);
  assert.equal(JSON.stringify(backup).includes("synthetic-frc-token"), false, "only the ciphertext travels");
  for (const table of ["first_team_cache", "first_seasons", "first_requests"]) assert.equal(table in backup.tables, false, `${table} is never backed up`);
  for (const scope of ["meetings", "roster"] as const) assert.equal("first_credentials" in (await client.backup(scope)).tables, false);
  for (const change of [(copy: any) => { copy.tables.first_credentials[0].program = "Challenge"; }, (copy: any) => { copy.tables.first_credentials[0].ciphertext = ""; }, (copy: any) => { copy.tables.first_credentials.push({ ...copy.tables.first_credentials[0] }); }, (copy: any) => { copy.tables.first_credentials[0].key_version = 0; }]) {
    const copy = structuredClone(backup); change(copy); assert.equal((await client.restore(copy)).status, 400);
  }
  db.raw.exec("DELETE FROM first_credentials");
  assert.equal((await client.restore(backup)).status, 200);
  assert.deepEqual(db.rows("SELECT * FROM first_credentials"), [credential], "the credential restores unchanged");
  for (const table of ["first_team_cache", "first_seasons", "first_requests"]) assert.equal(db.count(`SELECT COUNT(*) AS n FROM ${table}`), 0, `${table} restores empty`);
  const legacy = structuredClone(backup); legacy.schemaVersion = 48; omitContestResubmissionFields(legacy);
  assert.deepEqual(legacy.ownership, schema48Golden.installation.ownership, "the shaped archive carries the schema 48 ownership");
  assert.equal("first_credentials" in legacy.tables, false);
  const restored = await client.restore(legacy); assert.equal(restored.status, 200, await restored.clone().text());
  assert.equal(db.count("SELECT COUNT(*) AS n FROM first_credentials"), 0, "an older backup restores with no FIRST credential");
  const stray = structuredClone(legacy); stray.tables.first_credentials = backup.tables.first_credentials;
  assert.equal((await client.restore(stray)).status, 200);
  assert.equal(db.count("SELECT COUNT(*) AS n FROM first_credentials"), 0, "as for other added tables, a schema 48 backup's FIRST rows are ignored");
});

test("installation backups carry the Notion connection and chosen databases from schema 53 and each module's comment name from schema 54; older backups restore without them", async (t) => {
  const db = new BackupDatabase(); t.after(() => db.raw.close()); const client = backupClient(worker, db);
  // Encrypted under another installation's key, as a backup restored here would be: it travels, but cannot be read.
  const otherKey = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
  const encrypted = await encryptIntegration({ token: "ntn_synthetic_backup_token" }, otherKey);
  const database = "dddddddd-dddd-dddd-dddd-dddddddddd01", source = "55555555-5555-5555-5555-555555555501";
  db.raw.prepare(`INSERT INTO notion_connection(installation_id,ciphertext,iv,key_version,enabled,bot_name,workspace_name,checked_at,capabilities_json,paused_until_ms,revision,updated_at)
    VALUES('primary',?,?,3,0,'Test Bot','Test Workspace','2026-11-26T00:00:00.000Z','{"read":"ok","insert":"refused"}',99999999999999,4,'2026-11-26T00:00:00.000Z')`).run(encrypted.ciphertext, encrypted.iv);
  const bind = db.raw.prepare("INSERT INTO notion_bindings(installation_id,module_id,binding_id,database_id,data_source_id,name,revision,updated_at) VALUES('primary',?,?,?,?,'Test Orders',2,'2026-11-26T00:00:00.000Z')");
  bind.run("attendance", "orders", database, source); bind.run("part-requests", "orders", database, source);
  db.raw.exec("INSERT INTO notion_comment_names(installation_id,module_id,name,updated_at) VALUES ('primary','attendance','Test Team 0000','2026-11-26T00:00:00.000Z'),('primary','part-requests','Test Parts Desk','2026-11-26T00:00:00.000Z')");
  const commentName = db.rows("SELECT * FROM notion_comment_names WHERE module_id='attendance'")[0];
  const { paused_until_ms: _paused, ...connection } = db.rows("SELECT * FROM notion_connection")[0]!;
  // Column matches (migration 0111) never travel: after a restore, exact names are matched again on the module's next check.
  const { columns_json: _matches, ...binding } = db.rows("SELECT * FROM notion_bindings WHERE module_id='attendance'")[0]!;
  const backup = await client.backup("installation");
  assert.equal(backup.schemaVersion, 59);
  assert.deepEqual(backup.tables.notion_connection, [connection], "the ciphertext, IV, switch and record travel; the rate-limit pause does not");
  assert.deepEqual(backup.tables.notion_bindings, [binding], "a module whose code is not in this build carries none of its choices");
  assert.deepEqual(backup.tables.notion_comment_names, [commentName], "nor its comment name");
  assert.equal(JSON.stringify(backup).includes("ntn_synthetic_backup_token"), false, "only the ciphertext travels");
  for (const scope of ["meetings", "roster"] as const) for (const table of ["notion_connection", "notion_bindings", "notion_comment_names"]) assert.equal(table in (await client.backup(scope)).tables, false);
  const invalid: ((copy: any) => void)[] = [
    (copy) => { copy.tables.notion_connection[0].ciphertext = ""; }, (copy) => { copy.tables.notion_connection[0].enabled = 2; }, (copy) => { copy.tables.notion_connection[0].key_version = 0; },
    (copy) => { copy.tables.notion_connection.push({ ...copy.tables.notion_connection[0] }); }, (copy) => { copy.tables.notion_connection[0].capabilities_json = "not json"; },
    (copy) => { copy.tables.notion_connection[0].capabilities_json = '{"admin":"ok"}'; }, (copy) => { copy.tables.notion_connection[0].capabilities_json = '{"read":"maybe"}'; },
    (copy) => { copy.tables.notion_connection[0].bot_name = "x".repeat(201); }, (copy) => { copy.tables.notion_connection[0].paused_until_ms = 5; },
    (copy) => { copy.tables.notion_bindings[0].database_id = "not-an-id"; }, (copy) => { copy.tables.notion_bindings[0].binding_id = "Orders"; },
    (copy) => { copy.tables.notion_bindings.push({ ...copy.tables.notion_bindings[0] }); }, (copy) => { copy.tables.notion_bindings[0].revision = -1; },
    (copy) => { copy.tables.notion_comment_names[0].name = ""; }, (copy) => { copy.tables.notion_comment_names[0].name = "N".repeat(101); }, (copy) => { copy.tables.notion_comment_names[0].name = " Test "; },
    (copy) => { copy.tables.notion_comment_names[0].name = 7; }, (copy) => { copy.tables.notion_comment_names[0].name = "Test\nTeam"; }, (copy) => { copy.tables.notion_comment_names[0].module_id = "Part Requests"; },
    (copy) => { copy.tables.notion_comment_names.push({ ...copy.tables.notion_comment_names[0] }); }, (copy) => { copy.tables.notion_comment_names[0].installation_id = "other"; }, (copy) => { delete copy.tables.notion_comment_names; },
  ];
  for (const change of invalid) { const copy = structuredClone(backup); change(copy); assert.equal((await client.restore(copy)).status, 400, change.toString()); }
  db.raw.exec("DELETE FROM notion_connection; DELETE FROM notion_bindings; DELETE FROM notion_comment_names");
  assert.equal((await client.restore(backup)).status, 200);
  assert.deepEqual(db.rows("SELECT * FROM notion_connection"), [{ ...connection, paused_until_ms: 0 }], "the connection restores unchanged, with no pause");
  assert.deepEqual(db.rows("SELECT * FROM notion_bindings"), [{ ...binding, columns_json: null }], "restored without column matches");
  assert.deepEqual(db.rows("SELECT * FROM notion_comment_names"), [commentName], "the comment name restores unchanged");
  // This installation's integration key cannot decrypt the restored token: saved, but unreadable until saved again.
  const status = await (await client.call("/admin/integrations/notion")).json() as Record<string, any>;
  assert.deepEqual({ saved: status.saved, readable: status.readable, enabled: status.enabled, capabilities: status.capabilities.insert }, { saved: true, readable: false, enabled: false, capabilities: "refused" });
  assert.equal(JSON.stringify(status).includes(encrypted.ciphertext), false, "the status never carries the ciphertext");
  const readable = await encryptIntegration({ token: "ntn_synthetic_backup_token" }, sessionSecret);
  db.raw.prepare("UPDATE notion_connection SET ciphertext=?,iv=?").run(readable.ciphertext, readable.iv);
  assert.equal(((await (await client.call("/admin/integrations/notion")).json()) as Record<string, any>).readable, true);

  // A schema 53 backup carries the connection and the databases but no comment names: it restores with none.
  const schema53Backup = structuredClone(backup); schema53Backup.schemaVersion = 53;
  assert.equal((await client.restore(schema53Backup)).status, 400, "schema 53 ownership does not list the comment names");
  omitContestResubmissionFields(schema53Backup);
  assert.deepEqual(schema53Backup.ownership, schema53Golden.installation.ownership, "the shaped archive carries the schema 53 ownership");
  assert.equal("notion_comment_names" in schema53Backup.tables, false);
  const restored53 = await client.restore(schema53Backup); assert.equal(restored53.status, 200, await restored53.clone().text());
  assert.deepEqual(db.rows("SELECT * FROM notion_connection"), [{ ...connection, paused_until_ms: 0 }]); assert.deepEqual(db.rows("SELECT * FROM notion_bindings"), [{ ...binding, columns_json: null }]);
  assert.equal(db.count("SELECT COUNT(*) AS n FROM notion_comment_names"), 0, "a schema 53 backup restores with no comment names");

  const legacy = structuredClone(backup); legacy.schemaVersion = 52; omitContestResubmissionFields(legacy);
  assert.deepEqual(legacy.ownership, schema52Golden.installation.ownership, "the shaped archive carries the schema 52 ownership");
  assert.equal("notion_connection" in legacy.tables, false); assert.equal("notion_bindings" in legacy.tables, false);
  const restored = await client.restore(legacy); assert.equal(restored.status, 200, await restored.clone().text());
  assert.equal(db.count("SELECT COUNT(*) AS n FROM notion_connection"), 0, "an older backup restores with no Notion connection");
  assert.equal(db.count("SELECT COUNT(*) AS n FROM notion_bindings"), 0, "and with no chosen databases");
  assert.equal(db.count("SELECT COUNT(*) AS n FROM notion_comment_names"), 0, "and with no comment names");
  const stray = structuredClone(legacy); stray.tables.notion_connection = backup.tables.notion_connection; stray.tables.notion_bindings = backup.tables.notion_bindings;
  assert.equal((await client.restore(stray)).status, 200);
  assert.equal(db.count("SELECT COUNT(*) AS n FROM notion_connection") + db.count("SELECT COUNT(*) AS n FROM notion_bindings"), 0, "as for other added tables, a schema 52 backup's Notion rows are ignored");
});

test("external module backup adapters must match their manifest exactly", () => {
  assert.deepEqual(compose().all.map((module) => module.moduleId), pluginRegistry.modules.map((module) => module.id));
  const rejects = (pattern: RegExp, notes: Partial<ApiModuleContribution<unknown>>, manifest: Partial<ModuleDefinition> = {}) => assert.throws(() => compose(notes, manifest), pattern);
  rejects(/requires a backup adapter/, { backup: undefined });
  rejects(/adapter version does not match/, withAdapter({ version: 3 }));
  rejects(/adapter tables do not match/, withAdapter({ tables: { synthetic_notes_entries: notesAdapter.tables.synthetic_notes_entries!, synthetic_notes_tags: notesAdapter.tables.synthetic_notes_tags! } }));
  rejects(/adapter tables do not match/, withAdapter({ tables: { ...notesAdapter.tables, synthetic_notes_tokens: ["installation_id", "token"] } }));
  rejects(/columns for synthetic_notes_entries are invalid/, withAdapter({ tables: { ...notesAdapter.tables, synthetic_notes_entries: ["id", "body"] } }));
  rejects(/columns for synthetic_notes_entries are invalid/, withAdapter({ tables: { ...notesAdapter.tables, synthetic_notes_entries: ["installation_id", "id", "id"] } }));
  rejects(/columns for synthetic_notes_entries are invalid/, withAdapter({ tables: { ...notesAdapter.tables, synthetic_notes_entries: ["installation_id", "body; DROP TABLE members"] } }));
  rejects(/must neutralize transient authority/, withAdapter({ neutralize: undefined }));
  rejects(/transient authority must be exported/, withAdapter({ tables: { ...notesAdapter.tables, synthetic_notes_jobs: ["installation_id", "id", "status"] } }));
  rejects(/hooks are invalid/, withAdapter({ validate: "yes" as never }));
  rejects(/cannot own fields on Core rows/, {}, { persistence: { ...syntheticNotesModule.persistence, sharedFields: [{ table: "members", columns: ["synthetic_flag"] }] } });
  const withoutPortableTables: Partial<ModuleDefinition> = { persistence: { tables: ["synthetic_notes_tokens"], sharedFields: [], transientAuthority: [] }, backup: { version: 1, tables: [], nonPortableTables: ["synthetic_notes_tokens"] }, lifecycle: { cleanupTargets: ["synthetic_notes_tokens"] } };
  assert.doesNotThrow(() => compose({ backup: undefined }, withoutPortableTables), "an external module without portable tables needs no adapter");
});

test("first-party modules keep backup handling in Core and do not accept adapters", () => {
  assert.throws(() => createApiModuleSet(bundledModuleRegistry, firstParty.map((module) => module.moduleId === "attendance" ? { ...module, backup: { version: 1, tables: {} } } : module)), /First-party module attendance keeps backup handling in Core/);
  assert.doesNotThrow(() => createApiModuleSet(bundledModuleRegistry, firstParty));
});

test("restore planning names unavailable modules and requires an exact opt-out", () => {
  const installed = externalBackupModules(pluginRegistry, compose(), pluginIds);
  const entry = (id: string, contractVersion: number, backupVersion: number) => ({ id, label: id, contractVersion, backupVersion, source: null, commit: null, tables: { [id.replaceAll("-", "_")]: [{ installation_id: "primary" }] } });
  const entries = parseExternalModuleSection([entry("synthetic-addon", 1, 2), entry("synthetic-gone", 1, 1)], "installation");
  const refused = planExternalModuleRestore(entries, installed, undefined);
  assert.deepEqual(refused.unavailable.map((module) => [module.id, module.status]), [["synthetic-addon", "newer"], ["synthetic-gone", "missing"]]);
  assert.equal(refused.confirmed, false);
  assert.equal(planExternalModuleRestore(entries, installed, ["synthetic-gone", "synthetic-addon"]).confirmed, true);
  assert.equal(planExternalModuleRestore(entries, installed, ["synthetic-gone"]).confirmed, false);
  const incompatible = planExternalModuleRestore(parseExternalModuleSection([{ ...entry("synthetic-addon", 1, 1), contractVersion: 1 }], "installation"), externalBackupModules(createModuleRegistry([...firstPartyModules, syntheticNotesModule, { ...syntheticAddonModule, contractVersion: 2 }]), compose(), pluginIds), undefined);
  assert.deepEqual(incompatible.unavailable.map((module) => module.status), ["incompatible"]);
  assert.throws(() => planExternalModuleRestore(parseExternalModuleSection([entry("synthetic-notes", 1, 3), entry("synthetic-addon", 1, 1)], "installation"), installed, ["synthetic-notes"]), (error) => error instanceof ModuleRestoreRefusal && error.status === 409 && error.body.reason === "excluded-module-dependency");
  assert.throws(() => parseExternalModuleSection([], "meetings"), HttpError);
  assert.deepEqual(parseExternalModuleSection(undefined, "roster"), []);
});

test("adapter hooks fail closed and clearing runs child-first", () => {
  const [notes] = externalBackupModules(pluginRegistry, compose(), pluginIds);
  const context = { installationId: "primary", exportedAt: "2026-01-01T00:00:00.000Z", restoredAt: "2026-01-02T00:00:00.000Z" };
  const entry = { id: "synthetic-notes", label: "Synthetic Notes", contractVersion: 1, backupVersion: 1, source: null, commit: null, tables: { synthetic_notes_entries: [{ installation_id: "primary", id: "n", member_id: null, body: "Body" }], synthetic_notes_tags: [] }, rows: 1 };
  assert.deepEqual(prepareIncludedModule({ module: notes!, entry }, context).tables, { synthetic_notes_entries: [{ installation_id: "primary", id: "n", member_id: null, body: "Body", pinned: 0 }], synthetic_notes_tags: [], synthetic_notes_jobs: [] });
  const failure = (adapter: Partial<ModuleBackupAdapter>, pattern: RegExp) => assert.throws(() => prepareIncludedModule({ module: { ...notes!, adapter: { ...notesAdapter, ...adapter } }, entry }, context), (error) => error instanceof HttpError && error.status === 400 && pattern.test(error.message));
  failure({ normalize: undefined }, /cannot upgrade/);
  failure({ validate: () => { throw new Error("internal detail"); } }, /^Backup data for Synthetic Notes is invalid$/);
  failure({ neutralize: (tables) => ({ ...tables, synthetic_notes_jobs: [{ installation_id: "primary", id: "j", status: "x", lease_token: null, extra: 1 }] }) }, /does not match its declared tables/);
  const statements: string[] = [];
  const db = { prepare: (sql: string) => { statements.push(sql); return {} as never; }, batch: async () => [] };
  clearExternalModuleStatements(db, [notes!]);
  assert.deepEqual(statements.map((sql) => sql.match(/DELETE FROM (\w+)/)?.[1]), ["synthetic_notes_tokens", "synthetic_notes_jobs", "synthetic_notes_tags", "synthetic_notes_entries"]);
});

test("installation backups carry people matching's settings and Core's own Notion databases from schema 55; the checked layout, the copy of People and the sync's place never travel, and a restore comes back in dry-run", async (t) => {
  const db = new BackupDatabase(); t.after(() => db.raw.close()); const client = backupClient(worker, db);
  const database = "dddddddd-dddd-dddd-dddd-dddddddddd01", source = "55555555-5555-5555-5555-555555555501", page = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaa01", account = "cccccccc-cccc-cccc-cccc-cccccccccc01";
  const encrypted = await encryptIntegration({ token: "ntn_synthetic_backup_token" }, sessionSecret);
  db.raw.prepare("INSERT INTO notion_connection(installation_id,ciphertext,iv,enabled,checked_at,updated_at) VALUES('primary',?,?,1,'2026-11-27T00:00:00.000Z','2026-11-27T00:00:00.000Z')").run(encrypted.ciphertext, encrypted.iv);
  const bind = db.raw.prepare("INSERT INTO notion_bindings(installation_id,module_id,binding_id,database_id,data_source_id,name,revision,updated_at) VALUES('primary',?,?,?,?,'Test People',1,'2026-11-27T00:00:00.000Z')");
  bind.run("core", "people", database, source); bind.run("core", "task", "dddddddd-dddd-dddd-dddd-dddddddddd02", "55555555-5555-5555-5555-555555555502"); bind.run("part-requests", "orders", database, source);
  const layout = JSON.stringify({ people: { databaseId: database, dataSourceId: source, properties: { name: { id: "title", type: "title" }, memberId: { id: "mbid", type: "rich_text" }, account: { id: "acct", type: "people" }, suggested: { id: "sugg", type: "people" }, active: { id: "actv", type: "checkbox" } } } });
  db.raw.prepare(`INSERT INTO notion_people_settings(installation_id,enabled,dry_run,sync_hour,schema_json,verified_ms,rejection_code,rejected_ms,needs_account_view_url,revision,updated_at)
    VALUES('primary',1,0,4,?,1795780800000,'notion_403',1795780800001,'https://www.notion.so/test-view',3,'2026-11-27T00:00:00.000Z')`).run(layout);
  db.raw.prepare("INSERT INTO notion_people(installation_id,page_id,external_id,member_id,name,active,account_count,notion_user_id,match_state,scan_generation,seen_ms) VALUES('primary',?,'001','member','Synthetic Member',1,1,?,'matched',2,1)").run(page, account);
  db.raw.prepare("INSERT INTO notion_people_sync(installation_id,phase,cursor,generation,data_json,summary_json,next_due_ms,last_error,failures) VALUES('primary','write','synthetic-cursor',2,?,?,5,'notion_500',2)").run(JSON.stringify({ "synthetic name": "x" }), JSON.stringify({ writes: 1 }));
  assert.deepEqual(await listNotionPeopleAccounts(db, "primary"), [{ memberId: "member", externalId: "001", name: "Synthetic Member", notionUserId: account, matched: true }]);

  const backup = await client.backup("installation");
  assert.equal(backup.schemaVersion, 59);
  const settings = { installation_id: "primary", enabled: 1, dry_run: 0, sync_hour: 4, needs_account_view_url: "https://www.notion.so/test-view", revision: 3, updated_at: "2026-11-27T00:00:00.000Z" };
  assert.deepEqual(backup.tables.notion_people_settings, [settings], "what an Admin chose travels; the checked layout and what Notion last refused do not");
  assert.deepEqual(backup.tables.notion_bindings.map((row: any) => `${row.module_id}:${row.binding_id}`), ["core:people", "core:task"], "Core's own databases travel though Core is no module; a module not in this build still carries none");
  assert.equal("notion_people" in backup.tables, false); assert.equal("notion_people_sync" in backup.tables, false);
  const text = JSON.stringify(backup);
  for (const absent of [account, page, "synthetic-cursor", "synthetic name", "schema_json", "mbid", "notion_403"]) assert.equal(text.includes(absent), false, absent);
  for (const scope of ["meetings", "roster"] as const) assert.equal("notion_people_settings" in (await client.backup(scope)).tables, false);

  const invalid: ((copy: any) => void)[] = [
    (copy) => { copy.tables.notion_people_settings[0].enabled = 2; }, (copy) => { copy.tables.notion_people_settings[0].dry_run = "1"; }, (copy) => { copy.tables.notion_people_settings[0].sync_hour = 24; },
    (copy) => { copy.tables.notion_people_settings[0].sync_hour = 1.5; }, (copy) => { copy.tables.notion_people_settings[0].revision = -1; }, (copy) => { copy.tables.notion_people_settings[0].updated_at = ""; },
    (copy) => { copy.tables.notion_people_settings[0].needs_account_view_url = "https://example.test/view"; }, (copy) => { copy.tables.notion_people_settings[0].needs_account_view_url = "javascript:alert(1)"; },
    (copy) => { copy.tables.notion_people_settings[0].needs_account_view_url = 7; }, (copy) => { copy.tables.notion_people_settings.push({ ...copy.tables.notion_people_settings[0] }); },
    (copy) => { copy.tables.notion_people_settings[0].installation_id = "other"; }, (copy) => { copy.tables.notion_people_settings[0].schema_json = "{}"; }, (copy) => { delete copy.tables.notion_people_settings; },
  ];
  for (const change of invalid) { const copy = structuredClone(backup); change(copy); assert.equal((await client.restore(copy)).status, 400, change.toString()); }

  const restored = await client.restore(backup); assert.equal(restored.status, 200, await restored.clone().text());
  // The backup held dry-run off. A restore turns it on: the copy is empty and the target may be a clone, so the first
  // sync after an Admin verifies the databases only counts.
  assert.equal(backup.tables.notion_people_settings[0].dry_run, 0);
  assert.deepEqual(db.rows("SELECT * FROM notion_people_settings"), [{ installation_id: "primary", enabled: 1, dry_run: 1, sync_hour: 4, schema_json: null, verified_ms: null, rejection_code: null, rejected_ms: null, needs_account_view_url: "https://www.notion.so/test-view", revision: 3, updated_at: "2026-11-27T00:00:00.000Z" }]);
  assert.deepEqual(db.rows("SELECT module_id,binding_id FROM notion_bindings ORDER BY binding_id"), [{ module_id: "core", binding_id: "people" }, { module_id: "core", binding_id: "task" }]);
  assert.equal(db.count("SELECT COUNT(*) AS n FROM notion_people") + db.count("SELECT COUNT(*) AS n FROM notion_people_sync"), 0, "the copy and the sync's place are rebuilt from Notion");
  // After a restore the databases must be verified again before anything is read or written, and until then modules
  // are told there is no verified People database.
  assert.equal(await listNotionPeopleAccounts(db, "primary"), undefined);
  const status = await (await client.call("/admin/integrations/notion/people")).json() as Record<string, any>;
  assert.deepEqual([status.settings, status.problem, status.verifiedAt, status.sync.state, status.needsAccountViewUrl], [{ enabled: true, dryRun: true, syncHour: 4, revision: 3 }, "not_verified", null, "idle", "https://www.notion.so/test-view"]);

  // A schema 54 backup has no people matching settings: it restores with people matching off and in dry-run.
  const schema54Backup = structuredClone(backup); schema54Backup.schemaVersion = 54;
  assert.equal((await client.restore(schema54Backup)).status, 400, "schema 54 ownership does not list the people matching settings");
  omitContestResubmissionFields(schema54Backup);
  assert.deepEqual(schema54Backup.ownership, schema54Golden.installation.ownership, "the shaped archive carries the schema 54 ownership");
  assert.equal("notion_people_settings" in schema54Backup.tables, false);
  const restored54 = await client.restore(schema54Backup); assert.equal(restored54.status, 200, await restored54.clone().text());
  assert.equal(db.count("SELECT COUNT(*) AS n FROM notion_people_settings") + db.count("SELECT COUNT(*) AS n FROM notion_bindings"), 0);
  const fresh = await (await client.call("/admin/integrations/notion/people")).json() as Record<string, any>;
  assert.deepEqual([fresh.settings, fresh.problem], [{ enabled: false, dryRun: true, syncHour: 2, revision: 0 }, "people_unbound"]);
  const stray = structuredClone(schema54Backup); stray.tables.notion_people_settings = backup.tables.notion_people_settings;
  assert.equal((await client.restore(stray)).status, 200);
  assert.equal(db.count("SELECT COUNT(*) AS n FROM notion_people_settings"), 0, "as for other added tables, a schema 54 backup's settings rows are ignored");
});
