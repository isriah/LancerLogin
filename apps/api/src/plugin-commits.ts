import { externalModuleSources } from "./generated/external-module-data.ts";

/**
 * What the public /health says about each composed plugin module, by module ID: its commit, the floor it was composed
 * above when it follows its releases, and `sourceHash`, the SHA-256 (hex) of the normalised source URL it was composed
 * from. The module IDs are already public there. The hash lets the update controller and the installation workflow
 * tell whether an installed commit came from the source an entry names now, without publishing the repository of a
 * third-party plugin; no source and no credential is reported. They read it so that an update never composes a plugin
 * below the commit the installation runs.
 */
let installedPluginCommits: Promise<Record<string, { commit: string; sourceHash: string; floor?: string }>> | undefined;
export function pluginCommits() {
  return installedPluginCommits ??= Promise.all(Object.entries(externalModuleSources).map(async ([id, plugin]) => {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(plugin.source)));
    return [id, { commit: plugin.commit, sourceHash: Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(""), ...(plugin.floor ? { floor: plugin.floor } : {}) }] as const;
  })).then((entries) => Object.fromEntries(entries));
}
