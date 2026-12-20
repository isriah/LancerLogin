// Release preparation: does scripts/official-modules.json ship each official plugin's newest release that this Core can
// run? Installations follow plugin releases themselves, so a stale shipped commit only means a new installation starts
// one release behind and Core's own gates test an older plugin than installations run. Exits 1 when one is behind, so
// a release is cut with the plugin its gates tested. Read-only; reads api.github.com anonymously or with GITHUB_TOKEN.
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { followOfficialReleases, githubGet } from "./official-module-releases.mjs";

export async function shippedPluginReleases({ official, coreVersion, get }) {
  let unreadable = false;
  const resolved = await followOfficialReleases({ official, coreVersion, get, log: (line) => { if (/could not be read/.test(line)) unreadable = true; } });
  const behind = official.modules.map((entry, index) => ({ id: entry.id, shipped: entry.commit, newest: resolved.modules[index].commit })).filter((entry) => entry.shipped !== entry.newest);
  return { behind, unreadable };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const official = JSON.parse(await readFile(join(root, "scripts/official-modules.json"), "utf8"));
  const coreVersion = JSON.parse(await readFile(join(root, "package.json"), "utf8")).version;
  const { behind, unreadable } = await shippedPluginReleases({ official, coreVersion, get: (url) => githubGet(url, process.env.GITHUB_TOKEN || undefined) });
  if (unreadable) { console.error("An official plugin's releases could not be read from GitHub. Try again."); process.exitCode = 2; }
  else if (behind.length) {
    for (const entry of behind) console.error(`Official module ${entry.id} ships ${entry.shipped}, but its newest release this Core can run is at ${entry.newest}.`);
    console.error("Refresh it: npm run plugins:resolve -- --selection scripts/official-modules.json --track stable, and give scripts/known-modules.json the same commit.");
    process.exitCode = 1;
  } else console.log("Every official module ships its newest release that this Core can run.");
}
