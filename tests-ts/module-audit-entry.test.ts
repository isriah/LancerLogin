// SDK 1.20.0: a module adds an audit log entry in the same batch as the change it records. Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import { auditEntryStatement } from "../apps/api/src/core-audit-entry.ts";
import { captureModuleServiceDatabase } from "../apps/api/src/module-database-scope.ts";
import { HttpError } from "../apps/api/src/http-error.ts";
import { InstallationSeed, TestD1Database } from "./fixtures/d1-database.ts";

const database = () => new TestD1Database({ seed: new InstallationSeed("2026-01-01T00:00:00.000Z").users("admin").organization("America/Los_Angeles")
  .modules({ id: "attendance", phase: "enabled", setupVersion: 2, setupComplete: true }, { id: "carpool", phase: "enabled", setupVersion: 1, setupComplete: true })
  .add("INSERT INTO member_labels(id,installation_id,name,created_at) VALUES ('label-a','primary','Test A','2026-01-01T00:00:00.000Z')") });
const entries = (db: TestD1Database) => (db.sqlite.prepare("SELECT actor_user_id AS actor,action,target_type AS targetType,target_id AS targetId,metadata_json AS metadata FROM audit_log WHERE action LIKE 'carpool.%' ORDER BY rowid").all() as object[]).map((row) => ({ ...row }));

test("an entry is saved with its change, for a person or a job, and only after a change when asked", async () => {
  const db = database(); try {
    const scoped = captureModuleServiceDatabase(db, "carpool", 1);
    const rename = (id: string) => scoped.prepare("UPDATE member_labels SET name='Test B' WHERE id=?").bind(id);
    await scoped.batch([rename("label-a"), auditEntryStatement(scoped, "primary", { actorUserId: "admin", action: "carpool.settings.update", targetType: "carpool_settings", targetId: "one", metadata: { count: 2 }, onlyIfChanged: true })]);
    await scoped.batch([rename("missing"), auditEntryStatement(scoped, "primary", { actorUserId: "admin", action: "carpool.not-changed", targetType: "carpool_settings", onlyIfChanged: true })]);
    await auditEntryStatement(scoped, "primary", { actorUserId: null, action: "carpool.job", targetType: "carpool_run" }).run();
    assert.deepEqual(entries(db), [
      { actor: "admin", action: "carpool.settings.update", targetType: "carpool_settings", targetId: "one", metadata: '{"count":2}' },
      { actor: null, action: "carpool.job", targetType: "carpool_run", targetId: null, metadata: "{}" },
    ]);
  } finally { db.close(); }
});

test("free text as an action and oversized metadata are refused", () => {
  const db = database(); try {
    const entry = { actorUserId: null, action: "carpool.job", targetType: "carpool_run" };
    for (const bad of [{ ...entry, action: "Test Student A replied" }, { ...entry, targetType: "" }, { ...entry, metadata: { text: "x".repeat(4000) } }])
      assert.throws(() => auditEntryStatement(db, "primary", bad), (error) => error instanceof HttpError && error.status === 500);
  } finally { db.close(); }
});
