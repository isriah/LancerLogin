// Backup and restore of what the Discord calendar remembers between deliveries (integration_state), through the Worker
// on a real SQLite database with every Core migration. Synthetic data only, and no Discord call.
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../apps/api/src/index.ts";
import { BackupDatabase, backupClient } from "./fixtures/backup-database.ts";

const serverA = "123456789012345678", serverB = "223456789012345678";

test("an installation backup and restore keep the Discord calendar's remembered server, events and checks", async (t) => {
  const db = new BackupDatabase(); t.after(() => db.raw.close());
  const at = "2026-12-01T12:00:00.000Z";
  db.raw.exec("INSERT INTO meetings(id,installation_id,title,starts_at,ends_at,created_by,created_at) VALUES ('meeting-a','primary','Test Meeting A','2027-01-05T18:00:00.000Z','2027-01-05T20:00:00.000Z','admin','2026-12-01T00:00:00.000Z')");
  const insert = db.raw.prepare("INSERT INTO integration_state (installation_id, provider, state_key, external_id, content_hash, updated_at) VALUES ('primary','discord',?,?,?,?)");
  // The connected server, an event left on an earlier one, a create in doubt, and the counters.
  for (const row of [["calendar-server", serverB, null], [`calendar-left:${serverA}:meeting-a`, "923456789012345678", "2"], ["calendar-orphan:meeting-a:3", serverB, "1"], ["calendar-hold", "refused", "4"], ["calendar-unremoved", null, "2"]] as const) insert.run(...row, at);
  const state = () => db.rows("SELECT state_key, external_id, content_hash, updated_at FROM integration_state WHERE provider = 'discord' ORDER BY state_key");
  const before = state(); assert.equal(before.length, 5);

  const client = backupClient(worker, db);
  const backup = await client.backup("installation");
  assert.equal(backup.tables.integration_state.length, 5);
  db.raw.exec("DELETE FROM integration_state");
  const restored = await client.restore(backup); assert.equal(restored.status, 200, await restored.clone().text());
  assert.deepEqual(state(), before);
});
