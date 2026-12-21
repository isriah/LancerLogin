import { visiblePoll } from "./visible-poll";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { apiBaseUrl } from "./dashboard-api";
import { formatVersion } from "./update-indicator";
import { autoReloadAllowed, autoReloadKey, canReloadPluginChanges, canReloadWebUpdate, claimAutoReload, isTerminalWebUpdate, diagnosticUrl, repositoryWorkflows, startSignalAction, webUpdateError, webUpdateErrorLinks, webUpdateStatus, type UpdateSetup, type WebUpdateRequest, type WebUpdateResponse, deferredModulesText } from "./web-update";
import { credentialExpiryNotice, DashboardUpdatesNotSetUp, FixLinks, UpdatesNotSetUpPointer } from "./web-update-setup";

const loadedAt = Date.now();
/** checking: a release check is running. unknown: the latest release on the track could not be confirmed. */
export type ReleaseRelation = "newer" | "same" | "older" | "checking" | "unknown";
type Pill = { text: string; tone: "success" | "warning" | "error" | "neutral" };
import { InfoHeading } from "./info-tip";
import { readStorage, saveBlob, writeStorage } from "./browser-storage";
import { fetchBackup } from "./backup-transfer-api";
import { ReleaseNotes } from "./release-notes-markdown";

/** How long "Update verified. Reloading the dashboard…" shows before the tab reloads by itself. */
const autoReloadDelayMs = 1_500;
const reloadMemory = { read: (key: string) => readStorage("session", key), write: (key: string, value: string) => writeStorage("session", key, value) };
const isAbort = (error: unknown) => (error as { name?: string } | undefined)?.name === "AbortError";
/**
 * How long after a Cancel pressed while preparing the card still withdraws a prepared request that appears: the Worker
 * may finish a preparation after the tab gave up on it. Preparing makes a few GitHub reads of at most four seconds each.
 */
const lateCancelMs = 2 * 60_000;
/** What the card is doing in this tab: preparing and downloading are the backup step; starting sends the one start. */
type Phase = "" | "preparing" | "downloading" | "starting";

/**
 * The durable back up, confirm, start and progress flow. mode "release" is Settings > Updates and handles release updates
 * only; mode "modules" is Apply changes on Settings > Modules and handles module-changes requests only. Each card leaves
 * the other's request to it and only points there, since one active request blocks preparing another.
 *
 * One button (Update to <version>, or Apply changes) prepares the request and downloads its entire-installation backup.
 * Only once the server reports that backup exported for this request does "I saved the backup: start update" become
 * available; pressing it is the Admin's confirmation and sends the single start. Cancel stops a backup download in
 * progress and withdraws the prepared request on the server (POST /admin/web-updates/cancel), which changes only a
 * request that has not been started; the card then returns to its first step. If the call fails, the card says so and
 * the request stays prepared.
 */
export function WebUpdateCard({ current, served, running, converged, reloadAvailable, available, workflowUrl, latestTag, releaseUrl, releaseNotes, mode = "release", relation, track, readiness, diagnostics: diagnosticChecks, diagnosticsAttention = false, onStatus, startSignal, onSignal, onBegin }: {
  current: string; served: string; running: string; converged: boolean; reloadAvailable: boolean; available: boolean; workflowUrl: string; latestTag?: string; releaseUrl?: string; releaseNotes?: string; mode?: "release" | "modules";
  /** Release mode: how the latest release on the track compares with the installed one. */
  relation?: ReleaseRelation; track?: "stable" | "beta"; readiness?: UpdateSetup;
  /** Release mode: more checks shown under Diagnostics and manual recovery, which opens by itself while diagnosticsAttention is true. */
  diagnostics?: ReactNode; diagnosticsAttention?: boolean;
  onStatus?: (status: WebUpdateResponse & { sentAt: number }) => void;
  /**
   * Starts the flow from the parent, as if the Admin pressed Update to <version> or Apply changes: a counter that the
   * parent increases, for example right after committing a module change. The value the card mounts with is the
   * baseline and never starts anything. A new value first makes the card read its status again, so it never reuses a
   * prepared request that a change made meanwhile has expired; it then starts the flow when the card is idle and its
   * button is enabled, and is otherwise dropped (see startSignalAction). The parent raises it only after loading what
   * makes the card available (for example the committed pending changes). It never confirms the backup or sends start:
   * the Admin still presses "I saved the backup: start update". Example: `const [applySignal, setApplySignal] =
   * useState(0); … onCommitted={async () => { await reload(); setApplySignal((n) => n + 1); }} … <WebUpdateCard
   * mode="modules" startSignal={applySignal} onSignal={(outcome) => …} … />`.
   */
  startSignal?: number;
  /** Whether the card acted on a new startSignal: "started" its first step, or "dropped" it because it could not start. */
  onSignal?: (outcome: "started" | "dropped") => void;
  /** The request whose backup this tab is downloading, whether from a press or a start signal. */
  onBegin?: (requestId: string) => void;
}) {
  const [status, setStatus] = useState<WebUpdateResponse>();
  // Modules the prepared request did not look up; the Worker says so once, in the answer to that preparation.
  const [deferred, setDeferred] = useState<{ requestId: string; text: string }>();
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [error, setError] = useState(""); const [errorCode, setErrorCode] = useState(""); const [busy, setBusy] = useState(false);
  // Prepare and start responses carry no setup readiness; keep the last one status reported.
  const [ownSetup, setSetup] = useState<UpdateSetup>();
  // The page passes the newest readiness it knows, including a Setup Check again answer this card has not read yet.
  const setup = readiness ?? ownSetup;
  // Which workflow files the repository has, for messages and links that name the installation workflow. Unknown until
  // setup has loaded, and with an older Worker: texts are then neutral and links open the repository's Actions page.
  const workflows = repositoryWorkflows(setup); const workflow = useRef(workflows); workflow.current = workflows;
  const [phase, setPhase] = useState<Phase>(""); const [progress, setProgress] = useState<{ done: number; total: number }>();
  // The backup file this tab saved, by request.
  const [downloaded, setDownloaded] = useState<{ id: string; filename: string }>();
  const [reloading, setReloading] = useState(false);
  // A start whose answer was lost: the update may be running, so nothing may prepare or download again until status is read.
  const [startUncertain, setStartUncertain] = useState(false);
  const flight = useRef(false); const mutation = useRef(false); const alive = useRef(true);
  const revision = useRef(0);
  const transfer = useRef<AbortController | undefined>(undefined); const transferId = useRef("");
  // The latest press of the first button, so Cancel can wait for its aborted work before asking the server.
  const beginning = useRef<Promise<void> | undefined>(undefined);
  // Until when this card withdraws its own prepared request as soon as status shows it; see lateCancelMs. 0: not waiting.
  const lateCancel = useRef(0);
  const card = useRef<HTMLElement>(null); const statusLine = useRef<HTMLParagraphElement>(null);
  // An automatic reload skipped because a dialog was open or a field was focused; only the Reload button reloads then.
  const reloadSkipped = useRef("");
  const handledSignal = useRef(startSignal ?? 0);
  const splitStatus = Boolean(status && ("activeRequest" in status || "latestCompletedRequest" in status));
  const legacyRequest = status?.request ?? undefined;
  const activeRequest: WebUpdateRequest | undefined = splitStatus ? status?.activeRequest ?? undefined : legacyRequest && !isTerminalWebUpdate(legacyRequest) ? legacyRequest : undefined;
  const completedRequest: WebUpdateRequest | undefined = splitStatus ? status?.latestCompletedRequest ?? undefined : legacyRequest && isTerminalWebUpdate(legacyRequest) ? legacyRequest : undefined;
  const own = (value?: WebUpdateRequest) => Boolean(value) && (value!.mode === "modules") === (mode === "modules");
  const request = own(activeRequest) ? activeRequest : undefined;
  const previousRequest = own(completedRequest) ? completedRequest : undefined;
  // The other card's request: shown only as a pointer to where it is followed.
  const foreign = activeRequest && !request ? activeRequest : undefined;
  // sentAt (performance.now()) lets the page tell which of two answers is the older one.
  async function read(path: string, body?: object, signal?: AbortSignal): Promise<WebUpdateResponse & { sentAt: number }> {
    const sentAt = performance.now();
    const response = await fetch(`${apiBaseUrl}${path}`, { credentials: "include", cache: "no-store", ...(body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}), ...(signal ? { signal } : {}) });
    const result = await response.json() as WebUpdateResponse & { code?: string; error?: string };
    if (!response.ok) throw Object.assign(new Error(webUpdateError(result.code, result.error ?? "Unable to read web update status.", workflow.current)), { code: result.code ?? "" });
    if (result.setup) setSetup(result.setup);
    return { ...result, sentAt };
  }
  function fail(cause: unknown, message = (cause as Error).message) { setError(message); setErrorCode((cause as { code?: string }).code ?? ""); }
  async function refresh() {
    if (flight.current || mutation.current) return;
    flight.current = true;
    const observed = revision.current;
    let applied: WebUpdateResponse | undefined;
    try { const result = await read("/admin/web-updates/status"); if (alive.current && !mutation.current && revision.current === observed) { setStatus(result); setError(""); setErrorCode(""); setStartUncertain(false); onStatus?.(result); applied = result; } }
    catch (cause) { if (alive.current && revision.current === observed) fail(cause, `${(cause as Error).message} Progress is unconfirmed; do not start another update until status is available.`); }
    finally { flight.current = false; }
    if (applied) followLateCancel(applied);
  }
  const activeOf = (result: WebUpdateResponse) => result.activeRequest ?? (result.request && !isTerminalWebUpdate(result.request) ? result.request : undefined);
  /** After a Cancel pressed while preparing: withdraws this card's request once status shows it prepared, within lateCancelMs. */
  function followLateCancel(result: WebUpdateResponse) {
    if (!lateCancel.current) return;
    const active = activeOf(result);
    if (Date.now() > lateCancel.current) { lateCancel.current = 0; return; }
    if (!active || !own(active)) return;
    // Started from another tab meanwhile: that is never withdrawn.
    lateCancel.current = 0;
    if (active.state === "prepared") void withdraw(active.requestId);
  }
  useEffect(() => { alive.current = true; void refresh(); const stop = visiblePoll(refresh, 10_000); return () => { alive.current = false; transfer.current?.abort(); stop(); }; }, []);
  /** Runs one mutation at a time; resolves false when another was already running and this one did not run. */
  async function mutate(operation: () => Promise<void>): Promise<boolean> {
    if (mutation.current) return false;
    mutation.current = true; revision.current += 1; setBusy(true); setError(""); setErrorCode("");
    try { await operation(); } catch (cause) { if (alive.current && !isAbort(cause)) fail(cause); }
    finally { mutation.current = false; if (alive.current) setBusy(false); }
    return true;
  }
  /** Button A: prepare (or reuse this card's prepared request) and download its backup. */
  function begin(): Promise<void> { const run = beginFlow(); beginning.current = run; return run; }
  async function beginFlow() {
    if (mutation.current || startUncertain) return;
    // A new press wants an update: a preparation that lands late after an earlier Cancel is kept and reused.
    lateCancel.current = 0;
    const reuse = request?.state === "prepared" && Date.parse(request.expiresAt) > Date.now() ? request.requestId : "";
    const controller = new AbortController(); transfer.current = controller; transferId.current = reuse;
    setProgress(undefined); setPhase(reuse ? "downloading" : "preparing");
    await mutate(async () => {
      let id = reuse;
      if (!id) {
        const result = await read("/admin/web-updates/prepare", mode === "modules" ? { mode } : {}, controller.signal);
        if (!alive.current) return;
        setStatus(result); onStatus?.(result);
        if (result.deferredModules?.length && result.request) setDeferred({ requestId: result.request.requestId, text: deferredModulesText(result.deferredModules) });
        const active = result.activeRequest ?? (result.request && !isTerminalWebUpdate(result.request) ? result.request : undefined);
        // Another card's request, or one already past preparation in another tab: follow it instead of downloading.
        if (!active || !own(active) || active.state !== "prepared" || controller.signal.aborted) return;
        id = active.requestId; transferId.current = id; setPhase("downloading");
      }
      onBegin?.(id);
      let backup: Awaited<ReturnType<typeof fetchBackup>>;
      // Downloaded in parts when the installation is large; the update's backup is recorded once every part has arrived.
      try { backup = await fetchBackup({ scope: "installation", updateRequestId: id, signal: controller.signal, onProgress: (done, total) => { if (alive.current && transfer.current === controller) setProgress(total > 1 ? { done, total } : undefined); } }); }
      catch (cause) { if (isAbort(cause)) throw cause; throw new Error("The required pre-update backup could not be created. Nothing changed; try again to download it."); }
      // A download that finished after Cancel still saved a recorded backup, so the file is kept rather than lost.
      saveBlob(backup.blob, backup.filename);
      const result = await read("/admin/web-updates/status");
      const active = result.activeRequest ?? result.request;
      if (alive.current) { setStatus(result); onStatus?.(result); if (active?.requestId === id && active.backupExported) setDownloaded({ id, filename: backup.filename }); }
    });
    if (transfer.current === controller) { transfer.current = undefined; transferId.current = ""; if (alive.current) { setPhase(""); setProgress(undefined); } }
    // An aborted prepare may still have prepared the request on the server: read it (a Cancel then withdraws it).
    if (controller.signal.aborted) void refresh();
  }
  /**
   * Stops a backup download in progress, then withdraws this card's prepared request on the server, which returns the
   * card to its first step. The server changes only a request that has not been started, so a start sent from another
   * tab first is never undone. If the call fails, the request stays prepared and the status line says so. Pressed while
   * preparing, before the request is known: the Worker may still create it after the tab gave up, so when status does not
   * show it yet, the card withdraws it when a later status read does (lateCancelMs).
   */
  async function cancel() {
    const known = transferId.current || request?.requestId || "";
    transfer.current?.abort(); transfer.current = undefined; transferId.current = "";
    setPhase(""); setProgress(undefined);
    // The aborted press settles first: its preparation may still have created the request this Cancel withdraws.
    await beginning.current;
    if (!alive.current) return;
    if (known) { await withdraw(known); return; }
    lateCancel.current = Date.now() + lateCancelMs;
    await mutate(async () => {
      try {
        const result = await read("/admin/web-updates/status");
        if (!alive.current) return;
        setStatus(result); onStatus?.(result);
        const active = activeOf(result);
        if (!active || !own(active)) return;
        lateCancel.current = 0;
        if (active.state !== "prepared") return;
        const cancelled = await read("/admin/web-updates/cancel", { requestId: active.requestId });
        if (alive.current) { setStatus(cancelled); onStatus?.(cancelled); }
      } catch (cause) { throw cancelFailure(cause); }
    });
  }
  const cancelFailure = (cause: unknown) => Object.assign(new Error(`Cancel failed, so this update is still prepared. ${(cause as Error).message}`), { code: (cause as { code?: string }).code });
  /** Withdraws one prepared request on the server (POST /admin/web-updates/cancel) and shows the status it answers. */
  async function withdraw(id: string) {
    await mutate(async () => {
      let result: Awaited<ReturnType<typeof read>>;
      try { result = await read("/admin/web-updates/cancel", { requestId: id }); } catch (cause) { throw cancelFailure(cause); }
      if (alive.current) { setStatus(result); onStatus?.(result); }
    });
  }
  async function start() {
    if (mutation.current || !request || request.state !== "prepared" || Date.parse(request.expiresAt) <= Date.now() || !request.backupExported) return;
    const id = request.requestId; setPhase("starting");
    const ran = await mutate(async () => {
      try { const result = await read("/admin/web-updates/start", { requestId: id, backupSaved: true }); if (alive.current) { setStatus(result); onStatus?.(result); } }
      catch (cause) { if (alive.current) setStartUncertain(true); throw Object.assign(new Error(`${(cause as Error).message} Refresh status before continuing; an accepted request must never be blindly redispatched.`), { code: (cause as { code?: string }).code }); }
    });
    // Another mutation won the race and owns the phase; leave it alone.
    if (ran && alive.current) setPhase("");
  }
  const prepared = request?.state === "prepared";
  const expired = prepared && Date.parse(request.expiresAt) <= Date.now();
  const repeatable = !request && !foreign;
  const backingUp = phase === "preparing" || phase === "downloading";
  // Ready to update only once the server has recorded this request's backup.
  const ready = Boolean(prepared && !expired && request.backupExported && !backingUp);
  // A prepared request whose backup this tab has not (or no longer) offered to confirm: the first button resumes it.
  const resumable = Boolean(prepared && !expired && !ready && !backingUp);
  const diagnostics = diagnosticUrl(request?.runUrl) ?? diagnosticUrl(previousRequest?.runUrl) ?? diagnosticUrl(status?.workflowUrl || workflowUrl);
  const notesUrl = diagnosticUrl(releaseUrl);
  const notesTag = request?.targetTag ?? latestTag;
  const notes = request ? request.releaseNotes : releaseNotes;
  // Relative links in the notes resolve against their release page.
  const notesBase = request ? diagnosticUrl(request.releaseUrl) : notesUrl;
  const pluginReload = canReloadPluginChanges(previousRequest, loadedAt);
  const reloadReady = reloadAvailable || pluginReload;
  const modules = mode === "modules";
  const requestModules = request?.mode === "modules";
  // The verified request this tab reloads for by itself, once; a manual deployment without one keeps only the button.
  const autoReloadId = !request && reloadReady && previousRequest && (modules ? pluginReload : canReloadWebUpdate(previousRequest, running, current)) ? previousRequest.requestId : "";
  useEffect(() => {
    if (!autoReloadId || reloadMemory.read(autoReloadKey) === autoReloadId || reloadSkipped.current === autoReloadId) return;
    let timer = 0;
    // Never while the tab is hidden: the reload waits until the Admin returns to it.
    const schedule = () => {
      if (document.hidden || timer || reloadSkipped.current === autoReloadId) return;
      setReloading(true);
      timer = window.setTimeout(() => {
        timer = 0;
        if (document.hidden) { setReloading(false); return; }
        // A dialog or a focused field may hold input: skip the automatic reload for good, and keep the Reload button.
        if (!autoReloadAllowed(document)) { reloadSkipped.current = autoReloadId; setReloading(false); return; }
        if (claimAutoReload(autoReloadId, reloadMemory)) window.location.reload(); else setReloading(false);
      }, autoReloadDelayMs);
    };
    const visibility = () => { if (!document.hidden) { schedule(); return; } window.clearTimeout(timer); timer = 0; setReloading(false); };
    schedule(); document.addEventListener("visibilitychange", visibility);
    return () => { window.clearTimeout(timer); document.removeEventListener("visibilitychange", visibility); };
  }, [autoReloadId]);
  const showReloading = reloading && Boolean(autoReloadId);
  const tone = error || request?.state === "recovery_required" ? "error" : reloadReady ? "success" : request || backingUp ? "warning" : "neutral";
  // Release mode says the installed version once, in the version grid; the status line is only for something to act on.
  const idle = showReloading ? "Update verified. Reloading the dashboard…" : pluginReload ? "Module changes are installed. Reload this tab to use them." : reloadAvailable ? `Dashboard ${current} is installed. Reload this tab to use it.` : !converged ? "The Worker and Pages releases do not match yet. Wait for deployment verification before updating." : modules ? (available ? "Module changes are committed but not deployed. Apply changes backs up this installation and deploys them." : "No module changes are waiting to be applied.") : "";
  const foreignText = foreign ? modules ? "A release update is in progress. Follow it in Settings > Updates; module changes can be applied after it finishes." : "Module changes are being applied from Settings > Modules. Follow them there; release updates are available after they finish." : "";
  const downloading = progress ? `Downloading the entire-installation backup: ${Math.floor(progress.done / progress.total * 100)}%.` : "Downloading the entire-installation backup…";
  const backingUpText = `Backing up. ${phase === "preparing" ? "Preparing the update." : downloading} Nothing changes until you confirm.`;
  const titleId = modules ? "module-apply-title" : "dashboard-update-title";
  // Without the optional dispatch credential nothing is broken: updates run from the deployment repository instead.
  const notSetUp = setup?.dispatchCredential.state === "missing";
  const fixes = webUpdateErrorLinks(errorCode || (error ? "" : request?.errorCode), setup?.repository, workflows);
  const expiryNotice = credentialExpiryNotice(setup?.dispatchCredential);
  // Release mode: there is something to install only when the latest release on the track is newer than the installed one.
  const newer = relation ? relation === "newer" : available;
  const pill: Pill = error || request?.state === "recovery_required" ? { text: "Needs attention", tone: "error" }
    : backingUp ? { text: "Backing up", tone: "warning" }
    : ready ? { text: "Ready to update", tone: "warning" }
    : resumable ? { text: "Update available", tone: "warning" }
    : request && !expired ? { text: "Updating", tone: "warning" }
    : reloadReady ? { text: "Up to date", tone: "success" }
    : !converged ? { text: "Needs attention", tone: "error" }
    : relation === "checking" ? { text: "Checking…", tone: "neutral" }
    : relation === "unknown" ? { text: "Not confirmed", tone: "neutral" }
    : newer ? { text: "Update available", tone: "warning" } : { text: "Up to date", tone: "success" };
  const trackLabel = track === "beta" ? "Beta" : track === "stable" ? "Stable" : "";
  const olderText = trackLabel ? `No newer release on ${trackLabel}. The newest ${trackLabel} release, ${formatVersion(latestTag)}, is older than this installation.` : `No newer release on this track. Its newest release, ${formatVersion(latestTag)}, is older than this installation.`;
  // Shown only when there is something to install, and named after it. Modules mode keeps its Apply changes button in the heading.
  const offerUpdate = !reloadReady && !backingUp && (resumable || ((repeatable || expired) && (modules || (available && !notSetUp))));
  // Resuming a prepared request only downloads its backup, so only work in flight holds it back.
  const startDisabled = resumable ? busy || !status || startUncertain : busy || !status || startUncertain || Boolean(error) || !available || !workflowUrl || !converged || notSetUp;
  const hintId = `${titleId}-start-hint`;
  const updateButton = offerUpdate && <button className="primary-button" type="button" aria-describedby={hintId} disabled={startDisabled} onClick={() => void begin()}>{modules ? "Apply changes" : `Update to ${formatVersion(resumable ? request!.targetTag : latestTag)}`}</button>;
  const startHint = offerUpdate && <p id={hintId} className="field-help web-update-start-hint">Downloads a backup first. Nothing changes until you confirm.</p>;
  // A parent's start signal behaves like a press of the first button; see startSignal.
  const startable = Boolean(offerUpdate && !startDisabled);
  // A new signal is acted on only after a status read sent after it, so a request a change made meanwhile expired is
  // never reused; that read, and the card's first one, are the only waits (see startSignalAction).
  const [signalRead, setSignalRead] = useState(startSignal ?? 0);
  const signalReading = useRef(startSignal ?? 0);
  useEffect(() => {
    if (startSignal === undefined || startSignal <= handledSignal.current || startSignal <= signalReading.current) return;
    const value = startSignal; signalReading.current = value;
    void (async () => {
      // A mutation in flight reports its own status, and its result supersedes this read.
      if (!mutation.current) {
        revision.current += 1; const observed = revision.current;
        try { const result = await read("/admin/web-updates/status"); if (alive.current && !mutation.current && revision.current === observed) { setStatus(result); setError(""); setErrorCode(""); setStartUncertain(false); onStatus?.(result); } }
        catch (cause) { if (alive.current && revision.current === observed) fail(cause, `${(cause as Error).message} Progress is unconfirmed; do not start another update until status is available.`); }
      }
      if (alive.current) setSignalRead(value);
    })();
  }, [startSignal]);
  const awaitingRead = startSignal !== undefined && startSignal > handledSignal.current && signalRead < startSignal;
  const loading = (!status && !error) || awaitingRead;
  useEffect(() => {
    // Whether the card can start is judged only on the status read after the signal.
    const action = startSignalAction(startSignal, handledSignal.current, startable && !awaitingRead, loading);
    if (action === "ignore" || action === "wait") return;
    handledSignal.current = startSignal!;
    onSignal?.(action === "start" ? "started" : "dropped");
    if (action === "start") void begin();
  }, [startSignal, startable, loading]);
  // Focus follows the flow to the status line, never to an action: a key press meant for the button that just went away
  // (or for Cancel) must not confirm the backup. Moved only when focus was lost, is in this card or wraps it.
  const focusStatus = () => {
    const active = document.activeElement;
    if (!active || active === document.body || card.current?.contains(active) || active.contains(card.current)) statusLine.current?.focus();
  };
  useEffect(() => { if (backingUp) focusStatus(); }, [backingUp]);
  useEffect(() => { if (downloaded && ready && !busy && request?.requestId === downloaded.id && !error) focusStatus(); }, [downloaded, ready, busy]);
  // Release mode keeps Refresh update status in sight only while there is a request, a failure or a reload to follow.
  const refreshInline = modules || Boolean(request || error || foreign || reloadReady);
  const refreshButton = <button className="quiet-button" type="button" disabled={busy} onClick={() => void refresh()}>Refresh update status</button>;
  // Diagnostics opens by itself when a workflow check fails or the update needs manual recovery; it never closes on its own.
  const diagnosticsNeeded = !modules && (diagnosticsAttention || request?.state === "recovery_required");
  useEffect(() => { if (diagnosticsNeeded) setDiagnosticsOpen(true); }, [diagnosticsNeeded]);
  const savedFile = ready && downloaded?.id === request!.requestId ? downloaded.filename : "";
  const confirmLabel = "I saved the backup: start update";
  return <article ref={card} className="web-update-card" aria-labelledby={titleId}>
    <div className="panel-heading">{modules ? <h3 id={titleId}>Apply changes</h3> : <InfoHeading id={titleId} info="Cloudflare dashboard installation">Dashboard</InfoHeading>}
      {modules ? updateButton : <span className="status-pill ui-status web-update-pill" data-tone={pill.tone}>{pill.text}</span>}
    </div>
    {modules ? <p className="field-help">Redeploys the installed release, {current}, with its module changes. It uses the same backup, approval, maintenance and verification steps as an update.</p>
      : <div className="version-grid"><div><span>Installed</span><strong>{current}</strong></div>{newer && <div><span>Available</span><strong>{latestTag ? formatVersion(latestTag) : "Unavailable"}</strong>{notesUrl && <a href={notesUrl} target="_blank" rel="noreferrer">Read release notes</a>}</div>}</div>}
    {Boolean(status?.activeRequest?.moduleReleases?.length) && <p className="field-help web-update-module-releases">Modules that follow their releases, after this update: {status!.activeRequest!.moduleReleases!.map((plugin) => `${plugin.label ?? plugin.id} ${plugin.tag}`).join(", ")}.</p>}
    {deferred && request?.requestId === deferred.requestId && <p className="ui-status web-update-deferred" data-tone="warning" role="status">{deferred.text}</p>}
    {modules && startHint}
    {!modules && relation === "older" && !request && <p className="field-help web-update-relation">{olderText}</p>}
    <p ref={statusLine} className="ui-status web-update-status" data-tone={tone} role="status" tabIndex={-1}>{error || (backingUp ? backingUpText : request ? webUpdateStatus(expired ? { ...request, state: "expired" } : request) : foreignText || idle)}</p>
    {foreign && <a className="web-update-elsewhere" href={modules ? "/settings/updates" : "/settings/modules"}>{modules ? "Open Settings > Updates" : "Open Settings > Modules"}</a>}
    {modules && previousRequest && !request && <p className="field-help web-update-last-result">Last apply: {webUpdateStatus(previousRequest)}</p>}
    {/* Release mode: a failed update is said here too, not only inside the closed Diagnostics section (N21). It never
        changes the pill, which describes the installation as it is now. */}
    {!modules && previousRequest && !request && ["failed", "recovery_required"].includes(previousRequest.state) && <p className="field-help web-update-last-result">Last update: {webUpdateStatus(previousRequest)}</p>}
    <FixLinks label="Fix this update problem" links={fixes} />
    {notSetUp && !request && !reloadReady && (modules ? <DashboardUpdatesNotSetUp repository={setup!.repository} workflows={workflows} canSwitch={setup!.switchAvailable !== false} /> : newer && <UpdatesNotSetUpPointer repository={setup!.repository} workflows={workflows} />)}
    {expiryNotice && <p className="field-help web-update-credential-notice">{expiryNotice}</p>}
    {!modules && updateButton && <div className="web-update-start">{updateButton}{startHint}</div>}
    {request?.state === "awaiting_approval" && diagnostics && <a className="web-update-approval" href={diagnostics} target="_blank" rel="noreferrer">Review approval in GitHub</a>}
    {backingUp && <div className="web-update-backup">
      {progress && <progress className="web-update-progress" max={progress.total} value={progress.done} aria-label="Backup download progress" />}
      <div className="web-update-actions"><button className="primary-button" type="button" disabled>{confirmLabel}</button><button className="quiet-button" type="button" onClick={() => void cancel()}>Cancel</button></div>
    </div>}
    {ready && <div className="web-update-backup">
      <p id="web-backup-help" className="field-help">{savedFile ? `The backup was saved as ${savedFile}.` : "This update’s backup was downloaded."} Keep it somewhere safe: an update cannot be rolled back without it. Prepared until {new Date(request!.expiresAt).toLocaleString()}.</p>
      <div className="web-update-actions"><button className="primary-button" type="button" aria-describedby="web-backup-help" disabled={busy || Boolean(error)} onClick={() => void start()}>{phase === "starting" ? "Starting update…" : confirmLabel}</button><button className="quiet-button" type="button" disabled={busy || startUncertain} onClick={() => void begin()}>Download again</button><button className="quiet-button" type="button" disabled={busy} onClick={() => void cancel()}>Cancel</button></div>
    </div>}
    {reloadReady && <button className="primary-button" type="button" onClick={() => window.location.reload()}>Reload updated dashboard</button>}
    {refreshInline && refreshButton}
    {notesTag && !modules && !requestModules && (request || newer) && <section className="web-update-notes" aria-label="Update release notes"><h3>Release notes for {notesTag}</h3>{notes ? <ReleaseNotes markdown={notes} base={notesBase} /> : <p>{notesUrl ? "Read the release notes using the link above." : "No release notes supplied."}</p>}</section>}
    {!modules && <details className="settings-disclosure web-update-details"><summary>Details</summary><div className="web-update-details-body">
      <p className="field-help">Pages serves {served || "Unknown"}. This tab runs {running || "Unknown"}.</p>
      {relation === "same" && !request && latestTag && <section className="web-update-notes web-update-installed-notes" aria-label="Installed release notes"><h3>Release notes for {latestTag}</h3>{releaseNotes ? <ReleaseNotes markdown={releaseNotes} base={notesUrl} /> : <p>No release notes supplied.</p>}{notesUrl && <a href={notesUrl} target="_blank" rel="noreferrer">Read release notes</a>}</section>}
      {!request && !previousRequest && <section className="web-update-steps" aria-labelledby="web-update-steps-title"><h3 id="web-update-steps-title">Update steps</h3><ol className="update-steps"><li>Review the available release, then choose Update. The dashboard prepares the update and downloads the entire-installation backup.</li><li>Keep the backup file somewhere safe, then choose I saved the backup: start update.</li><li>Track GitHub approval, deployment and health verification here.</li><li>Once the installation is verified, the dashboard reloads by itself.</li></ol></section>}
      {!refreshInline && <div>{refreshButton}</div>}
    </div></details>}
    <details className="web-update-diagnostics" open={diagnosticsOpen} onToggle={(event) => setDiagnosticsOpen(event.currentTarget.open)}><summary>Diagnostics and manual recovery</summary>{diagnosticChecks}{previousRequest && <section aria-label="Previous update"><h3>{previousRequest.mode === "modules" ? `Previous module changes for ${previousRequest.targetTag}` : `Previous update to ${previousRequest.targetTag}`}</h3><p className="field-help">{webUpdateStatus(previousRequest)}</p>{previousRequest.releaseNotes && <ReleaseNotes markdown={previousRequest.releaseNotes} base={diagnosticUrl(previousRequest.releaseUrl)} />}</section>}{request && <p className="field-help">Stage: {request.stage.replaceAll("_", " ")}. Request: {request.requestId}. Last updated {new Date(request.updatedAt).toLocaleString()}.</p>}{diagnostics && <a href={diagnostics} target="_blank" rel="noreferrer">Open diagnostic workflow / manual recovery</a>}</details>
  </article>;
}
