// Settings > Integrations > Notion > Used by: one row per module that uses Notion, with what it has chosen and a link to
// the module's own settings page, where its databases are chosen. Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import type { NotionBindingStatus } from "../apps/dashboard/src/notion-binding-field.tsx";
import { notionModuleUsage } from "../apps/dashboard/src/notion-module-usage.ts";

const binding = (moduleId: string, id: string, bound: boolean, required = true, name = ""): NotionBindingStatus => ({
  moduleId, moduleLabel: `Test ${moduleId}`, id, label: `Test ${id} database`, reason: "Test reason", required, operations: ["query"],
  bound, databaseId: bound ? "11111111-1111-4111-8111-111111111111" : null, dataSourceId: null, name, link: null,
});

test("each module becomes one row, in the order its bindings arrive, with the databases it has chosen", () => {
  const rows = notionModuleUsage([binding("test-a", "one", true, true, "Test A one"), binding("test-b", "orders", true), binding("test-a", "two", true, true, "Test A two")], { "test-a": "/settings/test-a" });
  assert.deepEqual(rows.map((row) => [row.moduleId, row.chosen, row.bound, row.total, row.tone, row.settingsPath]), [
    ["test-a", ["Test A one", "Test A two"], 2, 2, "success", "/settings/test-a"],
    ["test-b", ["Test orders database"], 1, 1, "success", undefined],
  ]);
});

test("a missing required database warns; a missing optional one only shows as neutral", () => {
  const [required] = notionModuleUsage([binding("test-a", "one", true), binding("test-a", "two", false, false), binding("test-a", "three", false, true)], {});
  assert.equal(required.tone, "warning");
  assert.equal(required.bound, 1);
  assert.equal(required.total, 3);
  const [optional] = notionModuleUsage([binding("test-b", "one", false, false), binding("test-b", "two", true)], {});
  assert.equal(optional.tone, "neutral");
  assert.deepEqual(optional.chosen, ["Test two database"]);
});

test("no bindings, no rows", () => {
  assert.deepEqual(notionModuleUsage([], { "test-a": "/settings/test-a" }), []);
});
