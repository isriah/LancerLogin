import { useEffect, useRef, useState, type ReactNode } from "react";
import { apiBaseUrl } from "./dashboard-api";
import { credentialLinkKinds, deploymentLinks, earlierWorkflowPresent, earlierWorkflowTokenPermissions, fixLinks, installWorkflowPhrase, repositoryWorkflows, missingRepositoryPermission, permissionSteps, refreshFailureText, repositoryPermissions, setupCredential, switchAfterText, switchButtonLabel, tokenPermissions, tokenSettingsUrl, tokenSteps, webUpdateError, type CredentialStatus, type FixLink, type PullRequestLink, type RefreshRun, type RepositoryFiles, type RepositoryFilesProposal, type SetupStep, type RepositoryWorkflows, type UpdateSetup } from "./web-update";

type Tone = "success" | "warning" | "error" | "neutral";
const formatDate = (value: string) => new Date(value).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });

export const notSetUpTitle = "Dashboard updates are not set up yet";
export const enableDashboardUpdatesText = "To update from this page instead, set up the GitHub token:";
/** workflows: repositoryWorkflows(setup), so the text names the installation workflow this repository has. */
export const manualUpgradeText = (workflows?: RepositoryWorkflows | null) => `This installation can still be updated: run ${installWorkflowPhrase(workflows)} with operation "upgrade" in the private deployment repository.`;
export const setupHeadingId = "update-setup-title";

export function FixLinks({ links, label }: { links: FixLink[]; label: string }) {
  if (!links.length) return null;
  return <ul className="update-fix-links" aria-label={label}>{links.map((link) => <li key={link.href}><a href={link.href} target="_blank" rel="noreferrer">{link.label}</a></li>)}</ul>;
}

/** Numbered setup steps, each with the link to the page it happens on. */
export function SetupSteps({ steps, label }: { steps: SetupStep[]; label: string }) {
  return <ol className="update-setup-steps" aria-label={label}>{steps.map((step) => <li key={step.text}><span>{step.text}</span>{step.link && <> <a href={step.link.href} target="_blank" rel="noreferrer">{step.link.label}</a></>}</li>)}</ol>;
}

/** Moves focus to the Setup card's heading, which also scrolls it into view. */
export function focusSetup() {
  const heading = document.getElementById(setupHeadingId);
  heading?.scrollIntoView({ block: "start" }); heading?.focus();
}
/** Settings > Updates: an update is available but no GitHub token is set up. Points to Setup or the deployment repository. */
export function UpdatesNotSetUpPointer({ repository, workflows }: { repository: string | null; workflows?: RepositoryWorkflows | null }) {
  return <div className="update-not-set-up-pointer">
    <p>To install it from this page, paste a GitHub token under <a href={`#${setupHeadingId}`} onClick={(event) => { event.preventDefault(); focusSetup(); }}>Setup</a>, or run {installWorkflowPhrase(workflows)} with operation "upgrade" in the deployment repository.</p>
    <FixLinks label="Update from the deployment repository" links={fixLinks(["install"], repository, workflows)} />
  </div>;
}

/** Settings > Modules: without a GitHub token the installation is healthy; updates run from the deployment repository instead. */
export function DashboardUpdatesNotSetUp({ repository, workflows, canSwitch = true }: { repository: string | null; workflows?: RepositoryWorkflows | null; canSwitch?: boolean }) {
  return <div className="update-not-set-up" role="group" aria-labelledby="update-not-set-up-title">
    <p id="update-not-set-up-title"><strong>{notSetUpTitle}</strong></p>
    <p>{manualUpgradeText(workflows)}</p>
    <FixLinks label="Update from the deployment repository" links={fixLinks(["install"], repository, workflows)} />
    <p>{enableDashboardUpdatesText}</p>
    <SetupSteps label="Set up dashboard updates" steps={tokenSteps(repository, "Paste it under Settings > Updates > Setup and choose Save.", workflows === "legacy", "On Settings > Updates", canSwitch)} />
    {workflows === "legacy" && canSwitch && <p className="field-help">{switchAfterText}</p>}
  </div>;
}

/** recheck: the row offers Check again, which rereads it from GitHub instead of the API cache. */
type Row = { id: string; label: string; badge: string; tone: Tone; detail: string; links: FixLink[]; steps?: SetupStep[]; content?: ReactNode; recheck?: boolean };
/**
 * The token row on the Setup card. inUse: a token is saved or the earlier secrets still work, so Remove is offered.
 * ignored: why earlier Worker secrets still set in Cloudflare are not used.
 */
type TokenRow = Row & { kind: string; inUse: boolean; steps?: SetupStep[]; note?: string; ignored?: string };
/** Earlier Worker secrets set again in Cloudflare (by a workflow, or by hand) after they were marked removed. */
function ignoredSecretsText(names?: string[], after?: "removal" | "deletion"): string | undefined {
  if (!names?.length) return undefined;
  const one = names.length === 1;
  const which = one ? `the earlier Worker secret ${names[0]}` : `the earlier Worker secrets ${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  const when = after === "deletion" ? "this installation's data was deleted" : `an Admin removed ${one ? "it" : "them"} here`;
  return `Cloudflare has ${which} again, set after ${when}. LancerLogin does not use ${one ? "it" : "them"}; to set up updates, paste a token below. To remove the ${one ? "value" : "values"}, delete ${one ? "it" : "them"} from the API Worker in Cloudflare.`;
}
/** Shown while a classic token is in use. It is accepted, and this is only a recommendation. */
export const classicTokenText = (repository: string) => `This is a classic GitHub token, which can reach every repository its owner can. It works, but a fine-grained token limited to ${repository} is safer.`;
const earlier = (status: CredentialStatus) => status.state === "missing" ? "not set up" : status.state === "expired" ? "expired" : status.state === "rejected" ? "rejected by GitHub" : status.expiresAt ? `ready, expires ${formatDate(status.expiresAt)}` : "ready, no expiry";
/** The one GitHub token: its state, what was checked, and what module changes need when GitHub refused them. */
export function tokenRow(setup: UpdateSetup): TokenRow {
  const credential = setupCredential(setup); const repository = setup.repository ?? "the deployment repository";
  const base = { id: "token", label: "GitHub token", kind: "Updates and module changes from the dashboard", links: [] as FixLink[], inUse: credential.source !== "none", ignored: ignoredSecretsText(credential.ignoredSecrets, credential.ignoredAfter) };
  const expiry = credential.expiresAt ? `Expires ${formatDate(credential.expiresAt)}.` : "No expiry.";
  // While upgrade-web.yml is still there, the steps are the switch to the LancerLogin workflow (switchPhase).
  const earlierWorkflow = earlierWorkflowPresent(setup);
  const addContents = "Module changes need Contents: Read and write on this token. Edit the token on GitHub to add it; its value does not change, so there is nothing to paste again. Then choose Check again.";
  const note = credential.moduleChanges === "contents_refused" && !earlierWorkflow ? addContents : undefined;
  // Saved without access to the repository's contents: Check again asks GitHub whether it has been given since.
  const recheck = Boolean(credential.savedWithoutContents) || Boolean(note);
  const noteLinks: FixLink[] = note ? [{ label: "Open your fine-grained tokens", href: tokenSettingsUrl }] : [];
  // A Worker that cannot switch keeps the earlier card: an Actions-only token for updates.
  const canSwitch = setup.switchAvailable !== false;
  const steps = tokenSteps(setup.repository, undefined, earlierWorkflow, undefined, canSwitch);
  switch (credential.state) {
    case "ready": case "expiring": {
      const soon = credential.state === "expiring";
      const badge = soon ? { badge: "Expiring soon", tone: "warning" as Tone } : { badge: "Ready", tone: "success" as Tone };
      if (credential.source === "legacy") return { ...base, ...badge, note, links: noteLinks, steps,
        detail: `This installation still uses the tokens stored earlier as GitHub environment secrets: updates ${earlier(setup.dispatchCredential)}; module changes ${earlier(setup.selectionCredential)}. They keep working. ${earlierWorkflow && !canSwitch ? "To start updates with a pasted token, follow the steps below; module changes keep the earlier module token." : earlierWorkflow ? "To replace both with one token, follow the steps below; you can then delete the two secrets on GitHub." : `Paste one token with ${tokenPermissions} to replace both; you can then delete the two secrets on GitHub.`}` };
      const checked = credential.verifiedAt ? ` Checked ${new Date(credential.verifiedAt).toLocaleDateString()}: ${repository} is private and its update workflow is active.` : "";
      const modules = credential.selection === "legacy" ? ` Module changes still use the module token stored earlier as a GitHub environment secret (${earlier(setup.selectionCredential)}), because this token has no access to the repository's contents. ${earlierWorkflow && !canSwitch ? "" : earlierWorkflow ? "To use one token for both, follow the steps below." : "If you add Contents: Read and write to it on GitHub, choose Check again and it takes over."}` : "";
      return { ...base, ...badge, note, recheck, links: noteLinks, detail: `${expiry}${soon ? " Paste a new token below before then." : ""}${checked} Saved encrypted; it is never shown again.${modules}` };
    }
    case "expired": return { ...base, badge: "Expired", tone: "error", steps, detail: `${credential.expiresAt ? `Expired ${formatDate(credential.expiresAt)}. ` : ""}Paste a new token below.` };
    case "rejected": return { ...base, badge: "Rejected by GitHub", tone: "error", steps, detail: "GitHub rejected this token: it was revoked, regenerated or has expired. Paste a new token below." };
    default: return { ...base, badge: "Not set up", tone: "neutral", steps,
      detail: credential.removed && credential.source === "legacy" ? `An Admin removed the token. Updates from this page are off until a token is pasted. Module changes still use the module token stored earlier as a GitHub environment secret (${earlier(setup.selectionCredential)}); choose Remove again to remove that too.`
        : credential.removed ? "An Admin removed the token. Updates and module changes from the dashboard are off until a token is pasted."
        : credential.unreadable ? "The saved token can no longer be read, because this installation's encryption key changed. Paste it again."
        : credential.source === "legacy" ? `Updates from this page are not set up. Module changes still use the token stored earlier as a GitHub environment secret (${earlier(setup.selectionCredential)}). ${earlierWorkflow && !canSwitch ? "To start updates with a pasted token, follow the steps below." : earlierWorkflow ? "To set up both with one token, follow the steps below." : `Paste one token with ${tokenPermissions} to set up both.`}`
        : `Optional. Without it, run ${installWorkflowPhrase(repositoryWorkflows(setup))} for updates and edit lancerlogin.modules.json for modules.` };
  }
}

const proposalPath = "/admin/web-updates/repository-files";
/** Settings > Updates > Setup status: the deployment repository's own workflow files against the installed release. */
function RepositoryFilesContent({ files, repository }: { files: RepositoryFiles; repository: string | null }) {
  const [busy, setBusy] = useState(false); const [proposal, setProposal] = useState<RepositoryFilesProposal>();
  const [error, setError] = useState<{ code: string; message: string }>();
  const pullRequest = proposal?.pullRequest ?? files.pullRequest;
  async function propose() {
    setBusy(true); setError(undefined);
    try {
      const response = await fetch(`${apiBaseUrl}${proposalPath}`, { method: "POST", credentials: "include", cache: "no-store", headers: { "content-type": "application/json" }, body: "{}" });
      const result = await response.json().catch(() => ({})) as RepositoryFilesProposal & { code?: string; error?: string };
      if (!response.ok) throw Object.assign(new Error(webUpdateError(result.code, result.error ?? "The repository files could not be updated. Try again later.")), { code: result.code ?? "" });
      setProposal(result);
    } catch (cause) { setError({ code: (cause as { code?: string }).code ?? "", message: (cause as Error).message }); }
    finally { setBusy(false); }
  }
  const permission = missingRepositoryPermission(error?.code);
  const removed = new Set(files.removed ?? []); const kept = files.outdated.filter((path) => !removed.has(path));
  const count = (total: number) => total === 1 ? "1 file" : `${total} files`;
  if (pullRequest) return <div className="update-repository-files">
    <p>{removed.size ? "A pull request that replaces the earlier workflows with the LancerLogin launcher is open in the deployment repository. Nothing changes until you merge it." : "A pull request with this release's workflow files is open in the deployment repository. Nothing changes until you merge it."}</p>
    <a className="update-repository-files-link" href={pullRequest.url} target="_blank" rel="noreferrer">Review and merge it on GitHub</a>
  </div>;
  return <div className="update-repository-files">
    <p className="field-help">{removed.size
      ? `Opens a pull request in ${repository ?? "the deployment repository"} that ${kept.length ? `adds ${files.release}'s LancerLogin launcher workflow and ` : ""}removes ${count(removed.size)} it replaces: the earlier workflows and the scripts only they ran. Those workflows ran scripts from the repository beside the Cloudflare credential. After merging, install and upgrade with the "LancerLogin" workflow, and renew the GitHub token by pasting it under Setup.`
      : `Opens a pull request in ${repository ?? "the deployment repository"} with ${files.release}'s versions of ${count(files.outdated.length)}.`} Nothing changes until you review and merge it. The GitHub token needs Contents, Pull requests and Workflows: Read and write.</p>
    <details className="update-repository-files-list"><summary>{removed.size ? "Files to add and remove" : "Files to update"}</summary><ul>{files.outdated.map((path) => <li key={path}><code>{path}</code>{removed.has(path) ? " (removed)" : ""}</li>)}</ul></details>
    <div><button className="ui-button ui-button--primary" type="button" disabled={busy} onClick={() => void propose()}>{busy ? "Opening pull request…" : "Update repository files"}</button></div>
    {error && <p className="ui-status" data-tone="error" role="alert">{error.message}</p>}
    {error?.code === "repository_files_launcher_disabled" && <FixLinks label="Enable the LancerLogin workflow" links={fixLinks(["launcher"], repository)} />}
    {permission && <SetupSteps label="Add the missing permission" steps={permissionSteps([permission])} />}
  </div>;
}
const checkable = (setup: UpdateSetup) => setup.dispatchCredential.state === "ready" || setup.dispatchCredential.state === "expiring";
/**
 * The refresh run, while it still means something. "Refresh web update credential" installs the token secrets stored
 * earlier, so once a token is pasted in Settings it has nothing left to refresh, unless module changes still use the
 * earlier module token beside a pasted token without Contents.
 */
const refreshRunOf = (setup: UpdateSetup) => setup.credential?.source === "stored" && setup.credential.selection !== "legacy" ? undefined : setup.refreshRun;
/** States that change on GitHub without this page knowing, so returning to the tab checks them again. */
const settling = (setup: UpdateSetup) => checkable(setup) && (["outdated", "unknown"].includes(setup.repositoryFiles?.state ?? "") || ["failed", "running", "unknown"].includes(refreshRunOf(setup)?.state ?? ""));
function repositoryFilesRow(files: RepositoryFiles, setup: UpdateSetup): Row {
  const base = { id: "repository-files", label: "Repository workflow files", links: [], recheck: checkable(setup) && Boolean(files.release) };
  switch (files.state) {
    case "current": return { ...base, badge: "Up to date", tone: "success", detail: `The deployment repository's workflow files match ${files.release}.` };
    case "outdated": return { ...base, badge: "Update available", tone: "warning", detail: files.removed?.length ? "Your repository still has the earlier update workflows, which the LancerLogin launcher replaces." : `Your repository's workflow files are older than ${files.release}.`, content: <RepositoryFilesContent files={files} repository={setup.repository} /> };
    case "permission_required": return { ...base, badge: "Needs permission", tone: "neutral", detail: `Web updates never change the deployment repository, so its workflow files can fall behind ${files.release ?? "the installed release"}. To check them and update them from here, give the GitHub token more permissions:`, steps: permissionSteps(repositoryPermissions, "Come back to this page and choose Check again.") };
    default: return { ...base, badge: "Not checked", tone: "neutral", detail: !files.release ? "This build is not an official release, so there is nothing to compare." : setup.dispatchCredential.state === "ready" || setup.dispatchCredential.state === "expiring" ? "GitHub could not be reached. This is checked again shortly." : "The files are checked with the GitHub token once it is ready." };
  }
}
function refreshRunRow(run: RefreshRun, setup: UpdateSetup): Row {
  const base = { id: "refresh-run", label: "Latest credential refresh", recheck: checkable(setup) };
  const refresh = deploymentLinks(setup.repository, "legacy").refresh;
  const runLink: FixLink[] = run.runUrl ? [{ label: "Open the run on GitHub", href: run.runUrl }] : [];
  const rerun: FixLink[] = refresh ? [{ label: "Run Refresh web update credential", href: refresh }] : [];
  switch (run.state) {
    case "none": return { ...base, badge: "Not run yet", tone: "neutral", detail: "\"Refresh web update credential\" has not run in the deployment repository yet.", links: rerun };
    case "running": return { ...base, badge: "Running", tone: "neutral", detail: "\"Refresh web update credential\" is running. Its result appears here when it finishes.", links: runLink };
    case "succeeded": return { ...base, badge: "Succeeded", tone: "success", detail: run.finishedAt ? `The last run finished ${new Date(run.finishedAt).toLocaleString()}.` : "The last run succeeded.", links: runLink };
    case "failed": return { ...base, badge: "Failed", tone: "error", detail: refreshFailureText(run, setup.repositoryFiles?.state === "current"), links: [...runLink, ...rerun] };
    default: return { ...base, badge: "Not checked", tone: "neutral", detail: setup.dispatchCredential.state === "ready" || setup.dispatchCredential.state === "expiring" ? "GitHub could not be reached. This is checked again shortly." : "The latest run is checked with the GitHub token once it is ready.", links: [] };
  }
}
/**
 * The workflow checks under Diagnostics and manual recovery. On the launcher the repository files row is the whole check:
 * it says whether the LancerLogin workflow is there, current and enabled. An installation still on the earlier workflows
 * keeps its update controller row and, while the Worker reports one and no token is pasted, the latest credential refresh.
 */
export function workflowRows(setup: UpdateSetup): Row[] {
  const repository = setup.repository;
  const label = "Update controller workflow"; const workflows = repositoryWorkflows(setup);
  const legacyLinks = fixLinks(["controller"], repository, "legacy");
  // No update workflow is active. What to enable depends on which files the repository has, which the files check knows.
  const missing: Row = workflows === "legacy" ? { id: "controller", label, badge: "Missing", tone: "error", detail: "upgrade-web.yml is missing or disabled in the deployment repository, or the GitHub token cannot read it. Enable it on GitHub, or use Update repository files below to add the LancerLogin workflow, which replaces it.", links: legacyLinks }
    : workflows === "launcher" ? { id: "controller", label: "Update workflow", badge: "Missing", tone: "error", detail: "The LancerLogin workflow (lancerlogin.yml) is not active in the deployment repository, or the GitHub token cannot read it. Enable it on GitHub.", links: fixLinks(["launcher"], repository) }
    : { id: "controller", label: "Update workflow", badge: "Missing", tone: "error", detail: "No update workflow is active in the deployment repository, or the GitHub token cannot read it. Open the repository's Actions page and enable the LancerLogin workflow, or the earlier upgrade-web.yml if the repository still has it.", links: fixLinks(["actions"], repository) };
  const controller: Row[] = setup.workflow === "launcher" ? []
    : setup.controller === "missing" ? [missing]
    : setup.controller === "current" ? [{ id: "controller", label, badge: "Ready", tone: "success", detail: "upgrade-web.yml in the deployment repository supports stable and beta updates.", links: [] }]
    : setup.controller === "upgrade_required" ? [{ id: "controller", label, badge: "Update needed", tone: "warning", detail: "Stable updates work. Beta updates need a newer update workflow: use Update repository files below, which replaces the earlier workflows with the LancerLogin workflow.", links: legacyLinks }]
    : workflows === "launcher" ? []
    : [{ id: "controller", label, badge: "Not checked", tone: "neutral", detail: "The update workflow is checked with the GitHub token once it is ready.", links: [] }];
  const refreshRun = refreshRunOf(setup);
  return [
    ...controller,
    ...(refreshRun ? [refreshRunRow(refreshRun, setup)] : []),
    ...(setup.repositoryFiles ? [repositoryFilesRow(setup.repositoryFiles, setup)] : []),
  ];
}
/** Diagnostics opens by itself only when a workflow check fails or needs action. */
export const workflowChecksNeedAttention = (setup?: UpdateSetup) => Boolean(setup) && workflowRows(setup!).some((row) => row.tone === "error" || row.tone === "warning");

const recheckPath = "/admin/web-updates/setup/recheck";
/** Check again: rereads setup from GitHub instead of the API cache. row names where a failure is shown; automatic checks stay quiet. */
function useSetupRecheck(onSetup?: (setup: UpdateSetup) => void) {
  const [checking, setChecking] = useState(false); const [checkError, setCheckError] = useState<{ row: string; message: string }>();
  // The Worker reads each part at most so often. retryAt: until when nothing can be read again, counted on this browser's
  // own clock from when the answer arrived (the Worker sends a delay, not a time). throttled: the row whose click read nothing.
  const [retryAt, setRetryAt] = useState<number>(); const [throttled, setThrottled] = useState<string>();
  // The other checks were read, but the token was not checked again: until when.
  const [tokenWait, setTokenWait] = useState<number>();
  useEffect(() => { if (!tokenWait) return; const timer = setTimeout(() => setTokenWait(undefined), Math.max(0, tokenWait - Date.now())); return () => clearTimeout(timer); }, [tokenWait]);
  const flight = useRef(false); const lastCheck = useRef(0);
  const report = useRef(onSetup); report.current = onSetup;
  useEffect(() => { if (!retryAt) return; const timer = setTimeout(() => { setRetryAt(undefined); setThrottled(undefined); }, Math.max(0, retryAt - Date.now())); return () => clearTimeout(timer); }, [retryAt]);
  async function recheck(row?: string) {
    if (flight.current) return;
    flight.current = true; lastCheck.current = Date.now(); setChecking(true); setCheckError(undefined); setThrottled(undefined); setTokenWait(undefined);
    try {
      const response = await fetch(`${apiBaseUrl}${recheckPath}`, { method: "POST", credentials: "include", cache: "no-store", headers: { "content-type": "application/json" }, body: "{}" });
      const result = await response.json().catch(() => ({})) as { setup?: UpdateSetup; retryAfterMs?: unknown; tokenRetryAfterMs?: unknown; throttled?: unknown; code?: string; error?: string };
      if (!response.ok || !result.setup) throw new Error(webUpdateError(result.code, result.error ?? "The setup checks could not run. Try again later."));
      report.current?.(result.setup);
      // At most two minutes, whatever the answer says.
      const bounded = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? Math.min(Math.max(value, 0), 120_000) : 0;
      const wait = bounded(result.retryAfterMs); const tokenDelay = bounded(result.tokenRetryAfterMs);
      setRetryAt(wait > 0 ? Date.now() + wait : undefined);
      if (row && result.throttled === true && wait > 0) setThrottled(row);
      if (row === "token" && tokenDelay > 0) setTokenWait(Date.now() + tokenDelay);
    } catch (cause) { if (row) setCheckError({ row, message: (cause as Error).message }); }
    finally { flight.current = false; setChecking(false); }
  }
  const clock = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" });
  const time = retryAt ? clock(retryAt) : "";
  /** The Check again button's text: while nothing can be read again, when something can. */
  const label = checking ? "Checking…" : retryAt ? `Check again after ${time}` : "Check again";
  /** Said in the clicked row when its click read nothing. */
  const throttledText = (row: string) => throttled === row && retryAt ? `GitHub was checked moments ago, so these are the latest results. Check again after ${time}.` : row === "token" && tokenWait ? `The workflow checks were read again, but the token was checked moments ago. Check it again after ${clock(tokenWait)}.` : undefined;
  return { checking, checkError, recheck, lastCheck, waiting: Boolean(retryAt), label, throttledText };
}

/** Settings > Updates > Diagnostics: the workflow checks, each with its fix and, where GitHub can be asked again, Check again. */
export function WorkflowChecks({ setup, onSetup }: { setup?: UpdateSetup; onSetup?: (setup: UpdateSetup) => void }) {
  const { checking, checkError, recheck, waiting, label, throttledText } = useSetupRecheck(onSetup);
  if (!setup) return null;
  return <section className="update-workflow-checks" aria-labelledby="update-workflow-checks-title">
    <h3 id="update-workflow-checks-title">Workflow checks</h3>
    <ul className="update-setup-list">{workflowRows(setup).map((row) => <li key={row.id} className="update-setup-row" data-setup={row.id} aria-labelledby={`update-setup-${row.id}`}>
      <div className="update-setup-row-heading"><strong id={`update-setup-${row.id}`}>{row.label}</strong><span className="ui-status update-setup-badge" data-tone={row.tone}>{row.badge}</span></div>
      <p>{row.detail}</p>
      {row.steps && <SetupSteps label={`Steps for ${row.label.toLowerCase()}`} steps={row.steps} />}
      {row.content}
      <FixLinks label={`Fix ${row.label.toLowerCase()}`} links={row.links} />
      {row.recheck && <div className="update-setup-recheck"><button className="ui-button" type="button" aria-describedby={`update-setup-${row.id}`} disabled={checking || waiting} onClick={() => void recheck(row.id)}>{label}</button></div>}
      {checkError?.row === row.id && <p className="ui-status" data-tone="error" role="alert">{checkError.message}</p>}
      {throttledText(row.id) && <p className="ui-status" data-tone="neutral" role="status">{throttledText(row.id)}</p>}
    </li>)}</ul>
  </section>;
}

const credentialPath = "/admin/web-updates/credential";
const tokenFieldId = "update-token-field";
/**
 * Settings > Updates > Setup: the one optional GitHub token. An Admin pastes it here; the Worker checks it against GitHub
 * and stores it encrypted. The value is write-only: it is never sent back, so the field is always empty.
 */
export function UpdateSetupPanel({ setup, onSetup }: { setup?: UpdateSetup; onSetup?: (setup: UpdateSetup) => void }) {
  const { checking, checkError, recheck, lastCheck, waiting, label, throttledText } = useSetupRecheck(onSetup);
  const latest = useRef(setup); latest.current = setup;
  const [token, setToken] = useState(""); const [busy, setBusy] = useState<"save" | "remove">(); const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState<{ tone: Tone; text: string }>();
  const field = useRef<HTMLInputElement>(null); const removeButton = useRef<HTMLButtonElement>(null); const confirmButton = useRef<HTMLButtonElement>(null);
  // Returning to the tab after merging a pull request or running a workflow on GitHub checks unsettled rows again, at most once a minute.
  useEffect(() => { function visible() { const current = latest.current; if (!document.hidden && current && settling(current) && Date.now() - lastCheck.current >= 60_000) void recheck(); } document.addEventListener("visibilitychange", visible); return () => document.removeEventListener("visibilitychange", visible); }, []);
  // Remove is replaced by the confirmation while it is open, so focus returns to it once it is back on the page.
  const backToRemove = useRef(false);
  useEffect(() => { if (confirming) confirmButton.current?.focus(); else if (backToRemove.current) { backToRemove.current = false; removeButton.current?.focus(); } }, [confirming]);
  // The field is disabled while a save or removal runs, so focus returns to it only once that has finished.
  const refocus = useRef(false);
  useEffect(() => { if (!busy && refocus.current) { refocus.current = false; field.current?.focus(); } }, [busy]);
  // The switch to the LancerLogin workflow: the pull request it opened, until setup reports it (or a reload).
  const [proposal, setProposal] = useState<RepositoryFilesProposal>(); const [switching, setSwitching] = useState(false);
  const [switchError, setSwitchError] = useState<{ code: string; message: string }>();
  if (!setup) return null;
  const row = tokenRow(setup); const phase = switchPhase(setup, proposal?.pullRequest);
  const tone: Tone = phase ? "warning" : row.tone === "error" ? "error" : row.tone === "warning" || row.note ? "warning" : row.tone;
  const credential = setupCredential(setup); const repositoryLabel = setup.repository ?? "the deployment repository";
  const badge = !phase ? { badge: row.badge, tone: row.tone } : phase.phase !== "before" ? { badge: "Saved", tone: "success" as Tone } : credential.source === "stored" ? { badge: row.badge, tone: row.tone } : { badge: "Not saved", tone: "neutral" as Tone };
  const offerRemove = phase ? credential.source === "stored" : row.inUse;
  async function change(method: "PUT" | "DELETE") {
    setBusy(method === "PUT" ? "save" : "remove"); setMessage(undefined); setSwitchError(undefined);
    try {
      const response = await fetch(`${apiBaseUrl}${credentialPath}`, { method, credentials: "include", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify(method === "PUT" ? { token: token.trim() } : {}) });
      const result = await response.json().catch(() => ({})) as { code?: string; error?: string; contents?: string; moduleChanges?: string; switchPending?: boolean };
      if (!response.ok) throw new Error(webUpdateError(result.code, result.error ?? (method === "PUT" ? "The token could not be saved. Try again later." : "The token could not be removed. Try again later.")));
      setToken(""); setConfirming(false); setProposal(undefined);
      // A token saved pending the switch: the card itself now says it was saved and offers the switch.
      setMessage(method === "DELETE" ? { tone: "neutral", text: result.moduleChanges === "kept" ? "Token removed. Updates from this page are off until a token is pasted. Module changes still use the earlier module token." : "Token removed. Updates and module changes from the dashboard are off until a token is pasted." }
        : result.switchPending ? undefined
        : result.contents === "refused" ? { tone: "warning", text: earlierWorkflowPresent(setup) ? "Token saved for updates only: it has no access to the repository's contents. To switch to the LancerLogin workflow, follow the steps above with a token that has all four permissions." : result.moduleChanges === "legacy" ? "Token saved for updates. It has no access to the repository's contents, so module changes keep using the earlier module token." : "Token saved for updates. It has no access to the repository's contents, so module changes need Contents: Read and write added to it on GitHub." }
        : { tone: "success", text: "Token saved." });
      await recheck("token");
      refocus.current = !result.switchPending || method === "DELETE";
    } catch (cause) { setMessage({ tone: "error", text: (cause as Error).message }); if (method === "DELETE") { backToRemove.current = true; setConfirming(false); } }
    finally { setBusy(undefined); }
  }
  /** Switch to the LancerLogin workflow: opens the transition pull request with the saved token (or returns the open one). */
  async function switchWorkflow() {
    setSwitching(true); setSwitchError(undefined); setMessage(undefined);
    try {
      const response = await fetch(`${apiBaseUrl}${proposalPath}`, { method: "POST", credentials: "include", cache: "no-store", headers: { "content-type": "application/json" }, body: "{}" });
      const result = await response.json().catch(() => ({})) as RepositoryFilesProposal & { code?: string; error?: string };
      // The files already match: the switch was merged since this page last asked. The Worker has just checked, so
      // reading setup again shows the card done instead of an error.
      if (!response.ok && result.code === "repository_files_current") { await recheck("token"); return; }
      if (!response.ok) throw Object.assign(new Error(webUpdateError(result.code, result.error ?? "The pull request could not be opened. Try again later.")), { code: result.code ?? "" });
      setProposal(result);
    } catch (cause) { setSwitchError({ code: (cause as { code?: string }).code ?? "", message: (cause as Error).message }); }
    finally { setSwitching(false); }
  }
  const permission = missingRepositoryPermission(switchError?.code);
  const removeControl = <button ref={removeButton} className="ui-button" type="button" disabled={Boolean(busy)} onClick={() => { setMessage(undefined); setConfirming(true); }}>Remove</button>;
  const removeConfirmation = confirming && <div className="update-token-remove" role="group" aria-labelledby="update-token-remove-title">
    <p id="update-token-remove-title">Remove the token? Updates and module changes from the dashboard stop working until a new token is pasted.</p>
    <div className="update-token-paste-row"><button ref={confirmButton} className="ui-button ui-button--danger" type="button" disabled={Boolean(busy)} onClick={() => void change("DELETE")}>{busy === "remove" ? "Removing…" : "Remove token"}</button><button className="ui-button" type="button" disabled={Boolean(busy)} onClick={() => { backToRemove.current = true; setConfirming(false); }}>Cancel</button></div>
  </div>;
  /** The way out of the switch (B and C): remove the saved token, with the same confirmation. There is no field here. */
  const switchRemove = <>{!confirming && <div className="update-token-paste-row update-switch-remove">{removeControl}</div>}{removeConfirmation}</>;
  const tokenForm = <>
    <form className="update-token-paste" onSubmit={(event) => { event.preventDefault(); if (token.trim() && !busy) void change("PUT"); }}>
      <label htmlFor={tokenFieldId}>{!phase && row.inUse ? "Replace token" : "GitHub token"}</label>
      <div className="update-token-paste-row">
        <input ref={field} id={tokenFieldId} name={tokenFieldId} className="ui-control" type="password" autoComplete="new-password" autoCapitalize="none" autoCorrect="off" spellCheck={false} data-1p-ignore data-lpignore="true" placeholder="github_pat_…" aria-describedby={`${tokenFieldId}-help`} value={token} disabled={Boolean(busy)} onChange={(event) => setToken(event.target.value)} />
        <button className="ui-button ui-button--primary" type="submit" disabled={!token.trim() || Boolean(busy)}>{busy === "save" ? "Checking…" : "Save"}</button>
        {offerRemove && !confirming && removeControl}
      </div>
      <p id={`${tokenFieldId}-help`} className="field-help">{phase ? `Saving checks that the token can reach ${repositoryLabel}.` : `A fine-grained token for only ${repositoryLabel}, with ${earlierWorkflowPresent(setup) && setup.switchAvailable === false ? `${earlierWorkflowTokenPermissions}: while the repository still has upgrade-web.yml, a token with Contents is refused` : tokenPermissions}. Saving checks that it can read the private repository and its update workflow. GitHub shows a missing write permission only when an update starts or a module change is committed. Required reviewers on the repository's production environment are the complete protection: every run then waits for a person's approval on GitHub.`}</p>
    </form>
    {removeConfirmation}
  </>;
  const body = !phase ? <>
      <p className="field-help">{row.detail}</p>
      {row.ignored && <p className="ui-status settings-notice update-token-ignored" data-tone="neutral" role="status">{row.ignored}</p>}
      {row.note && <p className="ui-status settings-notice update-token-note" data-tone="warning">{row.note}</p>}
      <FixLinks label="Fix the GitHub token" links={row.links} />
      {row.recheck && <div className="update-setup-recheck"><button className="ui-button" type="button" aria-describedby={`update-setup-${row.id}`} disabled={checking || waiting || Boolean(busy)} onClick={() => void recheck("token")}>{label}</button></div>}
      {row.steps && <SetupSteps label="Steps to create the token" steps={row.steps} />}
      {tokenForm}
    </>
    : phase.phase === "before" ? <>
      {row.ignored && <p className="ui-status settings-notice update-token-ignored" data-tone="neutral" role="status">{row.ignored}</p>}
      <SetupSteps label="Steps to switch to one token" steps={tokenSteps(setup.repository, undefined, true)} />
      <p className="field-help">{switchAfterText}</p>
      {tokenForm}
    </>
    : phase.phase === "switch" ? <>
      <p className="ui-status settings-notice update-token-saved" data-tone="success" role="status">{credential.expiresAt ? `Token saved. Valid until ${new Date(credential.expiresAt).toLocaleDateString()}.` : "Token saved. It does not expire."}</p>
      <div className="update-switch">
        <button className="ui-button ui-button--primary" type="button" aria-describedby="update-switch-help" disabled={switching} onClick={() => void switchWorkflow()}>{switching ? "Opening pull request…" : switchButtonLabel}</button>
        <p id="update-switch-help" className="field-help">Opens a pull request that adds lancerlogin.yml and removes the earlier workflows.</p>
      </div>
      {switchError && <p className="ui-status settings-notice" data-tone="error" role="alert">{switchError.message}</p>}
      {switchError?.code === "repository_files_launcher_disabled" && <FixLinks label="Enable the LancerLogin workflow" links={fixLinks(["launcher"], setup.repository)} />}
      {permission && <SetupSteps label="Add the missing permission" steps={permissionSteps([permission], `Come back to this page and choose ${switchButtonLabel} again.`)} />}
      {switchRemove}
    </>
    : <>
      <p className="update-switch-open">Pull request #{phase.pullRequest.number} is open — merge it on GitHub to finish.</p>
      <div className="update-token-paste-row">
        <a className="ui-button ui-button--primary" href={phase.pullRequest.url} target="_blank" rel="noreferrer">Open the pull request</a>
        <button className="ui-button" type="button" disabled={checking || waiting} onClick={() => void recheck("token")}>{label}</button>
      </div>
      {switchRemove}
    </>;
  return <section className="ui-card update-setup-card" aria-labelledby={setupHeadingId}>
    <div className="panel-heading"><h2 id={setupHeadingId} tabIndex={-1}>Setup</h2><span className="status-pill ui-status update-setup-count" data-tone={tone}>{phase ? "Earlier workflow" : row.inUse && row.tone !== "error" ? "Set up" : "Not set up"}</span></div>
    <ul className="update-setup-list update-token-list"><li className="update-setup-row update-token-row" data-setup={row.id} data-switch={phase?.phase} aria-labelledby={`update-setup-${row.id}`}>
      <div className="update-setup-row-heading">
        <div className="update-token-name"><strong id={`update-setup-${row.id}`}>{row.label}</strong><span className="field-help">{row.kind}</span></div>
        <div className="update-token-actions"><span className="ui-status update-setup-badge" data-tone={badge.tone}>{badge.badge}</span></div>
      </div>
      {credential.classic && <p className="ui-status settings-notice update-token-note update-token-classic" data-tone="warning">{classicTokenText(repositoryLabel)}</p>}
      {body}
      {message && <p className="ui-status settings-notice" data-tone={message.tone} role={message.tone === "error" ? "alert" : "status"}>{message.text}</p>}
      {checkError?.row === "token" && <p className="ui-status settings-notice" data-tone="error" role="alert">{checkError.message}</p>}
      {throttledText("token") && <p className="ui-status settings-notice" data-tone="neutral" role="status">{throttledText("token")}</p>}
    </li></ul>
  </section>;
}

/** Where an installation still on the earlier workflows is in the switch to the LancerLogin workflow. */
export type SwitchPhase = { phase: "before" } | { phase: "switch" } | { phase: "open"; pullRequest: PullRequestLink };
/**
 * before: the repository still has upgrade-web.yml and no usable token is saved for the switch (the four steps and the
 * field). switch: a token is saved pending the switch (Switch to the LancerLogin workflow). open: its pull request is
 * open, as just opened here (proposed) or as the repository files check reports it. undefined once the switch is merged,
 * or for a repository that never had the earlier workflows: the card is the usual token card.
 */
export function switchPhase(setup: UpdateSetup, proposed?: PullRequestLink): SwitchPhase | undefined {
  // A Worker that cannot propose the switch keeps the earlier card.
  if (setup.switchAvailable === false) return undefined;
  const credential = setupCredential(setup);
  const usable = credential.source === "stored" && (credential.state === "ready" || credential.state === "expiring");
  // A usable pasted token that is not pending and has Contents is past the switch, whatever a cached workflow check says.
  if (usable && !credential.switchPending && !credential.savedWithoutContents) return undefined;
  if (credential.switchPending && usable) {
    const files = setup.repositoryFiles;
    const open = proposed ?? (files?.state === "outdated" && files.removed?.length ? files.pullRequest : null);
    return open ? { phase: "open", pullRequest: open } : { phase: "switch" };
  }
  return credential.switchPending || earlierWorkflowPresent(setup) ? { phase: "before" } : undefined;
}
const dismissalKey = "lancerlogin-update-credential-warning-dismissed";
function readDismissal(): string { try { return localStorage.getItem(dismissalKey) ?? ""; } catch { return ""; } }
/** A dismissible warning while the GitHub token expires within 14 days. Dismissal lasts until the expiry changes. */
export function CredentialExpiryBanner({ setup }: { setup?: UpdateSetup }) {
  const [dismissed, setDismissed] = useState(readDismissal);
  const credential = setup?.dispatchCredential;
  if (credential?.state !== "expiring" || !credential.expiresAt || dismissed === credential.expiresAt) return null;
  const expiresAt = credential.expiresAt;
  return <div className="ui-status settings-notice update-credential-banner" data-tone="warning">
    <p role="status">The GitHub token expires {formatDate(expiresAt)}. Before then, create a new token and paste it under Setup below, or updates from this page will stop working.</p>
    <FixLinks label="Renew the GitHub token" links={fixLinks(credentialLinkKinds, setup!.repository)} />
    <button className="ui-button" type="button" aria-label="Dismiss credential expiry warning" onClick={() => { try { localStorage.setItem(dismissalKey, expiresAt); } catch { /* per-viewer convenience only */ } setDismissed(expiresAt); }}>Dismiss</button>
  </div>;
}
export const credentialExpiryNotice = (credential?: CredentialStatus) => credential?.state === "expiring" && credential.expiresAt ? `The GitHub token expires ${formatDate(credential.expiresAt)}. Renew it before then.` : "";
