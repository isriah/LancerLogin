import { externalModuleSources } from "./generated/external-module-data.ts";

type ComposedPlugin = { readonly source: string; readonly commit: string; readonly official?: boolean; readonly selected?: boolean; readonly floor?: string };
export type PublicPluginCommit = { commit: string; sourceHash: string; floor?: string };
export type HealthPluginCommits = { pluginCommits: Record<string, PublicPluginCommit>; pluginCommitsRecorded: boolean };

async function commitsOf(sources: Readonly<Record<string, ComposedPlugin>>): Promise<Record<string, PublicPluginCommit>> {
  const entries = await Promise.all(Object.entries(sources).map(async ([id, plugin]) => {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(plugin.source)));
    return [id, { commit: plugin.commit, sourceHash: Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(""), ...(plugin.floor ? { floor: plugin.floor } : {}) }] as const;
  }));
  return Object.fromEntries(entries);
}

/**
 * The plugin commits recorded in this Worker's own PLUGIN_COMMITS_1..9 variables (scripts/official-module-releases.mjs
 * pluginCommitVariables), merged, or undefined when there is no PLUGIN_COMMITS_1 or one of them cannot be read.
 */
function recordedCommits(env: Readonly<Record<string, unknown>>): Record<string, Partial<PublicPluginCommit>> | undefined {
  if (typeof env.PLUGIN_COMMITS_1 !== "string") return undefined;
  const merged: Record<string, Partial<PublicPluginCommit>> = {};
  for (let index = 1; index <= 9; index++) {
    const text = env[`PLUGIN_COMMITS_${index}`];
    if (text === undefined) continue;
    if (typeof text !== "string") return undefined;
    try {
      const value = JSON.parse(text) as unknown;
      if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
      Object.assign(merged, value);
    } catch { return undefined; }
  }
  return merged;
}

/**
 * What the public /health says about composed plugins, by module ID: the commit, the floor it was composed above, and
 * `sourceHash`, the SHA-256 (hex) of the normalised source URL.
 *
 * When the Worker's PLUGIN_COMMITS_* variables record exactly the plugins this build was composed with (the same module
 * IDs, commits, source hashes and floors), the update controller and the installation workflow read every plugin's
 * commit from there with a Cloudflare credential, so /health lists only the official plugins composed from
 * LancerLogin's own list and says `pluginCommitsRecorded: true`. A plugin from the installation's own selection (a
 * third-party or followed plugin, or an official module taken from a fork) is then left out: an unsalted hash of a
 * guessed private repository URL would confirm it.
 *
 * Otherwise (a Worker deployed without the variables, for instance by provision-template.yml, or with variables left
 * from another build) the variables are not the truth, so /health lists every plugin, as releases before them did, and
 * says `pluginCommitsRecorded: false`; the readers then use this list.
 */
export async function healthPluginCommits(sources: Readonly<Record<string, ComposedPlugin>>, env: Readonly<Record<string, unknown>>): Promise<HealthPluginCommits> {
  const all = await commitsOf(sources);
  const recorded = recordedCommits(env);
  const matches = recorded !== undefined && Object.keys(recorded).length === Object.keys(all).length && Object.entries(all).every(([id, plugin]) => {
    const entry = recorded[id];
    return entry !== undefined && entry.commit === plugin.commit && entry.sourceHash === plugin.sourceHash && (entry.floor ?? null) === (plugin.floor ?? null);
  });
  if (!matches) return { pluginCommits: all, pluginCommitsRecorded: false };
  return { pluginCommits: Object.fromEntries(Object.entries(all).filter(([id]) => sources[id]?.official === true && sources[id]?.selected !== true)), pluginCommitsRecorded: true };
}

const cached = new WeakMap<object, Promise<HealthPluginCommits>>();
/** healthPluginCommits for this build, once per environment: neither the variables nor the build change within one. */
export function pluginCommits(env: Readonly<Record<string, unknown>>) {
  let value = cached.get(env);
  if (!value) { value = healthPluginCommits(externalModuleSources, env); cached.set(env, value); }
  return value;
}
