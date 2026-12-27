import { KioskScanReviews } from "./kiosk-scan-reviews";
import { kiosksToUpdate, runKioskUpdates } from "./kiosk-bulk-update";
import { KioskFingerprintMatch } from "./kiosk-fingerprint-match";
import { KioskDebugTools } from "./kiosk-debug-tools";
import { OpenWebKioskOnThisDevice } from "./kiosk-debug-web-kiosk";
import { KioskPossibleWrongMatches } from "./kiosk-possible-wrong-matches";
import { KioskReenrollSuggestions } from "./kiosk-reenroll-suggestions";
import { visiblePoll } from "./visible-poll";
import { AppLink, RouteLink, usePath } from "./router";
import "./mobile-kiosks.css";
import "./web-kiosk-admin.css";
import { FormEvent, useEffect, useRef, useState } from "react";
import { api, ApiError } from "./dashboard-api";
import { dashboardReleaseVersion } from "./hardware-pairing-key";
import { PairKioskDialog } from "./pair-kiosk-dialog";
import { useDashboardLoadingOverlay } from "./loading-overlay";
import { formatVersion, isNewerRelease } from "./update-indicator";
import { hasComparableStableVersions, kioskUpdateTransition } from "./update-release";
import { kioskHonoursRequirePin } from "../../../packages/shared/src/release-policy.mjs";
import { useReleaseCheck } from "./use-release-check";
import { diagnosticUrl } from "./web-update";
import { KioskEnrollmentDialog, type EnrollmentSession } from "./kiosk-enrollment-dialog";
import { KioskPinRequests, kioskPinRequestsCardId } from "./kiosk-pin-requests";
import { pinRequestCountText, usePinRequestCounts } from "./pin-request-counts";
import { KioskFingerprintLinks, fingerprintLinkCountText, fingerprintLinkSummary, kioskFingerprintLinksCardId, type FingerprintLinkReview } from "./kiosk-fingerprint-links";

type Kiosk = { id: string; name: string; active: number; kind?: KioskKind; memberLookup?: MemberLookup; requirePin?: boolean; discordCode?: boolean; discordCodeBackup?: DiscordCodeBackup; lastSeenAt?: string; readerOnline?: number; authenticationMethod?: KioskAuthenticationMethod; configuredAuthenticationMethod?: KioskAuthenticationMethod; releaseVersion?: string; uptimeSeconds?: number; networkType?: "wifi" | "ethernet" | "offline"; networkSignal?: number | null; lastWifiScanAt?: string; pendingEvents?: number; lastSyncAt?: string; errorCategory?: string; scansNeedReview?: number | null; clockConfirmed?: number | null; clockPendingScans?: number | null; reviewSyncFailing?: number | null; weakMatches?: number | null; readerTemplates?: number | null; linkedTemplates?: number | null; storageDiagnostics?: KioskStorageDiagnostics | null; fingerprintLinkReview?: FingerprintLinkReview[] | null; pairedAt: string };
// Local state a Pi kiosk had to repair, from 2.1.0-beta.11. Older kiosks and web kiosks report none.
type KioskSetAside = { count: number; lastAt: string | null };
type KioskStorageDiagnostics = { networkPin?: { state: "restored" | "unreadable"; at: string }; setAside?: { attendance?: KioskSetAside; enrollmentReports?: KioskSetAside } };
type StorageNotice = { key: string; label: string; tone: "warning" | "error"; text: string };
type KioskCommand = "reload_display" | "restart_service" | "reboot" | "reset_network_pin" | "install_latest" | "erase_unlinked_fingerprints";
// Fingerprint links a Pi kiosk holds for review, from 2.1.0; Remove link on Manage kiosk queues remove_fingerprint_link.
const heldLinks = (kiosk?: Kiosk) => kiosk?.kind === "web" ? [] : kiosk?.fingerprintLinkReview ?? [];
type KioskAuthenticationMethod = "fingerprint" | "rfid" | "nfc" | "member_id" | "qr";
type KioskKind = "pi" | "web";
type MemberLookup = "entry" | "search";
// Discord code is a way of identifying at a member_id kiosk; the member lookup and Require PIN are then its backup method.
type DiscordCodeBackup = "offline" | "always";
type Notice = { message: string; tone: "neutral" | "success" | "warning" | "error" };
const authenticationMethodLabels: Record<KioskAuthenticationMethod, string> = { fingerprint: "Fingerprint", rfid: "RFID badge", nfc: "NFC badge", member_id: "Member ID entry", qr: "QR code" };
// Member search is a lookup style of the member_id method; kiosks from before web kiosks report no kind and are Pis.
const methodLabel = (method: KioskAuthenticationMethod, lookup?: MemberLookup, discordCode = false) => method === "member_id" && discordCode ? "Discord code" : method === "member_id" && lookup === "search" ? "Member search" : authenticationMethodLabels[method];
const kindLabel = (kiosk: Kiosk) => kiosk.kind === "web" ? "Web kiosk" : "Raspberry Pi";
// Web kiosks take only these commands; the API refuses the rest.
const webKioskCommands: KioskCommand[] = ["reload_display", "reset_network_pin"];
const identificationWarning = "Without a PIN, anyone can sign in someone else. Use Require PIN or a fingerprint kiosk where that matters.";
// With Discord code on, only the backup method is open to this, and how open depends on when it is offered.
const backupWarnings: Record<DiscordCodeBackup, string> = {
  offline: "Without a PIN, the backup method lets anyone sign in someone else while the kiosk is offline. Use Require PIN for the backup method where that matters.",
  always: "Without a PIN, anyone can skip the code and sign in someone else with the backup method. Use Require PIN for the backup method, or offer the backup only when the kiosk is offline.",
};
// The same notices for a Pi kiosk that must be updated before Require PIN can be turned on: they say so, instead of
// pointing at a checkbox that is disabled. They also describe that checkbox, so they are its reason for being disabled.
const identificationWarningBlocked = "Without a PIN, anyone can sign in someone else. Update this kiosk to use Require PIN, or use a fingerprint kiosk where that matters.";
const backupWarningsBlocked: Record<DiscordCodeBackup, string> = {
  offline: "Without a PIN, the backup method lets anyone sign in someone else while the kiosk is offline. Update this kiosk to use Require PIN for the backup method where that matters.",
  always: "Without a PIN, anyone can skip the code and sign in someone else with the backup method. Update this kiosk to use Require PIN for the backup method, or offer the backup only when the kiosk is offline.",
};

function formatUptime(seconds?: number) {
  if (!Number.isFinite(seconds)) return "—";
  const totalMinutes = Math.floor(Number(seconds) / 60); const days = Math.floor(totalMinutes / 1_440); const hours = Math.floor(totalMinutes % 1_440 / 60); const minutes = totalMinutes % 60;
  return `${days ? `${days}d ` : ""}${hours}h ${minutes}m`;
}

// Rejected scans never make a kiosk degraded. Kiosks from 2.0.0-beta.14 report the causes behind their category, so one
// raised only by unreviewed rejected scans or a failed review upload is ignored; attendance that cannot upload (an
// unconfirmed clock or scans still waiting) and reader faults still count. The API applies the same rule on heartbeat.
function kioskProblem(kiosk: Kiosk) {
  if (!kiosk.errorCategory) return false;
  if (typeof kiosk.clockConfirmed !== "number" || kiosk.errorCategory === "reader") return true;
  return kiosk.clockConfirmed === 0 || Boolean(kiosk.clockPendingScans) || Boolean(kiosk.pendingEvents);
}

function kioskHealth(kiosk?: Kiosk) {
  const online = Boolean(kiosk?.lastSeenAt && Date.now() - Date.parse(kiosk.lastSeenAt) < 90_000);
  const healthy = Boolean(kiosk && online && kiosk.readerOnline && kiosk.networkType !== "offline" && (kiosk.pendingEvents ?? 0) === 0 && !kioskProblem(kiosk));
  const health = !kiosk ? "unpaired" : !online ? "offline" : healthy ? "healthy" : "degraded";
  return { online, health, label: health === "unpaired" ? "Not paired" : health[0].toUpperCase() + health.slice(1) };
}

const scans = (count: number) => `${count} ${count === 1 ? "scan" : "scans"}`;
// Diagnostics rows for repaired local state, shown only while the kiosk reports it.
function storageNotices(diagnostics?: KioskStorageDiagnostics | null): StorageNotice[] {
  const notices: StorageNotice[] = [], time = (value: string) => new Date(value).toLocaleString();
  const pin = diagnostics?.networkPin;
  if (pin?.state === "unreadable") notices.push({ key: "network-pin", label: "Network settings PIN", tone: "error", text: `Unreadable since ${time(pin.at)}. The PIN file and its backup copy on the kiosk are damaged, so nobody can unlock network settings or maintenance there. Use Reset network PIN, then someone at the kiosk sets a new PIN.` });
  else if (pin?.state === "restored") notices.push({ key: "network-pin", label: "Network settings PIN", tone: "warning", text: `Restored from the kiosk's backup copy at ${time(pin.at)}, after the PIN file was found damaged. The PIN did not change.` });
  // Unreadable queue entries the kiosk kept in a side file instead of dropping them; see docs/KIOSK.md.
  for (const [queue, key, label, queueName] of [["attendance", "set-aside-attendance", "Scans set aside", "the waiting queue"], ["enrollmentReports", "set-aside-enrollment-reports", "Enrollment reports set aside", "the enrollment report queue"]] as const) {
    const entry = diagnostics?.setAside?.[queue];
    if (!entry || !(entry.count > 0)) continue;
    notices.push({ key, label, tone: "warning", text: `${entry.count} unreadable ${entry.count === 1 ? "entry" : "entries"} in ${queueName}${entry.lastAt ? `, most recent ${time(entry.lastAt)}` : ""}. ${entry.count === 1 ? "It was" : "They were"} kept on the kiosk for recovery.` });
  }
  return notices;
}
// Why a kiosk reports an issue. Kiosks before 2.0.0-beta.14 send only the category, so they keep the general advice.
// Rejected scans are not an issue here; they are reviewed from Debug tools.
function kioskIssues(kiosk: Kiosk) {
  if (!kioskProblem(kiosk)) return [];
  const issues: string[] = [], detailed = typeof kiosk.clockConfirmed === "number";
  if (!detailed) return [kiosk.errorCategory === "offline_queue" ? "Saved attendance scans are stuck on this kiosk and cannot upload. Check the kiosk's clock and network connection." : kiosk.errorCategory!.replaceAll("_", " ")];
  if (kiosk.clockConfirmed === 0) issues.push("Clock not confirmed. Reconnect the kiosk to the network, or open maintenance on the kiosk to confirm the date and time.");
  if (kiosk.clockPendingScans) issues.push(`${scans(kiosk.clockPendingScans)} saved while the clock was unconfirmed. They upload once the clock is confirmed.`);
  if (kiosk.pendingEvents) issues.push(`${scans(kiosk.pendingEvents)} waiting to upload.`);
  return issues.length ? issues : [kiosk.errorCategory!.replaceAll("_", " ")];
}

const signInLabels: Record<KioskAuthenticationMethod, string> = { fingerprint: "fingerprint", rfid: "badge", nfc: "badge", member_id: "member ID", qr: "QR code" };
// Why Begin enrollment is unavailable for a kiosk, in the order an Admin would fix it; undefined when it is available.
function enrollmentBlocked(kiosk: Kiosk, online: boolean) {
  const configured = kiosk.configuredAuthenticationMethod ?? "fingerprint", reported = kiosk.authenticationMethod ?? "fingerprint";
  if (!online) return "Kiosk offline";
  if (configured !== "fingerprint") return `This kiosk uses ${signInLabels[configured]} sign-in`;
  if (reported !== "fingerprint") return "Waiting for the kiosk to switch to fingerprint sign-in";
  if (!kiosk.readerOnline) return "Fingerprint reader offline";
  return undefined;
}

export function KiosksPage({ role, discordConfigured, walkthroughOpen = false, kioskId, debugMode = false }: { role: "admin" | "operator"; discordConfigured: boolean; walkthroughOpen?: boolean; kioskId?: string; debugMode?: boolean }) {
  const { path, navigate } = usePath();
  const managing = Boolean(kioskId);
  const [kiosks, setKiosks] = useState<Kiosk[]>([]);
  const [bulkUpdating, setBulkUpdating] = useState(false);
  const [walkthroughReady, setWalkthroughReady] = useState(false);
  const [notice, setNotice] = useState<Notice>({ message: "Loading kiosk status…", tone: "neutral" });
  useDashboardLoadingOverlay(notice.message === "Loading kiosk status…", "Loading kiosk status…");
  const [pairing, setPairing] = useState(false);
  const [enrolling, setEnrolling] = useState<{ kiosk: Kiosk; session: EnrollmentSession }>();
  const [enrollmentBusy, setEnrollmentBusy] = useState(false);
  async function beginEnrollment(kiosk: Kiosk) {
    setEnrollmentBusy(true);
    try {
      const { session } = await api<{ session: EnrollmentSession }>(`/admin/kiosks/${encodeURIComponent(kiosk.id)}/enrollment`, { method: "POST" });
      setEnrolling({ kiosk, session });
    } catch (error) { setNotice({ message: (error as Error).message, tone: "error" }); }
    finally { setEnrollmentBusy(false); }
  }
  const [editing, setEditing] = useState<string>();
  const [renameBusy, setRenameBusy] = useState(false);
  const renameInput = useRef<HTMLInputElement>(null);
  const editButtons = useRef<Record<string, HTMLButtonElement | null>>({});
  useEffect(() => { if (editing) renameInput.current?.focus(); }, [editing]);
  const [maintenanceHelp, setMaintenanceHelp] = useState(false);
  const [discordBusy, setDiscordBusy] = useState(false);
  const [discordMessageUrl, setDiscordMessageUrl] = useState<string>();
  const [name, setName] = useState("");
  const [selectedKioskId, setSelectedKioskId] = useState<string>();
  const [authenticationMethod, setAuthenticationMethod] = useState<KioskAuthenticationMethod>("fingerprint");
  const [memberLookup, setMemberLookup] = useState<MemberLookup>("entry");
  const [requirePin, setRequirePin] = useState(false);
  const [discordCode, setDiscordCode] = useState(false);
  const [discordCodeBackup, setDiscordCodeBackup] = useState<DiscordCodeBackup>("offline");
  const [authenticationBusy, setAuthenticationBusy] = useState(false);
  const release = useReleaseCheck();
  const pinRequests = usePinRequestCounts();
  const latestRelease = formatVersion(release.release?.tag_name);

  // The last notice Update all showed. The 30-second refresh leaves it on screen, so a run's progress and its result,
  // which names the kiosks it did not start, stay visible however long the run takes; any other notice clears as before.
  const bulkNotice = useRef("");
  async function load({ preserveNotice = false }: { preserveNotice?: boolean } = {}) {
    const hardware = await api<{ kiosks: Kiosk[] }>("/admin/kiosks");
    setKiosks(hardware.kiosks); setWalkthroughReady(true);
    if (!preserveNotice) setNotice((current) => current.message && current.message === bulkNotice.current ? current : { message: "", tone: "neutral" });
  }
  useEffect(() => {
    setWalkthroughReady(false);
    return visiblePoll(() => load(), 30_000, (error) => setNotice({ message: error.message, tone: "error" }), true);
  }, [role]);
  const activeKiosks = kiosks.filter((kiosk) => kiosk.active === 1);
  const paired = kioskId ? activeKiosks.find((kiosk) => kiosk.id === kioskId) : activeKiosks.find((kiosk) => kiosk.id === selectedKioskId) ?? activeKiosks[0];
  useEffect(() => {
    if (!activeKiosks.length) setSelectedKioskId(undefined);
    else if (!selectedKioskId || !activeKiosks.some((kiosk) => kiosk.id === selectedKioskId)) setSelectedKioskId(activeKiosks[0]!.id);
  }, [kiosks, selectedKioskId]);
  const example = walkthroughOpen && !paired && !managing;
  const active: Kiosk | undefined = paired ?? (example ? {
    id: "walkthrough-example", name: "Example kiosk", active: 1, readerOnline: 1, authenticationMethod: "fingerprint",
    networkType: "wifi", networkSignal: 90, pendingEvents: 0, uptimeSeconds: 7200,
    pairedAt: "2026-01-01T12:00:00Z", lastSeenAt: new Date().toISOString(), lastSyncAt: new Date().toISOString(), releaseVersion: dashboardReleaseVersion,
  } : undefined);
  const health = kioskHealth(active);
  const issues = active && health.online ? kioskIssues(active) : [];
  // Fingerprints the reader stores that no member is linked to; only kiosks from 2.0.0-beta.14 report the counts.
  const unlinkedTemplates = typeof active?.readerTemplates === "number" && typeof active.linkedTemplates === "number" ? Math.max(0, active.readerTemplates - active.linkedTemplates) : 0;
  const { online } = health;
  const configuredAuthenticationMethod = active?.configuredAuthenticationMethod ?? "fingerprint";
  const configuredMemberLookup: MemberLookup = active?.memberLookup === "search" ? "search" : "entry";
  const web = active?.kind === "web";
  const storage = web ? [] : storageNotices(active?.storageDiagnostics);
  // Require PIN applies only to member ID kiosks; the API reports it as off for every other method.
  const configuredRequirePin = configuredAuthenticationMethod === "member_id" && active?.requirePin === true;
  // A Pi kiosk from before member PINs would ignore Require PIN and record nothing, so it cannot be turned on there until
  // the kiosk is updated; the API refuses it too. A kiosk that already has it on keeps the control, so it can be turned off.
  const requirePinBlocked = Boolean(active) && !example && !configuredRequirePin && !kioskHonoursRequirePin(active!.kind, active!.releaseVersion);
  // Discord code applies only to member ID kiosks too. A Worker from before Discord codes reports neither field.
  const configuredDiscordCode = configuredAuthenticationMethod === "member_id" && active?.discordCode === true;
  const configuredDiscordCodeBackup: DiscordCodeBackup = active?.discordCodeBackup === "always" ? "always" : "offline";
  useEffect(() => {
    setAuthenticationMethod(configuredAuthenticationMethod); setMemberLookup(configuredMemberLookup); setRequirePin(configuredRequirePin);
    setDiscordCode(configuredDiscordCode); setDiscordCodeBackup(configuredDiscordCodeBackup);
  }, [active?.id, configuredAuthenticationMethod, configuredMemberLookup, configuredRequirePin, configuredDiscordCode, configuredDiscordCodeBackup]);
  const codeSelected = authenticationMethod === "member_id" && discordCode;
  const identificationUnchanged = authenticationMethod === configuredAuthenticationMethod && (authenticationMethod !== "member_id"
    || memberLookup === configuredMemberLookup && requirePin === configuredRequirePin && discordCode === configuredDiscordCode && (!discordCode || discordCodeBackup === configuredDiscordCodeBackup));
  const activeAuthenticationMethod = active?.authenticationMethod ?? "fingerprint";
  const enrollmentReason = active ? enrollmentBlocked(active, online) : undefined;
  const releaseCurrent = Boolean(release.fresh && hasComparableStableVersions(release.release, active?.releaseVersion ?? "") && !isNewerRelease(latestRelease, active!.releaseVersion!));

  function cancelRename() { const id = editing; setEditing(undefined); if (id) editButtons.current[id]?.focus(); }
  async function rename(event: FormEvent) {
    event.preventDefault(); if (!editing || example || renameBusy) return;
    const id = editing; setRenameBusy(true);
    try { await api(`/admin/kiosks/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ name }) }); cancelRename(); setNotice({ message: "Kiosk renamed.", tone: "success" }); await load({ preserveNotice: true }); }
    catch (error) { setNotice({ message: (error as Error).message, tone: "error" }); }
    finally { setRenameBusy(false); }
  }
  /** Update all kiosks: one at a time, each only once the one before reports the new release. */
  const bulkTargets = role === "admin" && !example && release.fresh && !release.checking ? kiosksToUpdate(kiosks, (installed) => kioskUpdateTransition(release.release, installed)) : [];
  async function updateAllKiosks() {
    if (bulkUpdating || bulkTargets.length < 2) return;
    const targets = bulkTargets;
    if (!window.confirm(`Update ${targets.length} kiosks to ${latestRelease}, one at a time? Each kiosk restarts and cannot take attendance for a few minutes while it updates. Keep this page open until it finishes.`)) return;
    const show = (next: Notice) => { bulkNotice.current = next.message; setNotice(next); };
    setBulkUpdating(true);
    try {
      const result = await runKioskUpdates({
        targets,
        send: async (kiosk) => { await api(`/admin/kiosks/${encodeURIComponent(kiosk.id)}/commands`, { method: "POST", body: JSON.stringify({ command: "install_latest" }) }); },
        read: async () => { const hardware = await api<{ kiosks: Kiosk[] }>("/admin/kiosks"); setKiosks(hardware.kiosks); return hardware.kiosks; },
        done: (kiosk) => kioskUpdateTransition(release.release, kiosk.releaseVersion ?? "") === "current",
        onProgress: (index, kiosk) => show({ message: `Updating kiosk ${index + 1} of ${targets.length}: ${kiosk.name}. The next one starts when it is back on ${latestRelease}.`, tone: "neutral" }),
      });
      const done = result.updated.length ? `Updated ${result.updated.join(", ")}. ` : "";
      show(result.stopped
        ? { message: `${done}Update all stopped at ${result.stopped.name}: ${result.stopped.reason}${result.remaining.length ? ` Not started: ${result.remaining.join(", ")}.` : ""}`, tone: "error" }
        : { message: `${done}Every kiosk is on ${latestRelease}.`, tone: "success" });
      await load({ preserveNotice: true }).catch(() => undefined);
    } finally { setBulkUpdating(false); }
  }
  async function retire() { if (!active || example || !window.confirm(`Retire ${active.name}? Its credential will stop working, but its history will remain.`)) return; try { await api(`/admin/kiosks/${encodeURIComponent(active.id)}`, { method: "DELETE", body: JSON.stringify({ confirmation: "RETIRE KIOSK" }) }); setNotice({ message: "Kiosk retired. Other active kiosks continue working.", tone: "success" }); await load({ preserveNotice: true }); } catch (error) { setNotice({ message: (error as Error).message, tone: "error" }); } }
  async function command(type: KioskCommand, label: string, confirmation?: string) { if (!active || example || active.kind === "web" && !webKioskCommands.includes(type) || type === "install_latest" && (!release.fresh || release.checking || !["upgrade", "replace-development"].includes(kioskUpdateTransition(release.release, active.releaseVersion ?? ""))) || confirmation && !window.confirm(confirmation)) return; if (type === "install_latest" && kioskUpdateTransition(release.release, active.releaseVersion ?? "") === "replace-development" && !window.confirm(`Replace development build ${active.releaseVersion} with verified official release ${latestRelease}? Development-only changes may be removed.`)) return; try { await api(`/admin/kiosks/${encodeURIComponent(active.id)}/commands`, { method: "POST", body: JSON.stringify({ command: type, ...(type === "install_latest" && kioskUpdateTransition(release.release, active.releaseVersion ?? "") === "replace-development" ? { replaceDevelopmentBuild: true } : {}) }) }); setNotice({ message: `${label} queued. The kiosk normally receives it within ${active.kind === "web" ? "ten" : "five"} seconds.`, tone: "success" }); } catch (error) { /* A release check GitHub refused or could not answer is not a kiosk fault, so it is a warning. */ setNotice({ message: (error as Error).message, tone: error instanceof ApiError && error.code?.startsWith("kiosk_release_") ? "warning" : "error" }); } }
  async function saveAuthenticationMethod(event: FormEvent) { event.preventDefault(); if (!active || example || authenticationBusy) return; setAuthenticationBusy(true); try { await api(`/admin/kiosks/${encodeURIComponent(active.id)}/authentication-method`, { method: "PATCH", body: JSON.stringify({ authenticationMethod: web ? "member_id" : authenticationMethod, ...(authenticationMethod === "member_id" ? { memberLookup, requirePin, discordCode, ...(discordCode ? { discordCodeBackup } : {}) } : {}) }) }); setNotice({ message: `${methodLabel(authenticationMethod, memberLookup, discordCode)}${authenticationMethod === "member_id" && requirePin ? codeSelected ? " with Require PIN for the backup method" : " with Require PIN" : ""} selected for ${active.name}. It will use this method after its next sync.`, tone: "success" }); await load({ preserveNotice: true }); } catch (error) { setNotice({ message: (error as Error).message, tone: "error" }); } finally { setAuthenticationBusy(false); } }
  async function syncDiscordStatus() {
    if (example) return;
    setDiscordBusy(true); setNotice({ message: "Syncing kiosk health to Discord…", tone: "neutral" });
    try {
      const result = await api<{ changed: boolean; messageUrl?: string }>("/discord/kiosk-status", { method: "POST", body: JSON.stringify({}) });
      setDiscordMessageUrl(result.messageUrl);
      setNotice({ message: result.changed ? "Persistent Discord kiosk status updated." : "Persistent Discord kiosk status is already current.", tone: "success" });
    } catch (error) { setNotice({ message: (error as Error).message, tone: "error" }); }
    finally { setDiscordBusy(false); }
  }

  const controlsDisabled = example || authenticationBusy;
  // Shown under the choice of Discord code, for web and Pi kiosks alike: which lookup backs it up, and when.
  const codeBackupFields = codeSelected && <>
    <div className="kiosk-lookup-field"><label htmlFor="kiosk-code-backup-method">Backup method</label><select id="kiosk-code-backup-method" className="ui-native-select" value={memberLookup} disabled={controlsDisabled} onChange={(event) => setMemberLookup(event.target.value as MemberLookup)}><option value="entry">Member ID</option><option value="search">Member search</option></select></div>
    <div className="kiosk-lookup-field"><label htmlFor="kiosk-code-backup-offer">Offer the backup</label><select id="kiosk-code-backup-offer" className="ui-native-select" value={discordCodeBackup} disabled={controlsDisabled} onChange={(event) => setDiscordCodeBackup(event.target.value as DiscordCodeBackup)}><option value="offline">Only when the kiosk is offline</option><option value="always">Any time</option></select></div>
  </>;
  const saveMethodButton = <button className="ui-button ui-button--primary" type="submit" disabled={example || authenticationBusy || identificationUnchanged}>{authenticationBusy ? "Saving…" : "Save method"}</button>;
  return <section className="page-stack" aria-labelledby="kiosks-title" data-walkthrough-page="kiosks" data-walkthrough-ready={walkthroughReady ? "true" : undefined} tabIndex={-1}>
    <div className="page-intro">{managing && <RouteLink className="kiosk-back-link" href="/kiosks" currentPath={path} navigate={navigate}>← Kiosks</RouteLink>}<h1 id="kiosks-title">{managing ? "Manage kiosk" : "Kiosks"}</h1>{managing && active && <div className="kiosk-state"><strong>{active.name}</strong><span className="status-pill ui-status" data-tone={health.health === "healthy" ? "success" : health.health === "degraded" ? "warning" : "error"}>{health.label}</span></div>}</div>
    {managing && paired && <KioskPinRequests key={paired.id} kioskId={paired.id} onNotice={(message, tone) => setNotice({ message, tone })} />}
    {managing && paired && <KioskFingerprintLinks key={`links-${paired.id}`} kioskId={paired.id} kioskName={paired.name} links={heldLinks(paired)} reportedAt={paired.lastSeenAt} canRemove={role === "admin"} onNotice={(message, tone) => setNotice({ message, tone })} onQueued={() => void load({ preserveNotice: true }).catch(() => undefined)} />}
    {notice.message && <p className="setup-status ui-status kiosk-notice" data-tone={notice.tone} role={notice.tone === "error" ? "alert" : "status"}>{notice.message}</p>}
    <div className="kiosk-grid">
      <article className="task-card kiosk-device-card">
        {!managing && <div className="kiosk-card-heading" data-walkthrough="kiosk-pairing"><div><h2>Kiosks</h2>{activeKiosks.length > 0 && <p>{activeKiosks.length} active {activeKiosks.length === 1 ? "device" : "devices"}</p>}</div>{role === "admin" && <div className="kiosk-heading-actions">{(bulkTargets.length > 1 || bulkUpdating) && <button className="ui-button" type="button" disabled={bulkUpdating} onClick={() => void updateAllKiosks()}>{bulkUpdating ? "Updating kiosks…" : `Update all kiosks (${bulkTargets.length})`}</button>}<button className="primary-button" type="button" onClick={() => setPairing(true)}>Add kiosk</button></div>}</div>}
        {example && <p className="ui-status" data-tone="neutral">Example kiosk for this walkthrough. No device is paired; these management controls are disabled.</p>}
        {active && !managing && <div className="kiosk-device-switcher" role="group" aria-label="Active kiosks">{(example ? [active] : activeKiosks).map((kiosk) => {
          const state = kioskHealth(kiosk);
          // Waiting PIN requests at this kiosk, for Admins and Operators; the count links to its Manage page.
          const waiting = !example && (role === "admin" || role === "operator") ? pinRequests.kiosks[kiosk.id] ?? 0 : 0;
          return <div className="kiosk-device-option" key={kiosk.id} data-selected={active?.id === kiosk.id ? "true" : undefined}>
            <div className="kiosk-device-row" data-walkthrough={active?.id === kiosk.id ? "kiosk-status" : undefined}>
              <button className="ui-button kiosk-device-select" type="button" disabled={example} aria-pressed={active?.id === kiosk.id} onClick={() => { setSelectedKioskId(kiosk.id); setEditing(undefined); setMaintenanceHelp(false); }}><span className="kiosk-device-name"><strong>{kiosk.name}</strong><small className="kiosk-kind">{kindLabel(kiosk)}</small></span><span className="status-pill ui-status" data-tone={state.health === "healthy" ? "success" : state.health === "degraded" ? "warning" : "error"}>{state.label}</span></button>
              {!example && heldLinks(kiosk).length > 0 && <AppLink className="status-pill ui-status kiosk-pin-request-count kiosk-fingerprint-link-count" data-tone="warning" href={`/kiosks/${encodeURIComponent(kiosk.id)}/manage#${kioskFingerprintLinksCardId}`} navigate={navigate} aria-label={`${fingerprintLinkCountText(heldLinks(kiosk).length)} on ${kiosk.name}. Open ${heldLinks(kiosk).length === 1 ? "it" : "them"}.`}>{fingerprintLinkCountText(heldLinks(kiosk).length)}</AppLink>}
              {waiting > 0 && <AppLink className="status-pill ui-status kiosk-pin-request-count" data-tone="warning" href={`/kiosks/${encodeURIComponent(kiosk.id)}/manage#${kioskPinRequestsCardId}`} navigate={navigate} aria-label={`${pinRequestCountText(waiting)} waiting at ${kiosk.name}. Open ${waiting === 1 ? "it" : "them"}.`}>{pinRequestCountText(waiting)}</AppLink>}
            </div>
          </div>;
        })}</div>}
        {!active && <p data-walkthrough="kiosk-status">{managing ? "This kiosk is unavailable or retired." : "No kiosk paired"}</p>}

        {active ? <div className={managing ? undefined : "kiosk-selected-panel"} role={managing ? undefined : "group"} aria-labelledby={managing ? undefined : "kiosk-selected-name"}>
          {!managing && <div className="kiosk-selected-heading"><h3 id="kiosk-selected-name">{active.name}</h3>{role === "admin" && <button className="ui-button kiosk-edit-button" type="button" aria-label={`Rename ${active.name}`} title={`Rename ${active.name}`} disabled={example || renameBusy} data-walkthrough="kiosk-rename" ref={element => { editButtons.current[active.id] = element; }} onClick={() => { setName(active.name); setEditing(active.id); }}><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="m16 3 5 5-12 12-6 1 1-6Z M14 5l5 5" /></svg></button>}</div>}
          {!managing && editing === active.id && <form className="kiosk-rename-form ui-form" onSubmit={event => void rename(event)} onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); cancelRename(); } }}><label htmlFor="kiosk-device-name">Device name</label><input className="ui-control" id="kiosk-device-name" ref={renameInput} required maxLength={80} value={name} disabled={renameBusy} onChange={event => setName(event.target.value)} /><div className="kiosk-rename-actions"><button className="ui-button ui-button--primary" type="submit" disabled={renameBusy}>{renameBusy ? "Saving..." : "Save name"}</button><button className="ui-button" type="button" disabled={renameBusy} onClick={cancelRename}>Cancel</button></div></form>}
          <dl className="kiosk-diagnostics kiosk-summary" data-walkthrough="kiosk-diagnostics">{/* The list already shows each kiosk's kind on its card. */}{managing && <div><dt>Kind</dt><dd>{kindLabel(active)}</dd></div>}<div><dt>Authentication</dt><dd>{configuredAuthenticationMethod === activeAuthenticationMethod ? methodLabel(activeAuthenticationMethod, configuredMemberLookup, configuredDiscordCode) : authenticationMethodLabels[activeAuthenticationMethod]}{configuredAuthenticationMethod !== activeAuthenticationMethod && <small>{methodLabel(configuredAuthenticationMethod, configuredMemberLookup, configuredDiscordCode)} configured - waiting for kiosk sync</small>}</dd></div>{configuredDiscordCode && <div><dt>Backup method</dt><dd>{methodLabel("member_id", configuredMemberLookup)}<small>{configuredDiscordCodeBackup === "always" ? "Offered any time" : "Offered only when the kiosk is offline"}</small></dd></div>}{configuredAuthenticationMethod === "member_id" && <div><dt>Require PIN</dt><dd>{configuredRequirePin ? "On" : "Off"}</dd></div>}<div><dt>{activeAuthenticationMethod === "fingerprint" ? "Fingerprint reader" : "Input service"}</dt><dd>{active.readerOnline ? "Online" : "Offline"}</dd></div><div><dt>Installed release</dt><dd>{active.releaseVersion ?? "Unknown"}</dd></div>{!web && <div><dt>Latest release</dt><dd>{example ? <>{dashboardReleaseVersion}<small>Up to date</small></> : <>{latestRelease || "Unavailable"}{release.channel === "stable" || release.channel === "beta" ? <small>{release.channel === "beta" ? "Beta track" : "Stable track"}</small> : null}{!release.fresh && latestRelease ? <small>Previously checked; confirmation required</small> : release.fresh && kioskUpdateTransition(release.release, active.releaseVersion ?? "") === "replace-development" ? <small>Replace development build with confirmation</small> : release.fresh && hasComparableStableVersions(release.release, active.releaseVersion ?? "") ? <small>{releaseCurrent ? "Up to date" : "Update available"}</small> : null}</>}</dd></div>}{issues.length > 0 && <div className="kiosk-diagnostic-error"><dt>Needs attention</dt><dd>{issues.length === 1 ? issues[0] : <ul className="kiosk-issues">{issues.map(issue => <li key={issue}>{issue}</li>)}</ul>}</dd></div>}{!managing && heldLinks(active).length > 0 && <div className="kiosk-diagnostic-warning" data-diagnostic="fingerprint-links"><dt>{issues.length ? "Fingerprint links" : "Needs attention"}</dt><dd>{fingerprintLinkSummary(heldLinks(active).length)}</dd></div>}</dl>
          {!managing && (role === "admin" && !web || !example) && <div className="kiosk-card-actions">{role === "admin" && !web && <div className="kiosk-enrollment-action"><button className="ui-button ui-button--primary kiosk-enrollment-button" type="button" disabled={example || enrollmentBusy || Boolean(enrollmentReason)} aria-describedby={enrollmentReason && !example ? "kiosk-enrollment-reason" : undefined} onClick={() => void beginEnrollment(active)}>Begin enrollment</button>{enrollmentReason && !example && <small id="kiosk-enrollment-reason">{enrollmentReason}</small>}</div>}{!example && <RouteLink className="ui-button kiosk-manage-link" href={`/kiosks/${encodeURIComponent(active.id)}/manage`} currentPath={path} navigate={navigate}>Manage kiosk</RouteLink>}</div>}
          {(managing || walkthroughOpen) && <details className="kiosk-management-section" open={walkthroughOpen || undefined}><summary>Diagnostics</summary><dl className="kiosk-diagnostics">{/* A web kiosk reports no network type, Wi-Fi scan or uptime, so those rows are for Pi kiosks only. */}{!web && <><div><dt>Network</dt><dd>{active.networkType === "wifi" ? `Wi-Fi${active.networkSignal !== null && active.networkSignal !== undefined ? ` · ${active.networkSignal}% signal` : ""}` : active.networkType === "ethernet" ? "Ethernet" : active.networkType === "offline" ? "Offline" : "Unavailable"}</dd></div><div><dt>Last Wi-Fi scan</dt><dd>{active.lastWifiScanAt ? new Date(active.lastWifiScanAt).toLocaleString() : "Never"}</dd></div><div><dt>Uptime</dt><dd>{formatUptime(active.uptimeSeconds)}</dd></div></>}<div><dt>Pending scans</dt><dd>{active.pendingEvents ?? 0}</dd></div>{storage.map(notice => <div key={notice.key} className={`kiosk-diagnostic-${notice.tone}`} data-diagnostic={notice.key}><dt>{notice.label}</dt><dd>{notice.text}</dd></div>)}{typeof active.readerTemplates === "number" && typeof active.linkedTemplates === "number" && <div><dt>Reader fingerprints</dt><dd>{active.readerTemplates} of 200 stored<small>{active.linkedTemplates} linked to members{unlinkedTemplates ? `, ${unlinkedTemplates} unlinked` : ""}</small></dd></div>}{debugMode && typeof active.weakMatches === "number" && <div><dt>Weak matches asked to rescan</dt><dd>{active.weakMatches}<small>Since the kiosk last started</small></dd></div>}<div><dt>Last successful sync</dt><dd>{active.lastSyncAt ? new Date(active.lastSyncAt).toLocaleString() : "Never"}</dd></div><div><dt>Last heartbeat</dt><dd>{active.lastSeenAt ? new Date(active.lastSeenAt).toLocaleString() : "Never"}</dd></div><div><dt>Paired</dt><dd>{new Date(active.pairedAt).toLocaleString()}</dd></div></dl></details>}
          {role === "admin" && !web && (example || !releaseCurrent) && <div className="kiosk-update-action"><button className="primary-button" type="button" data-walkthrough="kiosk-update" disabled={example || !online || release.checking || !release.fresh || !["upgrade", "replace-development"].includes(kioskUpdateTransition(release.release, active.releaseVersion ?? ""))} onClick={() => void command("install_latest", "Kiosk update")}>Update kiosk</button></div>}
          {role === "admin" && (managing || walkthroughOpen) && <>
            <details className="kiosk-management-section" open={walkthroughOpen || undefined}><summary>Identification</summary>
            <form className={`kiosk-authentication-form ui-form${web ? " kiosk-authentication-form--web" : ""}`} onSubmit={(event) => void saveAuthenticationMethod(event)}>
              {web ? <fieldset className="kiosk-identification-choice" disabled={example || authenticationBusy}><legend>How members identify themselves</legend>
                <label><input type="radio" name="kiosk-member-lookup" aria-labelledby="kiosk-member-lookup-code" aria-describedby="kiosk-member-lookup-code-detail" checked={discordCode} onChange={() => setDiscordCode(true)} /><span><strong id="kiosk-member-lookup-code">Discord code</strong><small id="kiosk-member-lookup-code-detail">Members run /code in Discord and type the 6-digit code. Needs a network connection.</small></span></label>
                <label><input type="radio" name="kiosk-member-lookup" aria-labelledby="kiosk-member-lookup-entry" aria-describedby="kiosk-member-lookup-entry-detail" checked={!discordCode && memberLookup === "entry"} onChange={() => { setDiscordCode(false); setMemberLookup("entry"); }} /><span><strong id="kiosk-member-lookup-entry">Member ID</strong><small id="kiosk-member-lookup-entry-detail">Type a member ID on a keypad, then confirm the name.</small></span></label>
                <label><input type="radio" name="kiosk-member-lookup" aria-labelledby="kiosk-member-lookup-search" aria-describedby="kiosk-member-lookup-search-detail" checked={!discordCode && memberLookup === "search"} onChange={() => { setDiscordCode(false); setMemberLookup("search"); }} /><span><strong id="kiosk-member-lookup-search">Member search</strong><small id="kiosk-member-lookup-search-detail">Search by name, ID or email, then tap and confirm. Only names and IDs are shown.</small></span></label>
              </fieldset> : <><label htmlFor="kiosk-authentication-method">Authentication method for selected kiosk</label><select id="kiosk-authentication-method" className="ui-native-select" value={authenticationMethod} disabled={example || authenticationBusy} onChange={(event) => setAuthenticationMethod(event.target.value as KioskAuthenticationMethod)}><option value="fingerprint">Fingerprint</option><option value="rfid">RFID badge</option><option value="nfc">NFC badge</option><option value="member_id">Member ID entry</option><option value="qr">QR code</option></select></>}
              {!web && saveMethodButton}
              {!web && authenticationMethod === "member_id" && <div className="kiosk-lookup-field"><label htmlFor="kiosk-member-lookup">Member lookup</label><select id="kiosk-member-lookup" className="ui-native-select" value={discordCode ? "discord_code" : memberLookup} disabled={example || authenticationBusy} onChange={(event) => { const code = event.target.value === "discord_code"; setDiscordCode(code); if (!code) setMemberLookup(event.target.value as MemberLookup); }}><option value="entry">Member ID entry</option><option value="search">Member search</option><option value="discord_code">Discord code</option></select></div>}
              {codeBackupFields}
              {authenticationMethod === "member_id" && <label className="checkbox-field kiosk-require-pin"><input className="ui-checkbox" type="checkbox" aria-labelledby="kiosk-require-pin-label" aria-describedby={requirePinBlocked && !requirePin ? "kiosk-require-pin-detail kiosk-require-pin-warning" : "kiosk-require-pin-detail"} checked={requirePin} disabled={example || authenticationBusy || requirePinBlocked} onChange={(event) => setRequirePin(event.target.checked)} /><span><strong id="kiosk-require-pin-label">{codeSelected ? "Require PIN for the backup method" : "Require PIN"}</strong><small id="kiosk-require-pin-detail">Members enter a 4 to 6 digit PIN after confirming their name.</small></span></label>}
              {authenticationMethod === "member_id" && !requirePin && <div className="warning-callout" id="kiosk-require-pin-warning">{codeSelected ? (requirePinBlocked ? backupWarningsBlocked : backupWarnings)[discordCodeBackup] : requirePinBlocked ? identificationWarningBlocked : identificationWarning}</div>}
              {web && saveMethodButton}
              <p>{web ? `Applies to ${active.name}. Web kiosks identify members by Discord code, member ID or member search.` : `Applies to ${active.name}. Badge and QR mappings stay local. Fingerprint recovery is in Settings.`}</p></form>
              {!web && <button type="button" disabled={example} data-walkthrough="kiosk-fingerprints" onClick={() => setMaintenanceHelp((value) => !value)}>Authentication maintenance</button>}
            {!web && maintenanceHelp && <div className="settings-callout kiosk-maintenance"><div><strong>Open maintenance on the kiosk</strong><p>Press and hold the organization name or logo for three seconds, then enter the local settings PIN. Fingerprints stay inside the sensor unless installation cloud storage is enabled. Cloud storage uses a server-managed encryption key and automatic transfers to paired kiosks. Badge and QR credentials are transformed and mapped only in owner-protected local kiosk storage.</p></div></div>}
            </details>
            <details className="kiosk-management-section" open={walkthroughOpen || undefined}><summary>Device maintenance</summary>
            <div className="kiosk-actions" data-walkthrough="kiosk-actions">

              <button type="button" disabled={example} data-walkthrough="kiosk-reload" onClick={() => void command("reload_display", "Display reload")}>Reload display</button>
              {!web && <>
              <button type="button" disabled={example} data-walkthrough="kiosk-restart" onClick={() => void command("restart_service", "Software restart")}>Restart software</button>
              <button type="button" disabled={example} data-walkthrough="kiosk-reboot" onClick={() => void command("reboot", "Device reboot", `Reboot ${active.name}? Attendance scanning will pause while the Pi restarts.`)}>Reboot Pi</button>
              {unlinkedTemplates > 0 && <button type="button" disabled={example} onClick={() => void command("erase_unlinked_fingerprints", "Unlinked fingerprint erase", `Erase up to ${unlinkedTemplates} fingerprints stored on ${active.name}'s reader that no member is linked to? These are retired or replaced fingerprints and cannot be recovered. Linked fingerprints are kept, and scanning pauses for a few seconds.`)}>Erase unlinked fingerprints</button>}
              </>}
              {web ? <button type="button" disabled={example} data-walkthrough="kiosk-network-pin" onClick={() => void command("reset_network_pin", "Settings PIN reset", `Reset the settings PIN on ${active.name}? The next person to open maintenance on the kiosk chooses a new PIN.`)}>Reset settings PIN</button> : <button type="button" disabled={example} data-walkthrough="kiosk-network-pin" onClick={() => void command("reset_network_pin", "Network PIN reset", `Reset the local settings PIN on ${active.name}? Anyone at the kiosk can then create a new PIN.`)}>Reset network PIN</button>}


              {discordConfigured && <button type="button" disabled={example || discordBusy} onClick={() => void syncDiscordStatus()}>{discordBusy ? "Syncing…" : "Sync Discord status"}</button>}
              {discordConfigured && diagnosticUrl(discordMessageUrl) && <a className="secondary-button action-link" href={diagnosticUrl(discordMessageUrl)} target="_blank" rel="noreferrer">View Discord status message</a>}
            </div>
            </details>
            <details className="kiosk-management-section" open={walkthroughOpen || undefined}><summary>Retire kiosk</summary><button className="danger-button" type="button" disabled={example} data-walkthrough="kiosk-retire" onClick={() => void retire()}>Retire kiosk</button></details>
          </>}
        </div> : !managing && <p>Pair a Raspberry Pi or a web kiosk to begin unattended attendance. Fingerprint is the default on a Pi, and an Admin can select another authentication method after pairing.</p>}
      </article>
    </div>
    {role === "admin" && !managing && debugMode && <KioskDebugTools>
      <OpenWebKioskOnThisDevice onPaired={() => void load({ preserveNotice: true })} />
      <KioskScanReviews uploadFailures={activeKiosks.filter(kiosk => kiosk.reviewSyncFailing && kioskHealth(kiosk).online).map(kiosk => kiosk.name)} />
      <KioskFingerprintMatch />
      <KioskPossibleWrongMatches />
      <KioskReenrollSuggestions role={role} />
    </KioskDebugTools>}
    {pairing && <PairKioskDialog onClose={() => setPairing(false)} onPaired={load} />}
    {enrolling && <KioskEnrollmentDialog kiosk={enrolling.kiosk} initial={enrolling.session} onClose={() => setEnrolling(undefined)} />}
  </section>;
}
