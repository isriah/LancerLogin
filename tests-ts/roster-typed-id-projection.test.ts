// SDK 1.19.0: plugins find members by a typed member ID as Core does, former IDs included (ledger N34 c). Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import { activeRosterIdentitiesByTypedIds, activeRosterIdentityByTypedId } from "../apps/api/src/core-roster-projection.ts";
import * as sdk from "../packages/module-sdk/src/api.ts";
import { captureModuleServiceDatabase } from "../apps/api/src/module-database-scope.ts";
import { InstallationSeed, TestD1Database } from "./fixtures/d1-database.ts";

class Database extends TestD1Database {
  constructor() {
    super({ seed: new InstallationSeed("2026-01-01T00:00:00.000Z").users("admin")
      .members(
        { id: "member-a", externalId: "TSA-2", firstName: "Test Student", lastName: "A" },
        { id: "member-b", externalId: "TSB", firstName: "Test Student", lastName: "B" },
        { id: "member-c", externalId: "TSC-2", firstName: "Test Student", lastName: "C" },
        { id: "member-d", externalId: "TSD", firstName: "Test Student", lastName: "D" },
        { id: "member-e", externalId: "TSE-2", firstName: "Test Student", lastName: "E" },
        { id: "member-f", externalId: "dup", firstName: "Test Student", lastName: "F" },
        { id: "member-g", externalId: "DUP", firstName: "Test Student", lastName: "G" },
      )
      .modules({ id: "carpool", phase: "enabled", setupVersion: 1, setupComplete: true })
      .add(`UPDATE members SET email='test.a@example.test' WHERE id='member-a';
        UPDATE members SET active=0 WHERE id IN ('member-d','member-e');
        INSERT INTO member_former_ids(installation_id,external_id,member_id,changed_at,changed_by) VALUES
          ('primary','TSA','member-a','2026-02-01T00:00:00.000Z','admin'),
          ('primary','TSC','member-c','2026-02-01T00:00:00.000Z','admin'),
          ('primary','TSE','member-e','2026-02-01T00:00:00.000Z','admin');`) });
  }
}

/** A plugin's route database, as Core captures it. */
const pluginDb = (db: Database) => captureModuleServiceDatabase(db, "carpool", 1);

test("a typed ID finds its current holder ignoring case, and a former ID finds the member who had it", async () => {
  const db = pluginDb(new Database());
  assert.deepEqual(await activeRosterIdentityByTypedId(db, "primary", "TSB"), { id: "member-b", externalId: "TSB", firstName: "Test Student", lastName: "B", email: null, formerId: false });
  assert.equal((await activeRosterIdentityByTypedId(db, "primary", "tsb"))?.id, "member-b");
  assert.deepEqual(await activeRosterIdentityByTypedId(db, "primary", "tsa"), { id: "member-a", externalId: "TSA-2", firstName: "Test Student", lastName: "A", email: "test.a@example.test", formerId: true });
  assert.equal(await activeRosterIdentityByTypedId(db, "primary", "nobody"), null);
  assert.equal(await activeRosterIdentityByTypedId(db, "primary", "  "), null);
});

test("the current holder of an ID wins over the member who had it before", async () => {
  const raw = new Database();
  // Not reachable through the Admin edit, which deletes the former row when it hands the ID out, but a lookup must still
  // prefer the holder if such rows meet (for example rows written by an older Worker).
  await raw.prepare("INSERT INTO member_former_ids(installation_id,external_id,member_id,changed_at) VALUES ('primary','tsb','member-c','2026-03-01T00:00:00.000Z')").run();
  assert.equal((await activeRosterIdentityByTypedId(pluginDb(raw), "primary", "TSB"))?.id, "member-b");
  // An inactive holder still owns the ID: the former holder is not found instead.
  await raw.prepare("UPDATE members SET active=0 WHERE id='member-b'").run();
  assert.equal(await activeRosterIdentityByTypedId(pluginDb(raw), "primary", "TSB"), null);
});

test("inactive members, and IDs two members share ignoring case, find no one unless typed exactly", async () => {
  const db = pluginDb(new Database());
  assert.equal(await activeRosterIdentityByTypedId(db, "primary", "TSD"), null);
  assert.equal(await activeRosterIdentityByTypedId(db, "primary", "TSE"), null);
  assert.equal(await activeRosterIdentityByTypedId(db, "primary", "Dup"), null);
  assert.equal((await activeRosterIdentityByTypedId(db, "primary", "DUP"))?.id, "member-g");
});

test("many typed IDs resolve in one batch, keyed exactly as typed", async () => {
  const raw = new Database(); let batches = 0;
  const batch = raw.batch.bind(raw); raw.batch = (async (statements: Parameters<typeof raw.batch>[0]) => { batches++; return batch(statements); }) as typeof raw.batch;
  const found = await activeRosterIdentitiesByTypedIds(pluginDb(raw), "primary", ["tsa", "TSB", "tsc", "TSD", "missing", "tsa"]);
  assert.deepEqual([...found].map(([typed, member]) => [typed, member.id, member.formerId]), [["tsa", "member-a", true], ["TSB", "member-b", false], ["tsc", "member-c", true]]);
  assert.equal(batches, 1);
  await assert.rejects(activeRosterIdentitiesByTypedIds(pluginDb(raw), "primary", Array.from({ length: 501 }, (_, index) => `T${index}`)), /at most 500/);
});

test("the module SDK exports the typed ID lookups", () => {
  assert.equal(sdk.activeRosterIdentityByTypedId, activeRosterIdentityByTypedId);
  assert.equal(sdk.activeRosterIdentitiesByTypedIds, activeRosterIdentitiesByTypedIds);
});
