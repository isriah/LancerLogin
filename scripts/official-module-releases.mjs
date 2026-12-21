// Plugins follow their own releases. An official plugin always does: scripts/official-modules.json names its source and
// the commit this LancerLogin release ships with. An optional plugin does when its entry in the installation's
// lancerlogin.modules.json says "follow": "stable"; the entry's commit is then the commit it starts from. Either way the
// installation runs the newest stable release of the plugin that its LancerLogin can run, going by the module contract
// and Core range the release declares in package.json, and never one below that shipped or starting commit (the floor).
//
// Two callers decide the commits that composition gets, through --official-list / officialModulesPath for official
// plugins and --followed-list / followedModulesPath for followed selection entries:
//  - A dashboard update: the Worker resolved the releases when the update was prepared and recorded them in the request
//    (web_update_requests.official_pins_json, which holds both kinds). verifyOfficialPins and verifyFollowedPins check
//    each against the plugin's published release before the controller composes it, as the controller checks
//    LancerLogin's own release.
//  - The installation workflow: followOfficialReleases and followSelectionReleases resolve them when it runs.
// Both hold the result against the commit the installation runs now (installedPluginCommits): a plugin is never
// composed below it, and the installed commit is composed again only as the floor or as a published, immutable stable
// release, checked as any recorded release is; when GitHub cannot say, the update stops before any change
// (neverBackwards). Only a new installation, where nothing is installed, falls back to the floor.
// A held selection entry (no "follow") is composed at exactly its commit, and one that names an official plugin still
// replaces LancerLogin's pin (compose-modules). Reads are public and go to api.github.com only.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { compareReleaseVersions, orderedPluginReleases, parseReleaseVersion } from "../packages/shared/src/release-policy.mjs";
import { satisfiesCoreRange } from "../packages/shared/src/module-selection.ts";
import { supportedModuleContractVersions } from "../packages/shared/src/module-contract.ts";

export const officialReleaseSearchLimit = 5;
const commitPattern = /^[0-9a-f]{40}$/;
const idPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const stableTag = (tag) => typeof tag === "string" && tag.startsWith("v") && Boolean(parseReleaseVersion(tag)) && parseReleaseVersion(tag).beta === undefined;
/** owner and name of a https://github.com/<owner>/<name>.git source, or undefined for any other source. */
export function githubRepository(source) {
  let url;
  try { url = new URL(source); } catch { return; }
  if (url.protocol !== "https:" || url.hostname !== "github.com" || url.username || url.password || url.search || url.hash || url.port) return;
  const [, owner, name, ...rest] = url.pathname.replace(/\.git$/, "").split("/");
  if (rest.length || !owner || !name || !/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(name)) return;
  return { owner, name };
}

/** A selection holds at most 32 modules; with the official plugins a request never records more pins than this. */
export const maximumReleasePins = 40;
/**
 * The pins a request recorded, for official plugins and followed selection entries alike: a JSON list of
 * { id, source, commit, tag }. An empty tag asks to keep the installed commit, whose release the controller finds
 * itself. Anything else is refused.
 */
export function parseOfficialPins(text) {
  if (text === null || text === undefined || text === "") return [];
  let value;
  try { value = JSON.parse(text); } catch { throw new Error("plugin_release_pins_invalid"); }
  if (!Array.isArray(value) || value.length > maximumReleasePins) throw new Error("plugin_release_pins_invalid");
  const seen = new Set();
  return value.map((pin) => {
    if (!pin || typeof pin !== "object" || Object.keys(pin).sort().join() !== "commit,id,source,tag") throw new Error("plugin_release_pins_invalid");
    const { id, source, commit, tag } = pin;
    if (typeof id !== "string" || id.length > 64 || !idPattern.test(id) || seen.has(id) || typeof source !== "string" || !githubRepository(source)
      || typeof commit !== "string" || !commitPattern.test(commit) || typeof tag !== "string" || tag !== "" && !stableTag(tag)) throw new Error("plugin_release_pins_invalid");
    seen.add(id);
    return { id, source, commit, tag };
  });
}

const api = (repository, path) => `https://api.github.com/repos/${repository.owner}/${repository.name}${path}`;
async function packageAt(repository, commit, get) {
  const file = await get(api(repository, `/contents/package.json?ref=${commit}`));
  if (typeof file?.content !== "string" || file.encoding !== "base64") throw new Error("plugin_package_unreadable");
  try { return JSON.parse(Buffer.from(file.content, "base64").toString("utf8")); } catch { throw new Error("plugin_package_unreadable"); }
}
/** Whether a plugin release can run on this LancerLogin, going by what its package.json declares. */
export function releaseRunsOn(pkg, moduleId, coreVersion) {
  const field = pkg?.lancerlogin;
  if (!field || typeof field !== "object" || field.moduleId !== moduleId || !supportedModuleContractVersions.includes(field.contract)) return false;
  try { return satisfiesCoreRange(coreVersion, field.core); } catch { return false; }
}
/**
 * A plugin is never taken below its floor: the commit the release ships with (official) or the commit the selection
 * entry starts from (followed). The floor commit's package.json version is the floor; a release of that same version
 * at another commit is older when the floor commit is ahead of it (a commit that has moved on from its last tag
 * without a new version), which GitHub's comparison of the two commits says.
 */
async function belowShipped({ repository, tag, commit, shipped, shippedCommit, get }) {
  if (commit === shippedCommit) return false;
  const version = typeof shipped?.version === "string" && parseReleaseVersion(shipped.version) ? shipped.version : undefined;
  // A floor version that is not a release version (such as 1.6.0-dev) cannot be ordered, so the commits decide.
  const order = version ? compareReleaseVersions(tag, version) : 0;
  if (order !== 0) return order === -1;
  const status = (await get(api(repository, `/compare/${commit}...${shippedCommit}`)))?.status;
  // ahead: the floor commit contains the release and more. diverged: neither contains the other, so keep the floor.
  return status === "ahead" || status === "diverged";
}

/** How the log names a plugin and its floor: an official plugin's shipped commit, or a followed entry's starting commit. */
const wording = {
  official: { name: (id) => `Official module ${id}`, floor: "the commit this release ships with", floorVersion: "the version this release ships with" },
  followed: { name: (id) => `Followed module ${id}`, floor: "the commit its selection entry starts from", floorVersion: "the version its selection entry starts from" },
};

/** How a plugin's source is named without publishing it: SHA-256 of the normalised source URL, hex. */
export const sourceHash = (source) => createHash("sha256").update(String(source)).digest("hex");
/**
 * What the installation runs now, by module ID: for each composed plugin its commit, the hash of the source it was
 * composed from (sourceHash) and, when it follows its releases, the floor it was composed above. It comes from
 * `pluginCommits`, either the Worker's settings (pluginCommitsFromSettings) or, for a Worker deployed before those
 * were recorded, its /health. Anything that is not such a map reads as unknown, an entry that is not well formed is
 * dropped, and unknown keeps the behaviour of a new installation: nothing is known to be installed.
 */
export function installedCommits(health) {
  const value = health && typeof health === "object" ? health.pluginCommits : undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const commits = {};
  for (const [id, plugin] of Object.entries(value).slice(0, 64)) {
    if (!idPattern.test(id) || !plugin || typeof plugin !== "object" || typeof plugin.commit !== "string" || !commitPattern.test(plugin.commit) || typeof plugin.sourceHash !== "string" || !/^[0-9a-f]{64}$/.test(plugin.sourceHash)) continue;
    commits[id] = { commit: plugin.commit, sourceHash: plugin.sourceHash, ...(typeof plugin.floor === "string" && commitPattern.test(plugin.floor) ? { floor: plugin.floor } : {}), ...(plugin.verified === true ? { verified: true } : {}) };
  }
  return commits;
}

/**
 * Every composed plugin's commit, third-party and followed ones included, is recorded at deployment in the Worker's
 * plain-text variables PLUGIN_COMMITS_1, PLUGIN_COMMITS_2 and so on, at most this many plugins each, so each stays well
 * under Cloudflare's 5 KB limit for one variable. Only a Cloudflare credential for the account reads them, through the
 * Worker's settings, which the update controller and the installation workflow already read. The Worker compares them
 * with the plugins it was built with: only when they match does its public /health list just the official plugins and
 * say `pluginCommitsRecorded: true`; otherwise (a Worker deployed without them, by provision-template.yml for instance,
 * or with variables left from another build) /health lists every plugin, as before (apps/api/src/plugin-commits.ts).
 */
export const pluginCommitsVariable = "PLUGIN_COMMITS_";
export const pluginCommitsPerVariable = 16;
const maximumPluginCommitVariables = 9;
/**
 * The Worker variables recording `sources` (the composed plugins, as externalModuleSources lists them). `verified`:
 * the composition chose each commit of a plugin that follows its releases (one with a floor) through this file's
 * resolution, so the commit is the floor or passed the release checks; the entry then says `verified: true`, and a
 * later update keeps it when GitHub cannot be read (neverBackwards). Only release deployments pass it.
 */
export function pluginCommitVariables(sources, { verified = false } = {}) {
  const entries = Object.entries(sources ?? {}).map(([id, plugin]) => [id, { commit: plugin.commit, sourceHash: sourceHash(plugin.source), ...(plugin.floor ? { floor: plugin.floor } : {}), ...(verified && plugin.floor ? { verified: true } : {}) }]);
  const variables = {};
  // Always at least one variable, so an installation without plugins is told from a Worker deployed before them.
  for (let index = 0; index === 0 || index * pluginCommitsPerVariable < entries.length; index++) {
    if (index >= maximumPluginCommitVariables) throw new Error("plugin_commits_too_many");
    variables[`${pluginCommitsVariable}${index + 1}`] = JSON.stringify(Object.fromEntries(entries.slice(index * pluginCommitsPerVariable, (index + 1) * pluginCommitsPerVariable)));
  }
  return variables;
}
/**
 * `pluginCommits` as the Worker's settings record it (Cloudflare's `bindings` list), or undefined for a Worker deployed
 * before they were recorded, or when one of the variables cannot be read: the caller then falls back to /health.
 */
export function pluginCommitsFromSettings(bindings) {
  if (!Array.isArray(bindings)) return undefined;
  const recorded = bindings.filter((binding) => typeof binding?.name === "string" && binding.name.startsWith(pluginCommitsVariable));
  if (!recorded.some((binding) => binding.name === `${pluginCommitsVariable}1`)) return undefined;
  const merged = {};
  for (const binding of recorded) {
    if (binding.type !== "plain_text" || !new RegExp(`^${pluginCommitsVariable}[1-${maximumPluginCommitVariables}]$`).test(binding.name) || typeof binding.text !== "string") return undefined;
    let value;
    try { value = JSON.parse(binding.text); } catch { return undefined; }
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    Object.assign(merged, value);
  }
  return merged;
}
/** The plugins a composition recorded, from the generated module data file it wrote; undefined when it is not there. */
export function composedPluginSources(text) {
  const match = /export const externalModuleSources\b[^=]*= (\{[\s\S]*\});\s*$/.exec(String(text));
  if (!match) return undefined;
  try { return JSON.parse(match[1]); } catch { return undefined; }
}
/**
 * Before a Worker deployment: records the composed plugins of the checkout `root` in the Wrangler configuration at
 * `configPath` (pluginCommitVariables). A checkout without composed module data records nothing, so the next update
 * falls back to /health rather than read an empty list as nothing installed.
 */
export async function recordPluginCommits(configPath, root = ".") {
  let text;
  try { text = await readFile(resolve(root, "apps/api/src/generated/external-module-data.ts"), "utf8"); } catch { return; }
  const sources = composedPluginSources(text);
  if (!sources) return;
  const config = JSON.parse(await readFile(configPath, "utf8"));
  for (const name of Object.keys(config.vars ?? {})) if (name.startsWith(pluginCommitsVariable)) delete config.vars[name];
  // The release's own composition resolved every followed commit (the floor, a checked release, or a checked or
  // verified installed commit), so each is recorded as verified.
  config.vars = { ...config.vars, ...pluginCommitVariables(sources, { verified: true }) };
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}

/**
 * The installed commit that may bound an entry, and whether it is already known not to be below the entry's floor.
 * It counts only when it was composed from this entry's own source: an installation that ran the module from another
 * repository (a fork, before the selection moved it) has nothing installed as far as this entry goes, however GitHub
 * answers for that commit. It is known to be at or above the floor when it is the floor, or when the build that
 * composed it had this same floor. `stale`: it was read from a /health that may predate the last deployment.
 * `verified`: the deployment that composed it recorded it as the floor or a checked release (pluginCommitVariables).
 */
function installedFor(entry, installed) {
  const plugin = installed?.[entry.id];
  if (!plugin || plugin.sourceHash !== sourceHash(entry.source)) return {};
  return { installed: plugin.commit, floorKnown: plugin.commit === entry.commit || plugin.floor === entry.commit, stale: plugin.stale === true, verified: plugin.verified === true };
}
const notFound = (error) => error?.status === 404;
/** Whether `tag` is a published, immutable stable release of the repository whose tag resolves to `commit`. */
async function releaseAt(repository, tag, commit, get) {
  if (!stableTag(tag)) return false;
  let release;
  try { release = await get(api(repository, `/releases/tags/${encodeURIComponent(tag)}`)); }
  catch (error) { if (notFound(error)) return false; throw error; }
  if (release?.tag_name !== tag || release.draft !== false || release.prerelease !== false || release.immutable !== true) return false;
  let resolved;
  try { resolved = (await get(api(repository, `/commits/${encodeURIComponent(tag)}`)))?.sha; }
  catch (error) { if (notFound(error)) return false; throw error; }
  return resolved === commit;
}
/**
 * The stable release at a commit, with the checks a recorded release gets: the tag a request recorded for it
 * (`claimed`), then `v<version>` from its package.json (`pkg`), then the stable tags at that commit on the first page
 * of the repository's tags, newest first, so a release whose tag is not its package.json version is still found.
 * Undefined when none is such a release; throws when GitHub cannot say.
 */
async function publishedReleaseAt(repository, commit, pkg, get, claimed = undefined) {
  const tried = new Set();
  for (const tag of [claimed, typeof pkg?.version === "string" ? `v${pkg.version}` : undefined]) {
    if (!stableTag(tag) || tried.has(tag)) continue;
    tried.add(tag);
    if (await releaseAt(repository, tag, commit, get)) return tag;
  }
  const tags = await get(api(repository, "/tags?per_page=100"));
  const listed = (Array.isArray(tags) ? tags : []).filter((item) => item?.commit?.sha === commit && stableTag(item.name) && !tried.has(item.name)).map((item) => item.name).sort((a, b) => compareReleaseVersions(b, a));
  for (const tag of listed) if (await releaseAt(repository, tag, commit, get)) return tag;
  return undefined;
}

/**
 * A plugin is never taken backwards. `choose` decides the commit to compose as it would for a new installation (the
 * recorded or newest release, or the floor) and returns { commit, tag }; this then holds that choice against the commit
 * the installation runs, `installed`:
 *  - A choice older than the installed commit is not composed; the installed commit is. Older goes by version (the
 *    release tag, or the commit's package.json) and, for the same version, by GitHub's comparison of the two commits;
 *    when neither settles it, the installed commit is kept.
 *  - The installed commit is composed again only as what it is checked to be: the floor, or a published, immutable
 *    stable release of this source whose tag resolves to it (publishedReleaseAt), the checks a recorded release gets.
 *    One that is neither stops the run before any change (plugin_installed_unverified): composing it unchecked
 *    or composing the older choice are both refused.
 *  - A failed GitHub read for this plugin composes the installed commit when it was verified when it was installed:
 *    it is the floor, or the deployment that composed it recorded it as verified (`verified`, pluginCommitVariables)
 *    and it was composed above this same floor. Either way it must not be `stale` (see run-web-upgrade.mjs). A GitHub
 *    outage does not block a normal update. Otherwise nothing can be compared or checked: a dashboard update
 *    (`stopOnFailure`) stops with the provider failure, before it claims the installation; the installation workflow
 *    stops the same way (plugin_installed_unreadable) when the installed commit is known to be at or above the floor,
 *    and composes the floor when the floor moved since it was composed. A recorded release that GitHub answers for and
 *    that is not the plugin's published release still stops the update (plugin_release_pin_invalid).
 *  - An installed commit that its repository no longer holds while the repository answers is refused for good when it
 *    would have to be composed again (plugin_installed_unverified), never reported as GitHub not answering.
 *  - The installed commit is not kept when this release cannot run it, or when it is not in this repository at all
 *    while the repository itself answers.
 *  - The floor always applies. `floorKnown` says the installed commit is known to be at or above it (installedFor);
 *    otherwise it is kept only when it is established newer than a choice that is itself at or above the floor.
 * `installed` is set only for a commit composed from this entry's own source (installedFor).
 * Without an installed commit (a new installation, a module that is not installed yet, or /health unreadable) and for a
 * source that is not on github.com, the choice stands as it is.
 */
async function neverBackwards({ entry, installed, floorKnown, stale = false, verified = false, coreVersion, get, log, kind, stopOnFailure = false }, choose) {
  const repository = githubRepository(entry.source);
  if (!installed || !repository) return choose();
  const words = wording[kind]; const name = words.name(entry.id);
  let running;
  // The installed commit, composed again: the floor as it is, anything else only as a checked release. `claimed`: the
  // tag a request recorded for it, tried first.
  const keepInstalled = async (reason, claimed = undefined) => {
    if (installed === entry.commit) return { commit: installed };
    if (!running) {
      try { running = await packageAt(repository, installed, get); }
      catch (error) {
        if (!notFound(error)) throw error;
        // The commit is gone while the repository answers: no later attempt can check it. A repository that is gone
        // too is GitHub not answering for this plugin, which the failure path below handles.
        await get(api(repository, ""));
        log(`${name}: the installation runs ${installed}, which ${entry.source} no longer holds, so it cannot be checked or composed again, and nothing older is composed either.`);
        throw new Error("plugin_installed_unverified");
      }
    }
    const tag = await publishedReleaseAt(repository, installed, running, get, claimed);
    if (!tag) {
      log(`${name}: the installation runs ${installed}, which is not a published stable release of ${entry.source} and is not older than ${reason}, so it is not composed again unchecked and nothing older is composed either.`);
      throw new Error("plugin_installed_unverified");
    }
    log(`${name}: the installation already runs ${tag} at ${installed}, which is not older than ${reason}; composing the installed commit.`);
    return { commit: installed, tag };
  };
  try {
    // The choice is never below the floor: every path to it checks that, the installed commit's included.
    const chosen = await choose();
    // A choice with a tag passed the release checks. The installed commit chosen without one (a keep pin) has not.
    if (chosen.commit === installed) return chosen.tag || installed === entry.commit ? { commit: chosen.commit, ...(chosen.tag ? { tag: chosen.tag } : {}) } : await keepInstalled(words.floor, chosen.claimed);
    // The version of the choice: its release tag, or what its package.json says. This read also shows that the
    // repository answers, which the next one relies on.
    const chosenVersion = chosen.tag ?? (await packageAt(repository, chosen.commit, get))?.version;
    try { running = await packageAt(repository, installed, get); }
    catch (error) {
      if (!notFound(error)) throw error;
      log(`${name}: the installed commit ${installed} is not in ${entry.source}; composing ${chosen.commit}.`);
      return chosen;
    }
    if (!releaseRunsOn(running, entry.id, coreVersion)) { log(`${name}: this release cannot run the installed commit ${installed}; composing ${chosen.commit}.`); return chosen; }
    const order = typeof chosenVersion === "string" && parseReleaseVersion(chosenVersion) && typeof running.version === "string" && parseReleaseVersion(running.version) ? compareReleaseVersions(chosenVersion, running.version) : 0;
    if (order === 1) return chosen;
    // The same version, or one that cannot be ordered: the commits decide. behind: the installed commit is contained
    // in the choice, which is therefore newer. ahead: the installed commit contains the choice.
    const status = order === 0 ? (await get(api(repository, `/compare/${chosen.commit}...${installed}`)))?.status : undefined;
    if (status === "behind") return chosen;
    // The installed commit is kept when it is newer than the choice, which is itself at or above the floor. When that
    // cannot be established it is kept only if it is known to be at or above the floor; otherwise the choice stands,
    // because the floor is the commit that was reviewed (or the one the release ships with).
    if (order === -1 || status === "ahead" || floorKnown) {
      if (installed === entry.commit) log(`${name}: the installation already runs ${installed}, which is not older than ${chosen.tag ?? chosen.commit}; composing the installed commit.`);
      return await keepInstalled(chosen.tag ?? chosen.commit);
    }
    log(`${name}: the installed commit ${installed} could not be placed against ${chosen.tag ?? chosen.commit}; composing ${chosen.commit}.`);
    return chosen;
  } catch (error) {
    if (error?.message === "plugin_release_pin_invalid" || error?.message === "plugin_installed_unverified") throw error;
    // Without GitHub nothing can be compared, and the installed commit cannot be checked as a release now. It is
    // composed when it was verified when it was installed: the floor, or a commit its deployment recorded as verified
    // above this same floor. A stale /health vouches for neither.
    if (installed === entry.commit && !stale) { log(`${name}: GitHub could not be read for it; composing the installed commit ${installed}, ${words.floor}.`); return { commit: installed }; }
    if (verified && floorKnown && !stale) { log(`${name}: GitHub could not be read for it; composing the installed commit ${installed}, which was verified when it was installed.`); return { commit: installed }; }
    // A dashboard update stops with the provider failure, before it claims the installation and with nothing changed:
    // composing the installed commit unchecked, or the floor, which could be older than what runs, are both refused.
    if (stopOnFailure) throw error;
    // The installation workflow stops the same way when the installed commit is known to be at or above the floor.
    // When the floor moved since it was composed, it composes the floor, as it always did.
    if (floorKnown) {
      log(`${name}: GitHub could not be read for it, so the installed commit ${installed} cannot be checked as a release and nothing older is composed.`);
      throw Object.assign(new Error("plugin_installed_unreadable"), { cause: error });
    }
    log(`${name}: GitHub could not be read for it, and its floor changed since the installed commit was composed; composing ${words.floor}.`);
    return { commit: entry.commit };
  }
}

/**
 * The commit to compose for one plugin of a dashboard update, before it is held against the installed commit: the pin
 * its request recorded when that pin is for this plugin's own source and is a published, immutable stable release of
 * it whose tag resolves to the pinned commit. A recorded release that is none of those throws
 * plugin_release_pin_invalid, before the update claims the installation. No pin, a pin for another source, a source
 * that is not on github.com, a pin this release cannot run and a pin below the floor all choose the floor,
 * `entry.commit`. A pin for the commit the installation already runs is chosen without a tag when that commit is known
 * to be at or above the floor, with the recorded tag as `claimed`: neverBackwards checks it (publishedReleaseAt), by
 * that tag first and then by its package.json version, so more than a page of tags does not hide it.
 */
async function verifiedChoice({ entry, pin, installed, floorKnown, coreVersion, get, log, kind }) {
  const words = wording[kind]; const name = words.name(entry.id);
  const repository = githubRepository(entry.source);
  if (!pin || !repository || pin.commit === entry.commit) return { commit: entry.commit };
  if (pin.source !== entry.source) { log(`${name}: the recorded release is for another source; composing ${words.floor}.`); return { commit: entry.commit }; }
  // Only when that commit is known to be at or above the floor; otherwise it is checked against the floor like any pin.
  if (installed && floorKnown && pin.commit === installed) return { commit: installed, ...(pin.tag ? { claimed: pin.tag } : {}) };
  // A pin without a tag keeps the installed commit: its release is the highest stable tag at exactly that commit.
  // An installed commit that is not a release (a commit an older LancerLogin shipped with) is not kept.
  const tag = pin.tag || (await get(api(repository, "/tags?per_page=100"))).filter((item) => item?.commit?.sha === pin.commit && stableTag(item.name)).map((item) => item.name).sort((a, b) => compareReleaseVersions(b, a))[0];
  if (!tag) { log(`${name}: the installed commit is not a release; composing ${words.floor}.`); return { commit: entry.commit }; }
  const release = await get(api(repository, `/releases/tags/${encodeURIComponent(tag)}`));
  const commit = (await get(api(repository, `/commits/${encodeURIComponent(tag)}`)))?.sha;
  if (release?.tag_name !== tag || release.draft !== false || release.prerelease !== false || release.immutable !== true || commit !== pin.commit) throw new Error("plugin_release_pin_invalid");
  // The Worker that prepared the update judged the release with its own module contracts. The release being installed
  // decides: one it cannot run is not composed, and the floor is.
  if (!releaseRunsOn(await packageAt(repository, pin.commit, get), entry.id, coreVersion)) { log(`${name}: this release cannot run ${tag}; composing ${words.floor}.`); return { commit: entry.commit }; }
  if (await belowShipped({ repository, tag, commit: pin.commit, shipped: await packageAt(repository, entry.commit, get), shippedCommit: entry.commit, get })) { log(`${name}: ${tag} is older than ${words.floorVersion}; composing that commit.`); return { commit: entry.commit }; }
  return { commit: pin.commit, tag };
}
async function verifiedCommit(options) {
  const { commit, tag } = await neverBackwards({ ...options, stopOnFailure: true }, () => verifiedChoice(options));
  if (commit !== options.entry.commit) options.log(`${wording[options.kind].name(options.entry.id)}: composing ${tag ? `its release ${tag} at ` : "the installed commit "}${commit}.`);
  return commit;
}

/**
 * The official list to compose for a dashboard update, from the pins its request recorded. A pin is used only for an
 * official plugin of this release with the same source; see verifiedChoice for what is checked and what is ignored, and
 * neverBackwards for how `installed` (the commits the installation runs, by module ID) bounds the result.
 */
export async function verifyOfficialPins({ official, pins, coreVersion, get, log = () => {}, installed = undefined }) {
  const modules = [];
  for (const entry of official.modules) modules.push({ ...entry, commit: await verifiedCommit({ entry, pin: pins.find((item) => item.id === entry.id), ...installedFor(entry, installed), coreVersion, get, log, kind: "official" }) });
  return { ...official, modules };
}

/**
 * The followed selection entries a dashboard update composes above the commit they start from: a list of
 * { id, source, commit }, one for each entry with "follow": "stable" whose commit to compose is not the entry's own. A
 * held entry is never in it, whatever the request recorded, so a pin can only move a module the installation chose to
 * follow, from the source it chose. A followed entry with no pin composes the commit the installation runs, when that
 * is known and not older than the entry's commit, so an update that recorded nothing never takes it back to where it
 * started. See verifiedChoice and neverBackwards.
 */
export async function verifyFollowedPins({ selection, pins, coreVersion, get, log = () => {}, installed = undefined }) {
  const modules = [];
  for (const entry of selection?.modules ?? []) {
    if (entry.follow !== "stable") continue;
    const commit = await verifiedCommit({ entry, pin: pins.find((item) => item.id === entry.id), ...installedFor(entry, installed), coreVersion, get, log, kind: "followed" });
    if (commit !== entry.commit) modules.push({ id: entry.id, source: entry.source, commit });
  }
  return modules;
}

/**
 * The newest of a plugin's five newest stable releases that this LancerLogin can run and that is not below the floor,
 * or the floor. Throws when GitHub cannot be read.
 */
async function newestChoice({ entry, coreVersion, get }) {
  const repository = githubRepository(entry.source);
  if (!repository || !parseReleaseVersion(coreVersion)) throw new Error("not followed");
  const releases = await get(api(repository, "/releases?per_page=100"));
  const shipped = await packageAt(repository, entry.commit, get);
  for (const release of orderedPluginReleases(releases, "stable").slice(0, officialReleaseSearchLimit)) {
    const commit = (await get(api(repository, `/commits/${encodeURIComponent(release.tag_name)}`)))?.sha;
    if (typeof commit !== "string" || !commitPattern.test(commit)) throw new Error("commit unreadable");
    if (await belowShipped({ repository, tag: release.tag_name, commit, shipped, shippedCommit: entry.commit, get })) break;
    if (!releaseRunsOn(await packageAt(repository, commit, get), entry.id, coreVersion)) continue;
    return { commit, tag: release.tag_name };
  }
  return { commit: entry.commit };
}
/**
 * The commit to compose for one plugin when no request recorded pins (the installation workflow): newestChoice, held
 * against the installed commit (neverBackwards). A plugin whose releases cannot be read is composed at its floor on a
 * new installation, when the installation runs the floor, or when the floor moved since the installed commit was
 * composed; one installed above the same floor stops the run before any change (plugin_installed_unreadable),
 * so a GitHub failure never composes an unchecked commit.
 */
async function followedCommit(options) {
  const { entry, log, kind } = options; const words = wording[kind]; const name = words.name(entry.id);
  const { commit, tag } = await neverBackwards(options, async () => {
    try { return await newestChoice(options); }
    catch (error) {
      // With an installed commit, neverBackwards composes it. Without one there is only the floor.
      if (options.installed && githubRepository(entry.source)) throw error;
      log(`${name}: its releases could not be read; composing ${words.floor}.`);
      return { commit: entry.commit };
    }
  });
  if (commit !== entry.commit) log(`${name}: composing ${tag ? `its release ${tag} at ` : "the installed commit "}${commit}.`);
  return commit;
}

/** The official list to compose when no request recorded pins: each official plugin at the commit followedCommit chooses. */
export async function followOfficialReleases({ official, coreVersion, get, log = () => {}, installed = undefined }) {
  const modules = [];
  for (const entry of official.modules) modules.push({ ...entry, commit: await followedCommit({ entry, ...installedFor(entry, installed), coreVersion, get, log, kind: "official" }) });
  return { ...official, modules };
}

/**
 * The followed selection entries to compose above the commit they start from when no request recorded pins: a list of
 * { id, source, commit }, as verifyFollowedPins returns. Held entries are never in it.
 */
export async function followSelectionReleases({ selection, coreVersion, get, log = () => {}, installed = undefined }) {
  const modules = [];
  for (const entry of selection?.modules ?? []) {
    if (entry.follow !== "stable") continue;
    const commit = await followedCommit({ entry, ...installedFor(entry, installed), coreVersion, get, log, kind: "followed" });
    if (commit !== entry.commit) modules.push({ id: entry.id, source: entry.source, commit });
  }
  return modules;
}

/**
 * A token for the public release reads above, when the job has one: the workflow's own GITHUB_TOKEN (or GH_TOKEN),
 * which raises GitHub's rate limit. githubGet and the update controller send it to api.github.com only. The plugin
 * token and the Cloudflare and update credentials are never used for these reads.
 */
export function publicReadToken(env = process.env) {
  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  return typeof token === "string" && /^[A-Za-z0-9_.-]{20,255}$/.test(token) ? token : undefined;
}

/** Public, anonymous (or GITHUB_TOKEN-authenticated) JSON read of api.github.com; throws on any failure. */
export async function githubGet(url, token = undefined, { request = fetch, wait = (ms) => new Promise((done) => setTimeout(done, ms)), delaysMs = [2_000, 6_000] } = {}) {
  if (new URL(url).origin !== "https://api.github.com") throw new Error("provider_request_failed");
  // A brief GitHub failure (network error, timeout, 429, 5xx) is tried again twice, so it does not send the
  // installation workflow back to the shipped commit; any other answer fails at once.
  for (let attempt = 0; ; attempt++) {
    let response;
    try { response = await request(url, { headers: { "user-agent": "LancerLogin", accept: "application/vnd.github+json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, redirect: "error", signal: AbortSignal.timeout(15_000) }); }
    catch { response = undefined; }
    if (response?.ok) return response.json();
    if (attempt >= delaysMs.length || response && response.status !== 429 && response.status < 500) throw Object.assign(new Error("provider_request_failed"), { status: response?.status });
    try { await response?.body?.cancel(); } catch { /* Discarded body. */ }
    await wait(delaysMs[attempt]);
  }
}
