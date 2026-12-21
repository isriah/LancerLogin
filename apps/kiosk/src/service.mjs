import { createServer } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInstallationActivities, createUnpairingStore } from "./unpairing-store.mjs";
import { createCloudRecheck, workerReachable } from "./cloud-recheck.mjs";
import { completeKioskCommand, createDeliveryBackoff, kioskApiRequest, KioskApiError, fetchKioskCommand, fetchKioskConfiguration, fetchKioskEnrollment, fetchKioskRoster, pairInstallation, scanReviewRecordsFor, scanRosterIdFeature, sendAttendance, sendHeartbeat, sendKioskEnrollmentProgress, sendLocalEnrollment, sendScanReviews } from "./cloud-client.mjs";
import { createEnrollmentReports } from "./enrollment-reports.mjs";
import { createDashboardEnrollment } from "./dashboard-enrollment.mjs";
import { dashboardEnrollmentApp } from "./dashboard-enrollment-ui.mjs";
import { createKioskPollClient, createKioskPollScheduler } from "./kiosk-poll.mjs";
import { createFileQueue } from "./file-queue.mjs";
import { createAttendanceClock } from "./attendance-clock.mjs";
import { createScanReviewGate, createScanReviewSync } from "./scan-review-sync.mjs";
import { createMappingStore } from "./mapping-store.mjs";
import { enrollFingerprint } from "./fingerprint-enrollment.mjs";
import { EnrollmentError, verifyEnrollmentMember } from "./verified-enrollment.mjs";
import { createPairingCache } from "./pairing-cache.mjs";
import { createOperatorPresence } from "./operator-presence.mjs";
import { createPresenceRestartStore } from "./presence-restart.mjs";
import { operatorPresenceApp } from "./operator-presence-ui.mjs";
import { createDesktopControl } from "./desktop-control.mjs";
import { fingerprintDiagnostic, fingerprintFailureReason } from "./fingerprint-diagnostics.mjs";
import { createCredentialStore } from "./credential-store.mjs";
import { createIdentityInput } from "./identity-input.mjs";
import { identityReadyState, identityUnknownState, memberModeLabel, normalizeDiscordCode, normalizeIdentityMethod } from "./identity-methods.mjs";
import { resolveIdentityObservation } from "./identity-resolver.mjs";
import { createRosterCache, createRosterLoadSchedule, createRosterRefresh, rosterFailureReason, visibleMember } from "./roster-cache.mjs";
import { rekeyFingerprintJournals } from "./fingerprint-journal.mjs";
import { createPinFailureStore, normalizeMemberSettings, pinLockedUntil, reportPinFailures, validPin, verifyCachedPin } from "./member-pins.mjs";
import { findMemberById, searchMembers } from "../../../packages/shared/src/member-lookup.mjs";
import { createFingerprintRosterReader } from "./fingerprint-roster.mjs";
import { decodePairingKey } from "./pairing-key.mjs";
import { createReaderHealth, r503MaximumCapacity } from "./r503.mjs";
import { createR503TemplateTransfer } from "./r503-template-transfer.mjs";
import { createFingerprintVaultClient } from "./fingerprint-vault-client.mjs";
import { createFingerprintVault } from "./fingerprint-vault.mjs";
import { eraseUnlinkedTemplates, removeHeldLink } from "./reader-cleanup.mjs";
import { fingerprintLinkReviewFeature, heldLinks, linkReviewReason, linkReviewRoster, removalTarget } from "./fingerprint-link-review.mjs";
import { createFingerprintResetClient } from "./fingerprint-reset-client.mjs";
import { createFingerprintReset } from "./fingerprint-reset.mjs";
import { kioskState, kioskStates } from "./kiosk-states.mjs";
import { attendanceNoticeFrom, closesOnTap, kioskDisplayForQueuedScan, kioskDisplayForRefusal, refusalOverrides } from "./kiosk-presentation.mjs";
import { createIdentityScanner, fingerprintObservation } from "./scanner.mjs";
import { createLiveScans } from "./live-scans.mjs";
import { createNetworkPinStore } from "./network-pin.mjs";
import { createHostAllowlist, createSetupCode, isLoopbackAddress } from "./local-access.mjs";
import { networkApp, networkStyles } from "./network-ui.mjs";
import { dashboardEnrollmentStyles, maintenanceApp, maintenanceHtml, maintenanceLayoutStyles, maintenanceStyles } from "./maintenance-ui.mjs";
import { recoveryApp } from "./recovery-ui.mjs";
import { attendanceReviewApp, attendanceReviewHtml, attendanceReviewStyles } from "./attendance-review.mjs";
import { kioskScrollbarStyles, maintenanceScrollbarStyles } from "./scrollbar-styles.mjs";
import { kioskUpdatePolicyVersion } from "./update-command.mjs";
import { kioskPlatform } from "./kiosk-platform.mjs";
import { kioskApp, kioskHtml, kioskIdentityStyles, kioskStatusStyles, kioskStyles } from "./ui.mjs";

export function localReleaseVersion(value) {
  const normalized = typeof value === "string" ? value.trim() : "";
  return /^(?:development|v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$/.test(normalized) ? normalized : "development";
}

const port = Number(process.env.LANCERLOGIN_KIOSK_PORT ?? 8788);
const configPath = process.env.LANCERLOGIN_CONFIG ?? "/var/lib/lancerlogin/pairing.json";
const fingerprintVaultPath = process.env.LANCERLOGIN_FINGERPRINT_VAULT ?? `${dirname(configPath)}/fingerprint-vault`;
// Retired peer sharing left receipt journals here; reader cleanup still reads them.
const fingerprintSyncPath = process.env.LANCERLOGIN_FINGERPRINT_SYNC ?? `${dirname(configPath)}/fingerprint-sync`;
let shuttingDown = false;
const presenceRestart = createPresenceRestartStore(`${configPath}.presence-restart.json`);
const presenceBinding = config => createHash("sha256").update(JSON.stringify([config?.apiUrl ?? null, config?.kioskId ?? null, config?.pairingId ?? null])).digest("hex");
const brandingPath = process.env.LANCERLOGIN_BRANDING ?? "/var/lib/lancerlogin/branding.json";
const networkPinPath = process.env.LANCERLOGIN_NETWORK_PIN ?? "/var/lib/lancerlogin/network-pin.json";
const authenticationPath = process.env.LANCERLOGIN_AUTHENTICATION ?? "/var/lib/lancerlogin/authentication.json";
const fingerprintMatchPath = join(dirname(authenticationPath), "fingerprint-match.json");
const credentialPath = process.env.LANCERLOGIN_CREDENTIAL_MAPPINGS ?? "/var/lib/lancerlogin/credential-mappings.json";
// Whether this pairing's Worker keeps refused scans' roster IDs (scan-review-sync.mjs createScanReviewGate). Beside the pairing.
const scanReviewGatePath = join(dirname(configPath), "scan-review-features.json");
// Whether this pairing's Worker accepts held fingerprint links in the heartbeat (ledger N30), kept the same way.
const linkReviewGatePath = join(dirname(configPath), "fingerprint-link-review-features.json");
const rosterPath = process.env.LANCERLOGIN_ROSTER_CACHE ?? "/var/lib/lancerlogin/roster-cache.json";
// Wrong member PIN tries made offline, until they are reported. Beside the roster cache, owner-only.
const pinFailuresPath = process.env.LANCERLOGIN_PIN_FAILURES ?? join(dirname(rosterPath), "pin-failures.json");
const queue = createFileQueue(process.env.LANCERLOGIN_QUEUE ?? "/var/lib/lancerlogin/attendance-queue.json");
// Maintenance-screen enrollments waiting to be reported to the Worker, in their own queue beside the attendance queue.
const enrollmentReportsPath = process.env.LANCERLOGIN_ENROLLMENT_REPORTS ?? join(dirname(process.env.LANCERLOGIN_QUEUE ?? "/var/lib/lancerlogin/attendance-queue.json"), "local-enrollment-reports.json");
// Poll, check-in, repeat-scan and retry timing: production on a Pi, shortened on the virtual Pi (kiosk-platform.mjs).
const { pollIntervals, cloudRecheckMs } = kioskPlatform.timing;
const attendanceClock = createAttendanceClock(`${process.env.LANCERLOGIN_QUEUE ?? "/var/lib/lancerlogin/attendance-queue.json"}.clock.json`, kioskPlatform.clock);
const mappings = createMappingStore(process.env.LANCERLOGIN_MAPPINGS ?? "/var/lib/lancerlogin/slot-mappings.json");
const credentials = createCredentialStore(credentialPath); const rosterCache = createRosterCache(rosterPath); const identityInput = createIdentityInput(); const pinFailures = createPinFailureStore(pinFailuresPath);
const network = kioskPlatform.networkManager(); const networkPin = createNetworkPinStore(networkPinPath);
// Both copies of the local settings PIN are unreadable: it still counts as set, so nobody can unlock or choose one here.
const networkPinUnreadableError = "The saved local settings PIN could not be read. Ask an Admin to use Reset network PIN on this kiosk's Manage page in the dashboard.";
const desktopControl = createDesktopControl();
const sensor = kioskPlatform.sensor(process.env.LANCERLOGIN_SENSOR_PATH ?? "/dev/serial0");
const serviceStartedAt = Date.now();
const releaseVersion = localReleaseVersion(process.env.LANCERLOGIN_VERSION);
const installationActivities = createInstallationActivities();
const unpairingStore = createUnpairingStore(dirname(configPath), { pinPath: networkPinPath, statePaths: [
  configPath, brandingPath, authenticationPath, credentialPath, rosterPath, pinFailuresPath, scanReviewGatePath, linkReviewGatePath,
  process.env.LANCERLOGIN_QUEUE ?? "/var/lib/lancerlogin/attendance-queue.json", enrollmentReportsPath,
  process.env.LANCERLOGIN_MAPPINGS ?? "/var/lib/lancerlogin/slot-mappings.json",
  ...["SYNC", "VAULT", "RESET", "REVIEW"].map(kind => process.env[`LANCERLOGIN_FINGERPRINT_${kind}`] ?? join(dirname(configPath), `fingerprint-${kind.toLowerCase()}`)),
] });
let unpairingBusy = false, pairingRecovery = false, enrollmentInProgress = false, commandActionPending = false, attendanceInputGeneration = 0;
const pairingBoundary = unpairingStore.inspect().then(status => {
  pairingRecovery = status.recoveryPending;
  if (pairingRecovery) installationActivities.pause();
}).catch(() => { pairingRecovery = true; installationActivities.pause(); });
let state = { paired: false, readerOnline: false, cloudOnline: false, networkType: undefined, kioskName: undefined, lastSyncAt: undefined, lastWifiScanAt: undefined, errorCategory: undefined };
// Release default colors (packages/shared/src/product.ts defaultTheme) until the kiosk receives the installation's branding.
const fallbackPrimaryColor = "#b80100"; const fallbackSecondaryColor = "#eeb822";
let branding = { organizationName: "LancerLogin", subtitle: "", logoData: "", primaryColor: fallbackPrimaryColor, secondaryColor: fallbackSecondaryColor, logoBackdrop: "auto" };
let authenticationMethod = "fingerprint";
// Member lookup (entry or search), Require PIN and the cached lockout setting; meaningful only with member_id.
let memberSettings = normalizeMemberSettings();
// When the roster is loaded with a configuration poll (applyRemoteConfiguration): owed from the start and after every
// mode change until a load succeeds, otherwise every five minutes.
const rosterLoads = createRosterLoadSchedule();
let sensorOperation = Promise.resolve();
let display = kioskState("unpaired"); let displayTimer; let displayReloadToken = 0; let commandPolling = false;
let fingerRemovalRequired = true, removalGeneration = 0, removalCheck;
const directAttendanceCommits = new Set();
const pairingCache = createPairingCache({
  read: async () => { try { return JSON.parse(await readFile(configPath, "utf8")); } catch { return undefined; } },
  write: async config => { const temporary = `${configPath}.${process.pid}.tmp`; await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: "wx" }); await rename(temporary, configPath); await chmod(configPath, 0o600); },
  onValue: config => { if (config) { const newlyPaired = !state.paired; state = { ...state, paired: true, kioskName: config.kioskName }; if (newlyPaired) display = readyDisplay(); } },
});

// At a Discord code kiosk the start screen follows the connection: the code entry while the cloud is reachable, the backup method with a note while it is not.
// Codes are also held back while earlier scans wait in the queue though the server answers (see recordCodeAttendance).
let codesHeld = false;
const readyText = () => identityReadyState(authenticationMethod, { ...memberSettings, cloudOnline: state.cloudOnline, codesHeld });
function readyDisplay() { return kioskState("ready", readyText()); }
function unavailableDisplay() { return authenticationMethod === "fingerprint" ? kioskState("reader_offline") : kioskState("reader_offline", { message: "Input unavailable", detail: `${authenticationMethod === "member_id" ? memberModeLabel(memberSettings) : authenticationMethod.toUpperCase()} input is not responding` }); }
function currentDisplay() {
  if (display.id.startsWith("enroll_")) return display;
  if (operatorPresence.status().captureSuspended) return kioskState("operator_paused");
  if (state.paired && !attendanceClock.isVerified()) return kioskState("clock_required", { message: "Confirm date and time", detail: "Open maintenance and enter the local PIN to set the current date and time." });
  if (fingerRemovalRequired && authenticationMethod === "fingerprint") return kioskState("finger_removal");
  // The connection can change while the start screen is up.
  if (display.id === "ready" && codeMode()) { const { notice, ...shown } = display; return { ...shown, ...readyText() }; }
  return display;
}
async function loadAuthenticationMethod() { try { const saved = JSON.parse(await readFile(authenticationPath, "utf8")); authenticationMethod = normalizeIdentityMethod(saved.authenticationMethod); memberSettings = normalizeMemberSettings({ ...saved, authenticationMethod }); } catch { authenticationMethod = "fingerprint"; memberSettings = normalizeMemberSettings(); } return authenticationMethod; }
// The method is saved with the member lookup, Require PIN, the lockout setting and the Discord code settings, so an offline restart keeps them all.
async function saveAuthenticationMethod(settings) {
  const next = normalizeIdentityMethod(settings?.authenticationMethod); const nextMember = normalizeMemberSettings({ ...settings, authenticationMethod: next });
  const methodChanged = next !== authenticationMethod, modeChanged = nextMember.memberLookup !== memberSettings.memberLookup || nextMember.requirePin !== memberSettings.requirePin || nextMember.discordCode !== memberSettings.discordCode;
  if (!methodChanged && !modeChanged && JSON.stringify(nextMember.pinLockout) === JSON.stringify(memberSettings.pinLockout) && nextMember.discordCodeBackup === memberSettings.discordCodeBackup) return;
  if (methodChanged || modeChanged) { attendanceInputGeneration++; codesHeld = false; }
  await mkdir(dirname(authenticationPath), { recursive: true, mode: 0o700 }); const temporary = `${authenticationPath}.${process.pid}.tmp`; await writeFile(temporary, `${JSON.stringify({ authenticationMethod: next, ...nextMember })}\n`, { mode: 0o600, flag: "wx" }); await rename(temporary, authenticationPath); await chmod(authenticationPath, 0o600);
  authenticationMethod = next; memberSettings = nextMember;
  if (methodChanged || modeChanged) identityInput.clear();
  if (methodChanged) { if (next === "fingerprint") { requireFingerRemoval(); } state.readerOnline = next === "fingerprint" ? false : true; }
  if (methodChanged || modeChanged) display = readyDisplay();
}
// Matches scoring below the Admin's minimum are asked to rescan instead of being recorded. 0 accepts every match the
// reader reports. Persisted so an offline restart keeps the last setting.
// Accepted matches below the re-enrollment score still count, with a note to ask a mentor to re-enroll. 0 (an API
// before this setting) shows no note.
let fingerprintMinimumScore = 0, fingerprintReenrollScore = 0, weakMatches = 0;
const validMinimumScore = value => Number.isInteger(value) && value >= 0 && value <= 1000;
const validReenrollScore = value => Number.isInteger(value) && value >= 0 && value <= 1020;
const weakReading = score => fingerprintReenrollScore > 0 && Number.isInteger(score) && score < fingerprintReenrollScore;
async function loadFingerprintMatch() { try { const saved = JSON.parse(await readFile(fingerprintMatchPath, "utf8")); if (validMinimumScore(saved.minimumScore)) fingerprintMinimumScore = saved.minimumScore; if (validReenrollScore(saved.reenrollScore)) fingerprintReenrollScore = saved.reenrollScore; } catch { /* Accept every reader match until the first cloud sync. */ } }
async function saveFingerprintMatch(value, reenrollValue) {
  const reenroll = validReenrollScore(reenrollValue) ? reenrollValue : 0;
  if (!validMinimumScore(value) || value === fingerprintMinimumScore && reenroll === fingerprintReenrollScore) return;
  await mkdir(dirname(fingerprintMatchPath), { recursive: true, mode: 0o700 }); const temporary = `${fingerprintMatchPath}.${process.pid}.tmp`;
  // A save that failed leaves no temporary file behind, which would refuse every later save (the file is opened "wx").
  try { await writeFile(temporary, `${JSON.stringify({ minimumScore: value, reenrollScore: reenroll })}\n`, { mode: 0o600, flag: "wx" }); await rename(temporary, fingerprintMatchPath); }
  catch (error) { await unlink(temporary).catch(() => undefined); throw error; }
  fingerprintMinimumScore = value; fingerprintReenrollScore = reenroll;
}
async function loadPairing() { await pairingBoundary; if (unpairingBusy || pairingRecovery) return undefined; return pairingCache.load(); }
async function savePairing(config) { return pairingCache.save(config); }
async function saveKioskName(config, name) {
  if (typeof name !== "string" || !name.trim() || name.length > 200 || /[\u0000-\u001f\u007f]/.test(name)) return;
  return pairingCache.update(current => current?.pairingId === config.pairingId && current?.kioskId === config.kioskId && current.kioskName !== name
    ? { ...current, kioskName: name } : current);
}
async function loadBranding() { try { branding = { ...branding, ...JSON.parse(await readFile(brandingPath, "utf8")) }; } catch { /* Defaults remain available before the first cloud sync. */ } }
async function saveBranding(value) { const safe = { organizationName: String(value?.organizationName || "LancerLogin").slice(0, 100), subtitle: String(value?.subtitle || "").slice(0, 140), logoData: typeof value?.logoData === "string" ? value.logoData : "", primaryColor: /^#[0-9a-f]{6}$/i.test(value?.primaryColor) ? value.primaryColor : fallbackPrimaryColor, secondaryColor: /^#[0-9a-f]{6}$/i.test(value?.secondaryColor) ? value.secondaryColor : fallbackSecondaryColor, logoBackdrop: ["auto", "light", "dark", "none"].includes(value?.logoBackdrop) ? value.logoBackdrop : "auto" }; const temporary = `${brandingPath}.${process.pid}.tmp`; await writeFile(temporary, `${JSON.stringify(safe)}\n`, { mode: 0o600, flag: "wx" }); await rename(temporary, brandingPath); await chmod(brandingPath, 0o600); branding = safe; }
let attendanceFlush;
const deliveryBackoff = createDeliveryBackoff(kioskPlatform.timing.deliveryBackoff);
// Scans the screen is still waiting for. Only these are sent with moduleChecks, and a module's refusal is settled only
// when the scanner takes it for its screen; otherwise the scan is sent again without moduleChecks (live-scans.mjs).
const liveScans = createLiveScans();
const sendQueuedAttendance = (config, event) => liveScans.send(event, payload => sendAttendance(config, payload, { fetchImpl: boundedCloudFetch }));
function flushAttendance(config, options) {
  liveScans.watch(options);
  if (!attendanceFlush) attendanceFlush = (async () => {
    const acknowledgements = []; let unreachable = false;
    // Scans stay durably queued during the backoff; only replay is deferred.
    if (deliveryBackoff.blocked()) return { delivered: [], acknowledgements, deferred: true };
    const delivered = await queue.flush(async (event) => {
      let result;
      try { result = await sendQueuedAttendance(config, event); }
      // No answer, a timeout or a server error means the server is unreachable. A refusal the kiosk does not know
      // (error.transient) is an answer: the scan stays queued, but the connection works.
      catch (error) { deliveryBackoff.failed(error); if (!error?.transient) unreachable = true; throw error; }
      deliveryBackoff.succeeded();
      acknowledgements.push({ eventId: event.eventId, ...result });
      return result;
    }, { prepare: async event => {
      const prepared = await attendanceClock.prepare(event);
      if (prepared.rejected) acknowledgements.push({ eventId: event.eventId, ...prepared });
      return prepared;
    } });
    // Discord codes return once nothing waits ahead of them.
    if (codesHeld && !deliveryBackoff.blocked() && !(await queue.pending()).length) codesHeld = false;
    return { delivered, acknowledgements, ...(unreachable ? { unreachable: true } : {}) };
  })().finally(() => { attendanceFlush = undefined; });
  return attendanceFlush;
}
async function useSensor(operation) { const current = sensorOperation.then(operation, operation); sensorOperation = current.then(() => undefined, () => undefined); return current; }
let fingerprintVault, fingerprintReset, fingerprintPairing, fingerprintResetEpoch = null, fingerprintPolling, fingerprintRoster;
function fetchFingerprintRoster(config) {
  if (!fingerprintRoster || ["apiUrl", "kioskId", "pairingId", "kioskToken"].some(key => fingerprintRoster.config[key] !== config[key])) {
    fingerprintRoster = { config: { ...config }, reader: createFingerprintRosterReader(config) };
  }
  return fingerprintRoster.reader.read();
}
const fingerprintFailures = {};
let readerObserved = false;
function recordFingerprintFailure(component, error, fallback) {
  fingerprintFailures[component] = { status: "unavailable", reasonCode: fingerprintFailureReason(error, fallback), lastAttemptAt: new Date().toISOString() };
}
async function fingerprintDiagnostics() {
  const paired = Boolean((await loadPairing())?.pairingId);
  const reset = fingerprintDiagnostic("reset", !paired ? { status: "unavailable", reasonCode: "unpaired" } : fingerprintFailures.reset ?? fingerprintReset?.diagnostics());
  const components = { vault: fingerprintVault };
  return { reset, ...Object.fromEntries(Object.entries(components).map(([component, controller]) => {
    const value = !paired ? { status: "unavailable", reasonCode: "unpaired" }
      : reset.state === "blocked" ? { ...controller?.diagnostics(), status: "unavailable", state: "blocked", reasonCode: "reset_recovery" }
        : !sensor || readerObserved && !state.readerOnline ? { ...controller?.diagnostics(), status: "unavailable", state: "unavailable", reasonCode: "reader_unavailable" }
          : fingerprintFailures[component] ?? controller?.diagnostics();
    return [component, fingerprintDiagnostic(component, value)];
  })) };
}
async function resetController() {
  const config = await loadPairing(); if (!config?.pairingId) throw new Error("Pair this kiosk first");
  if (!fingerprintReset) fingerprintReset = createFingerprintReset({
    directory: process.env.LANCERLOGIN_FINGERPRINT_RESET ?? `${dirname(configPath)}/fingerprint-reset`,
    legacyDirectory: process.env.LANCERLOGIN_FINGERPRINT_REVIEW ?? `${dirname(configPath)}/fingerprint-review`, config,
    client: createFingerprintResetClient(config), mappings, withSensor: useSensor,
    stopTransfers: async () => { await fingerprintVault?.stopForReset(); },
  });
  return fingerprintReset;
}
async function synchronizeResetEpoch(epoch) {
  if (epoch !== fingerprintResetEpoch) {
    await fingerprintVault?.stopForReset();
    fingerprintResetEpoch = epoch; fingerprintVault = undefined;
  }
}
async function restoreResetBoundary() {
  const reset = await resetController();
  // Fresh-process local settings must use the durable new namespace before
  // network polling can run. An unfinished clear blocks local sharing too.
  await synchronizeResetEpoch(await reset.resetEpoch());
  if (!await reset.enrollmentAllowed()) throw new Error("Finish fingerprint mapping reset recovery before changing sharing settings.");
}
async function vaultController() {
  const config = await loadPairing();
  if (!config?.pairingId || !sensor) throw new Error("Pair this kiosk and connect its fingerprint reader first");
  await restoreResetBoundary();
  const binding = `${config.kioskId}:${config.pairingId}`;
  if (fingerprintPairing && fingerprintPairing !== binding) throw new Error("Kiosk pairing changed; restart and review fingerprint sync");
  if (!fingerprintVault) {
    fingerprintPairing = binding;
    fingerprintVault = createFingerprintVault({
      directory: fingerprintVaultPath, config,
      client: createFingerprintVaultClient(config), sensor, mappings, withSensor: useSensor,
      templates: createR503TemplateTransfer(kioskPlatform.templateTransaction(process.env.LANCERLOGIN_SENSOR_PATH ?? "/dev/serial0")),
      fetchRoster: () => fetchFingerprintRoster(config),
    });
  }
  return fingerprintVault;
}
function pollFingerprintSync() { return pollCloud({ forceFingerprints: true }); }
// A member's typed member ID can change; the rosterId a fingerprint was enrolled under cannot. With the roster a poll
// delivered, mappings whose member has a new ID take it, then the cloud storage journals for those slots follow.
// Reader templates are not touched. A journal that could not follow is tried again on every later poll.
let memberIdFollowFailure;
// The active roster the last poll delivered, as the fingerprint link review reads it (fingerprint-link-review.mjs), with
// the pairing it came for: { binding, roster }. Until the first poll since the service started, or after the pairing
// changed, the heartbeat leaves the field out (the Worker keeps the last list) rather than guess.
let fingerprintLinkRoster;
const pairingBinding = config => `${config?.kioskId}:${config?.pairingId}`;
// The roster the maintenance page explains held links with (ledger N34 f): the last poll's, or before the first poll
// since start-up the cached roster when it carries roster identities. Undefined gives no reasons rather than guesses.
async function maintenanceLinkRoster() {
  const config = await loadPairing();
  if (fingerprintLinkRoster && fingerprintLinkRoster.binding === pairingBinding(config)) return fingerprintLinkRoster.roster;
  const cached = await rosterCache.read().catch(() => []);
  return cached.length && cached.every(member => typeof member.rosterId === "string") ? linkReviewRoster(cached) : undefined;
}
async function followMemberIdChanges(readRoster) {
  try {
    const roster = await readRoster(), config = await loadPairing();
    const linkRoster = linkReviewRoster(roster?.members);
    if (linkRoster) fingerprintLinkRoster = { binding: pairingBinding(config), roster: linkRoster };
    await useSensor(async () => {
      const changes = await mappings.rekeyByRoster(roster?.members, { onHeld: holds => { for (const hold of holds) console.log(hold.held
        ? `Fingerprint slot ${hold.slot} is held: roster member ${hold.rosterId} is not on the roster under the same record, and its member ID is on another active record`
        : `Fingerprint slot ${hold.slot} is no longer held`); } });
      for (const change of changes) console.log(`Fingerprint slot ${change.slot} now follows the changed member ID of roster member ${change.rosterId}`);
      // The journals follow after the mappings. Until they have, the mappings remember the IDs they had, so this also
      // finishes a follow that an earlier poll could not.
      const follows = await mappings.pendingJournalFollows();
      if (!follows.length || !config?.kioskId || !config.pairingId) return;
      await rekeyFingerprintJournals(join(fingerprintVaultPath, `${config.kioskId}-${config.pairingId}`), config, follows);
      await mappings.confirmJournalFollows(follows);
    });
    memberIdFollowFailure = undefined;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message !== memberIdFollowFailure) console.warn(`Fingerprint mappings could not follow member ID changes: ${message}`);
    memberIdFollowFailure = message;
  }
}
// RFID, NFC and QR mappings follow the same roster (ledger N34 b): a mapping takes its member's new ID, one whose member
// left while their ID went to someone else is held, and mappings from before rosterIds were kept get theirs. Not tied to
// the fingerprint reset or the reader, so it runs first, whatever the authentication method.
let credentialFollowFailure;
async function followCredentialIdChanges(readRoster) {
  try {
    const roster = await readRoster(), config = await loadPairing();
    // The maintenance page explains held credential links with the same roster.
    const linkRoster = linkReviewRoster(roster?.members);
    if (linkRoster) fingerprintLinkRoster = { binding: pairingBinding(config), roster: linkRoster };
    const { changes, holds, filled } = await credentials.rekeyByRoster(roster?.members);
    for (const hold of holds) console.log(hold.held ? `Credential mapping ${hold.id} is held: roster member ${hold.rosterId} is not on the roster under the same record, and its member ID is on another active record` : `Credential mapping ${hold.id} is no longer held`);
    for (const change of changes) console.log(`Credential mapping ${change.id} now follows the changed member ID of roster member ${change.rosterId}`);
    if (filled) console.log(`${filled} credential ${filled === 1 ? "mapping now keeps its" : "mappings now keep their"} roster member`);
    credentialFollowFailure = undefined;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message !== credentialFollowFailure) console.warn(`Credential mappings could not follow member ID changes: ${message}`);
    credentialFollowFailure = message;
  }
}
async function pollFingerprintSyncNow(metadata) {
  if (!fingerprintPolling) fingerprintPolling = (async () => {
    if (metadata?.roster) await followCredentialIdChanges(metadata.roster);
    // Reset commands are checked on every paired reconnect, independently of
    // both opt-in settings and the currently selected authentication method.
    let reset;
    try { reset = await (await resetController()).tick(metadata?.reset); delete fingerprintFailures.reset; } catch (error) { recordFingerprintFailure("reset", error, "local_state_review"); return; }
    await synchronizeResetEpoch(reset.resetEpoch);
    if (reset.blocked) return;
    // Before cloud storage looks at the mappings, and whether or not it is on: a member whose ID changed keeps their fingerprints.
    if (metadata?.roster) await followMemberIdChanges(metadata.roster);
    if (authenticationMethod !== "fingerprint" || !sensor) return;
    try { await (await vaultController()).tick(metadata ? { ...metadata.vault, roster: metadata.roster } : undefined); delete fingerprintFailures.vault; } catch (error) { recordFingerprintFailure("vault", error, "local_state_review"); }
  })().finally(() => { fingerprintRoster?.reader.endRound(); fingerprintPolling = undefined; });
  return fingerprintPolling;
}
async function assertFingerprintMutationAllowed() {
  if ((await loadPairing())?.pairingId && !await (await resetController()).enrollmentAllowed()) throw new Error("Finish fingerprint mapping reset recovery before editing or enrolling. Existing reader templates are unchanged.");
}
async function testSensor() { readerObserved = true; if (!sensor) { state.readerOnline = false; return { readerOnline: false, templateCount: 0 }; } // A refusal the reader itself sent (a garbled request, say) is asked once more before the reader counts as offline.
  const status = () => useSensor(() => sensor.status());
  try { const result = await status().catch(error => { if (Number.isInteger(error?.code)) return status(); throw error; }); state.readerOnline = result.connected; return { readerOnline: result.connected, templateCount: result.templateCount }; } catch { state.readerOnline = false; return { readerOnline: false, templateCount: 0 }; } }
async function testAuthenticator() { if (authenticationMethod === "fingerprint") return testSensor(); state.readerOnline = true; return { readerOnline: true, authenticationMethod }; }
// Archives of earlier pairings expire after 30 days. The window is measured
// with the wall clock, so it is applied only while the clock is confirmed.
function purgeExpiredArchives() {
  if (unpairingBusy || pairingRecovery || !attendanceClock.isVerified()) return;
  void unpairingStore.purgeArchives().catch(() => undefined);
}
let heartbeatRunning, lastOpenScanReviews, readerCounts;
// Whether this pairing's Worker accepts held fingerprint links in the heartbeat: it says so in its reply's `features`. A
// Worker before 2.1.0 refuses unknown attention details, so the links are sent only after a reply named them, and a new
// pairing asks again. Kept on disk per pairing, so the first heartbeat after a restart or an update already names the
// field and the Worker does not take the kiosk for a release that would not know Remove link (ledger N30).
const linkReviewGate = createScanReviewGate(linkReviewGatePath, { feature: fingerprintLinkReviewFeature });
// Review records wait for this pairing's first heartbeat reply since start-up, and carry a refused scan's rosterId only
// while the Worker's reply names scanRosterIdFeature (kept on disk per pairing).
const scanReviewGate = createScanReviewGate(scanReviewGatePath, { feature: scanRosterIdFeature });
const scanReviewSync = createScanReviewSync({ queue, send: async (config, records) => sendScanReviews(config, scanReviewRecordsFor(records, await scanReviewGate.rosterIdAccepted(pairingBinding(config))), { fetchImpl: boundedCloudFetch }) });
const enrollmentReports = createEnrollmentReports({ path: enrollmentReportsPath, send: (config, report) => sendLocalEnrollment(config, report, { fetchImpl: boundedCloudFetch }) });
let heartbeatAgain = false;
function heartbeat() {
  if (!heartbeatRunning) heartbeatRunning = installationActivities.run(heartbeatNow).catch(() => undefined).finally(() => { heartbeatRunning = undefined; if (heartbeatAgain) { heartbeatAgain = false; void heartbeat(); } });
  return heartbeatRunning;
}
const boundedCloudFetch = (url, options) => fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(8000) });
// The roster as this kiosk may keep it: emails only in Member search, PIN hashes only with Require PIN.
const rosterKeeps = () => ({ email: authenticationMethod === "member_id" && memberSettings.memberLookup === "search", pins: authenticationMethod === "member_id" && memberSettings.requirePin });
const fetchAndCacheRoster = createRosterRefresh({ fetchRoster: config => fetchKioskRoster(config, { fetchImpl: boundedCloudFetch }), rosterCache, pinFailures, keeps: rosterKeeps });
async function refreshRoster(config) { const roster = await fetchAndCacheRoster(config); rosterLoads.loaded(); return roster; }
async function applyRemoteConfiguration(config, remote) {
  const previousMethod = authenticationMethod, previousLookup = memberSettings.memberLookup, previousRequirePin = memberSettings.requirePin;
  const modeChanges = () => authenticationMethod !== previousMethod || memberSettings.memberLookup !== previousLookup || memberSettings.requirePin !== previousRequirePin;
  // A mode change needs the roster as the new mode keeps it, and a kiosk that was reading fingerprints may have none
  // cached: "Is this you?", member search and PINs all read the cache. The load is owed from the moment the mode is
  // saved, also when a later save here fails, so it is made with the next configuration poll that gets that far.
  try { if (remote.settings) { await saveBranding(remote.settings); await saveAuthenticationMethod(remote.settings); await saveFingerprintMatch(remote.settings.fingerprintMinimumScore ?? 0, remote.settings.fingerprintReenrollScore); } }
  finally { if (modeChanges()) rosterLoads.owe(); }
  await testAuthenticator();
  // Cached PIN hashes and offline tries are kept only while Require PIN is on; emails only while searching.
  await rosterCache.retain(rosterKeeps()).catch(() => undefined);
  if (previousRequirePin && !memberSettings.requirePin) await pinFailures.clear().catch(() => undefined);
  // An owed load is made again with each configuration poll until it succeeds; after three failures in a row, with every
  // fifth. The routine refresh stays every five minutes, and a failed one keeps the owner-only cache until the next.
  if (authenticationMethod !== "fingerprint" && rosterLoads.due()) {
    rosterLoads.started();
    try { await refreshRoster(config); rosterLoads.succeeded(); }
    catch (error) { rosterLoads.failed(); console.warn(`Roster refresh failed: ${rosterFailureReason(error)}`); }
  }
  if (remote.kiosk?.name) await saveKioskName(config, remote.kiosk.name);
}
// Local state the kiosk had to repair, for Manage kiosk > Diagnostics. Sent empty when there is nothing to show, so the
// dashboard row clears. Workers before 2.1.0-beta.11 ignore it.
async function storageDiagnostics() {
  const [pin, setAside] = await Promise.all([networkPin.status().catch(() => undefined), setAsideEntries()]);
  const reported = Object.fromEntries(Object.entries(setAside).map(([name, { count, lastAt }]) => [name, { count, lastAt }]));
  return { ...(pin?.recovery ? { networkPin: pin.recovery } : {}), ...(Object.keys(reported).length ? { setAside: reported } : {}) };
}
// Unreadable queue journal entries kept in each queue's .journal.damaged side file (file-queue.mjs), per queue, only
// for queues that have some. The file path stays on the kiosk: the heartbeat sends only the count and time.
async function setAsideEntries() {
  const entries = await Promise.all([["attendance", queue], ["enrollmentReports", enrollmentReports]].map(async ([name, source]) => [name, await source.setAside().catch(() => undefined)]));
  return Object.fromEntries(entries.filter(([, value]) => value?.count > 0));
}
async function heartbeatNow() {
  const config = await loadPairing(); if (!config) return;
  await attendanceClock.refresh().catch(() => undefined);
  let networkDiagnostics = { type: "offline", signal: null };
  try { networkDiagnostics = await network.diagnostics(); state.networkType = networkDiagnostics.type; } catch { state.networkType = undefined; }
  try {
    const sync = await flushAttendance(config);
    // Separate queue and backoff: a Worker without the endpoint parks reports without delaying attendance.
    await enrollmentReports.flush(config).catch(() => undefined);
    // Older APIs and a review-only outage must not prevent attendance delivery.
    let reviewSyncFailed = false;
    // Not before this pairing's Worker has answered a heartbeat: then the review records follow the reply, below.
    const reviewReady = await scanReviewGate.ready(pairingBinding(config)).catch(() => false);
    if (reviewReady) await scanReviewSync.tick(config).catch(() => { reviewSyncFailed = true; });
    // Wrong PIN tries made offline count towards the lockout once they reach the server.
    if (memberSettings.requirePin) await sendPinFailures(config).catch(() => undefined);
    if (sync.acknowledgements.some(item => item.accepted || item.duplicate)) state.lastSyncAt = new Date().toISOString();
    const authenticator = await testAuthenticator();
    // Reader slots in use versus linked to members; the difference is what the reader cleanup can erase.
    if (authenticationMethod === "fingerprint" && sensor && state.readerOnline && Number.isInteger(authenticator.templateCount)) readerCounts = { stored: authenticator.templateCount, linked: Object.keys(await mappings.read().catch(() => ({}))).length };
    else readerCounts = undefined;
    const attendance = await queue.diagnostics();
    const storage = await storageDiagnostics();
    // Fingerprint links held for review, for the Kiosks page. Sent whenever the Worker accepts them, as [] when nothing is
    // held or the kiosk is not using its reader, so the list can clear. Left out while the roster or the mappings cannot
    // be read, which leaves the Worker's last list as it was.
    // null (the list is not known yet) still names the field, which keeps the Worker's last list and any waiting removal.
    const binding = pairingBinding(config), accepted = await linkReviewGate.accepted(binding).catch(() => false);
    const fingerprintLinkReview = !accepted ? undefined : authenticationMethod !== "fingerprint" || !sensor ? []
      : heldLinks(await mappings.read().catch(() => undefined), fingerprintLinkRoster?.binding === binding ? fingerprintLinkRoster.roster : undefined) ?? null;
    const reviewSyncFailing = reviewSyncFailed || scanReviewSync.hasFailures(), clockConfirmed = attendanceClock.isVerified();
    state.errorCategory = reviewSyncFailing ? "cloud_sync" : !clockConfirmed || attendance.needsReview || attendance.clockPending ? "offline_queue" : attendance.pending ? "cloud_sync" : undefined;
    const reply = await sendHeartbeat(config, { fetchImpl: boundedCloudFetch, readerOnline: state.readerOnline, authenticationMethod, releaseVersion, updatePolicyVersion: await kioskUpdatePolicyVersion(), uptimeSeconds: Math.floor(process.uptime()), networkType: networkDiagnostics.type, networkSignal: networkDiagnostics.signal, lastWifiScanAt: state.lastWifiScanAt ?? null, pendingEvents: attendance.pending, lastSyncAt: state.lastSyncAt, errorCategory: state.errorCategory ?? null,
      attention: { scansNeedReview: attendance.needsReview, clockConfirmed, clockPendingScans: attendance.clockPending, reviewSyncFailing, weakMatches, ...(readerCounts ? { readerTemplates: readerCounts.stored, linkedTemplates: readerCounts.linked } : {}), ...(fingerprintLinkReview !== undefined ? { fingerprintLinkReview } : {}) }, storage }).catch(async error => {
        // A Worker rolled back to before 2.1.0 refuses the field: stop sending it until a reply names it again.
        if (fingerprintLinkReview !== undefined && error?.message === "Invalid kiosk attention details") await linkReviewGate.reply(binding, []).catch(() => undefined);
        throw error;
      }); state.cloudOnline = true;
    await linkReviewGate.reply(binding, reply?.features).catch(error => console.warn(`Fingerprint link review settings could not be saved: ${error instanceof Error ? error.message : error}`));
    await scanReviewGate.reply(binding, reply?.features).catch(error => console.warn(`Scan review settings could not be saved: ${error instanceof Error ? error.message : error}`));
    // The first reply for this pairing: the review records go now, and a failure is reported by a heartbeat sent at once.
    if (!reviewReady) {
      let failed = false;
      await scanReviewSync.tick(config).catch(() => { failed = true; });
      if (failed || scanReviewSync.hasFailures()) heartbeatAgain = true;
    }
    // Fewer open reviews in the cloud than unreviewed scans here means an Admin reviewed some in the dashboard.
    // Poll them on the next heartbeat; react once per change so a persistent mismatch cannot resend every minute.
    const openScanReviews = Number.isSafeInteger(reply?.openScanReviews) ? reply.openScanReviews : undefined;
    if (openScanReviews !== undefined && openScanReviews < attendance.needsReview && openScanReviews !== lastOpenScanReviews) scanReviewSync.refreshOpen();
    lastOpenScanReviews = openScanReviews;
  } catch { state.cloudOnline = false; state.errorCategory = "cloud_sync"; }
}
let cloudPolling;
async function pollCloud(options) {
  return installationActivities.run(async () => {
    const config = await loadPairing(); if (!config) return;
    if (!cloudPolling || ["apiUrl", "kioskId", "pairingId", "kioskToken"].some(key => cloudPolling.config[key] !== config[key])) {
      cloudPolling?.client.invalidate();
      const client = createKioskPollClient(config, { enrollment: true });
      const scheduler = createKioskPollScheduler({ client, intervals: pollIntervals,
        commands: command => installationActivities.run(() => pollCommandsNow(command, config)),
        enrollment: session => installationActivities.run(() => dashboardEnrollment.update(session, config)),
        configuration: remote => installationActivities.run(() => applyRemoteConfiguration(config, remote)),
        fingerprints: metadata => installationActivities.run(() => pollFingerprintSyncNow(metadata)),
        fingerprintBusy: () => Boolean(fingerprintPolling),
        legacy: { commands: () => installationActivities.run(() => pollCommandsNow(undefined, config)), enrollment: () => installationActivities.run(async () => dashboardEnrollment.update(await fetchKioskEnrollment(config, { fetchImpl: boundedCloudFetch }), config)), configuration: () => installationActivities.run(async () => applyRemoteConfiguration(config, await fetchKioskConfiguration(config, { fetchImpl: boundedCloudFetch }))), fingerprints: () => installationActivities.run(() => pollFingerprintSyncNow()) },
        onError: (error, section) => { if (section === "transport" || section === "enrollment") void dashboardEnrollment.unavailable(); if (section === "transport" || section === "fingerprints") { fingerprintVault?.invalidateAuthority(); recordFingerprintFailure("reset", error, "network_unavailable"); } },
      });
      cloudPolling = { config: { ...config }, client, scheduler };
    }
    return cloudPolling.scheduler.tick(options);
  }).catch(() => undefined);
}
async function runKioskCommand(command, config) {
  if (dashboardEnrollment.active() && command.type !== "reload_display") throw new Error("Cancel dashboard enrollment before device maintenance.");
  if (command.type === "reload_display") { displayReloadToken += 1; return { message: "Display reload requested" }; }
  if (command.type === "reset_network_pin") { await networkPin.reset(); return { message: "Local settings PIN reset" }; }
  if (command.type === "restart_service") return { message: "Service restart requested", afterComplete: () => setTimeout(() => process.exit(1), 250).unref() };
  if (command.type === "reboot") return { message: "Device reboot requested", afterComplete: () => setTimeout(() => kioskPlatform.reboot(), 250).unref() };
  if (command.type === "erase_unlinked_fingerprints") return { message: await eraseUnlinkedFingerprints() };
  // The next heartbeat reports the link gone, so it is sent at once instead of within the minute.
  if (command.type === "remove_fingerprint_link") return { message: await removeFingerprintLink(command.arguments), refreshHealth: true };
  if (command.type === "install_latest") {
    await kioskPlatform.prepareUpdate(command);
    return { message: "Verified kiosk update started", afterComplete: () => setTimeout(() => kioskPlatform.startUpdate({ onFailure: (message) => completeKioskCommand(config, command.id, { success: false, message }) }), 250).unref() };
  }
  throw new Error("Unsupported kiosk command. This kiosk's release does not know it; update the kiosk and try again.");
}
// Retired and replaced fingerprints stay on the reader after their member link is removed, filling its slots (200 on a
// standard R503). So do the templates a fingerprint reset unlinked; once that reset has completed they are erased too.
// Enrollment, cloud import and reset recovery are held off while unlinked templates are erased.
async function eraseUnlinkedFingerprints() {
  return readerMaintenance("erasing unlinked fingerprints", async config => {
    const resetCompleted = await (await resetController()).resetCompleted();
    const result = await useSensor(() => eraseUnlinkedTemplates({ sensor, mappings, journalRoots: [fingerprintVaultPath, fingerprintSyncPath], vaultRoot: fingerprintVaultPath, binding: config, resetCompleted }));
    readerCounts = { stored: result.stored, linked: result.linked };
    return `Erased ${result.erased} unlinked ${result.erased === 1 ? "fingerprint" : "fingerprints"}. The reader now stores ${result.stored} of ${result.capacity}, ${result.linked} linked to members.`;
  });
}
// Remove link on the Kiosks page (ledger N30): erases one held link's fingerprint from the reader and drops its mapping,
// only while the slot is still held for the member the Admin saw (reader-cleanup.mjs removeHeldLink).
async function removeFingerprintLink(value) {
  const target = removalTarget(value);
  if (!target) throw new Error("The command did not name a fingerprint link. Update the installation and try again.");
  return readerMaintenance("removing a fingerprint link", async config => {
    // Judged against the roster as it is now, never a copy from an earlier poll.
    let current, freshRoster;
    fingerprintRoster?.reader.endRound();
    try { const read = await fetchFingerprintRoster(config); current = read?.freshUntil > Date.now() ? linkReviewRoster(read.members) : undefined; freshRoster = read; }
    catch { current = undefined; }
    finally { fingerprintRoster?.reader.endRound(); }
    if (!current) throw new Error("The kiosk could not read the current roster, so nothing was erased. Try again when it is online.");
    fingerprintLinkRoster = { binding: pairingBinding(config), roster: current };
    // The mappings follow that roster first (a reactivated member's hold ends, a changed ID is taken), as a poll would.
    await followMemberIdChanges(async () => freshRoster);
    const vault = await vaultController();
    const result = await useSensor(() => removeHeldLink({ sensor, mappings, target, isHeld: mapping => Boolean(linkReviewReason(mapping, current)),
      suppress: (slot, mapping) => vault.suppressLocal(slot, mapping), vaultRoot: fingerprintVaultPath, binding: config }));
    if (!result.removed) return `Slot ${target.slot} was already unlinked. Nothing was erased.`;
    console.log(`Fingerprint slot ${target.slot} link removed from the dashboard; its template was ${result.erased ? "erased" : "already gone"}`);
    return `Removed the link in slot ${target.slot}${result.erased ? " and erased its fingerprint from the reader" : ""}. The member can re-enroll.`;
  });
}
// Reader maintenance from a dashboard command. Enrollment, cloud import and reset recovery are held off meanwhile.
async function readerMaintenance(activity, operation) {
  if (!sensor || authenticationMethod !== "fingerprint") throw new Error("This kiosk is not using its fingerprint reader.");
  if (enrollmentInProgress || unpairingBusy || pairingRecovery) throw new Error(`Finish enrollment or pairing changes before ${activity}.`);
  const config = await loadPairing(); if (!config?.pairingId) throw new Error("Pair this kiosk first.");
  enrollmentInProgress = true;
  try {
    while (fingerprintPolling) await fingerprintPolling.catch(() => undefined);
    let release; fingerprintPolling = new Promise(resolve => { release = resolve; });
    try {
      await assertFingerprintMutationAllowed();
      return await operation(config);
    } finally { fingerprintPolling = undefined; release(); }
  } finally { enrollmentInProgress = false; await refreshCapturePermission(); }
}
async function pollCommandsNow(suppliedCommand, expectedConfig) {
  if (commandPolling) return; commandPolling = true;
  try {
    const config = await loadPairing(); if (!config || expectedConfig && ["apiUrl", "kioskId", "pairingId", "kioskToken"].some(key => expectedConfig[key] !== config[key])) return;
    const command = suppliedCommand === undefined ? (await fetchKioskCommand(config, { fetchImpl: boundedCloudFetch })).command : suppliedCommand; if (!command) return;
    try { const result = await runKioskCommand(command, config); await completeKioskCommand(config, command.id, { success: true, message: result.message }, { fetchImpl: boundedCloudFetch }); if (result.afterComplete) { commandActionPending = true; result.afterComplete(); } if (result.refreshHealth) void (heartbeatRunning ?? Promise.resolve()).then(() => heartbeat()); }
    catch (error) { await completeKioskCommand(config, command.id, { success: false, message: error instanceof Error ? error.message : "Command failed" }, { fetchImpl: boundedCloudFetch }); }
  } catch { /* The heartbeat reports cloud connectivity separately. */ }
  finally { commandPolling = false; }
}
function returnToStart() { clearTimeout(displayTimer); displayTimer = undefined; display = state.readerOnline ? readyDisplay() : unavailableDisplay(); void setFeedback(display.id); }
async function showDisplay(id, overrides = {}) { if (displayTimer) clearTimeout(displayTimer); display = kioskState(id, overrides); const duration = overrides.durationMs ?? kioskStates[id]?.durationMs; if (duration) displayTimer = setTimeout(returnToStart, duration); }
// A tap on the screen closes a module's notice or refusal early (POST /display/dismiss): only the screen the tap was for,
// named by its updatedAt, so a tap that crosses a newer scan never closes that scan's screen.
function dismissDisplay(updatedAt) { if (!closesOnTap(display) || typeof updatedAt !== "string" || updatedAt !== display.updatedAt) return false; returnToStart(); return true; }
// A refused scan: the reason when the Worker gave one the kiosk knows (kioskDisplayForRefusal), otherwise the generic screen.
async function showRejectedScan(result) {
  const notice = kioskDisplayForRefusal(result.refusal);
  if (notice) await showDisplay(notice.id, refusalOverrides(notice));
  else await showDisplay("rejected", { detail: result.error || "Ask an operator for help." });
}
async function setFeedback(id) { const definition = kioskStates[id]; if (authenticationMethod === "fingerprint" && sensor && definition?.led) await useSensor(() => sensor.led(definition.led)); }
// ---- Member ID confirm, member search and member PINs ----
const memberIdMode = () => authenticationMethod === "member_id";
const pinMode = () => memberIdMode() && memberSettings.requirePin;
function codeMode() { return memberIdMode() && memberSettings.discordCode; }
const refusal = (status, code, error, extra = {}) => ({ status, body: { error, code, ...extra } });
const memberName = member => `${member.firstName} ${member.lastName}`.trim();
function markCloud(online) { state.cloudOnline = online; if (online) { state.lastSyncAt = new Date().toISOString(); state.errorCategory = undefined; } else state.errorCategory = "cloud_sync"; }
function sendPinFailures(config) { return reportPinFailures(pinFailures, (failures, reportId) => kioskApiRequest(config, "POST", "/kiosk/pin-failures", { reportId, failures }, { fetchImpl: boundedCloudFetch })); }
const pinAttendanceAllowed = generation => attendanceAllowed() && attendanceClock.isVerified() && generation === attendanceInputGeneration && pinMode();
class LocalRefusal extends Error { constructor(status, message, code) { super(message); this.status = status; this.code = code; } }
/** A kiosk endpoint call for PIN setup. No connection becomes a 503 the screen can explain. */
async function pinApi(method, path, data) {
  const config = await loadPairing(); if (!config) throw new LocalRefusal(409, "Pair this kiosk first.");
  try { const result = await kioskApiRequest(config, method, path, data, { fetchImpl: boundedCloudFetch }); markCloud(true); return result; }
  catch (error) { if (error instanceof KioskApiError) throw error; markCloud(false); throw new LocalRefusal(503, "Couldn't reach the server. Try again when this kiosk is online.", "offline"); }
}
function sendRefusal(response, error, fallback) {
  response.statusCode = error instanceof KioskApiError ? (error.status >= 500 ? 502 : error.status) : error instanceof LocalRefusal ? error.status : 400;
  response.end(JSON.stringify({ error: error instanceof Error && error.message ? error.message : fallback, ...(error?.code ? { code: error.code } : {}) }));
}

// A scan at a Require PIN kiosk. Online, the PIN goes with the scan and the server checks it. The scan is sent straight
// away instead of being queued, so the PIN is never written to disk; scans already waiting go first, to keep their order.
// Offline or unreachable, the cached hash decides: a match is queued with pinCheck "offline", a miss is counted here.
async function recordPinAttendance(memberId, pin, generation) {
  const config = await loadPairing(); if (!config) throw new Error("Pair this kiosk before recording attendance");
  const member = await rosterCache.find(memberId);
  if (!member) { await showDisplay("unknown", identityUnknownState("member_id")); return refusal(404, "unknown_member", "Member ID not recognized"); }
  if (!validPin(pin)) return refusal(400, "invalid_pin", "A PIN is 4 to 6 digits.");
  if (!pinAttendanceAllowed(generation)) throw new Error("Attendance mode changed. Return to attendance and scan again.");
  const event = { eventId: randomUUID(), memberId: member.memberId, ...await attendanceClock.capture(), ...(config.pairingId ? { pairingId: config.pairingId } : {}) };
  if ((await queue.pending()).length) await flushAttendance(config).catch(() => undefined);
  if (!(await queue.pending()).length && !deliveryBackoff.blocked()) {
    let reachable = true, result;
    // Wrong tries made offline reach the server before this PIN is checked, so they count first.
    try { await sendPinFailures(config); } catch (error) { if (!(error instanceof KioskApiError)) reachable = false; }
    if (reachable) {
      try { result = await sendAttendance(config, { ...event, pin, moduleChecks: true }, { fetchImpl: boundedCloudFetch }); markCloud(true); }
      catch { markCloud(false); }
    } else markCloud(false);
    if (result) return onlinePinOutcome(member, result);
  }
  return offlinePinOutcome(member, pin, event, generation);
}
async function onlinePinOutcome(member, result) {
  if (result.pinRefused) {
    if (result.lockedUntil) await pinFailures.recordLock(member.memberId, result.lockedUntil).catch(() => undefined);
    return refusal({ pin_incorrect: 403, pin_locked: 423, pin_not_set: 409, pin_throttled: 429 }[result.code] ?? 400, result.code, result.error || "Wrong PIN.", { ...(Number.isInteger(result.attemptsLeft) ? { attemptsLeft: result.attemptsLeft } : {}), ...(result.lockedUntil ? { lockedUntil: result.lockedUntil } : {}) });
  }
  await pinFailures.recordSuccess(member.memberId).catch(() => undefined);
  if (result.rejected || result.moduleRefused) { await showRejectedScan(result); return { status: 200, body: { recorded: false, rejected: true } }; }
  if (result.rescan) { await showDisplay("rescan", { message: "Try again", detail: "Enter your member ID again in a moment." }); return { status: 200, body: { recorded: false, rescan: true } }; }
  const shown = { name: result.member?.displayName || memberName(member), meetingTitle: result.meeting?.title, ...attendanceNoticeFrom(result) };
  await showDisplay(result.duplicate ? "duplicate" : result.action === "check_out" ? "goodbye" : "welcome", shown);
  return { status: 200, body: { recorded: true } };
}
async function offlinePinOutcome(member, pin, event, generation) {
  const lockedUntil = pinLockedUntil(member, await pinFailures.lockedUntil(member.memberId));
  if (lockedUntil) return refusal(423, "pin_locked", "This PIN is locked after too many wrong tries.", { lockedUntil, offline: true });
  if (!member.pin) return refusal(409, "pin_not_set", "This member has no PIN yet.", { offline: true });
  if (!await verifyCachedPin(pin, member.pin)) return refusal(403, "pin_incorrect", "Wrong PIN.", { ...await pinFailures.recordFailure(member.memberId, memberSettings.pinLockout), offline: true });
  await pinFailures.recordSuccess(member.memberId);
  if (!pinAttendanceAllowed(generation)) throw new Error("Attendance mode changed. Return to attendance and scan again.");
  const queued = kioskDisplayForQueuedScan(member.memberId, await queue.pending());
  const commit = queue.enqueue({ ...event, pinCheck: "offline" });
  directAttendanceCommits.add(commit);
  let saved; try { saved = await commit; } finally { directAttendanceCommits.delete(commit); }
  if (!saved) { await showDisplay("rejected", { detail: "This scan could not be saved. Ask an operator for help." }); return { status: 200, body: { recorded: false } }; }
  await showDisplay(queued.id, { name: memberName(member), detail: event.clock?.verified === false ? "Saved on kiosk | Clock needs sync before attendance can be confirmed" : queued.detail });
  void loadPairing().then(config => config && flushAttendance(config)).catch(() => undefined);
  return { status: 202, body: { queued: true } };
}
// A scan at a Discord code kiosk: the member typed the six digits from /code and the server finds them. The scan is sent
// once, straight away, and its answer decides what the screen shows. A code is checked online only, so it is never
// queued, written to disk, logged or sent again; with no answer the screen offers the backup method instead. Scans
// already waiting go first, to keep their order: while any of them stays queued the code is not sent at all, and the
// start screen is the backup method, whose scans join the queue in order.
const codeAttendanceAllowed = generation => attendanceAllowed() && attendanceClock.isVerified() && generation === attendanceInputGeneration && codeMode();
let codeScanRunning = false;
async function recordCodeAttendance(code, generation) {
  const config = await loadPairing(); if (!config) throw new Error("Pair this kiosk before recording attendance");
  if (!codeAttendanceAllowed(generation)) throw new Error("Attendance mode changed. Return to attendance and scan again.");
  const event = { eventId: randomUUID(), ...await attendanceClock.capture(), ...(config.pairingId ? { pairingId: config.pairingId } : {}) };
  // Scans already waiting go first, so the server sees them in the order they were taken.
  let flushed;
  if ((await queue.pending()).length || deliveryBackoff.blocked()) flushed = await flushAttendance(config).catch(() => undefined);
  if (!codeAttendanceAllowed(generation)) throw new Error("Attendance mode changed. Return to attendance and scan again.");
  if ((await queue.pending()).length || deliveryBackoff.blocked()) {
    // Some stayed queued, so the code is not sent: it stays unused and the member can try it again or use the backup.
    if (flushed?.unreachable) { markCloud(false); return refusal(503, "unreachable", "Couldn't reach the server. Discord codes need a network connection."); }
    // The server answers, but an earlier scan is refused, waiting out a retry delay or waiting for the clock.
    codesHeld = true;
    return refusal(503, "scans_waiting", "Earlier scans are still waiting to sync, so your code was not used.");
  }
  let result;
  try { result = await sendAttendance(config, { ...event, discordCode: code, moduleChecks: true }, { fetchImpl: boundedCloudFetch }); }
  catch (error) {
    // An answer the kiosk does not know (not a code refusal, not a scan rejection): the server is there, the scan is not recorded.
    if (error?.transient && error.status < 500) { markCloud(true); await showDisplay("rejected", { message: "Couldn't check your code", detail: "Try again in a moment. If the code stops working, run /code again.", durationMs: 3500 }); return { status: 200, body: { recorded: false, rejected: true } }; }
    // No answer, a timeout or a server error: codes can't be checked, so the kiosk falls back to its backup method.
    markCloud(false);
    return refusal(503, "unreachable", "Couldn't reach the server. Discord codes need a network connection.");
  }
  markCloud(true);
  if (result.codeRefused) {
    const wait = { ...(result.retryAt ? { retryAt: result.retryAt } : {}), ...(Number.isInteger(result.retryAfterSeconds) ? { retryAfterSeconds: result.retryAfterSeconds } : {}) };
    if (result.code === "code_throttled") return refusal(429, "code_throttled", result.error || "Too many wrong codes. Try again in a few minutes.", wait);
    if (result.code === "code_not_enabled") {
      // Discord codes were turned off on the dashboard since the last poll: load the new settings before answering.
      await fetchKioskConfiguration(config, { fetchImpl: boundedCloudFetch }).then(remote => applyRemoteConfiguration(config, remote)).catch(() => undefined);
      return refusal(409, "code_not_enabled", "This kiosk does not take Discord codes.");
    }
    if (result.code === "invalid_code") return refusal(400, "invalid_code", "A Discord code is 6 digits.");
    return refusal(403, "code_invalid", "That code is wrong or has expired. Run /code in Discord for a new one.", wait);
  }
  if (result.rejected || result.moduleRefused) { await showRejectedScan(result); return { status: 200, body: { recorded: false, rejected: true } }; }
  // The member scanned on another kiosk moments apart. The code may be spent, so they ask for a new one.
  if (result.rescan) { await showDisplay("rescan", { message: "Try again", detail: "Run /code again and enter the new code in a moment." }); return { status: 200, body: { recorded: false, rescan: true } }; }
  await showDisplay(result.duplicate ? "duplicate" : result.action === "check_out" ? "goodbye" : "welcome", { name: result.member?.displayName || undefined, meetingTitle: result.meeting?.title, ...attendanceNoticeFrom(result) });
  return { status: 200, body: { recorded: true } };
}
// R503 answers for a poor image: the reader works, so the member is asked to place the finger again instead of
// seeing "Reader offline". Any other answer from the reader (a request it received garbled, say) is tried again
// quietly, and means offline only after three in a row. No answer at all still means the reader is offline.
const poorReadDetails = new Map([
  [0x03, "Press the same finger flat on the reader, a little firmer, and hold it still."],
  [0x06, "Wipe the reader, then place your finger flat and hold it still."],
  [0x07, "Place your finger flat on the reader and hold it still."],
]);
const readerHealth = createReaderHealth();
async function captureIdentity() {
  if (authenticationMethod !== "fingerprint") return identityInput.next();
  let observation;
  try { observation = sensor ? await useSensor(() => sensor.scan()) : await Promise.reject(new Error("Reader disabled")); readerHealth.success(); }
  catch (error) {
    if (poorReadDetails.has(error?.code)) { readerHealth.success(); return { status: "rescan", detail: poorReadDetails.get(error.code) }; }
    if (readerHealth.failure(error) === "retry") return { status: "idle" };
    throw error;
  }
  if (!observation || observation.status === "no_finger") return { status: "idle" };
  if (observation.status === "not_found") return { status: "unknown", ...identityUnknownState("fingerprint") };
  if (observation.status !== "match") return { status: "idle" };
  // A weak match can be someone else's finger; a rescan is cheaper than checking the wrong member in or out.
  if (fingerprintMinimumScore > 0 && !(observation.score >= fingerprintMinimumScore)) { weakMatches++; return { status: "unknown", message: "Try again", detail: "Place your finger flat on the reader and hold it still." }; }
  return fingerprintObservation(await mappings.identityForSlot(observation.slot), observation.slot, Number.isInteger(observation.score) ? { matchScore: observation.score } : {});
}
const scanner = createIdentityScanner({ captureIdentity, debounceMs: kioskPlatform.timing.scanDebounceMs, captureTime: () => attendanceClock.capture(), now: () => performance.now(), captureAllowed: () => !shuttingDown && attendanceClock.isVerified() && !operatorPresence.status().captureSuspended && !fingerRemovalRequired, setFeedback, queue, loadPairing, flushAttendance, weakReading, onDisplay: showDisplay, onInput: (online) => { readerObserved = true; state.readerOnline = online; if (online && display.id === "reader_offline") { display = readyDisplay(); void setFeedback(display.id).catch(() => undefined); } }, onCloud: online => markCloud(online) });
const operatorPresence = createOperatorPresence({ restored: await presenceRestart.take(presenceBinding(await loadPairing().catch(() => undefined))), onSuspend: () => { attendanceInputGeneration++; identityInput.clear(); requireFingerRemoval(); void scanner.suspend("operator"); } });
const dashboardEnrollment = createDashboardEnrollment({
  loadPairing,
  fetchSession: config => fetchKioskEnrollment(config, { fetchImpl: boundedCloudFetch }),
  sendProgress: (config, id, progress) => sendKioskEnrollmentProgress(config, id, progress, { fetchImpl: boundedCloudFetch }),
  onActive: async () => {
    if (!sensor || authenticationMethod !== "fingerprint" || enrollmentInProgress || unpairingBusy || pairingRecovery) throw new Error("Fingerprint enrollment is unavailable while this kiosk is busy.");
    requireFingerRemoval(); await scanner.suspend("dashboard_enrollment"); await refreshCapturePermission();
  },
  onIdle: async () => { requireFingerRemoval(); scanner.release("dashboard_enrollment"); await refreshCapturePermission(); },
  enroll: async ({ member, checkActive, beforeStore, onProgress }) => {
    if (enrollmentInProgress || !sensor || authenticationMethod !== "fingerprint" || unpairingBusy || pairingRecovery) throw new Error("Fingerprint enrollment is unavailable while this kiosk is busy.");
    enrollmentInProgress = true; requireFingerRemoval(); await scanner.suspend("enrollment");
    try {
      const config = await loadPairing();
      const verify = async () => {
        checkActive();
        if (!config || authenticationMethod !== "fingerprint" || (await loadPairing())?.pairingId !== config.pairingId) throw new Error("Kiosk authentication or pairing changed.");
        if (await verifyEnrollmentMember(member.memberId, () => fetchKioskRoster(config, { fetchImpl: boundedCloudFetch })) !== member.rosterId) throw new Error("Member identity changed. Start a new enrollment.");
        await assertFingerprintMutationAllowed(); checkActive();
      };
      await verify();
      const result = await enrollFingerprint({ sensor, mappings, withSensor: useSensor, autoSlot: true, memberId: member.memberId, rosterId: member.rosterId, finger: "unspecified", checkActive,
        beforeStore: async () => { await beforeStore(); await verify(); },
        isEnrollmentAllowed: async () => { await verify(); return true; },
        onProgress: async id => { checkActive(); if (id !== "enroll_success") await onProgress(id === "enroll_scan_accepted" ? "enroll_remove" : id); await showDisplay(id); },
      });
      state.readerOnline = true; requireFingerRemoval(); await showDisplay("enroll_success", { detail: "Lift your finger. Enrollment is saved." });
      void pollFingerprintSync(); return result;
    } catch (error) { await showDisplay("enroll_failure", { detail: "Enrollment stopped. Review its status before retrying." }); throw error; }
    finally { enrollmentInProgress = false; scanner.release("enrollment"); await refreshCapturePermission(); }
  },
});
void scanner.suspend("operator");
void scanner.suspend("finger_removal");
let captureWasAllowed = false;
function requireFingerRemoval() { fingerRemovalRequired = true; removalGeneration++; void scanner.suspend("finger_removal"); }
function attendanceAllowed() { return !shuttingDown && !operatorPresence.status().captureSuspended && !enrollmentInProgress && !dashboardEnrollment.active() && !unpairingBusy && !pairingRecovery; }
async function refreshCapturePermission() {
  // Unpairing owns graceful drainage; do not cancel its accepted in-flight scan.
  if (unpairingBusy) return;
  const allowed = attendanceAllowed();
  if (!allowed) { captureWasAllowed = false; await scanner.suspend("operator"); return; }
  if (!captureWasAllowed && authenticationMethod === "fingerprint") { requireFingerRemoval(); }
  captureWasAllowed = true;
  if (authenticationMethod !== "fingerprint") { fingerRemovalRequired = false; scanner.release("finger_removal"); }
  scanner.release("operator");
}
async function checkFingerRemoval() {
  if (!fingerRemovalRequired || !sensor || authenticationMethod !== "fingerprint" || enrollmentInProgress || unpairingBusy || pairingRecovery || removalCheck) return;
  const epoch = removalGeneration;
  removalCheck = useSensor(async () => {
    if (!await sensor.fingerPresent() && epoch === removalGeneration) { fingerRemovalRequired = false; scanner.release("finger_removal"); }
    readerHealth.success();
    // One refusal from a reader that answered is not "Reader offline"; the check runs again.
  }).catch((error) => { if (readerHealth.failure(error) === "offline") state.readerOnline = false; }).finally(() => { removalCheck = undefined; });
  await removalCheck;
}
async function body(request, limit = 65_536) { const chunks = []; let size = 0; for await (const chunk of request) { size += chunk.length; if (size > limit) throw new Error("Request body is too large"); chunks.push(chunk); } return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
const hostAllowlist = createHostAllowlist({ port: () => server.address()?.port ?? port });
const setupCode = createSetupCode();
// Host must name this kiosk (DNS rebinding defence) and a browser Origin must match it.
function trusted(request) { const origin = request.headers.origin; const host = request.headers.host; return hostAllowlist.allowed(host) && (!origin || origin === `http://${host}`); }
function localRequest(request) { return isLoopbackAddress(request.socket.remoteAddress ?? ""); }
async function requireNetworkSession() { const access = await networkPin.status(); if (!access.authorized) throw new Error("Unlock network settings first"); }

async function handleRequest(request, response) {
  const pathname = new URL(request.url ?? "/", `http://127.0.0.1:${port}`).pathname;
  response.setHeader("cache-control", "no-store");
  response.setHeader("x-content-type-options", "nosniff");
  response.setHeader("referrer-policy", "no-referrer");
  if (!trusted(request)) { response.statusCode = 403; response.end(JSON.stringify({ error: "Untrusted local origin" })); return; }
  if (!localRequest(request) && !["/", "/styles.css", "/app.js", "/network.css", "/network.js", "/operator-presence.js", "/recovery.js", "/health", "/pair"].includes(pathname)) { response.setHeader("content-type", "application/json; charset=utf-8"); response.statusCode = 403; response.end(JSON.stringify({ error: "Attendance and reader controls are available only on the kiosk" })); return; }
  await pairingBoundary;
  const changing = unpairingBusy || pairingRecovery;
  const transitionRoutes = ["/", "/health", "/display-state", "/maintenance", "/maintenance/session", "/maintenance/pairing", "/maintenance/unpair", "/network/unlock", "/network/session", "/operator-presence"];
  if (changing && !transitionRoutes.includes(pathname) && !/\.(?:css|js)$/.test(pathname)) {
    response.statusCode = 409; response.end(JSON.stringify({ error: "Kiosk pairing is changing. Unlock maintenance and finish unpairing before continuing." })); return;
  }
  if (pathname === "/" && request.method === "GET") { response.setHeader("content-type", "text/html; charset=utf-8"); response.setHeader("content-security-policy", "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"); response.end(kioskHtml); return; }
  if (pathname === "/styles.css" && request.method === "GET") { response.setHeader("content-type", "text/css; charset=utf-8"); response.end(kioskStyles + kioskStatusStyles + kioskIdentityStyles + kioskScrollbarStyles); return; }
  if (pathname === "/app.js" && request.method === "GET") { response.setHeader("content-type", "text/javascript; charset=utf-8"); response.end(kioskApp); return; }
  if (pathname === "/network.css" && request.method === "GET") { response.setHeader("content-type", "text/css; charset=utf-8"); response.end(networkStyles); return; }
  if (pathname === "/operator-presence.js" && request.method === "GET") { response.setHeader("content-type", "text/javascript; charset=utf-8"); response.end(operatorPresenceApp); return; }
  if (pathname === "/network.js" && request.method === "GET") { response.setHeader("content-type", "text/javascript; charset=utf-8"); response.end(networkApp); return; }
  if (pathname === "/recovery.js" && request.method === "GET") { response.setHeader("content-type", "text/javascript; charset=utf-8"); response.end(recoveryApp); return; }
  if (pathname === "/maintenance" && request.method === "GET") { response.setHeader("content-type", "text/html; charset=utf-8"); response.setHeader("content-security-policy", "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"); response.end(maintenanceHtml); return; }
  if (pathname === "/maintenance.css" && request.method === "GET") { response.setHeader("content-type", "text/css; charset=utf-8"); response.end(maintenanceStyles + maintenanceLayoutStyles + maintenanceScrollbarStyles + dashboardEnrollmentStyles); return; }
  if (pathname === "/maintenance.js" && request.method === "GET") { response.setHeader("content-type", "text/javascript; charset=utf-8"); response.end(maintenanceApp); return; }
  if (pathname === "/dashboard-enrollment.js" && request.method === "GET") { response.setHeader("content-type", "text/javascript; charset=utf-8"); response.end(dashboardEnrollmentApp); return; }
  if (pathname === "/attendance-review" && request.method === "GET") { response.setHeader("content-type", "text/html; charset=utf-8"); response.setHeader("content-security-policy", "default-src 'self'; connect-src 'self'; style-src 'self'; script-src 'self'; base-uri 'none'; frame-ancestors 'none'"); response.end(attendanceReviewHtml); return; }
  if (pathname === "/attendance-review.css" && request.method === "GET") { response.setHeader("content-type", "text/css; charset=utf-8"); response.end(attendanceReviewStyles + maintenanceScrollbarStyles); return; }
  if (pathname === "/attendance-review.js" && request.method === "GET") { response.setHeader("content-type", "text/javascript; charset=utf-8"); response.end(attendanceReviewApp); return; }
  response.setHeader("content-type", "application/json; charset=utf-8");
  const enrollmentRoute = /^\/maintenance\/enrollment\/([A-Za-z0-9._:-]{1,128})(?:\/(confirm|cancel))?$/.exec(pathname);
  if (enrollmentRoute) {
    try {
      const id = enrollmentRoute[1], operation = enrollmentRoute[2];
      await dashboardEnrollment.expire();
      if (!operation && request.method === "GET") {
        const session = dashboardEnrollment.snapshot();
        if (!session || session.id !== id) throw new Error("Dashboard enrollment session is unavailable.");
        response.end(JSON.stringify({ session })); return;
      }
      if (request.method !== "POST" || !operation || request.headers["content-type"]?.split(";")[0] !== "application/json") throw new Error("Invalid dashboard enrollment action.");
      const input = await body(request, 1024);
      if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length) throw new Error("Dashboard enrollment actions accept no arguments.");
      if (operation === "cancel") { await dashboardEnrollment.cancel(id); response.end(JSON.stringify({ session: dashboardEnrollment.snapshot() })); return; }
      const result = await dashboardEnrollment.confirm(id);
      response.statusCode = 201; response.end(JSON.stringify({ session: dashboardEnrollment.snapshot(), ...result, fingerRemovalRequired: true }));
    } catch (error) { response.statusCode = 409; response.end(JSON.stringify({ error: error instanceof Error ? error.message : "Dashboard enrollment did not complete." })); }
    return;
  }
  if (pathname.startsWith("/desktop/launcher/") && request.method === "POST") {
    // The desktop launcher is a local process, never a browser control surface.
    if (request.headers.origin !== undefined) { response.statusCode = 403; response.end(JSON.stringify({ error: "Launcher registration is local-process only" })); return; }
    const operation = { register: "register", poll: "poll", ack: "acknowledge", detach: "detach" }[pathname.slice("/desktop/launcher/".length)];
    if (!operation) { response.statusCode = 404; response.end(JSON.stringify({ error: "Unknown launcher action" })); return; }
    try { response.end(JSON.stringify(desktopControl[operation](await body(request, 1024), request.headers["x-lancerlogin-launcher"]))); }
    catch (error) { response.statusCode = [400, 404, 409, 410].includes(error?.status) ? error.status : 400; response.end(JSON.stringify({ error: "Kiosk launcher session unavailable", code: error?.code ?? "invalid_launcher_request" })); }
    return;
  }
  if (pathname === "/maintenance/desktop/exit" && request.method === "POST") {
    try { await requireNetworkSession(); } catch { response.statusCode = 403; response.end(JSON.stringify({ error: "Unlock local maintenance before exiting to desktop" })); return; }
    try {
      const input = await body(request, 1024);
      if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length) { response.statusCode = 400; response.end(JSON.stringify({ error: "Desktop exit accepts no arguments" })); return; }
      const result = await desktopControl.requestExit(async () => {
        operatorPresence.suspend();
        await refreshCapturePermission();
        await Promise.all([scanner.suspend("operator"), ...directAttendanceCommits]);
      });
      response.end(JSON.stringify(result));
    } catch { response.statusCode = 503; response.end(JSON.stringify({ error: "Desktop exit is unavailable. Reopen the kiosk using its installed desktop shortcut." })); }
    return;
  }
  if (pathname === "/operator-presence" && request.method === "POST") {
    try {
      if (request.headers["content-type"]?.split(";")[0] !== "application/json") throw new Error("JSON required");
      const input = await body(request, 1024);
      const result = operatorPresence.update(input);
      await refreshCapturePermission();
      if (result.captureSuspended) await Promise.all([scanner.suspend("operator"), ...directAttendanceCommits]);
      response.end(JSON.stringify(result));
    } catch { response.statusCode = 409; response.end(JSON.stringify({ error: "Kiosk page session unavailable. Close unused pages, then retry attendance." })); }
    return;
  }
  if (pathname === "/health" && request.method === "GET" && !localRequest(request)) {
    // Other devices on the LAN see only what the setup page needs.
    const paired = Boolean(await loadPairing()) && !changing;
    response.end(JSON.stringify({ ok: true, service: "lancerlogin-kiosk", paired, setupReady: !changing, setupCodeRequired: !paired })); return;
  }
  if (pathname === "/health" && request.method === "GET") { await loadPairing(); const attendance = changing ? undefined : await queue.diagnostics(); response.end(JSON.stringify({ ok: true, service: "lancerlogin-kiosk", ...state, ...(changing ? { paired: false, kioskName: undefined, cloudOnline: false } : {}), setupReady: !changing, authenticationMethod, memberLookup: memberSettings.memberLookup, requirePin: memberSettings.requirePin, discordCode: memberSettings.discordCode, discordCodeBackup: memberSettings.discordCodeBackup, pendingEvents: attendance?.pending, attendance, clock: await attendanceClock.status(), fingerprintSync: changing ? undefined : await fingerprintDiagnostics(), ...(!state.paired && !changing ? { setupCode: setupCode.current() } : {}) })); return; }
  if (pathname === "/display-state" && request.method === "GET") { const attendance = changing ? undefined : await queue.diagnostics(); const clock = await attendanceClock.status(); response.end(JSON.stringify({ display: changing ? kioskState("unpaired", { message: "Finish unpairing", detail: "Open local maintenance to complete the installation switch." }) : currentDisplay(), branding, kioskName: changing ? undefined : state.kioskName, readerOnline: state.readerOnline, authenticationMethod, memberLookup: memberSettings.memberLookup, requirePin: memberSettings.requirePin, discordCode: memberSettings.discordCode, discordCodeBackup: memberSettings.discordCodeBackup, ...(codeMode() ? { discordCodeHeld: codesHeld, backupReady: identityReadyState(authenticationMethod, { memberLookup: memberSettings.memberLookup }) } : {}), memberIdKeypad: memberIdMode() && await rosterCache.numericIds().catch(() => false), cloudOnline: changing ? false : state.cloudOnline, networkType: state.networkType, pendingEvents: attendance?.pending, attendance, ...(changing ? {} : { setAside: await setAsideEntries() }), clock, uptimeSeconds: Math.floor(process.uptime()), releaseVersion, displayReloadToken, enrollment: dashboardEnrollment.active() ? { id: dashboardEnrollment.snapshot().id } : null })); return; }
  if (pathname === "/maintenance/pairing" && request.method === "GET") {
    try { await requireNetworkSession(); } catch { response.statusCode = 403; response.end(JSON.stringify({ error: "Unlock local settings before unpairing" })); return; }
    const config = await loadPairing();
    let installation; try { installation = config ? new URL(config.apiUrl).origin : undefined; } catch { /* A damaged pairing can still be archived locally. */ }
    response.end(JSON.stringify({ paired: Boolean(config), kioskName: config?.kioskName, installation, pendingEvents: changing ? null : (await queue.pending()).length, recoveryPending: pairingRecovery, busy: unpairingBusy })); return;
  }
  if (pathname === "/maintenance/unpair" && request.method === "POST") {
    try { await requireNetworkSession(); } catch { response.statusCode = 403; response.end(JSON.stringify({ error: "Unlock local settings before unpairing" })); return; }
    let input;
    try { input = await body(request); } catch { response.statusCode = 400; response.end(JSON.stringify({ error: "Confirm unpairing before continuing" })); return; }
    if (input.confirmation !== "UNPAIR") { response.statusCode = 400; response.end(JSON.stringify({ error: "Confirm unpairing before continuing" })); return; }
    if (unpairingBusy || enrollmentInProgress || dashboardEnrollment.active() || commandActionPending) { response.statusCode = 409; response.end(JSON.stringify({ error: "Kiosk is busy. Finish the current operation, then try unpairing again." })); return; }
    if (!pairingRecovery && !await loadPairing()) { response.statusCode = 409; response.end(JSON.stringify({ error: "This kiosk is already unpaired" })); return; }
    // Loading pairing state yields. Recheck immediately before taking ownership
    // so two confirmed requests cannot start overlapping archive transactions.
    if (unpairingBusy || enrollmentInProgress || dashboardEnrollment.active() || commandActionPending) { response.statusCode = 409; response.end(JSON.stringify({ error: "Kiosk is busy. Try unpairing again after the current operation finishes." })); return; }
    unpairingBusy = true; installationActivities.pause(); scanner.pause();
    let timer;
    try {
      await Promise.race([Promise.all([scanner.pauseAndDrain(), installationActivities.drain(), attendanceFlush, sensorOperation]), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Kiosk is busy. Finish the current operation, then try unpairing again.")), 20000); })]);
      await requireNetworkSession();
      if (commandActionPending) throw new Error("Kiosk is restarting or updating. Try again afterward.");
      if (!pairingRecovery && (await queue.pending()).length) throw new Error("Saved attendance scans are still pending. Reconnect and sync them before unpairing.");
      // PIN hashes and offline tries are wiped, not archived, so an archive never holds them.
      await rosterCache.retain({ email: false, pins: false }); await pinFailures.clear();
      const result = await unpairingStore.unpair();
      pairingRecovery = true; cloudPolling?.client.invalidate(); cloudPolling = undefined; pairingCache.invalidate(); networkPin.close(); identityInput.clear(); clearTimeout(displayTimer);
      state = { ...state, paired: false, kioskName: undefined, cloudOnline: false }; display = kioskState("unpaired");
      response.end(JSON.stringify({ ...result, restart: true }));
      // A fresh process is required so no cached roster, queue, mapping or key
      // object can be reused by the next installation. systemd restarts on failure.
      setTimeout(() => process.exit(1), 250).unref();
    } catch (error) {
      try { pairingRecovery = (await unpairingStore.inspect()).recoveryPending; } catch { pairingRecovery = true; }
      if (!pairingRecovery) { installationActivities.resume(); scanner.resume(); }
      response.statusCode = 409; response.end(JSON.stringify({ error: error instanceof Error ? error.message : "Unpairing could not finish", recoveryPending: pairingRecovery }));
    } finally { clearTimeout(timer); unpairingBusy = false; }
    return;
  }
  if (pathname === "/attendance/rejections" && request.method === "GET") {
    try { await requireNetworkSession(); } catch { response.statusCode = 403; response.end(JSON.stringify({ error: "Unlock local settings before reviewing scans" })); return; }
    try { response.end(JSON.stringify({ rejections: await queue.rejections() })); }
    catch { response.statusCode = 500; response.end(JSON.stringify({ error: "Saved scan outcomes are unavailable" })); }
    return;
  }
  if (pathname === "/maintenance/clock" && request.method === "POST") {
    try { await requireNetworkSession(); } catch { response.statusCode = 403; response.end(JSON.stringify({ error: "Unlock local settings before confirming the clock" })); return; }
    try {
      const input = await body(request, 1024);
      if (!input || typeof input.currentTime !== "string" || Object.keys(input).some(key => key !== "currentTime")) throw Error("Enter the current date and time.");
      await attendanceClock.confirm(input.currentTime);
      response.end(JSON.stringify({ clock: await attendanceClock.status() }));
      void loadPairing().then(config => config && flushAttendance(config)).catch(() => undefined);
    } catch(error) { response.statusCode = 400; response.end(JSON.stringify({ error: error instanceof Error ? error.message : "The clock could not be confirmed" })); }
    return;
  }
  if (pathname.startsWith("/attendance/rejections/") && pathname.endsWith("/review") && request.method === "POST") {
    try { await requireNetworkSession(); } catch { response.statusCode = 403; response.end(JSON.stringify({ error: "Unlock local settings before reviewing scans" })); return; }
    let eventId;
    try { eventId = decodeURIComponent(pathname.slice("/attendance/rejections/".length, -"/review".length)); }
    catch { response.statusCode = 400; response.end(JSON.stringify({ error: "Invalid event ID" })); return; }
    if (!eventId || eventId.length > 100) { response.statusCode = 400; response.end(JSON.stringify({ error: "Invalid event ID" })); return; }
    try { const reviewed = await queue.markReviewed(eventId); response.statusCode = reviewed ? 200 : 404; response.end(JSON.stringify({ reviewed })); }
    catch { response.statusCode = 500; response.end(JSON.stringify({ error: "Scan review could not be saved" })); }
    return;
  }
  if (pathname === "/pair" && request.method === "POST") { try { if (await loadPairing()) throw new Error("This kiosk is already paired"); const input = await body(request);
    // A LAN pairing must show the code from the kiosk's own screen, so nobody
    // else on the network can point an unpaired kiosk at their own server.
    if (!localRequest(request)) { const check = setupCode.verify(input.setupCode); if (!check.ok) { response.statusCode = check.locked ? 429 : 403; response.end(JSON.stringify({ error: check.locked ? "Too many setup code attempts. Read the new code on the kiosk screen and try again in a minute." : "Enter the setup code shown on the kiosk screen" })); return; } }
    const pairing = decodePairingKey(input.pairingKey); const config = await pairInstallation({ apiUrl: pairing.apiUrl, code: pairing.code, kioskName: pairing.kioskName, releaseVersion }); await savePairing(config); setupCode.rotate();
    // The new pairing replaces the old installation: delete archived state now.
    void unpairingStore.purgeArchives({ all: true }).catch(() => undefined);
    response.statusCode = 201; response.end(JSON.stringify({ paired: true, kioskName: config.kioskName })); void pollCloud().then(() => cloudPolling?.scheduler.configurationSettled()).then(heartbeat); } catch (error) { response.statusCode = 400; response.end(JSON.stringify({ error: error instanceof Error ? error.message : "Pairing failed" })); } return; }
  if (pathname === "/display/dismiss" && request.method === "POST") {
    const input = await body(request, 1024).catch(() => undefined);
    response.end(JSON.stringify({ dismissed: dismissDisplay(input && typeof input === "object" ? input.updatedAt : undefined) })); return;
  }
  if (pathname === "/identity" && request.method === "POST") {
    const inputGeneration = attendanceInputGeneration;
    try {
      if (!await loadPairing()) throw new Error("Pair this kiosk before submitting an identity");
      const input = await body(request); const requestedMethod = normalizeIdentityMethod(input.method);
      if (requestedMethod !== authenticationMethod || authenticationMethod === "fingerprint") throw new Error("Use the authentication method selected by the Administrator");
      if (!attendanceAllowed()) throw new Error("Return to attendance before submitting an identity");
      if (memberIdMode() && input.confirmed !== true) {
        // Member ID entry asks "Is this you?" before anything is recorded. An unknown ID gets the usual notice below.
        const typed = typeof input.memberId === "string" ? input.memberId.trim() : "";
        if (!typed || typed.length > 100 || /[\u0000-\u001f\u007f]/.test(typed)) throw new Error("Enter a valid member ID");
        const member = findMemberById(await rosterCache.read(), typed);
        if (member) { response.end(JSON.stringify({ confirm: visibleMember(member) })); return; }
      } else if (pinMode()) {
        // Without a PIN, the answer says which step comes next: the PIN keypad, or "You don't have a PIN yet".
        if (input.pin === undefined) { const member = await rosterCache.find(input.memberId); const none = member && !member.pin; response.statusCode = none ? 409 : 400; response.end(JSON.stringify(none ? { error: "This member has no PIN yet.", code: "pin_not_set" } : { error: "Enter your PIN.", code: "pin_required" })); return; }
        const outcome = await recordPinAttendance(input.memberId, input.pin, inputGeneration);
        response.statusCode = outcome.status; response.end(JSON.stringify(outcome.body)); return;
      }
      const observation = await resolveIdentityObservation({ method: authenticationMethod, input, credentials, rosterCache });
      if (!attendanceAllowed() || inputGeneration !== attendanceInputGeneration || requestedMethod !== authenticationMethod) throw new Error("Attendance mode changed. Return to attendance and scan again.");
      if (!identityInput.submit(observation)) { response.statusCode = 429; response.end(JSON.stringify({ error: "Wait for the current identity check to finish" })); return; }
      response.statusCode = 202; response.end(JSON.stringify({ accepted: true }));
    } catch (error) { response.statusCode = 400; response.end(JSON.stringify({ error: error instanceof Error ? error.message : "Identity input was not accepted" })); }
    return;
  }
  if (pathname === "/identity/code" && request.method === "POST") {
    // The body holds a Discord code: it is read, sent to the server once and dropped. Nothing here logs or stores it.
    const inputGeneration = attendanceInputGeneration;
    try {
      if (!await loadPairing()) throw new Error("Pair this kiosk before submitting a code");
      if (!codeMode()) throw new LocalRefusal(409, "This kiosk does not take Discord codes.", "code_not_enabled");
      if (!attendanceAllowed()) throw new Error("Return to attendance before submitting a code");
      const input = await body(request, 1024); const code = normalizeDiscordCode(input?.code);
      if (!code) throw new LocalRefusal(400, "A Discord code is 6 digits.", "invalid_code");
      if (codeScanRunning) throw new LocalRefusal(429, "Wait for the current code check to finish", "code_busy");
      codeScanRunning = true;
      let outcome; try { outcome = await recordCodeAttendance(code, inputGeneration); } finally { codeScanRunning = false; }
      response.statusCode = outcome.status; response.end(JSON.stringify(outcome.body));
    } catch (error) { sendRefusal(response, error, "The code was not accepted"); }
    return;
  }
  if (pathname === "/identity/search" && request.method === "POST") {
    try {
      if (!memberIdMode() || memberSettings.memberLookup !== "search") throw new Error("This kiosk does not use member search");
      if (!attendanceAllowed()) throw new Error("Return to attendance before searching");
      const input = await body(request, 4096); const query = typeof input?.query === "string" ? input.query.slice(0, 100) : "";
      // Matches name, member ID or email; results carry name and member ID only.
      response.end(JSON.stringify({ members: searchMembers(await rosterCache.read(), query, { limit: 6 }) }));
    } catch (error) { response.statusCode = 400; response.end(JSON.stringify({ error: error instanceof Error ? error.message : "Search is unavailable" })); }
    return;
  }
  if (pathname === "/identity/pin-requests" && request.method === "POST") {
    try {
      if (!pinMode()) throw new LocalRefusal(409, "This kiosk does not require a PIN.", "pin_not_required");
      const input = await body(request, 4096); const member = await rosterCache.find(input?.memberId);
      if (!member) throw new LocalRefusal(404, "Member ID not recognized", "unknown_member");
      const result = await pinApi("POST", "/kiosk/pin-requests", { memberId: member.memberId });
      response.statusCode = 201; response.end(JSON.stringify({ request: result.request }));
    } catch (error) { sendRefusal(response, error, "The PIN request could not be sent"); }
    return;
  }
  const pinRequestRoute = /^\/identity\/pin-requests\/([A-Za-z0-9._:-]{1,128})(\/pin)?$/.exec(pathname);
  if (pinRequestRoute && (request.method === "GET" && !pinRequestRoute[2] || request.method === "POST" && pinRequestRoute[2])) {
    const inputGeneration = attendanceInputGeneration;
    try {
      if (!pinMode()) throw new LocalRefusal(409, "This kiosk does not require a PIN.", "pin_not_required");
      const path = `/kiosk/pin-requests/${encodeURIComponent(pinRequestRoute[1])}`;
      if (!pinRequestRoute[2]) { response.end(JSON.stringify({ request: (await pinApi("GET", path)).request })); return; }
      const input = await body(request, 4096);
      if (!validPin(input?.pin)) throw new LocalRefusal(400, "A PIN is 4 to 6 digits.", "invalid_pin");
      const member = await rosterCache.find(input.memberId);
      if (!member) throw new LocalRefusal(404, "Member ID not recognized", "unknown_member");
      await pinApi("POST", `${path}/pin`, { pin: input.pin });
      await pinFailures.forget(member.memberId).catch(() => undefined);
      const config = await loadPairing(); if (config) await refreshRoster(config).catch(() => undefined);
      // The new PIN records this visit straight away.
      const outcome = await recordPinAttendance(member.memberId, input.pin, inputGeneration);
      response.statusCode = outcome.status; response.end(JSON.stringify({ pinSet: true, ...outcome.body }));
    } catch (error) { sendRefusal(response, error, "The PIN could not be saved"); }
    return;
  }
  if (pathname === "/fingerprint-diagnostics" && request.method === "GET") {
    try { await requireNetworkSession(); } catch { response.statusCode = 403; response.end(JSON.stringify({ error: "Unlock local settings before reviewing fingerprint diagnostics" })); return; }
    response.end(JSON.stringify(await fingerprintDiagnostics())); return;
  }
  if (pathname === "/fingerprint-sync" || pathname.startsWith("/fingerprint-sync/")) {
    try { await requireNetworkSession(); } catch { response.statusCode = 403; response.end(JSON.stringify({ error: "Unlock local settings first" })); return; }
    response.statusCode = 410; response.end(JSON.stringify({ error: "Peer sharing has been retired. Use cloud sync diagnostics." })); return;
  }
  if (pathname === "/mappings" && request.method === "GET") { try { await requireNetworkSession(); const current = await mappings.read(), roster = await maintenanceLinkRoster(); response.end(JSON.stringify({ mappings: current, holds: Object.fromEntries(Object.entries(current).map(([slot, mapping]) => [slot, linkReviewReason(mapping, roster)]).filter(([, reason]) => reason)) })); } catch (error) { response.statusCode = 403; response.end(JSON.stringify({ error: error instanceof Error ? error.message : "Mappings unavailable" })); } return; }
  if (pathname === "/mappings" && request.method === "PUT") { try { await requireNetworkSession(); const input = await body(request); const vault = (await loadPairing())?.pairingId ? await vaultController() : undefined; response.end(JSON.stringify({ mappings: await useSensor(async () => { await assertFingerprintMutationAllowed(); return mappings.replaceFromMaintenance(input.mappings ?? {}, { beforeRemove: (slot, mapping) => vault?.suppressLocal(slot, mapping) }); }) })); } catch (error) { response.statusCode = 400; response.end(JSON.stringify({ error: error instanceof Error ? error.message : "Invalid mappings" })); } return; }
  if (/^\/mappings\/\d{1,4}$/.test(pathname) && Number(pathname.split("/")[2]) < r503MaximumCapacity && request.method === "DELETE") { try { await requireNetworkSession(); const slot = pathname.split("/")[2]; const vault = (await loadPairing())?.pairingId ? await vaultController() : undefined; const updated = await useSensor(async () => { await assertFingerprintMutationAllowed(); const current = await mappings.read(); if (current[slot] && vault) await vault.suppressLocal(Number(slot), current[slot]); delete current[slot]; return mappings.replace(current); }); response.end(JSON.stringify({ mappings: updated, sensorTemplateRetained: true })); } catch (error) { response.statusCode = 400; response.end(JSON.stringify({ error: error instanceof Error ? error.message : "Could not remove mapping" })); } return; }
  if (pathname === "/sensor/test" && request.method === "POST") { try { await requireNetworkSession(); if (enrollmentInProgress) { response.statusCode = 409; response.end(JSON.stringify({ error: "Enrollment is using the reader. Wait for it to finish." })); return; } response.end(JSON.stringify(await testSensor())); } catch (error) { response.statusCode = 403; response.end(JSON.stringify({ error: error instanceof Error ? error.message : "Reader test unavailable" })); } return; }
  if (pathname === "/credential-mappings" && request.method === "GET") { try { await requireNetworkSession(); const roster = await maintenanceLinkRoster(); response.end(JSON.stringify({ mappings: (await credentials.list()).map(mapping => { const reason = linkReviewReason(mapping, roster); return reason ? { ...mapping, reason } : mapping; }) })); } catch (error) { response.statusCode = 403; response.end(JSON.stringify({ error: error instanceof Error ? error.message : "Credential mappings unavailable" })); } return; }
  if (pathname === "/credential-mappings" && request.method === "POST") { try { await requireNetworkSession(); const input = await body(request); const member = await rosterCache.find(input.memberId); if (!member) throw new Error("Choose an active roster member"); const mapping = await credentials.add({ method: authenticationMethod, credential: input.credential, memberId: member.memberId, ...(member.rosterId ? { rosterId: member.rosterId } : {}), label: input.label, replaceExisting: input.replaceExisting === true }); response.statusCode = 201; response.end(JSON.stringify({ mapping })); } catch (error) { response.statusCode = 400; response.end(JSON.stringify({ error: error instanceof Error ? error.message : "Credential mapping could not be saved" })); } return; }
  if (/^\/credential-mappings\/[^/]+$/.test(pathname) && request.method === "DELETE") { try { await requireNetworkSession(); const mappingId = decodeURIComponent(pathname.split("/")[2]); const removed = await credentials.remove(mappingId); response.statusCode = removed ? 200 : 404; response.end(JSON.stringify({ removed })); } catch (error) { response.statusCode = 400; response.end(JSON.stringify({ error: error instanceof Error ? error.message : "Credential mapping could not be removed" })); } return; }
  if (pathname === "/network/session" && request.method === "GET") { try { const [access, connection] = await Promise.all([networkPin.status(), network.status()]); response.end(JSON.stringify({ ...access, network: connection })); } catch (error) { response.statusCode = 503; response.end(JSON.stringify({ error: error instanceof Error ? error.message : "Network status unavailable" })); } return; }
  if (pathname === "/network/session" && request.method === "DELETE") { networkPin.close(); response.end(JSON.stringify({ closed: true })); return; }
  if (pathname === "/network/pin" && request.method === "POST") { try { const access = await networkPin.status(); if (access.recovery?.state === "unreadable") throw new Error(networkPinUnreadableError); if (access.configured) throw new Error("The network PIN is already configured"); const input = await body(request); response.statusCode = 201; response.end(JSON.stringify(await networkPin.set(input.pin))); } catch (error) { response.statusCode = 400; response.end(JSON.stringify({ error: error instanceof Error ? error.message : "Could not save network PIN" })); } return; }
  if (pathname === "/network/unlock" && request.method === "POST") { try { const input = await body(request); const result = await networkPin.verify(input.pin); if (result.unreadable) { response.statusCode = 409; response.end(JSON.stringify({ error: networkPinUnreadableError, ...result })); return; } if (!result.authorized) { response.statusCode = result.lockedUntil ? 429 : 401; response.end(JSON.stringify({ error: result.lockedUntil ? `Too many attempts. Try again after ${new Date(result.lockedUntil).toLocaleTimeString()}.` : "Network settings PIN is incorrect", ...result })); return; } response.end(JSON.stringify(result)); } catch (error) { response.statusCode = 400; response.end(JSON.stringify({ error: error instanceof Error ? error.message : "Could not unlock network settings" })); } return; }
  if (pathname === "/network/wifi" && request.method === "GET") { try { await requireNetworkSession(); const networks = await network.wifi(); state.lastWifiScanAt = new Date().toISOString(); response.end(JSON.stringify({ networks })); } catch (error) { response.statusCode = 403; response.end(JSON.stringify({ error: error instanceof Error ? error.message : "Network settings unavailable" })); } return; }
  if (pathname === "/network/connect" && request.method === "POST") { try { await requireNetworkSession(); const input = await body(request); response.end(JSON.stringify({ connected: true, network: await network.connect(input.ssid, input.password) })); } catch (error) { response.statusCode = 400; response.end(JSON.stringify({ error: error instanceof Error ? error.message : "Could not connect to Wi-Fi" })); } return; }
  if (pathname === "/maintenance/session" && request.method === "GET") { response.end(JSON.stringify(await networkPin.status())); return; }
  if (pathname === "/maintenance/members" && request.method === "GET") {
    try { await requireNetworkSession(); } catch { response.statusCode = 403; response.end(JSON.stringify({ error: "Unlock network settings first" })); return; }
    try { const config = await loadPairing(); if (!config) throw new Error("Pair this kiosk before managing authentication"); try { const roster = await refreshRoster(config); response.end(JSON.stringify({ ...roster, members: (roster.members ?? []).map(({ email, pin, pinLockedUntil, ...member }) => member) })); } catch { const members = (await rosterCache.read()).map(visibleMember); if (!members.length) throw new Error("Roster unavailable until this kiosk completes its first sync"); response.end(JSON.stringify({ members, cached: true })); } }
    catch (error) { response.statusCode = 503; response.end(JSON.stringify({ error: error instanceof Error ? error.message : "Roster unavailable" })); } return;
  }
  if ((pathname === "/maintenance/member-pins" || pathname === "/maintenance/member-pins/reset") && request.method === "POST") {
    try { await requireNetworkSession(); } catch { response.statusCode = 403; response.end(JSON.stringify({ error: "Unlock network settings first" })); return; }
    const reset = pathname.endsWith("/reset");
    try {
      if (!pinMode()) throw new LocalRefusal(409, "This kiosk does not require a PIN. Turn on Require PIN on the dashboard's Manage kiosk page.", "pin_not_required");
      const input = await body(request, 4096); const member = await rosterCache.find(input?.memberId);
      if (!member) throw new LocalRefusal(404, "Choose an active roster member.", "unknown_member");
      if (!reset && !validPin(input.pin)) throw new LocalRefusal(400, "A PIN is 4 to 6 digits.", "invalid_pin");
      // Set at the kiosk with its settings PIN: the Operator approved it here. Reset removes the PIN; the member then sets a new one.
      const result = reset ? await pinApi("POST", `/kiosk/pins/${encodeURIComponent(member.memberId)}/reset`, {}) : await pinApi("POST", "/kiosk/pins", { memberId: member.memberId, pin: input.pin });
      await pinFailures.forget(member.memberId).catch(() => undefined);
      const config = await loadPairing(); if (config) await refreshRoster(config).catch(() => undefined);
      response.statusCode = reset ? 200 : 201; response.end(JSON.stringify(reset ? { reset: result.reset === true } : { set: true }));
    } catch (error) { sendRefusal(response, error, reset ? "The PIN could not be reset" : "The PIN could not be set"); }
    return;
  }
  if (pathname === "/sensor/slots" && request.method === "GET") {
    try { await requireNetworkSession(); }
    catch { response.statusCode = 403; response.end(JSON.stringify({ error: "Unlock network settings first" })); return; }
    try {
      if (!sensor) throw new Error("Fingerprint reader is disabled");
      // The page checks slot numbers against the capacity the reader reports (r503.mjs).
      response.end(JSON.stringify(await useSensor(async () => ({ occupiedSlots: await sensor.occupiedSlots(), capacity: await sensor.capacity() }))));
    } catch { response.statusCode = 503; response.end(JSON.stringify({ error: "Cannot verify occupied sensor slots. Test the reader before enrolling." })); }
    return;
  }
  if (pathname === "/enroll" && request.method === "POST") {
    if (dashboardEnrollment.active()) { response.statusCode = 409; response.end(JSON.stringify({ error: "Finish or cancel dashboard enrollment before local enrollment." })); return; }
    if (enrollmentInProgress) { response.statusCode = 409; response.end(JSON.stringify({ error: "Enrollment is already in progress", code: "enrollment_busy" })); return; }
    enrollmentInProgress = true;
    requireFingerRemoval();
    await scanner.suspend("enrollment");
    try {
      await requireNetworkSession();
      if (!sensor) throw new Error("Fingerprint reader is disabled");
      const input = await body(request);
      const memberId = typeof input.memberId === "string" ? input.memberId.trim() : "";
      const slot = Number(input.slot);
      if (!memberId || memberId.length > 100 || /[\u0000-\u001f\u007f]/.test(memberId) || !Number.isInteger(slot) || slot < 0 || slot >= r503MaximumCapacity) throw new Error("Choose a roster member and a sensor slot the reader has");
      const config = await loadPairing();
      if (!config) throw new EnrollmentError("roster_unavailable", "Pair this kiosk before enrolling.", 503);
      const rosterId = await verifyEnrollmentMember(memberId, () => fetchKioskRoster(config, { fetchImpl: (url, options) => fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(8000) }) }));
      const enrollmentVault = await vaultController();
      const result = await enrollFingerprint({ sensor, mappings, withSensor: useSensor, slot, memberId, rosterId, finger: "unspecified", replaceExisting: input.replaceExisting === true, beforeReplace: (slot, mapping) => enrollmentVault.suppressLocal(slot, mapping), onProgress: id => showDisplay(id), isEnrollmentAllowed: async () => {
        const current = await loadPairing();
        if (current?.pairingId !== config.pairingId || current?.kioskId !== config.kioskId) throw new Error("Kiosk pairing changed. Refresh and retry enrollment.");
        await assertFingerprintMutationAllowed(); return true;
      } });
      state.readerOnline = true;
      requireFingerRemoval();
      await showDisplay("enroll_success", { detail: "Lift your finger. Enrollment is saved." });
      // The reader already holds the new template, so a failed report never fails the enrollment.
      const reported = await enrollmentReports.record({ rosterId, pairingId: config.pairingId }).catch(error => { console.warn(`Local enrollment report was not saved: ${error instanceof Error ? error.message : error}`); });
      response.statusCode = 201; response.end(JSON.stringify({ ...result, fingerRemovalRequired: true }));
      void pollFingerprintSync();
      if (reported) void installationActivities.run(() => enrollmentReports.flush(config)).catch(() => undefined);
    } catch (error) {
      await showDisplay("enroll_failure", { detail: error instanceof Error ? error.message : "Try again" });
      response.statusCode = error instanceof EnrollmentError ? error.status : 400;
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : "Fingerprint enrollment failed", ...(error instanceof EnrollmentError ? { code: error.code } : {}) }));
    } finally { enrollmentInProgress = false; scanner.release("enrollment"); await refreshCapturePermission(); }
    return;
  }
  response.statusCode = 404; response.end(JSON.stringify({ error: "Not found" }));
}

const server = createServer(async (request, response) => {
  if (shuttingDown) { response.statusCode = 503; response.end(); return; }
  try {
    await pairingBoundary;
    const pathname = new URL(request.url ?? "/", `http://127.0.0.1:${port}`).pathname;
    const independent = ["/maintenance/unpair", "/maintenance/session", "/network/unlock", "/network/session", "/operator-presence"].includes(pathname)
      || (request.method === "GET" && (pathname === "/" || pathname === "/maintenance" || /\.(?:css|js)$/.test(pathname)));
    if (independent || unpairingBusy || pairingRecovery) await handleRequest(request, response);
    else await installationActivities.run(() => handleRequest(request, response));
  } catch {
    if (!response.writableEnded) { response.statusCode = 500; response.end(JSON.stringify({ error: "Local kiosk operation could not finish" })); }
  }
});

if (process.env.NODE_ENV !== "test") {
  process.once("SIGTERM", () => {
    shuttingDown = true;
    // Only an orderly, drained stop may retain still-live page leases. Crashes,
    // expired leases and boot changes retain the existing manual recovery path.
    const deadline = setTimeout(() => process.exit(1), 10_000);
    void (async () => {
      const closed = new Promise(resolve => server.close(resolve));
      server.closeIdleConnections();
      await scanner.suspend("shutdown");
      await closed;
      await Promise.all([...directAttendanceCommits]);
      // Fold the attendance journal into its snapshot files. Not required for
      // safety (the journal is replayed on start) but keeps an older release,
      // reinstalled after this one, able to read every saved scan.
      if (!unpairingBusy && !pairingRecovery) { await queue.compact().catch(() => undefined); await enrollmentReports.compact().catch(() => undefined); }
      const config = await loadPairing();
      if (config?.pairingId && !unpairingBusy && !pairingRecovery) await presenceRestart.save(operatorPresence.checkpoint(), presenceBinding(config));
      clearTimeout(deadline); process.exit(0);
    })().catch(() => process.exit(1));
  });
  server.listen(port, process.env.LANCERLOGIN_KIOSK_HOST ?? "0.0.0.0", () => console.log(`LancerLogin kiosk service listening on port ${port}`));
  void pairingBoundary.then(async () => { if (pairingRecovery) { scanner.pause(); return; } await installationActivities.run(async () => { await Promise.all([loadPairing(), loadBranding(), loadAuthenticationMethod(), loadFingerprintMatch(), attendanceClock.refresh().catch(() => undefined)]); display = state.paired ? readyDisplay() : kioskState("unpaired"); }); purgeExpiredArchives(); void pollCloud().then(() => cloudPolling?.scheduler.configurationSettled()).then(heartbeat); if (!unpairingBusy && !pairingRecovery) return scanner.start(); }).catch(() => undefined); setInterval(heartbeat, pollIntervals.heartbeatMs).unref(); setInterval(pollCloud, pollIntervals.commandsMs).unref();
  setInterval(() => { void dashboardEnrollment.expire(); void refreshCapturePermission(); void checkFingerRemoval(); }, 250).unref();
  // A Discord code kiosk that lost the cloud shows its backup method. Between heartbeats it asks only whether the server
  // answers (one small request, nothing else), and runs the full heartbeat as soon as it does, so the code entry returns
  // soon after the connection. The heartbeat itself keeps its normal interval however long the kiosk is offline.
  const cloudRecheck = createCloudRecheck({ wanted: () => !shuttingDown && codeMode() && !state.cloudOnline,
    reachable: async () => { const config = await loadPairing(); return Boolean(config) && workerReachable(config, { fetchImpl: boundedCloudFetch }); }, heartbeat });
  setInterval(() => void cloudRecheck.tick(), cloudRecheckMs).unref();
  // Apply attendance retention and keep the journal short even on a quiet kiosk.
  setInterval(() => { void installationActivities.run(() => queue.compact()).catch(() => undefined); void installationActivities.run(() => enrollmentReports.compact()).catch(() => undefined); purgeExpiredArchives(); }, 6 * 60 * 60_000).unref();
}

export { server, network };
