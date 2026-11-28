// Settings > Integrations > Notion > Used by: one row per installed module that uses Notion, without React or CSS so it can
// be tested on its own. A module's databases are chosen on its own settings page; this row only says how far it got.
import type { NotionBindingStatus } from "./notion-binding-field";

/** A module's databases as one "Used by" row: what it has chosen and whether a required one is still missing. */
export type NotionModuleUsage = { moduleId: string; moduleLabel: string; chosen: string[]; bound: number; total: number; tone: "success" | "warning" | "neutral"; settingsPath?: string };
export function notionModuleUsage(bindings: readonly NotionBindingStatus[], settingsPaths: Readonly<Record<string, string>>): NotionModuleUsage[] {
  const rows = new Map<string, NotionModuleUsage>();
  for (const binding of bindings) {
    const row: NotionModuleUsage = rows.get(binding.moduleId) ?? { moduleId: binding.moduleId, moduleLabel: binding.moduleLabel, chosen: [], bound: 0, total: 0, tone: "success", settingsPath: settingsPaths[binding.moduleId] };
    row.total += 1;
    if (binding.bound) { row.bound += 1; row.chosen.push(binding.name || binding.label); }
    else if (binding.required) row.tone = "warning";
    else if (row.tone === "success") row.tone = "neutral";
    rows.set(binding.moduleId, row);
  }
  return [...rows.values()];
}
