// Official plugins follow their own releases: what the controller and the installation workflow compose.
import test from "node:test";
import assert from "node:assert/strict";
import { followOfficialReleases, followSelectionReleases, githubGet, githubRepository, installedCommits, maximumReleasePins, publicReadToken, sourceHash, parseOfficialPins, releaseRunsOn, verifyFollowedPins, verifyOfficialPins } from "../scripts/official-module-releases.mjs";

const source = "https://github.com/example/lancerlogin-outreach.git";
const shipped = "a".repeat(40); const newer = "b".repeat(40); const newest = "c".repeat(40);
const official = { format: 1, status: "active", modules: [{ id: "hour-tracking", source, commit: shipped }] };
const pkg = (version, core = ">=2.1.0-beta.1 <3.0.0", extra = {}) => ({ version, lancerlogin: { moduleId: "hour-tracking", contract: 1, core, ...extra } });
const release = (tag, extra = {}) => ({ tag_name: tag, draft: false, prerelease: false, immutable: true, ...extra });
/** A synthetic api.github.com for one plugin repository. */
function github({ releases = [release("v1.5.0"), release("v1.6.0"), release("v1.7.0")], tags = { "v1.5.0": shipped, "v1.6.0": newer, "v1.7.0": newest }, packages = { [shipped]: pkg("1.5.0"), [newer]: pkg("1.6.0"), [newest]: pkg("1.7.0", ">=2.2.0 <3.0.0") }, fail = () => false, compare = "behind" } = {}) {
  const calls = [];
  const get = async (url) => {
    calls.push(url); const { origin, pathname, searchParams } = new URL(url);
    assert.equal(origin, "https://api.github.com");
    assert.ok(pathname.startsWith("/repos/example/lancerlogin-outreach/"), pathname);
    const path = pathname.slice("/repos/example/lancerlogin-outreach".length);
    if (fail(path)) throw new Error("provider_request_failed");
    if (path === "/releases") return releases;
    if (path === "/tags") return Object.entries(tags).map(([name, sha]) => ({ name, commit: { sha } }));
    if (path.startsWith("/compare/")) return { status: compare };
    const byTag = /^\/releases\/tags\/(.+)$/.exec(path);
    if (byTag) { const found = releases.find((item) => item.tag_name === decodeURIComponent(byTag[1])); if (!found) throw new Error("provider_request_failed"); return found; }
    const commit = /^\/commits\/(.+)$/.exec(path);
    if (commit) { const sha = tags[decodeURIComponent(commit[1])]; if (!sha) throw new Error("provider_request_failed"); return { sha }; }
    if (path === "/contents/package.json") { const found = packages[searchParams.get("ref")]; if (!found) throw new Error("provider_request_failed"); return { encoding: "base64", content: Buffer.from(JSON.stringify(found)).toString("base64") }; }
    throw new Error(`unexpected ${path}`);
  };
  return { get, calls };
}
const pin = (tag, commit) => ({ id: "hour-tracking", source, commit, tag });

test("a release runs on a LancerLogin that its declared contract and Core range include", () => {
  assert.equal(releaseRunsOn(pkg("1.0.0"), "hour-tracking", "2.1.0"), true);
  assert.equal(releaseRunsOn(pkg("1.0.0", ">=2.2.0 <3.0.0"), "hour-tracking", "2.1.0"), false);
  assert.equal(releaseRunsOn(pkg("1.0.0"), "carpool", "2.1.0"), false, "another module's package");
  assert.equal(releaseRunsOn(pkg("1.0.0", ">=2.1.0-beta.1 <3.0.0", { contract: 99 }), "hour-tracking", "2.1.0"), false);
  assert.equal(releaseRunsOn(pkg("1.0.0", "nonsense"), "hour-tracking", "2.1.0"), false);
  assert.equal(releaseRunsOn({}, "hour-tracking", "2.1.0"), false);
});

test("recorded pins are a strict list of id, github.com source, full commit and stable tag", () => {
  assert.deepEqual(parseOfficialPins(null), []); assert.deepEqual(parseOfficialPins(""), []);
  assert.deepEqual(parseOfficialPins(JSON.stringify([pin("v1.6.0", newer)])), [pin("v1.6.0", newer)]);
  assert.deepEqual(parseOfficialPins(JSON.stringify([pin("", newer)])), [pin("", newer)], "an empty tag keeps the installed commit");
  for (const bad of ["{", "{}", JSON.stringify([{ ...pin("v1.6.0", newer), extra: 1 }]), JSON.stringify([pin("v1.6.0", "abc")]), JSON.stringify([pin("1.6.0", newer)]), JSON.stringify([pin("v1.6.0-beta.1", newer)]), JSON.stringify([pin("main", newer)]),
    JSON.stringify([{ ...pin("v1.6.0", newer), source: "https://git.example.org/a/b.git" }]), JSON.stringify([{ ...pin("v1.6.0", newer), source: "https://token@github.com/a/b.git" }]), JSON.stringify([{ ...pin("v1.6.0", newer), id: "Bad Id" }]),
    JSON.stringify([pin("v1.6.0", newer), pin("v1.6.0", newer)]), JSON.stringify(Array.from({ length: maximumReleasePins + 1 }, (_, index) => ({ ...pin("v1.6.0", newer), id: `m${index}` })))]) assert.throws(() => parseOfficialPins(bad), { message: "official_plugin_pins_invalid" }, bad);
  assert.deepEqual(githubRepository(source), { owner: "example", name: "lancerlogin-outreach" });
  assert.equal(githubRepository("https://github.com/example/a/b.git"), undefined);
});

test("the controller composes a recorded release only after checking it against the plugin's published release", async () => {
  const { get } = github();
  const resolved = await verifyOfficialPins({ official, pins: [pin("v1.6.0", newer)], coreVersion: "2.1.0", get });
  assert.deepEqual(resolved, { format: 1, status: "active", modules: [{ id: "hour-tracking", source, commit: newer }] });
  // No pin, a pin for another source or module, or the shipped commit itself: the shipped commit, with no reads.
  for (const pins of [[], [{ ...pin("v1.6.0", newer), source: "https://github.com/other/fork.git" }], [{ ...pin("v1.6.0", newer), id: "carpool" }], [pin("v1.5.0", shipped)]]) {
    const quiet = github();
    assert.deepEqual(await verifyOfficialPins({ official, pins, coreVersion: "2.1.0", get: quiet.get }), official);
    assert.equal(quiet.calls.length, 0);
  }
  const refused = { message: "official_plugin_pin_invalid" };
  // A commit that is not the tag's commit, as a fork's commit would be.
  await assert.rejects(verifyOfficialPins({ official, pins: [pin("v1.6.0", "d".repeat(40))], coreVersion: "2.1.0", get }), refused);
  // A draft, a prerelease or a mutable release.
  for (const extra of [{ draft: true }, { prerelease: true }, { immutable: false }]) await assert.rejects(verifyOfficialPins({ official, pins: [pin("v1.6.0", newer)], coreVersion: "2.1.0", get: github({ releases: [release("v1.6.0", extra)] }).get }), refused, JSON.stringify(extra));
  // A release the LancerLogin being installed cannot run is not composed; its own shipped commit is.
  const lines = [];
  assert.deepEqual(await verifyOfficialPins({ official, pins: [pin("v1.7.0", newest)], coreVersion: "2.1.0", get, log: (line) => lines.push(line) }), official);
  assert.match(lines.join("\n"), /this release cannot run v1\.7\.0/);
  // A tag that does not exist, or GitHub unavailable: the provider's failure, never a silent fallback.
  await assert.rejects(verifyOfficialPins({ official, pins: [pin("v9.9.9", newer)], coreVersion: "2.1.0", get }), { message: "provider_request_failed" });
});

test("a recorded release below the version the release ships with is ignored", async () => {
  const ahead = { ...official, modules: [{ id: "hour-tracking", source, commit: newer }] };
  const lines = [];
  assert.deepEqual(await verifyOfficialPins({ official: ahead, pins: [pin("v1.5.0", shipped)], coreVersion: "2.1.0", get: github().get, log: (line) => lines.push(line) }), ahead);
  assert.match(lines.join("\n"), /older than the version this release ships with/);
  // The released commit of the shipped version itself replaces an unreleased shipped commit with the same version.
  const unreleased = "e".repeat(40);
  const before = { ...official, modules: [{ id: "hour-tracking", source, commit: unreleased }] };
  const same = github({ packages: { [unreleased]: pkg("1.6.0"), [newer]: pkg("1.6.0") } });
  assert.equal((await verifyOfficialPins({ official: before, pins: [pin("v1.6.0", newer)], coreVersion: "2.1.0", get: same.get })).modules[0].commit, newer);
  // A shipped commit that moved on from that tag without a new version is newer than the tag: it stays, here and in the installation workflow.
  for (const status of ["ahead", "diverged"]) {
    const moved = github({ packages: { [unreleased]: pkg("1.6.0"), [newer]: pkg("1.6.0") }, compare: status, releases: [release("v1.6.0")], tags: { "v1.6.0": newer } });
    assert.equal((await verifyOfficialPins({ official: before, pins: [pin("v1.6.0", newer)], coreVersion: "2.1.0", get: moved.get })).modules[0].commit, unreleased, status);
    assert.ok(moved.calls.some((url) => url.endsWith(`/compare/${newer}...${unreleased}`)));
    assert.equal((await followOfficialReleases({ official: before, coreVersion: "2.1.0", get: moved.get })).modules[0].commit, unreleased, status);
  }
});

test("a pin without a tag keeps the installed commit when it is a published release, so a failed lookup never takes a plugin backwards", async () => {
  const { get } = github();
  assert.equal((await verifyOfficialPins({ official, pins: [pin("", newer)], coreVersion: "2.1.0", get })).modules[0].commit, newer);
  // An installed commit that is not a release is not kept.
  const lines = [];
  assert.deepEqual(await verifyOfficialPins({ official, pins: [pin("", "d".repeat(40))], coreVersion: "2.1.0", get, log: (line) => lines.push(line) }), official);
  assert.match(lines.join("\n"), /installed commit is not a release/);
  // The release behind the installed commit is checked like any other.
  await assert.rejects(verifyOfficialPins({ official, pins: [pin("", newer)], coreVersion: "2.1.0", get: github({ releases: [release("v1.6.0", { immutable: false })] }).get }), { message: "official_plugin_pin_invalid" });
});

test("the installation workflow composes the newest release this LancerLogin can run, and the shipped commit when releases cannot be read", async () => {
  assert.equal((await followOfficialReleases({ official, coreVersion: "2.1.0", get: github().get })).modules[0].commit, newer, "v1.7.0 needs a newer LancerLogin");
  assert.equal((await followOfficialReleases({ official, coreVersion: "2.2.0", get: github().get })).modules[0].commit, newest);
  // Betas and mutable releases are never followed.
  assert.equal((await followOfficialReleases({ official, coreVersion: "2.1.0", get: github({ releases: [release("v1.5.0"), release("v1.6.0", { immutable: false }), release("v1.8.0-beta.1", { prerelease: true })], tags: { "v1.5.0": shipped, "v1.6.0": newer } }).get })).modules[0].commit, shipped);
  // Never below the shipped version.
  const ahead = { ...official, modules: [{ id: "hour-tracking", source, commit: newest }] };
  assert.equal((await followOfficialReleases({ official: ahead, coreVersion: "2.1.0", get: github().get })).modules[0].commit, newest);
  // Any failed read keeps the shipped commit and says so.
  for (const failing of ["/releases", "/contents/package.json", "/commits/v1.7.0"]) {
    const lines = [];
    assert.deepEqual(await followOfficialReleases({ official, coreVersion: "2.2.0", get: github({ fail: (path) => path === failing }).get, log: (line) => lines.push(line) }), official, failing);
    assert.match(lines.join("\n"), /could not be read; composing the commit this release ships with/);
  }
  // Another host is never contacted.
  const elsewhere = { ...official, modules: [{ id: "hour-tracking", source: "https://git.example.org/a/b.git", commit: shipped }] };
  const quiet = github();
  assert.deepEqual(await followOfficialReleases({ official: elsewhere, coreVersion: "2.1.0", get: quiet.get }), elsewhere);
  assert.equal(quiet.calls.length, 0);
});

test("a shipped version that is not a release version is ordered by the commits, and brief GitHub failures are retried", async () => {
  const unreleased = "e".repeat(40);
  const dev = { ...official, modules: [{ id: "hour-tracking", source, commit: unreleased }] };
  for (const [status, expected] of [["ahead", unreleased], ["behind", newer]]) {
    const hub = github({ packages: { [unreleased]: pkg("1.6.0-dev"), [newer]: pkg("1.6.0") }, compare: status, releases: [release("v1.6.0")], tags: { "v1.6.0": newer } });
    assert.equal((await verifyOfficialPins({ official: dev, pins: [pin("v1.6.0", newer)], coreVersion: "2.1.0", get: hub.get })).modules[0].commit, expected, status);
  }
  const answers = [new Response(null, { status: 503 }), undefined, Response.json({ ok: true })]; const waits = [];
  const request = async () => { const next = answers.shift(); if (!next) throw new Error("network"); return next; };
  assert.deepEqual(await githubGet("https://api.github.com/x", undefined, { request, wait: async (ms) => { waits.push(ms); }, delaysMs: [1, 2] }), { ok: true });
  assert.deepEqual(waits, [1, 2]);
  await assert.rejects(githubGet("https://api.github.com/x", undefined, { request: async () => new Response(null, { status: 404 }), wait: async () => { throw new Error("no wait"); } }), { message: "provider_request_failed" });
  await assert.rejects(githubGet("https://api.github.com/x", undefined, { request: async () => new Response(null, { status: 500 }), wait: async () => {}, delaysMs: [1] }), { message: "provider_request_failed" });
  await assert.rejects(githubGet("https://example.org/x"), { message: "provider_request_failed" });
});

test("release preparation reports an official plugin that ships behind its newest runnable release", async () => {
  const { shippedPluginReleases } = await import("../scripts/check-shipped-plugin-releases.mjs");
  assert.deepEqual(await shippedPluginReleases({ official, coreVersion: "2.1.0", get: github().get }), { behind: [{ id: "hour-tracking", shipped, newest: newer }], unreadable: false });
  const current = { ...official, modules: [{ id: "hour-tracking", source, commit: newer }] };
  assert.deepEqual(await shippedPluginReleases({ official: current, coreVersion: "2.1.0", get: github().get }), { behind: [], unreadable: false });
  assert.deepEqual(await shippedPluginReleases({ official, coreVersion: "2.1.0", get: github({ fail: (path) => path === "/releases" }).get }), { behind: [], unreadable: true });
});

// Optional plugins follow their releases: a selection entry with "follow": "stable" starts from its commit, the floor.
const followed = (commit = shipped) => ({ id: "hour-tracking", source, follow: "stable", commit });
const selectionOf = (...modules) => ({ modules });

test("a request may record a pin for every followed module of a full selection beside the official ones", () => {
  const pins = Array.from({ length: maximumReleasePins }, (_, index) => ({ ...pin("v1.6.0", newer), id: `m${index}` }));
  assert.equal(parseOfficialPins(JSON.stringify(pins)).length, maximumReleasePins);
  assert.ok(maximumReleasePins >= 32 + 1, "32 selected modules and the official plugin");
});

test("the controller composes a followed entry's recorded release only after the same checks as an official plugin's", async () => {
  const { get } = github();
  assert.deepEqual(await verifyFollowedPins({ selection: selectionOf(followed()), pins: [pin("v1.6.0", newer)], coreVersion: "2.1.0", get }), [{ id: "hour-tracking", source, commit: newer }]);
  // No pin, a pin for another module, or the starting commit itself: nothing above the starting commit, with no reads.
  for (const pins of [[], [{ ...pin("v1.6.0", newer), id: "carpool" }], [pin("v1.5.0", shipped)]]) {
    const quiet = github();
    assert.deepEqual(await verifyFollowedPins({ selection: selectionOf(followed()), pins, coreVersion: "2.1.0", get: quiet.get }), []);
    assert.equal(quiet.calls.length, 0);
  }
  assert.deepEqual(await verifyFollowedPins({ selection: undefined, pins: [pin("v1.6.0", newer)], coreVersion: "2.1.0", get }), [], "no selection file");
});

test("a pin never moves a held entry, and never a followed entry from another source", async () => {
  // Held: the entry has no follow field, so whatever the request recorded is ignored without a read.
  const quiet = github();
  assert.deepEqual(await verifyFollowedPins({ selection: selectionOf({ id: "hour-tracking", source, commit: shipped }), pins: [pin("v1.6.0", newer)], coreVersion: "2.1.0", get: quiet.get }), []);
  assert.equal(quiet.calls.length, 0, "a held entry is not looked up");
  // A wrong source: the pin names a fork, or the selection moved to one. The entry's own starting commit is composed.
  for (const [entry, recorded] of [[followed(), { ...pin("v1.6.0", newer), source: "https://github.com/other/fork.git" }], [{ ...followed(), source: "https://github.com/other/fork.git" }, pin("v1.6.0", newer)]]) {
    const fake = github(); const lines = [];
    assert.deepEqual(await verifyFollowedPins({ selection: selectionOf(entry), pins: [recorded], coreVersion: "2.1.0", get: fake.get, log: (line) => lines.push(line) }), []);
    assert.equal(fake.calls.length, 0, "the other source is never read");
    assert.match(lines.join("\n"), /recorded release is for another source/);
  }
  // A followed source that is not on github.com cannot be verified, so it stays at its starting commit.
  assert.deepEqual(await verifyFollowedPins({ selection: selectionOf({ ...followed(), source: "https://git.example.org/a/b.git" }), pins: [{ ...pin("v1.6.0", newer), source: "https://git.example.org/a/b.git" }], coreVersion: "2.1.0", get: quiet.get }), []);
});

test("a followed entry never goes below the commit it starts from", async () => {
  // The entry starts from v1.6.0; a request that recorded v1.5.0 (an older Worker's answer) composes the starting commit.
  const lines = [];
  assert.deepEqual(await verifyFollowedPins({ selection: selectionOf(followed(newer)), pins: [pin("v1.5.0", shipped)], coreVersion: "2.1.0", get: github().get, log: (line) => lines.push(line) }), []);
  assert.match(lines.join("\n"), /v1\.5\.0 is older than the version its selection entry starts from/);
  // The same version at another commit: the starting commit is ahead of the release, so it is kept.
  const ahead = "d".repeat(40);
  const moved = github({ packages: { [newer]: pkg("1.6.0"), [ahead]: pkg("1.6.0") }, compare: "ahead" });
  assert.deepEqual(await verifyFollowedPins({ selection: selectionOf(followed(ahead)), pins: [pin("v1.6.0", newer)], coreVersion: "2.1.0", get: moved.get }), []);
  // A release this LancerLogin cannot run is not composed either.
  assert.deepEqual(await verifyFollowedPins({ selection: selectionOf(followed()), pins: [pin("v1.7.0", newest)], coreVersion: "2.1.0", get: github().get }), []);
  // An installed release recorded without a tag is found by its commit and kept.
  assert.deepEqual(await verifyFollowedPins({ selection: selectionOf(followed()), pins: [pin("", newer)], coreVersion: "2.1.0", get: github().get }), [{ id: "hour-tracking", source, commit: newer }]);
});

test("a recorded release of a followed entry that is not the plugin's published release stops the update before claim", async () => {
  const selection = selectionOf(followed());
  for (const fake of [github({ tags: { "v1.5.0": shipped, "v1.6.0": newest } }), github({ releases: [release("v1.6.0", { immutable: false })] }), github({ releases: [release("v1.6.0", { prerelease: true })] }), github({ releases: [release("v1.6.0", { draft: true })] })]) {
    await assert.rejects(verifyFollowedPins({ selection, pins: [pin("v1.6.0", newer)], coreVersion: "2.1.0", get: fake.get }), { message: "official_plugin_pin_invalid" });
  }
  // GitHub not answering is not read as "no release": the controller stops, having changed nothing.
  await assert.rejects(verifyFollowedPins({ selection, pins: [pin("v1.6.0", newer)], coreVersion: "2.1.0", get: github({ fail: () => true }).get }), { message: "provider_request_failed" });
});

test("the installation workflow resolves followed entries itself, and a failed read keeps the starting commit", async () => {
  const lines = [];
  // The newest release this LancerLogin can run: v1.7.0 needs 2.2.0, so 2.1.0 composes v1.6.0.
  assert.deepEqual(await followSelectionReleases({ selection: selectionOf(followed()), coreVersion: "2.1.0", get: github().get, log: (line) => lines.push(line) }), [{ id: "hour-tracking", source, commit: newer }]);
  assert.match(lines.join("\n"), /Followed module hour-tracking: composing its release v1\.6\.0/);
  assert.deepEqual(await followSelectionReleases({ selection: selectionOf(followed()), coreVersion: "2.2.0", get: github().get }), [{ id: "hour-tracking", source, commit: newest }]);
  // Already at the newest release it can run, or starting above every release: nothing to compose above the entry.
  assert.deepEqual(await followSelectionReleases({ selection: selectionOf(followed(newer)), coreVersion: "2.1.0", get: github().get }), []);
  // Held entries are never read or moved.
  const quiet = github();
  assert.deepEqual(await followSelectionReleases({ selection: selectionOf({ id: "hour-tracking", source, commit: shipped }), coreVersion: "2.1.0", get: quiet.get }), []);
  assert.equal(quiet.calls.length, 0);
  // GitHub failing, or a source elsewhere: the entry's own commit is composed and the installation goes on.
  const failed = [];
  assert.deepEqual(await followSelectionReleases({ selection: selectionOf(followed()), coreVersion: "2.1.0", get: github({ fail: () => true }).get, log: (line) => failed.push(line) }), []);
  assert.match(failed.join("\n"), /its releases could not be read; composing the commit its selection entry starts from/);
  assert.deepEqual(await followSelectionReleases({ selection: selectionOf({ ...followed(), source: "https://git.example.org/a/b.git" }), coreVersion: "2.1.0", get: quiet.get }), []);
  assert.deepEqual(await followSelectionReleases({ selection: undefined, coreVersion: "2.1.0", get: quiet.get }), []);
});

// Never backwards: what the installation runs (its /health pluginCommits) is the floor for every plugin that follows
// its releases, in a dashboard update and in the installation workflow alike.
// What /health reports: the commit, the hash of the source it was composed from and the floor it was composed above.
const running = (commit, floor = shipped, from = source) => ({ "hour-tracking": { commit, sourceHash: sourceHash(from), floor } });
/** GitHub answering 404 for everything, as for a repository that was renamed, deleted or made private. */
const gone = () => ({ calls: [], get: async () => { throw Object.assign(new Error("provider_request_failed"), { status: 404 }); } });

test("the commits an installation runs are read from /health as module IDs and full commits only", () => {
  const hash = sourceHash(source);
  assert.match(hash, /^[0-9a-f]{64}$/); assert.notEqual(hash, sourceHash("https://github.com/other/fork.git"));
  assert.deepEqual(installedCommits({ pluginCommits: { "hour-tracking": { commit: newer, sourceHash: hash, floor: shipped }, carpool: { commit: shipped, sourceHash: hash } } }), { "hour-tracking": { commit: newer, sourceHash: hash, floor: shipped }, carpool: { commit: shipped, sourceHash: hash } });
  // A Worker from before the field, or an answer that is not one: unknown, which keeps a new installation's behaviour.
  for (const health of [undefined, null, {}, { pluginCommits: null }, { pluginCommits: [] }, { pluginCommits: "x" }]) assert.equal(installedCommits(health), undefined);
  // Hostile entries are dropped, never passed on.
  const good = { commit: newer, sourceHash: hash };
  assert.deepEqual(installedCommits({ pluginCommits: { "hour-tracking": { ...good, commit: "main" }, "Bad Id": good, carpool: { ...good, commit: newer.toUpperCase() }, bare: newer, nohash: { commit: newer }, badhash: { ...good, sourceHash: source }, ok: { ...good, floor: "main", source } } }), { ok: good });
});

test("a failed GitHub read composes the installed commit, in the installation workflow and in an update, for official and followed plugins", async () => {
  const lines = []; const log = (line) => lines.push(line);
  // The installation runs v1.6.0; the release ships v1.5.0 and the followed entry starts from it. GitHub is down, rate
  // limited, or the repository is gone: v1.6.0 stays. Before, each of these composed v1.5.0 or stopped the update.
  for (const fake of [github({ fail: () => true }), gone(), github({ fail: (path) => path === "/releases" }), github({ fail: (path) => path.startsWith("/contents/") })]) {
    assert.deepEqual((await followOfficialReleases({ official, coreVersion: "2.1.0", get: fake.get, log, installed: running(newer) })).modules, [{ id: "hour-tracking", source, commit: newer }]);
    assert.deepEqual(await followSelectionReleases({ selection: selectionOf(followed()), coreVersion: "2.1.0", get: fake.get, log, installed: running(newer) }), [{ id: "hour-tracking", source, commit: newer }]);
    // An update whose request recorded v1.7.0's predecessor, or nothing at all: it is not stopped, and not sent back.
    for (const pins of [[pin("v1.6.0", newer)], [pin("", newer)], []]) {
      assert.deepEqual((await verifyOfficialPins({ official, pins, coreVersion: "2.1.0", get: fake.get, log, installed: running(newer) })).modules, [{ id: "hour-tracking", source, commit: newer }]);
      assert.deepEqual(await verifyFollowedPins({ selection: selectionOf(followed()), pins, coreVersion: "2.1.0", get: fake.get, log, installed: running(newer) }), [{ id: "hour-tracking", source, commit: newer }]);
    }
  }
  assert.match(lines.join("\n"), /GitHub could not be read for it; composing the installed commit b{40}/);
  // A recorded release that needs GitHub and cannot get it never fails the update when something is installed.
  assert.deepEqual(await verifyFollowedPins({ selection: selectionOf(followed()), pins: [pin("v1.7.0", newest)], coreVersion: "2.2.0", get: gone().get, log, installed: running(newer) }), [{ id: "hour-tracking", source, commit: newer }]);
  // Nothing installed (a new installation, or /health unreadable): today's behaviour, the floor or a stopped update.
  assert.deepEqual((await followOfficialReleases({ official, coreVersion: "2.1.0", get: gone().get, log })).modules, official.modules);
  await assert.rejects(verifyFollowedPins({ selection: selectionOf(followed()), pins: [pin("v1.6.0", newer)], coreVersion: "2.1.0", get: gone().get, log, installed: {} }), { message: "provider_request_failed" });
});

test("a keep pin for the commit the installation runs needs no lookup, however many tags the repository has", async () => {
  // More than 100 tags: the installed commit's tag is not on the first page, which once sent the plugin to its floor.
  const many = Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`v0.${index}.0`, index.toString(16).padStart(40, "0")]));
  const fake = github({ tags: many });
  assert.deepEqual(await verifyFollowedPins({ selection: selectionOf(followed()), pins: [pin("", newer)], coreVersion: "2.1.0", get: fake.get, installed: running(newer) }), [{ id: "hour-tracking", source, commit: newer }]);
  assert.deepEqual((await verifyOfficialPins({ official, pins: [pin("", newer)], coreVersion: "2.1.0", get: fake.get, installed: running(newer) })).modules, [{ id: "hour-tracking", source, commit: newer }]);
  assert.equal(fake.calls.length, 0, "the running commit is composed as it is");
  // The same for a tagged pin of the running commit.
  assert.deepEqual(await verifyFollowedPins({ selection: selectionOf(followed()), pins: [pin("v1.6.0", newer)], coreVersion: "2.1.0", get: fake.get, installed: running(newer) }), [{ id: "hour-tracking", source, commit: newer }]);
  assert.equal(fake.calls.length, 0);
});

test("a release older than the installed commit is never composed; a newer one still passes every check", async () => {
  const lines = []; const log = (line) => lines.push(line);
  // The installation runs v1.7.0 (it was on a newer LancerLogin track, or was updated by hand). This release can only
  // run v1.6.0, which the request recorded and the workflow would resolve: v1.7.0 is kept, since it does run here.
  const runsAll = github({ packages: { [shipped]: pkg("1.5.0"), [newer]: pkg("1.6.0"), [newest]: pkg("1.7.0") }, releases: [release("v1.5.0"), release("v1.6.0")] });
  assert.deepEqual(await verifyFollowedPins({ selection: selectionOf(followed()), pins: [pin("v1.6.0", newer)], coreVersion: "2.1.0", get: runsAll.get, log, installed: running(newest) }), [{ id: "hour-tracking", source, commit: newest }]);
  assert.deepEqual(await followSelectionReleases({ selection: selectionOf(followed()), coreVersion: "2.1.0", get: runsAll.get, log, installed: running(newest) }), [{ id: "hour-tracking", source, commit: newest }]);
  assert.deepEqual((await followOfficialReleases({ official, coreVersion: "2.1.0", get: runsAll.get, log, installed: running(newest) })).modules, [{ id: "hour-tracking", source, commit: newest }]);
  assert.match(lines.join("\n"), /already runs c{40}, which is not older than v1\.6\.0; composing the installed commit/);
  // No pin at all (a preparation whose lookup threw): the installed commit, not the commit the entry starts from.
  assert.deepEqual(await verifyFollowedPins({ selection: selectionOf(followed()), pins: [], coreVersion: "2.1.0", get: runsAll.get, log, installed: running(newer) }), [{ id: "hour-tracking", source, commit: newer }]);
  assert.deepEqual((await verifyOfficialPins({ official, pins: [], coreVersion: "2.1.0", get: runsAll.get, log, installed: running(newer) })).modules, [{ id: "hour-tracking", source, commit: newer }]);
  // A newer release is composed, after the tag and immutability checks, which still gate any commit that is not installed.
  assert.deepEqual(await verifyFollowedPins({ selection: selectionOf(followed()), pins: [pin("v1.6.0", newer)], coreVersion: "2.1.0", get: github().get, log, installed: running(shipped) }), [{ id: "hour-tracking", source, commit: newer }]);
  for (const fake of [github({ tags: { "v1.5.0": shipped, "v1.6.0": newest } }), github({ releases: [release("v1.6.0", { immutable: false })] })]) {
    await assert.rejects(verifyFollowedPins({ selection: selectionOf(followed()), pins: [pin("v1.6.0", newer)], coreVersion: "2.1.0", get: fake.get, log, installed: running(shipped) }), { message: "official_plugin_pin_invalid" });
  }
  // A floor that is newer than the installed commit is composed: a release that ships a newer official plugin, or an
  // entry the Admin moved forward.
  assert.deepEqual((await verifyOfficialPins({ official: { ...official, modules: [{ id: "hour-tracking", source, commit: newer }] }, pins: [], coreVersion: "2.1.0", get: github().get, log, installed: running(shipped) })).modules, [{ id: "hour-tracking", source, commit: newer }]);
  // The same version at two commits: GitHub's comparison decides, and anything but "the choice contains the installed
  // commit" keeps the installed one.
  const sibling = "d".repeat(40);
  for (const [compare, expected] of [["behind", newer], ["ahead", sibling], ["diverged", sibling], [null, sibling]]) {
    const fake = github({ packages: { [shipped]: pkg("1.5.0"), [newer]: pkg("1.6.0"), [sibling]: pkg("1.6.0") }, compare });
    assert.deepEqual(await verifyFollowedPins({ selection: selectionOf(followed()), pins: [pin("v1.6.0", newer)], coreVersion: "2.1.0", get: fake.get, log, installed: running(sibling) }), [{ id: "hour-tracking", source, commit: expected }], String(compare));
  }
});

test("the installed commit is not kept when this release cannot run it, or when the module moved to another source", async () => {
  const lines = []; const log = (line) => lines.push(line);
  // v1.7.0 is installed but needs a newer LancerLogin than the one being installed: the choice stands.
  assert.deepEqual(await verifyFollowedPins({ selection: selectionOf(followed()), pins: [pin("v1.6.0", newer)], coreVersion: "2.1.0", get: github().get, log, installed: running(newest) }), [{ id: "hour-tracking", source, commit: newer }]);
  assert.match(lines.join("\n"), /this release cannot run the installed commit/);
  // The selection moved the module to another repository, which answers but does not hold the installed commit: the
  // entry's own commit is composed, never a commit that does not exist in that source.
  const old = "f".repeat(40);
  const fake = github();
  const answers404 = async (url) => { if (new URL(url).searchParams.get("ref") === old) throw Object.assign(new Error("provider_request_failed"), { status: 404 }); return fake.get(url); };
  assert.deepEqual(await verifyFollowedPins({ selection: selectionOf(followed()), pins: [], coreVersion: "2.1.0", get: answers404, log, installed: running(old, old) }), []);
  assert.deepEqual(await followSelectionReleases({ selection: selectionOf(followed()), coreVersion: "2.1.0", get: answers404, log, installed: running(old) }), [{ id: "hour-tracking", source, commit: newer }]);
  assert.match(lines.join("\n"), /the installed commit f{40} is not in/);
});

test("the workflow's own token is used for these public reads when the job has one, and only on api.github.com", async () => {
  assert.equal(publicReadToken({ GH_TOKEN: "ghs_synthetic0123456789abcdef" }), "ghs_synthetic0123456789abcdef");
  assert.equal(publicReadToken({ GITHUB_TOKEN: "ghs_synthetic0123456789abcdef" }), "ghs_synthetic0123456789abcdef");
  for (const env of [{}, { GH_TOKEN: "" }, { GH_TOKEN: "short" }, { GH_TOKEN: "has spaces and\nnewlines 0123456789" }, { LANCERLOGIN_PLUGIN_TOKEN: "ghs_synthetic0123456789abcdef", CLOUDFLARE_API_TOKEN: "ghs_synthetic0123456789abcdef" }]) assert.equal(publicReadToken(env), undefined);
  const seen = [];
  const request = async (url, init) => { seen.push({ url, authorization: init.headers.authorization }); return Response.json([]); };
  await githubGet("https://api.github.com/repos/example/a/releases", "ghs_synthetic0123456789abcdef", { request });
  assert.deepEqual(seen, [{ url: "https://api.github.com/repos/example/a/releases", authorization: "Bearer ghs_synthetic0123456789abcdef" }]);
  await assert.rejects(githubGet("https://example.org/repos/example/a/releases", "ghs_synthetic0123456789abcdef", { request }), { message: "provider_request_failed" });
  assert.equal(seen.length, 1, "no other host is ever asked");
  // A failure carries its status, so "not there" can be told from GitHub not answering.
  await assert.rejects(githubGet("https://api.github.com/x", undefined, { request: async () => new Response(null, { status: 404 }) }), { status: 404 });
});

test("a commit composed from another source is not installed as far as an entry goes: moving a module from a fork to upstream", async () => {
  // The installation ran the module from a fork at a commit GitHub also serves through the upstream repository, with
  // a package.json that claims a far newer version. The selection now names upstream. Nothing of the fork is kept.
  const fork = "https://github.com/other/fork.git"; const forkCommit = "f".repeat(40);
  const packages = { [shipped]: pkg("1.5.0"), [newer]: pkg("1.6.0"), [newest]: pkg("1.7.0", ">=2.2.0 <3.0.0"), [forkCommit]: pkg("99.0.0") };
  const installed = running(forkCommit, shipped, fork);
  const lines = []; const log = (line) => lines.push(line);
  // GitHub answers: the normal verified path, as on a new installation. The fork's commit is never read or composed.
  const up = github({ packages });
  assert.deepEqual(await verifyFollowedPins({ selection: selectionOf(followed()), pins: [pin("v1.6.0", newer)], coreVersion: "2.1.0", get: up.get, log, installed }), [{ id: "hour-tracking", source, commit: newer }]);
  assert.deepEqual(await verifyFollowedPins({ selection: selectionOf(followed()), pins: [], coreVersion: "2.1.0", get: up.get, log, installed }), [], "no pin: the entry's own commit");
  assert.deepEqual(await verifyFollowedPins({ selection: selectionOf(followed()), pins: [pin("", forkCommit)], coreVersion: "2.1.0", get: up.get, log, installed }), [], "a keep pin for the fork's commit is not a release of upstream");
  assert.deepEqual((await verifyOfficialPins({ official, pins: [pin("v1.6.0", newer)], coreVersion: "2.1.0", get: up.get, log, installed })).modules, [{ id: "hour-tracking", source, commit: newer }]);
  assert.deepEqual(await followSelectionReleases({ selection: selectionOf(followed()), coreVersion: "2.1.0", get: up.get, log, installed }), [{ id: "hour-tracking", source, commit: newer }]);
  assert.deepEqual((await followOfficialReleases({ official, coreVersion: "2.1.0", get: up.get, log, installed })).modules, [{ id: "hour-tracking", source, commit: newer }]);
  assert.ok(!up.calls.some((url) => url.includes(forkCommit)) || up.calls.every((url) => !url.includes(`ref=${forkCommit}`)), "the fork's commit is not read as an installed commit");
  // GitHub fails: as if nothing were installed. The installation workflow composes the entry's own commit; an update
  // with a recorded release stops before claim, as it does on a new installation. The fork's commit is never composed.
  const down = github({ fail: () => true });
  assert.deepEqual(await followSelectionReleases({ selection: selectionOf(followed()), coreVersion: "2.1.0", get: down.get, log, installed }), []);
  assert.deepEqual((await followOfficialReleases({ official, coreVersion: "2.1.0", get: down.get, log, installed })).modules, official.modules);
  assert.deepEqual(await verifyFollowedPins({ selection: selectionOf(followed()), pins: [], coreVersion: "2.1.0", get: down.get, log, installed }), []);
  await assert.rejects(verifyFollowedPins({ selection: selectionOf(followed()), pins: [pin("v1.6.0", newer)], coreVersion: "2.1.0", get: down.get, log, installed }), { message: "provider_request_failed" });
  assert.doesNotMatch(lines.join("\n"), /f{40}/, "the fork's commit is never named as what is composed");
  // A report without a source hash (a hand-made or damaged answer) is no installed commit either.
  assert.deepEqual(await followSelectionReleases({ selection: selectionOf(followed()), coreVersion: "2.1.0", get: down.get, log, installed: installedCommits({ pluginCommits: { "hour-tracking": { commit: forkCommit } } }) }), []);
});

test("the floor always applies: an installed commit below it is never composed, by a keep pin, by the shortcut or when GitHub fails", async () => {
  // The entry's commit was raised to v1.6.0 while the installation still runs v1.5.0, composed above the old floor.
  // Preparation recorded a keep pin for the installed commit. The floor, v1.6.0, is composed: nothing above the entry.
  const installed = running(shipped, shipped);
  const raised = selectionOf(followed(newer)); const lines = []; const log = (line) => lines.push(line);
  for (const pins of [[pin("", shipped)], [pin("v1.5.0", shipped)], []]) {
    assert.deepEqual(await verifyFollowedPins({ selection: raised, pins, coreVersion: "2.1.0", get: github().get, log, installed }), [], JSON.stringify(pins));
    // GitHub failing does not let the installed commit through either. A dashboard update then stops with the provider
    // failure, before claim and with nothing composed, rather than guess between the floor and the installed commit.
    await assert.rejects(verifyFollowedPins({ selection: raised, pins, coreVersion: "2.1.0", get: github({ fail: () => true }).get, log, installed }), { message: "provider_request_failed" }, JSON.stringify(pins));
  }
  // The installation workflow has no request to retry: it composes the floor, the commit that was reviewed.
  assert.deepEqual(await followSelectionReleases({ selection: raised, coreVersion: "2.1.0", get: github({ fail: () => true }).get, log, installed }), []);
  assert.match(lines.join("\n"), /its floor changed since the installed commit was composed; composing the commit its selection entry starts from/);
  // The same for an official plugin when the release being installed ships a newer commit than the installed one.
  const shipsNewer = { ...official, modules: [{ id: "hour-tracking", source, commit: newer }] };
  assert.deepEqual((await verifyOfficialPins({ official: shipsNewer, pins: [pin("", shipped)], coreVersion: "2.1.0", get: github().get, log, installed })).modules, shipsNewer.modules);
  for (const get of [github().get, github({ fail: () => true }).get]) assert.deepEqual((await followOfficialReleases({ official: shipsNewer, coreVersion: "2.1.0", get, log, installed })).modules.map((entry) => entry.commit).includes(shipped), false);
  // The floor moved and the two commits cannot be placed (the same version, diverged): the floor, not the installed commit.
  const sibling = "d".repeat(40);
  const diverged = github({ packages: { [shipped]: pkg("1.5.0"), [newer]: pkg("1.6.0"), [sibling]: pkg("1.6.0") }, compare: "diverged" });
  assert.deepEqual(await verifyFollowedPins({ selection: raised, pins: [], coreVersion: "2.1.0", get: diverged.get, log, installed: running(sibling, shipped) }), []);
  // An installed commit that is above a floor that moved is still kept once GitHub shows it is newer.
  assert.deepEqual(await verifyFollowedPins({ selection: raised, pins: [], coreVersion: "2.2.0", get: github().get, log, installed: running(newest, shipped) }), [{ id: "hour-tracking", source, commit: newest }]);
});

test("the floor changed, a commit is installed and GitHub fails: a dashboard update stops and composes nothing; the installation workflow composes the shipped commit", async () => {
  // The installation runs v1.7.0, composed by a build whose floor was v1.5.0 (or by a build from before floors were
  // recorded). The release being installed ships v1.6.0, and its request holds a tagged pin for v1.7.0. GitHub fails.
  const shipsNext = { ...official, modules: [{ id: "hour-tracking", source, commit: newer }] };
  const down = () => github({ fail: () => true });
  for (const installed of [running(newest, shipped), { "hour-tracking": { commit: newest, sourceHash: sourceHash(source) } }]) {
    for (const pins of [[pin("v1.7.0", newest)], [pin("", newest)], []]) {
      // Composing the shipped v1.6.0 here would install a release older than the one that runs. The update stops with
      // the provider failure, before it claims the installation, exactly as it did before installed commits were read.
      await assert.rejects(verifyOfficialPins({ official: shipsNext, pins, coreVersion: "2.2.0", get: down().get, installed }), { message: "provider_request_failed" }, JSON.stringify(pins));
      await assert.rejects(verifyFollowedPins({ selection: selectionOf(followed(newer)), pins, coreVersion: "2.2.0", get: down().get, installed }), { message: "provider_request_failed" }, JSON.stringify(pins));
    }
    // The launcher's upgrade and resume: the shipped commit, and the entry's own commit, as before this change.
    const lines = [];
    assert.deepEqual((await followOfficialReleases({ official: shipsNext, coreVersion: "2.2.0", get: down().get, log: (line) => lines.push(line), installed })).modules, shipsNext.modules);
    assert.deepEqual(await followSelectionReleases({ selection: selectionOf(followed(newer)), coreVersion: "2.2.0", get: down().get, installed }), []);
    assert.match(lines.join("\n"), /its floor changed since the installed commit was composed; composing the commit this release ships with/);
  }
  // With the floor known (the release ships the commit the build was composed above), the same failure keeps the
  // installed commit and the update goes on.
  assert.deepEqual((await verifyOfficialPins({ official, pins: [pin("v1.7.0", newest)], coreVersion: "2.2.0", get: down().get, installed: running(newest, shipped) })).modules, [{ id: "hour-tracking", source, commit: newest }]);
});
