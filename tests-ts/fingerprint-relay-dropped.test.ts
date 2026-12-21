// quick-check: covers apps/api/migrations/**
// Migration 0122 drops the retired kiosk-to-kiosk fingerprint relay (ledger N31): its three tables, their indexes and
// every trigger that wrote to them, including the ones on kiosks, members and platform_modules. All data is synthetic.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { attendanceModule, bundledModuleRegistry } from "../packages/shared/src/module-platform.ts";
import { attendanceCleanupSteps } from "../apps/api/src/attendance-cleanup.ts";
import { retiredBackupTables } from "../apps/api/src/worker/restore-normalize.ts";
import { applyCoreMigrations, readCoreMigrations } from "./fixtures/d1-database.ts";

const relayTables = ["kiosk_fingerprint_sync", "kiosk_fingerprint_keys", "kiosk_fingerprint_deliveries"];
const relayTriggers = [
  "fingerprint_key_authority", "fingerprint_delivery_authority", "fingerprint_delivery_identity_immutable", "fingerprint_key_immutable",
  "fingerprint_kiosk_revoked", "fingerprint_sync_revoked", "fingerprint_module_revoked", "fingerprint_module_deleted", "fingerprint_member_revoked",
  "fingerprint_key_reset_pending", "fingerprint_delivery_reset_pending",
];
const dropMigration = "0122_drop_fingerprint_relay_tables.sql";

/** A database migrated up to, but not including, migration 0122, with relay rows in every table. */
function beforeDrop() {
  const db = new DatabaseSync(":memory:"); db.exec("PRAGMA foreign_keys = ON");
  const files = readCoreMigrations(); const index = files.findIndex((file) => file.name === dropMigration); assert.ok(index > 0);
  applyCoreMigrations(db, files.slice(0, index));
  db.exec(`
    INSERT INTO installations(id,created_at,auth_mode) VALUES('primary','2026-01-01','local');
    INSERT INTO users(id,installation_id,local_username,role,created_at) VALUES('admin','primary','admin','admin','2026-01-01');
    INSERT INTO members(id,installation_id,external_id,first_name,last_name,created_at) VALUES('member','primary','SYN-1','Test Student','A','2026-01-01');
    INSERT INTO platform_modules(installation_id,module_id,contract_version,generation,phase,setup_version,setup_complete) VALUES('primary','attendance',1,1,'enabled',2,1);
    INSERT INTO pairing_codes(id,installation_id,code_hash,expires_at,created_by,created_at) VALUES('pair-a','primary','hash-a','2027-01-01','admin','2026-01-01'),('pair-b','primary','hash-b','2027-01-01','admin','2026-01-01');
    INSERT INTO kiosks(id,installation_id,pairing_code_id,name,token_hash,created_at) VALUES('a','primary','pair-a','Test Kiosk A','token-a','2026-01-01'),('b','primary','pair-b','Test Kiosk B','token-b','2026-01-01');
    INSERT INTO kiosk_fingerprint_sync(installation_id,sync_id,enabled) VALUES('primary','${"s".repeat(64)}',1);
    INSERT INTO kiosk_fingerprint_keys(kiosk_id,installation_id,pairing_id,key_id,public_json,registered_at) VALUES('a','primary','pair-a','${"a".repeat(64)}','{}',0),('b','primary','pair-b','${"b".repeat(64)}','{}',0);
    INSERT INTO kiosk_fingerprint_deliveries(transfer_id,installation_id,sync_id,sender_id,recipient_id,sender_pairing_id,recipient_pairing_id,sender_key_id,recipient_key_id,member_id,envelope_digest,envelope_json,created_at,expires_at)
      VALUES('transfer','primary','${"s".repeat(64)}','a','b','pair-a','pair-b','${"a".repeat(64)}','${"b".repeat(64)}','member','${"d".repeat(64)}','{"synthetic":"ciphertext"}',1000,2000);
  `);
  return { db, drop: () => db.exec(files[index]!.content) };
}

const schemaMentions = (db: DatabaseSync) => db.prepare("SELECT type, name FROM sqlite_schema WHERE " + relayTables.map(() => "sql LIKE ?").join(" OR ") + " OR name IN (" + relayTriggers.map(() => "?").join(",") + ") ORDER BY name")
  .all(...relayTables.map((table) => `%${table}%`), ...relayTriggers);

test("migration 0122 drops the relay tables, their indexes and every trigger that names them, rows and all", () => {
  const { db, drop } = beforeDrop();
  try {
    assert.equal(schemaMentions(db).filter((row) => row.type === "table").length, 3);
    assert.equal(schemaMentions(db).filter((row) => row.type === "trigger").length, relayTriggers.length, "every relay trigger exists before the drop");
    drop();
    assert.deepEqual(schemaMentions(db), []);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    // The kiosk, member and module changes that used to fire relay triggers now run without them.
    db.exec("UPDATE kiosks SET token_hash='token-rotated' WHERE id='a'");
    db.exec("UPDATE kiosks SET active=0 WHERE id='b'");
    db.exec("UPDATE members SET active=0 WHERE id='member'");
    db.exec("UPDATE platform_modules SET phase='disabled' WHERE module_id='attendance'");
    db.exec("DELETE FROM platform_modules WHERE module_id='attendance'");
    // Running it again on a database that no longer has them changes nothing.
    drop(); assert.deepEqual(schemaMentions(db), []);
  } finally { db.close(); }
});

test("a fully migrated database has no relay schema", () => {
  const db = new DatabaseSync(":memory:");
  try { applyCoreMigrations(db); assert.deepEqual(schemaMentions(db), []); } finally { db.close(); }
});

test("Attendance no longer owns, cleans or backs up the relay tables, and its cleanup cursor keeps its positions", () => {
  const owned = [...attendanceModule.persistence.tables, ...attendanceModule.backup.tables, ...(attendanceModule.backup.nonPortableTables ?? []), ...attendanceModule.lifecycle.cleanupTargets, ...attendanceModule.persistence.transientAuthority.map((field) => field.table)];
  for (const table of relayTables) {
    assert.equal(owned.includes(table), false, table);
    assert.equal(bundledModuleRegistry.tableOwner(table), undefined, table);
    assert.equal(attendanceCleanupSteps.some((step) => "table" in step && step.table === table), false, table);
    assert.ok(retiredBackupTables.has(table), table);
  }
  // Cleanup progress is stored as a step index, so the three steps were replaced, not removed.
  assert.equal(attendanceCleanupSteps.length, 58);
  assert.deepEqual(attendanceCleanupSteps.slice(25, 29).map((step) => "table" in step ? step.table : step.kind), ["label_weekly_targets", "label_weekly_targets", "label_weekly_targets", "label_weekly_targets"]);
  assert.equal(("table" in attendanceCleanupSteps[29]! ? attendanceCleanupSteps[29].table : ""), "kiosk_fingerprint_vault_templates");
  // The fingerprint reset no longer touches them.
  assert.equal(readFileSync("apps/api/src/fingerprint-reset.ts", "utf8").includes("kiosk_fingerprint_sync"), false);
});
