import { visiblePoll } from "./visible-poll";
import { useEffect, useRef, useState } from "react";
import { isNewerRelease } from "./update-indicator";
import { useDashboardLoadingOverlay } from "./loading-overlay";
import { createSingleFlight, hasComparableStableVersions } from "./update-release";
import { useReleaseCheck } from "./use-release-check";
import { WebUpdateCard, type ReleaseRelation } from "./web-update-card";
import { trackHelpId, useUpdateTrack } from "./update-channel-card";
import { ModuleMigrationNotice } from "./plugin-management";
import { readDashboardReleaseState, type DashboardReleaseState } from "./dashboard-release";
import { CredentialExpiryBanner, UpdateSetupPanel, WorkflowChecks, workflowChecksNeedAttention } from "./web-update-setup";
import { isTerminalWebUpdate, type UpdateSetup } from "./web-update";


export function UpdatesPage() {
  const [dashboard, setDashboard] = useState<DashboardReleaseState>({ worker: "", served: "", running: __LANCERLOGIN_VERSION__, workflowUrl: "", converged: false, reloadAvailable: false }); const release = useReleaseCheck(); const latest = release.release; const [notice, setNotice] = useState(""); const [installationError, setInstallationError] = useState(""); const [loading, setLoading] = useState(true);
  const reconciledRelease = useRef("");
  const [migrationRequired, setMigrationRequired] = useState(false);
  const [setup, setSetup] = useState<UpdateSetup>(); const [updateActive, setUpdateActive] = useState(false);
  // A status read sent before Check again answered reports the rows as they were before the check. When it arrives
  // after that answer, its rows are dropped; the next status read brings them again.
  const setupCheckedAt = useRef(0);
  useDashboardLoadingOverlay(loading, "Checking for updates…");
  async function load() {
    try { setDashboard(await readDashboardReleaseState()); setInstallationError(""); }
    catch (error) { setDashboard(current => ({ ...current, worker: "", served: "", workflowUrl: "", converged: false, reloadAvailable: false })); setInstallationError((error as Error).message); }
    finally { setLoading(false); }
  }
  const refresh = useRef<(() => Promise<void>) | null>(null); if (!refresh.current) refresh.current = createSingleFlight(load);
  useEffect(() => { const refreshUpdates = refresh.current!; void refreshUpdates().catch((error: Error) => { setLoading(false); setNotice(error.message); }); return visiblePoll(refreshUpdates, 5_000); }, []);
  useEffect(() => {
    const key = `${dashboard.worker}:${latest?.tag_name ?? ""}`;
    if (!release.fresh || !dashboard.worker || !isNewerRelease(dashboard.worker, latest?.tag_name ?? "") || reconciledRelease.current === key) return;
    reconciledRelease.current = key; void release.check(true).catch(() => undefined);
  }, [dashboard.worker, latest?.tag_name, release.checkedAt, release.fresh]);
  const checkingRelease = release.checking;
  const comparable = release.fresh && hasComparableStableVersions(latest, dashboard.worker);
  const retrying = Boolean(release.retryAt && release.retryAt > Date.now());
  // During a failure cooldown the server may let Check for updates through before the next automatic check.
  const manualRetryAt = retrying ? Math.min(release.retryAt!, release.refreshAt ?? Infinity) : undefined;
  const manualWaiting = Boolean(manualRetryAt && manualRetryAt > Date.now());
  // The page notice is only for problems; the Dashboard card's status pill says whether an update is available.
  // Until the first read of the installation finishes there is nothing to report yet.
  const problem = installationError || notice || (loading ? "" : !dashboard.converged ? `Deployment verification is incomplete. Worker ${dashboard.worker || "Unknown"}; Pages ${dashboard.served || "Unknown"}.` : checkingRelease ? "" : release.error ? `${release.error} Installed information is available. ${manualWaiting ? `Try again after ${new Date(manualRetryAt!).toLocaleString()}.` : "Another check is available."}` : !comparable ? "A compatible release on the selected track could not be confirmed. Updates are unavailable until valid information is available." : "");
  const problemTone = installationError || notice || dashboard.converged ? "error" : "warning";
  // A recheck keeps showing the last comparable answer, so the Available box, notes and button do not vanish and return.
  const known: ReleaseRelation | undefined = !comparable || !dashboard.worker ? undefined : isNewerRelease(latest?.tag_name ?? "", dashboard.worker) ? "newer" : isNewerRelease(dashboard.worker, latest?.tag_name ?? "") ? "older" : "same";
  const relation: ReleaseRelation = known ?? (checkingRelease ? "checking" : "unknown");
  const dashboardUpdateAvailable = !migrationRequired && dashboard.converged && !dashboard.reloadAvailable && relation === "newer";
  const onSetup = (checked: UpdateSetup) => { setupCheckedAt.current = performance.now(); setSetup(checked); };
  const track = useUpdateTrack(() => void release.check(true).catch(() => undefined), updateActive);
  return <section className="settings-page settings-updates" aria-labelledby="updates-title"><div className="panel-heading updates-header"><div className="page-intro"><h1 id="updates-title">Updates</h1></div><div className="updates-header-actions">{track.control}<button className="quiet-button" type="button" aria-describedby="release-check-status" disabled={checkingRelease || manualWaiting} onClick={() => void release.check(true, true).catch(() => undefined)}>{checkingRelease ? "Checking for updates…" : "Check for updates"}</button></div></div><p className="field-help updates-header-note"><span id="release-check-status" role="status">{release.checkedAt ? `Last successful check ${new Date(release.checkedAt).toLocaleString()}.` : "No successful release check yet."}{release.error && release.attemptedAt ? ` Last failed attempt ${new Date(release.attemptedAt).toLocaleString()}.` : ""}{latest && !release.fresh ? " Previously checked release; confirmation is required before updating." : ""}{retrying ? ` Next check after ${new Date(release.retryAt!).toLocaleString()}.` : ""}</span> <span id={trackHelpId}>Stable is recommended; Beta also offers beta releases. Changing tracks installs nothing and checks again; returning to Stable never downgrades.</span></p>{track.panel}{problem && <p className="ui-status settings-notice" data-tone={problemTone} role="status">{problem}</p>}<CredentialExpiryBanner setup={setup} /><ModuleMigrationNotice onRequired={setMigrationRequired} /><section className="release-comparisons" aria-label="Release comparisons"><WebUpdateCard current={dashboard.worker || "Unavailable"} served={dashboard.served} running={dashboard.running} converged={dashboard.converged} reloadAvailable={dashboard.reloadAvailable} available={dashboardUpdateAvailable} workflowUrl={dashboard.workflowUrl} latestTag={latest?.tag_name} releaseUrl={latest?.html_url} releaseNotes={latest?.body} relation={relation} track={release.channel} readiness={setup}diagnostics={<WorkflowChecks setup={setup} onSetup={onSetup} />} diagnosticsAttention={workflowChecksNeedAttention(setup)} onStatus={(status) => { if (status.setup && status.sentAt >= setupCheckedAt.current) setSetup(status.setup); const active = status.activeRequest ?? (status.request && !isTerminalWebUpdate(status.request) ? status.request : null); setUpdateActive(Boolean(active)); }} /></section><UpdateSetupPanel setup={setup} onSetup={onSetup} /></section>;
}
