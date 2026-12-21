import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { errorAnnotation } from "./workflow-annotations.mjs";

// Written by scripts/compose-modules.mjs (stagedMigrationManifest) for every composition.
export const stagedMigrationManifestPath = ".provision/module-migrations.json";

/**
 * The installation workflow's upgrade and resume paths run this after composition and before any build, migration or
 * deployment; the launcher runs it at the start of deploy, after its preflight ran the same check (moduleDropRefusal)
 * before the build. Like the web update controller's preflight, it refuses to deploy a build that would drop a module that
 * moved out of LancerLogin into a plugin while the installation still uses it (enabled, retained, being deleted, or
 * holding its own data). Nothing in the installation is changed; the D1 query only reads.
 */
export async function composedModuleIds(read = (path) => readFile(path, "utf8")) {
  let text;
  try { text = await read(stagedMigrationManifestPath); } catch (error) { if (error?.code === "ENOENT") return []; throw error; }
  const staged = JSON.parse(text);
  if (staged?.format !== 1 || !Array.isArray(staged.modules)) throw new Error("module_composition_record_invalid");
  return staged.modules.map((module) => String(module.id));
}

export async function provisionModuleRefusal({ composed, query }) {
  const { extractedModulesInUse } = await import("../apps/api/src/extracted-modules.ts");
  return (await extractedModulesInUse(query, new Set(composed))).map((module) => ({ id: module.id, label: module.label }));
}

/** The code of the refusal, the same as the web update controller's. */
export const moduleDropCode = "module_migration_required";
/**
 * The refusal for a build that would drop a module in use, or undefined when there is none. The launcher's preflight
 * runs it with the module IDs the selection plans (compose-modules.mjs plannedModuleIds), before any build; this script
 * runs it again at the start of deploy with the IDs composition recorded, since the selection or the data can change
 * in between.
 */
export async function moduleDropRefusal({ composed, query }) {
  const inUse = await provisionModuleRefusal({ composed, query });
  if (!inUse.length) return undefined;
  return { code: moduleDropCode, message: `Upgrade refused before any change: ${inUse.map((module) => `${module.label} (${module.id})`).join(" and ")} ${inUse.length > 1 ? "are" : "is"} in use and now a separate plugin that this build does not include. Add the module's plugin entry (scripts/known-modules.json lists its repository and released commit) to lancerlogin.modules.json in this private repository, or disable the module in Settings > Modules and let its data be deleted, then run the upgrade again. See docs/MODULE-PLUGINS.md.` };
}

export function d1Query({ accountId, apiToken, databaseId, request = fetch }) {
  if (!/^[0-9a-f]{32}$/.test(accountId ?? "") || !apiToken?.startsWith("cfat_")) throw new Error("scoped_account_credential_required");
  if (!/^[0-9a-f-]{36}$/.test(databaseId ?? "")) throw new Error("fixed_database_required");
  return async (sql, params = []) => {
    const response = await request(`https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`, {
      method: "POST", headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
      body: JSON.stringify({ sql, params }), redirect: "error", signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error("database_request_failed");
    const document = await response.json();
    if (!document.success || document.result?.some((entry) => entry.success === false)) throw new Error("database_query_failed");
    return document.result?.[0]?.results ?? [];
  };
}

async function main() {
  const config = JSON.parse(await readFile(resolve(process.env.WEB_UPDATE_CONFIG ?? ".provision/wrangler.json"), "utf8"));
  const databaseId = config.d1_databases?.find((binding) => binding.binding === "DB")?.database_id;
  const query = d1Query({ accountId: process.env.CLOUDFLARE_ACCOUNT_ID, apiToken: process.env.CLOUDFLARE_API_TOKEN, databaseId });
  const refusal = await moduleDropRefusal({ composed: await composedModuleIds(), query });
  if (!refusal) { console.log("No module that moved into a plugin would be dropped."); return; }
  // The same code and text the launcher's preflight stops with.
  console.log(errorAnnotation(refusal.code, refusal.message));
  process.exitCode = 1;
}

if (process.argv[1]?.endsWith("check-provision-modules.mjs")) main().catch((error) => { console.error(`Module check failed before any change: ${error instanceof Error ? error.message : "unknown error"}`); process.exitCode = 1; });
