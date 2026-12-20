// Public update policy. No URL, branch, build metadata or arbitrary prerelease is accepted.
// Core releases and module plugin releases are stable X.Y.Z or beta X.Y.Z-beta.N. Within one X.Y.Z, beta < stable.
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$/;
export function parseReleaseVersion(value) {
  if (typeof value !== "string" || value.length > 80) return;
  const match = versionPattern.exec(value.replace(/^v/, ""));
  if (!match || match[0] !== value.replace(/^v/, "")) return;
  if (!match.slice(1, 5).filter((part) => part !== undefined).every((part) => Number.isSafeInteger(Number(part)))) return;
  return { parts: match.slice(1, 4).map(BigInt), beta: match[4] === undefined ? undefined : BigInt(match[4]) };
}
// Rank within one X.Y.Z: beta (by N), then stable.
const rank = (version) => version.beta !== undefined ? [1n, version.beta] : [2n, 0n];
export function compareReleaseVersions(left, right) {
  const a = parseReleaseVersion(left); const b = parseReleaseVersion(right);
  if (!a || !b) return;
  for (let index = 0; index < 3; index++) if (a.parts[index] !== b.parts[index]) return a.parts[index] > b.parts[index] ? 1 : -1;
  const [x, y] = [rank(a), rank(b)];
  for (let index = 0; index < 2; index++) if (x[index] !== y[index]) return x[index] > y[index] ? 1 : -1;
  return 0;
}
// Raspberry Pi kiosks ask for member PINs from this release. An older kiosk ignores Require PIN and sends plain scans,
// which the Worker refuses, so it would record nothing. Web kiosks run the current dashboard code and always qualify.
// A kiosk that has not reported an official release (never connected, or a development build) does not qualify.
export const requirePinFirstKioskRelease = "2.1.0-beta.3";
export function kioskHonoursRequirePin(kind, releaseVersion) {
  if (kind === "web") return true;
  const order = typeof releaseVersion === "string" ? compareReleaseVersions(releaseVersion.trim(), requirePinFirstKioskRelease) : undefined;
  return order === 0 || order === 1;
}
export function releaseAllowed(tag, channel = "stable", prerelease = false) {
  const version = parseReleaseVersion(tag);
  return Boolean(typeof tag === "string" && tag.startsWith("v") && version && ["stable", "beta"].includes(channel)
    && (version.beta === undefined ? prerelease === false : channel === "beta" && prerelease === true));
}
export function completeOfficialRelease(value, channel = "stable") {
  if (!value || typeof value !== "object" || value.draft !== false || !releaseAllowed(value.tag_name, channel, value.prerelease) || value.prerelease === true && value.immutable !== true || !Array.isArray(value.assets)) return;
  const version = value.tag_name.slice(1); const names = new Set(value.assets.map((asset) => asset?.name));
  const required = ["install-lancerlogin.sh", "install-lancerlogin.sh.sha256", ...["arm64", "armv7"].flatMap((arch) => {
    const archive = `lancerlogin-kiosk-${version}-linux-${arch}.tar.gz`; return [archive, `${archive}.sha256`];
  })];
  if (!required.every((name) => names.has(name))) return;
  return { tag: value.tag_name, notes: typeof value.body === "string" ? value.body.slice(0, 32_000) : "", prerelease: value.prerelease };
}
// GitHub records a SHA-256 digest for each uploaded release asset. On an immutable release those assets cannot be
// replaced, so the API digest binds the kiosk installer and archives without trusting a checksum file from the same
// release. Returns the lowercase hex digest, or undefined when the asset is missing, duplicated or has no digest.
export function officialAssetDigest(value, name) {
  if (!value || typeof value !== "object" || !Array.isArray(value.assets)) return;
  const matches = value.assets.filter((asset) => asset?.name === name);
  const digest = matches.length === 1 && typeof matches[0].digest === "string" ? /^sha256:([0-9a-f]{64})$/.exec(matches[0].digest) : undefined;
  return digest?.[1];
}
// Physical kiosks install release assets as root, so every track (stable too) requires an immutable release and
// GitHub asset digests for the installer and both archives.
export function completeKioskRelease(value, channel = "stable") {
  const target = completeOfficialRelease(value, channel);
  if (!target || value.immutable !== true) return;
  const version = target.tag.slice(1);
  const digests = {
    installer: officialAssetDigest(value, "install-lancerlogin.sh"),
    arm64: officialAssetDigest(value, `lancerlogin-kiosk-${version}-linux-arm64.tar.gz`),
    armv7: officialAssetDigest(value, `lancerlogin-kiosk-${version}-linux-armv7.tar.gz`),
  };
  if (!digests.installer || !digests.arm64 || !digests.armv7) return;
  return { ...target, digests };
}
export function newestOfficialRelease(values, channel = "stable") {
  if (!Array.isArray(values)) return;
  return values.map((value) => completeOfficialRelease(value, channel)).filter(Boolean)
    .sort((a, b) => compareReleaseVersions(b.tag, a.tag))[0];
}

// Module plugin release tracks. Stable offers stable releases; Beta offers beta and stable. The highest version on the
// track wins, never the most recent publication. Plugin releases have no assets, but must be published, immutable and
// flagged consistently with their tag. The dashboard always uses Stable; only the maintainer CLI
// (npm run plugins:resolve -- --track beta) offers betas.
export const pluginReleaseTracks = Object.freeze(["stable", "beta"]);
export function pluginReleaseKind(tag) {
  const version = typeof tag === "string" && tag.startsWith("v") ? parseReleaseVersion(tag) : undefined;
  if (!version) return;
  return version.beta !== undefined ? "beta" : "stable";
}
export function pluginTrackOffers(track, tag, prerelease) {
  const kind = pluginReleaseKind(tag);
  if (!kind || !pluginReleaseTracks.includes(track) || prerelease !== (kind !== "stable")) return false;
  return kind === "stable" || track === "beta";
}
// The release track an installation records for one plugin in lancerlogin.modules.json ("track"; absent means stable).
// Stable is the only track that can be chosen. "nightly" is a retired track: an entry that still holds it is read as
// stable, so an installation that chose it keeps composing and updating, and it is never written again.
export const pluginSelectionTracks = Object.freeze(["stable"]);
export const retiredPluginSelectionTracks = Object.freeze(["nightly"]);
export function newestPluginRelease(values, track = "stable") {
  return orderedPluginReleases(values, track)[0];
}
/** Every published, immutable release the track offers, highest version first: the order a search for one an installation can run follows. */
export function orderedPluginReleases(values, track = "stable") {
  if (!Array.isArray(values)) return [];
  return values.filter((value) => value && typeof value === "object" && value.draft === false && value.immutable === true && pluginTrackOffers(track, value.tag_name, value.prerelease))
    .sort((a, b) => compareReleaseVersions(b.tag_name, a.tag_name));
}

// Development identities are installed-state metadata only, never release targets.
export function kioskReleaseTransition(candidate, installed) {
  const target = parseReleaseVersion(candidate);
  if (!target) return "unavailable";
  if (parseReleaseVersion(installed)) return compareReleaseVersions(candidate, installed) === 1 ? "upgrade" : "current";
  if (typeof installed !== "string" || installed.length > 128) return "unavailable";
  const development = /^(\d+\.\d+\.\d+)-dev\.[a-z0-9]+(?:-[a-z0-9]+)*\.[a-f0-9]{7,40}$/.exec(installed);
  const base = development && parseReleaseVersion(development[1]);
  if (!base) return "unavailable";
  for (let i = 0; i < 3; i++) {
    if (target.parts[i] < base.parts[i]) return "unavailable";
    if (target.parts[i] > base.parts[i]) return "replace-development";
  }
  return "replace-development";
}
