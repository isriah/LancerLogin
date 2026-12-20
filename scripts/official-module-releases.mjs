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
// Both hold the result against the commit the installation runs now, which its Worker reports on /health
// (pluginCommits): a plugin is never composed below it, and a GitHub read that fails composes it (neverBackwards).
// Only a new installation, where nothing is installed, falls back to the floor.
// A held selection entry (no "follow") is composed at exactly its commit, and one that names an official plugin still
// replaces LancerLogin's pin (compose-modules). Reads are public and go to api.github.com only.
import { createHash } from "node:crypto";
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
  try { value = JSON.parse(text); } catch { throw new Error("official_plugin_pins_invalid"); }
  if (!Array.isArray(value) || value.length > maximumReleasePins) throw new Error("official_plugin_pins_invalid");
  const seen = new Set();
  return value.map((pin) => {
    if (!pin || typeof pin !== "object" || Object.keys(pin).sort().join() !== "commit,id,source,tag") throw new Error("official_plugin_pins_invalid");
    const { id, source, commit, tag } = pin;
    if (typeof id !== "string" || id.length > 64 || !idPattern.test(id) || seen.has(id) || typeof source !== "string" || !githubRepository(source)
      || typeof commit !== "string" || !commitPattern.test(commit) || typeof tag !== "string" || tag !== "" && !stableTag(tag)) throw new Error("official_plugin_pins_invalid");
    seen.add(id);
    return { id, source, commit, tag };
  });
}

const api = (repository, path) => `https://api.github.com/repos/${repository.owner}/${repository.name}${path}`;
async function packageAt(repository, commit, get) {
  const file = await get(api(repository, `/contents/package.json?ref=${commit}`));
  if (typeof file?.content !== "string" || file.encoding !== "base64") throw new Error("official_plugin_package_unreadable");
  try { return JSON.parse(Buffer.from(file.content, "base64").toString("utf8")); } catch { throw new Error("official_plugin_package_unreadable"); }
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

/** How /health names the source a plugin was composed from without publishing it: SHA-256 of the normalised source URL, hex. */
export const sourceHash = (source) => createHash("sha256").update(String(source)).digest("hex");
/**
 * What the installation runs now, by module ID, as its Worker reports it on /health (`pluginCommits`): for each
 * composed plugin its commit, the hash of the source it was composed from (sourceHash) and, when it follows its
 * releases, the floor it was composed above. Anything that is not such a map reads as unknown, an entry that is not
 * well formed is dropped, and unknown keeps the behaviour of a new installation: nothing is known to be installed.
 */
export function installedCommits(health) {
  const value = health && typeof health === "object" ? health.pluginCommits : undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const commits = {};
  for (const [id, plugin] of Object.entries(value).slice(0, 64)) {
    if (!idPattern.test(id) || !plugin || typeof plugin !== "object" || typeof plugin.commit !== "string" || !commitPattern.test(plugin.commit) || typeof plugin.sourceHash !== "string" || !/^[0-9a-f]{64}$/.test(plugin.sourceHash)) continue;
    commits[id] = { commit: plugin.commit, sourceHash: plugin.sourceHash, ...(typeof plugin.floor === "string" && commitPattern.test(plugin.floor) ? { floor: plugin.floor } : {}) };
  }
  return commits;
}
/**
 * The installed commit that may bound an entry, and whether it is already known not to be below the entry's floor.
 * It counts only when it was composed from this entry's own source: an installation that ran the module from another
 * repository (a fork, before the selection moved it) has nothing installed as far as this entry goes, however GitHub
 * answers for that commit. It is known to be at or above the floor when it is the floor, or when the build that
 * composed it had this same floor.
 */
function installedFor(entry, installed) {
  const plugin = installed?.[entry.id];
  if (!plugin || plugin.sourceHash !== sourceHash(entry.source)) return {};
  return { installed: plugin.commit, floorKnown: plugin.commit === entry.commit || plugin.floor === entry.commit };
}
const notFound = (error) => error?.status === 404;

/**
 * A plugin is never taken backwards. `choose` decides the commit to compose as it would for a new installation (the
 * recorded or newest release, or the floor) and returns { commit, tag }; this then holds that choice against the commit
 * the installation runs, `installed`:
 *  - Any failed GitHub read for this plugin (network, rate limit, 403, 404) composes the installed commit, and says so.
 *    It never fails the update or the installation: a followed repository that was renamed, deleted or made private
 *    cannot block a LancerLogin update. A recorded release that GitHub answers for and that is not the plugin's
 *    published release still stops the update (official_plugin_pin_invalid).
 *  - A choice older than the installed commit is not composed; the installed commit is. Older goes by version (the
 *    release tag, or the commit's package.json) and, for the same version, by GitHub's comparison of the two commits;
 *    when neither settles it, the installed commit is kept.
 *  - The installed commit is not kept when this release cannot run it, or when it is not in this repository at all
 *    while the repository itself answers.
 *  - The floor always applies. `floorKnown` says the installed commit is known to be at or above it (installedFor);
 *    otherwise it is kept only when it is established newer than a choice that is itself at or above the floor, and a
 *    failed read stops a dashboard update (`stopOnFailure`) or, in the installation workflow, composes the floor.
 * `installed` is set only for a commit composed from this entry's own source (installedFor).
 * Without an installed commit (a new installation, a module that is not installed yet, or /health unreadable) and for a
 * source that is not on github.com, the choice stands as it is.
 */
async function neverBackwards({ entry, installed, floorKnown, coreVersion, get, log, kind, stopOnFailure = false }, choose) {
  const repository = githubRepository(entry.source);
  if (!installed || !repository) return choose();
  const words = wording[kind]; const name = words.name(entry.id);
  try {
    // The choice is never below the floor: every path to it checks that, the installed commit's included.
    const chosen = await choose();
    if (chosen.commit === installed) return chosen;
    // The version of the choice: its release tag, or what its package.json says. This read also shows that the
    // repository answers, which the next one relies on.
    const chosenVersion = chosen.tag ?? (await packageAt(repository, chosen.commit, get))?.version;
    let running;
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
      log(`${name}: the installation already runs ${installed}, which is not older than ${chosen.tag ?? chosen.commit}; composing the installed commit.`);
      return { commit: installed };
    }
    log(`${name}: the installed commit ${installed} could not be placed against ${chosen.tag ?? chosen.commit}; composing ${chosen.commit}.`);
    return chosen;
  } catch (error) {
    if (error?.message === "official_plugin_pin_invalid") throw error;
    // Without GitHub nothing can be compared. The installed commit is composed when it is known to be at or above the
    // floor. When the floor moved since it was composed, a dashboard update stops with the provider failure, before it
    // claims the installation and with nothing changed, as it did before installed commits were known: composing the
    // floor there could install a release older than the one the installation runs and its request recorded. The
    // installation workflow, which has no request to retry, composes the floor, as it always did.
    if (floorKnown) { log(`${name}: GitHub could not be read for it; composing the installed commit ${installed}.`); return { commit: installed }; }
    if (stopOnFailure) throw error;
    log(`${name}: GitHub could not be read for it, and its floor changed since the installed commit was composed; composing ${words.floor}.`);
    return { commit: entry.commit };
  }
}

/**
 * The commit to compose for one plugin of a dashboard update, before it is held against the installed commit: the pin
 * its request recorded when that pin is for this plugin's own source and is a published, immutable stable release of
 * it whose tag resolves to the pinned commit. A recorded release that is none of those throws
 * official_plugin_pin_invalid, before the update claims the installation. No pin, a pin for another source, a source
 * that is not on github.com, a pin this release cannot run and a pin below the floor all choose the floor,
 * `entry.commit`. A pin for the commit the installation already runs is chosen as it is, with no read, when that commit
 * is known to be at or above the floor: nothing else about a running commit needs checking, and its release need not
 * be looked up among the repository's tags.
 */
async function verifiedChoice({ entry, pin, installed, floorKnown, coreVersion, get, log, kind }) {
  const words = wording[kind]; const name = words.name(entry.id);
  const repository = githubRepository(entry.source);
  if (!pin || !repository || pin.commit === entry.commit) return { commit: entry.commit };
  if (pin.source !== entry.source) { log(`${name}: the recorded release is for another source; composing ${words.floor}.`); return { commit: entry.commit }; }
  // Only when that commit is known to be at or above the floor; otherwise it is checked against the floor like any pin.
  if (installed && floorKnown && pin.commit === installed) return { commit: installed };
  // A pin without a tag keeps the installed commit: its release is the highest stable tag at exactly that commit.
  // An installed commit that is not a release (a commit an older LancerLogin shipped with) is not kept.
  const tag = pin.tag || (await get(api(repository, "/tags?per_page=100"))).filter((item) => item?.commit?.sha === pin.commit && stableTag(item.name)).map((item) => item.name).sort((a, b) => compareReleaseVersions(b, a))[0];
  if (!tag) { log(`${name}: the installed commit is not a release; composing ${words.floor}.`); return { commit: entry.commit }; }
  const release = await get(api(repository, `/releases/tags/${encodeURIComponent(tag)}`));
  const commit = (await get(api(repository, `/commits/${encodeURIComponent(tag)}`)))?.sha;
  if (release?.tag_name !== tag || release.draft !== false || release.prerelease !== false || release.immutable !== true || commit !== pin.commit) throw new Error("official_plugin_pin_invalid");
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
 * against the installed commit (neverBackwards). A plugin whose releases cannot be read keeps the commit the
 * installation runs, or, on a new installation, the floor, so a GitHub failure never blocks an installation and never
 * takes a plugin backwards.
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
