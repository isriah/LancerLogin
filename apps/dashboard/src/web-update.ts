import { hasComparableStableVersions, isNewerRelease } from "./update-release.ts";

export type WebUpdateRequest = {
  requestId: string; targetTag: string; targetCommit: string; releaseNotes: string; releaseUrl: string;
  previousVersion: string; state: "prepared" | "dispatching" | "queued" | "awaiting_approval" | "running" | "verifying" | "succeeded" | "failed" | "recovery_required" | "expired";
  stage: string; createdAt: string; expiresAt: string; updatedAt: string; backupExported: boolean;
  maintenance: boolean; errorCode: string | null; runUrl: string | null; reloadReady: boolean;
  channel?: "stable" | "beta";
  /** The official module releases this request installs; official modules follow their own releases. */
  /** The releases this update installs for modules that follow their own releases. */
  moduleReleases?: Array<{ id: string; tag: string; label?: string }>;
  /** release installs a newer official release; modules redeploys the installed release with changed plugins. */
  mode?: "release" | "modules";
};
/** missing: not set up. expiring: expires within 14 days. rejected: GitHub refused it on the Worker's last call. */
export type CredentialStatus = { state: "missing" | "ready" | "expiring" | "expired" | "rejected"; expiresAt: string | null };
/** Setup readiness the Worker reports with update status; absent from older Workers and from prepare and start responses. */
/**
 * The one GitHub token on Settings > Updates > Setup. stored: pasted there. legacy: the earlier pair of environment
 * secrets, still working. removed: an Admin removed it. unreadable: the saved token can no longer be decrypted.
 * moduleChanges is contents_refused once GitHub refused the token the repository's contents.
 */
export type SetupCredential = CredentialStatus & {
  source: "stored" | "legacy" | "none"; verifiedAt: string | null; removed: boolean; unreadable: boolean; moduleChanges: "ready" | "contents_refused" | "not_set_up";
  /** Which token commits module changes: the pasted one, or an earlier module token kept beside an Actions-only one. */
  selection?: "stored" | "legacy" | "none"; savedWithoutContents?: boolean;
  /**
   * The pasted token can reach the repository's contents but was saved while upgrade-web.yml was there: it starts updates
   * and opens the switch pull request, and module changes wait for the switch. Absent otherwise.
   */
  switchPending?: boolean;
  /** A token in use is a classic one, which reaches every repository its owner can. Absent otherwise. */
  classic?: boolean;
  /** Earlier Worker secrets set again in Cloudflare after they were marked removed, so not used; absent when there are none. */
  ignoredSecrets?: string[];
  /** What marked them removed: Remove on this page, or the deletion of the installation. */
  ignoredAfter?: "removal" | "deletion";
};
export type UpdateSetup = {
  repository: string | null;
  /** Absent from Workers older than the pasted token. */
  credential?: SetupCredential;
  dispatchCredential: CredentialStatus; selectionCredential: CredentialStatus;
  controller: "current" | "upgrade_required" | "missing" | "unknown";
  /**
   * The workflow that runs this installation's installs and updates. launcher: the LancerLogin workflow (lancerlogin.yml).
   * legacy: the three earlier workflows. none: GitHub answered that neither update workflow is active. unknown: GitHub
   * has not been asked. Absent from Workers older than the launcher. What the repository holds: repositoryWorkflows.
   */
  workflow?: UpdateWorkflow;
  /** Whether the deployment repository's own workflow files match the installed release; absent from older Workers. */
  repositoryFiles?: RepositoryFiles;
  /** The latest "Refresh web update credential" run, for an installation that can still use that earlier workflow; absent otherwise. */
  refreshRun?: RefreshRun;
  /** false when this Worker cannot switch the repository to the LancerLogin workflow (no installation slug); absent otherwise. */
  switchAvailable?: boolean;
};
export type PullRequestLink = { number: number; url: string };
export type UpdateWorkflow = "launcher" | "legacy" | "none" | "unknown";
/** removed: the outdated paths the pull request deletes, because the launcher workflow replaces them. */
export type RepositoryFiles = { state: "current" | "outdated" | "permission_required" | "unknown"; release: string | null; outdated: string[]; pullRequest: PullRequestLink | null; removed?: string[] };
export type RefreshRun = {
  state: "none" | "running" | "succeeded" | "failed" | "unknown"; runUrl: string | null; finishedAt: string | null;
  code: string | null; reason: "coded" | "unexplained" | "unreadable" | null; failedStep: string | null;
};
export type RepositoryFilesProposal = { pullRequest: PullRequestLink; created: boolean; release: string; files: string[] };
export type WebUpdateResponse = { releaseVersion: string; workflowUrl: string; request: WebUpdateRequest | null; activeRequest?: WebUpdateRequest | null; latestCompletedRequest?: WebUpdateRequest | null; setup?: UpdateSetup;
  /** Only in the answer to the preparation that skipped them: modules that follow their releases but were not looked up, so this update keeps the release they run. */
  deferredModules?: Array<{ id: string; label?: string }> };
/** What the card and the Modules notice say about modules a prepared update did not look up. */
export function deferredModulesText(modules: ReadonlyArray<{ id: string; label?: string }>): string {
  const names = modules.map((module) => module.label ?? module.id);
  const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0] ?? "";
  return `This update does not update ${list}: LancerLogin could not look up ${names.length === 1 ? "its" : "their"} releases in time, so ${names.length === 1 ? "it keeps" : "they keep"} the installed version. Update ${names.length === 1 ? "it" : "them"} again after this update finishes. If ${names.length === 1 ? "it is" : "one is"} skipped again, choose Hold at this version on its row, update it there, then choose Follow releases.`;
}

export const isTerminalWebUpdate = (request: WebUpdateRequest) => ["succeeded", "failed", "expired"].includes(request.state);

export const tokenCreationUrl = "https://github.com/settings/personal-access-tokens/new";
export const dispatchSecretName = "LANCERLOGIN_WEB_UPDATE_TOKEN";
export const selectionSecretName = "LANCERLOGIN_MODULE_SELECTION_TOKEN";
/**
 * Which workflow files the deployment repository has, as far as this page can tell. launcher: lancerlogin.yml. legacy:
 * the three earlier workflows. unknown: nothing says, so texts stay neutral and links open the repository's Actions page
 * instead of a workflow file that may not exist.
 */
export type RepositoryWorkflows = "launcher" | "legacy" | "unknown";
const earlierWorkflowFile = /^\.github\/workflows\/(?:provision-template|upgrade-web|refresh-web-update-credential)\.yml$/;
/**
 * Decided from what the repository actually holds. An active workflow says so (setup.workflow). When none is active, or
 * the Worker does not say, the repository files check does: earlier workflow files still there mean legacy. Otherwise,
 * and without setup (an older Worker, or an error before it loaded), it is unknown.
 */
export function repositoryWorkflows(setup?: Pick<UpdateSetup, "workflow" | "repositoryFiles"> | null): RepositoryWorkflows {
  if (setup?.workflow === "launcher" || setup?.workflow === "legacy") return setup.workflow;
  const files = setup?.repositoryFiles;
  if (files?.state === "outdated" && [...files.outdated, ...(files.removed ?? [])].some((path) => earlierWorkflowFile.test(path))) return "legacy";
  return "unknown";
}
/** How a sentence names the workflow that installs, resumes and upgrades. */
export const installWorkflowPhrase = (workflows?: RepositoryWorkflows | null) => workflows === "launcher" ? 'the "LancerLogin" workflow' : workflows === "legacy" ? 'the "Install or upgrade LancerLogin" workflow'
  : 'the installation workflow ("LancerLogin", or "Install or upgrade LancerLogin" in a repository created before it)';
/**
 * Pages in the private deployment repository, when the Worker reported a valid repository. install and controller are
 * the one LancerLogin workflow on the launcher, the earlier two files in a legacy repository, and the Actions page, which
 * lists whatever the repository has, when that is unknown. refresh exists only in a legacy repository.
 */
export function deploymentLinks(repository?: string | null, workflows?: RepositoryWorkflows | null) {
  const repo = repository && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) ? `https://github.com/${repository}` : undefined;
  const page = (launcher: string, earlier: string) => repo && (workflows === "launcher" ? `${repo}/actions/workflows/${launcher}` : workflows === "legacy" ? `${repo}/actions/workflows/${earlier}` : `${repo}/actions`);
  return {
    environments: repo && `${repo}/settings/environments`,
    refresh: repo && `${repo}/actions/workflows/refresh-web-update-credential.yml`,
    install: page("lancerlogin.yml", "provision-template.yml"),
    controller: page("lancerlogin.yml", "upgrade-web.yml"),
    launcher: repo && `${repo}/actions/workflows/lancerlogin.yml`,
    actions: repo && `${repo}/actions`,
  };
}
export type FixLink = { label: string; href: string };
/** One numbered setup step; link, when present, opens the page the step happens on. */
export type SetupStep = { text: string; link?: FixLink };
const repositoryName = (repository?: string | null) => repository && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) ? repository : undefined;
/** The token as Setup shows it; an older Worker reports only the two earlier credentials. */
export function setupCredential(setup: UpdateSetup): SetupCredential {
  if (setup.credential) return setup.credential;
  const none = setup.dispatchCredential.state === "missing" && setup.selectionCredential.state === "missing";
  return { ...setup.dispatchCredential, source: none ? "none" : "legacy", verifiedAt: null, removed: false, unreadable: false, moduleChanges: setup.selectionCredential.state === "missing" ? "not_set_up" : "ready" };
}
export const tokenPermissions = "Actions and Contents: Read and write";
/** What a token may have on a Worker that cannot switch while the repository still has upgrade-web.yml. */
export const earlierWorkflowTokenPermissions = "Actions: Read and write only";
const earlierWorkflowPath = ".github/workflows/upgrade-web.yml";
/**
 * Whether the deployment repository still has the earlier update workflow, upgrade-web.yml, so Setup offers the switch to
 * the LancerLogin workflow. It is the active update workflow, or the repository files check still lists it, which it
 * does beside an active launcher until the pull request that removes it is merged. Unknown (no usable token yet, GitHub
 * not answering) counts as not present.
 */
export function earlierWorkflowPresent(setup?: Pick<UpdateSetup, "workflow" | "repositoryFiles"> | null): boolean {
  if (setup?.workflow === "legacy") return true;
  const files = setup?.repositoryFiles;
  return files?.state === "outdated" && [...files.outdated, ...(files.removed ?? [])].includes(earlierWorkflowPath);
}
/** The button on Settings > Updates > Setup that opens the pull request moving the repository to the LancerLogin workflow. */
export const switchButtonLabel = "Switch to the LancerLogin workflow";
/** Said under the switch steps. */
export const switchAfterText = "That's it. Afterwards you can delete the two earlier token secrets on GitHub.";
/**
 * Numbered steps to create the one GitHub token. The last creation step happens on Settings > Updates, where it is pasted.
 * earlier: the repository still has upgrade-web.yml, so the steps are the switch: one token with all four permissions,
 * Save, Switch to the LancerLogin workflow, merge. where: how a step names Settings > Updates. canSwitch false (a Worker
 * without an installation slug, which cannot propose the switch): the token has Actions only, because Save refuses one
 * with Contents while upgrade-web.yml is there.
 */
export function tokenSteps(repository?: string | null, last = "Paste it below and choose Save.", earlier = false, where = "On this page", canSwitch = true): SetupStep[] {
  const repo = repositoryName(repository);
  const [owner, name] = repo ? repo.split("/") : [];
  const create = [
    { text: "Create a new fine-grained personal access token on GitHub.", link: { label: "Create a GitHub fine-grained token", href: tokenCreationUrl } },
    { text: repo ? `Set Resource owner to ${owner}. Under Repository access, choose Only select repositories and pick ${name}.` : "Set Resource owner to the account that owns the deployment repository. Under Repository access, choose Only select repositories and pick the deployment repository." },
  ];
  if (earlier && !canSwitch) return [
    ...create,
    { text: "Under Repository permissions, set only Actions to Read and write. While the repository still has the earlier workflow upgrade-web.yml, Save refuses a token with Contents." },
    { text: "Choose a long expiration, such as one year, then generate the token and copy it." },
    { text: last },
  ];
  if (!earlier) return [
    ...create,
    { text: "Under Repository permissions, set Actions and Contents to Read and write." },
    { text: "Choose a long expiration, such as one year, then generate the token and copy it." },
    { text: last },
  ];
  return [
    { text: `Create a fine-grained GitHub token for ${repo ?? "the deployment repository"} with Actions, Contents, Pull requests and Workflows set to Read and write, and a long expiration.`, link: { label: "Create the token on GitHub", href: tokenCreationUrl } },
    { text: last },
    { text: `${where === "On this page" ? "Choose" : `${where}, choose`} ${switchButtonLabel}.` },
    { text: "Merge the pull request it opens on GitHub.", ...(repo ? { link: { label: "Pull requests on GitHub", href: `https://github.com/${repo}/pulls` } } : {}) },
  ];
}
export const tokenSettingsUrl = "https://github.com/settings/personal-access-tokens";
const permissionLabels = { contents: "Contents", pull_requests: "Pull requests", workflows: "Workflows" } as const;
export type RepositoryPermission = keyof typeof permissionLabels;
/** Steps to add repository permissions to the existing GitHub token. Its value does not change. */
export function permissionSteps(permissions: readonly RepositoryPermission[], last = "Come back to this page and choose Update repository files again."): SetupStep[] {
  const names = permissions.map((permission) => permissionLabels[permission]);
  const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0] ?? "";
  return [
    { text: "Open your fine-grained tokens on GitHub and choose the token this installation uses.", link: { label: "Open your fine-grained tokens", href: tokenSettingsUrl } },
    { text: `Under Repository permissions, set ${list} to Read and write, then save. The token itself does not change, so there is nothing to paste again.` },
    { text: last },
  ];
}
export const repositoryPermissions: readonly RepositoryPermission[] = ["contents", "pull_requests", "workflows"];
const permissionErrors: Record<string, RepositoryPermission> = { repository_files_contents_permission: "contents", repository_files_pull_requests_permission: "pull_requests", repository_files_workflows_permission: "workflows" };
/** The permission a repository file update was refused for, if that is why it failed. */
export const missingRepositoryPermission = (code?: string | null): RepositoryPermission | undefined => code ? permissionErrors[code] : undefined;
type LinkKind = "token" | "environments" | "refresh" | "install" | "controller" | "launcher" | "actions";
const actionsLabel = "Open the deployment repository's Actions";
const linkLabels = (workflows?: RepositoryWorkflows | null): Record<LinkKind, string> => ({
  token: "Create a GitHub fine-grained token",
  environments: "Open the deployment repository's environments",
  refresh: "Run Refresh web update credential",
  install: workflows === "launcher" ? "Run the LancerLogin workflow" : workflows === "legacy" ? "Run Install or upgrade LancerLogin" : actionsLabel,
  controller: workflows === "launcher" ? "Open the LancerLogin workflow" : workflows === "legacy" ? "Open the update controller workflow" : actionsLabel,
  launcher: "Open the LancerLogin workflow",
  actions: actionsLabel,
});
/** workflows: which workflow files the repository has (repositoryWorkflows(setup)); the install and controller links follow it. */
export function fixLinks(kinds: readonly LinkKind[], repository?: string | null, workflows?: RepositoryWorkflows | null): FixLink[] {
  const links = { ...deploymentLinks(repository, workflows), token: tokenCreationUrl }; const labels = linkLabels(workflows);
  return kinds.flatMap((kind) => links[kind] ? [{ label: labels[kind], href: links[kind]! }] : []);
}
export const credentialLinkKinds: readonly LinkKind[] = ["token"];

const pasteToken = `Create a GitHub fine-grained token scoped to the deployment repository with ${tokenPermissions}, then paste it under Settings > Updates > Setup.`;
const pasteNewToken = "Create a new token and paste it under Settings > Updates > Setup.";
const sameToken = "Its value does not change, so there is nothing to paste again.";
// {install} is how the installation workflow is named (installWorkflowPhrase), filled in by webUpdateError for the workflows the repository has.
const manualUpgrade = `Until then, update by running {install} with operation "upgrade" in the deployment repository.`;
const diagnosticRun = "Open the diagnostic run in GitHub (Diagnostics and manual recovery below) to see the error";
const recoveryNeeded = `The installation needs recovery: ${diagnosticRun}, then follow Manual recovery in the installation guide. Do not start another update.`;
const errors: Record<string, string> = {
  not_configured: `Dashboard updates are not configured: this installation does not know its private deployment repository. Run {install} with operation "upgrade" in the deployment repository to record it.`,
  credential_required: `Dashboard updates are not set up: this installation has no GitHub token, or the token cannot read the deployment repository. ${pasteToken} ${manualUpgrade}`,
  credential_expired: `The GitHub token has expired. ${pasteNewToken}`,
  credential_expiring: `The GitHub token expires within 24 hours, too soon to finish an update safely. ${pasteNewToken}`,
  dispatch_credential_rejected: `GitHub rejected the GitHub token. It was revoked, regenerated or has expired. ${pasteNewToken}`,
  credential_permission: `The GitHub token is missing a GitHub permission. Edit the fine-grained token so it covers the deployment repository with Actions: Read and write. ${sameToken}`,
  not_private: "Dashboard updates run only from a private deployment repository. Make the deployment repository private in its GitHub settings, then prepare the update again.",
  workflow_required: "No update workflow is active in the deployment repository. Enable the LancerLogin workflow (.github/workflows/lancerlogin.yml) on GitHub, or add it with Update repository files under Diagnostics and manual recovery. A repository that still has the earlier upgrade-web.yml can enable that instead. Then prepare the update again.",
  workflow_invalid: "GitHub refused to start the update workflow. Make .github/workflows/lancerlogin.yml on the main branch of the deployment repository match this release's: Update repository files under Diagnostics and manual recovery opens a pull request for it. Then prepare the update again.",
  cooldown: "GitHub or this installation is limiting update requests. Try again after the cooldown clears. If an update was recently started, wait at least two minutes from that start, and after a Cancel, two minutes from when the cancelled update was prepared; provider limits may take longer.",
  already_current: "This installation is current.",
  release_unavailable: "A complete official release on this update track is unavailable. Try preparing again later.",
  controller_upgrade_required: "Beta updates need a newer update workflow than this repository's upgrade-web.yml. Use Update repository files under Diagnostics and manual recovery to replace the earlier workflows with the LancerLogin workflow, merge its pull request, then prepare the update again.",
  channel_changed: "The update track changed. Prepare a new update and download its associated backup.",
  invalid_request: "The update request is invalid. Refresh status before continuing.",
  request_missing: "The prepared update could not be found. Refresh status before preparing again.",
  request_expired: "This prepared update expired. Prepare a new update and download its associated backup.",
  backup_required: "Download this update's entire-installation backup and confirm that the file was saved before starting.",
  provider_unavailable: "GitHub is temporarily unavailable. Refresh status before trying again.",
  run_mismatch: "The workflow run could not be matched to this request safely, so its status is not trusted. Open the diagnostic run in GitHub and inspect it. Do not start another update.",
  dispatch_ambiguous: "GitHub's dispatch response was uncertain. LancerLogin is reconciling this request; do not start another update.",
  dispatch_unresolved: "No unique workflow run could be matched to this request. Open the update workflow's runs in GitHub to find out whether it ran. Do not start another update until you know.",
  selection_credential_required: `Module changes from the dashboard are not set up. ${pasteToken}`,
  selection_switch_pending: "Module changes from the dashboard start once the deployment repository has switched to the LancerLogin workflow. Choose Switch to the LancerLogin workflow under Settings > Updates > Setup and merge the pull request it opens.",
  selection_switch_unavailable: "Module changes from the dashboard are not available: the deployment repository still has upgrade-web.yml, and this installation cannot switch to the LancerLogin workflow because it does not know its installation slug. Edit lancerlogin.modules.json in the deployment repository instead.",
  selection_credential_expired: `The GitHub token has expired. ${pasteNewToken}`,
  selection_credential_rejected: `GitHub rejected the GitHub token. It was revoked, regenerated or has expired. ${pasteNewToken}`,
  selection_credential_permission: `Module changes need Contents: Read and write on the GitHub token. Edit the token on GitHub so it covers the deployment repository with that permission. ${sameToken}`,
  selection_unavailable: "The module selection could not be read from the private deployment repository. Try again later.",
  selection_invalid: "lancerlogin.modules.json in the deployment repository is invalid. Fix it on the main branch, then prepare the update again.",
  module_selection_changed: "The module selection changed after this update was prepared. Prepare it again and download its associated backup.",
  module_selection_preflight: "The module selection deployed by this update did not match the prepared one, so nothing changed. Prepare it again.",
  superseded_by_later_release: "A later reviewed release repaired this installation. The earlier update remains in history and no longer blocks writes.",
  preflight_failed: `The update stopped during its preflight checks, before anything changed. ${diagnosticRun}, fix what it reports, then prepare the update again.`,
  workflow_stopped_unchanged: `The update workflow was cancelled, timed out or failed before any migration or deployment, so nothing changed and writes resumed. ${diagnosticRun}, then prepare the update again.`,
  workflow_incomplete: `The update workflow finished without confirming a healthy installation. ${recoveryNeeded}`,
  build_failed: `The update failed while building, before any change. ${diagnosticRun}, then prepare the update again.`,
  maintenance_failed: `The update failed while pausing writes, before any migration or deployment. ${diagnosticRun}, then prepare the update again.`,
  checkpoint_failed: `The update failed while recording its recovery checkpoint, before any migration or deployment. ${diagnosticRun}, then prepare the update again.`,
  migrations_failed: `The update failed while applying database migrations. ${recoveryNeeded}`,
  api_deployment_failed: `The update failed while deploying the API Worker. ${recoveryNeeded}`,
  pages_deployment_failed: `The update failed while deploying the dashboard to Pages. ${recoveryNeeded}`,
  health_failed: `The update deployed but the installation health check failed. ${recoveryNeeded}`,
  repository_files_contents_permission: "The GitHub token needs Contents: Read and write to update the repository's workflow files.",
  repository_files_pull_requests_permission: "The GitHub token needs Pull requests: Read and write to open a pull request with the updated files.",
  repository_files_workflows_permission: "The GitHub token needs Workflows: Read and write, because the updated files include workflows.",
  repository_files_current: "The repository's workflow files already match the installed release.",
};

const refreshScriptOld = "This usually means the repository runs an older copy of the refresh workflow. Use Update repository files below and merge the pull request on GitHub: it replaces the earlier workflows with the LancerLogin workflow. Then paste the GitHub token under Setup instead of running this workflow.";
/** Plain explanations for the codes "Refresh web update credential" reports (scripts/refresh-web-update-credential.mjs). */
const refreshFailures: Record<string, string> = {
  private_installation_required: "The workflow ran outside the private deployment repository. Run it from the private deployment repository, which must stay private.",
  installation_slug_required: "The production environment variable LANCERLOGIN_INSTALLATION_SLUG is missing. Copy it from the run summary of Install or upgrade LancerLogin.",
  private_repository_required: "The tokens must belong to the private deployment repository. Keep it private and run the workflow from it.",
  dispatch_credential_required: `The secret ${dispatchSecretName} is missing. Add the GitHub token as a production environment secret, then run the workflow again.`,
  dispatch_credential_rejected: `GitHub rejected ${dispatchSecretName}: it expired or was revoked. Create a new token, replace the secret, then run the workflow again.`,
  dispatch_credential_access_denied: `${dispatchSecretName} cannot read the deployment repository. Give the token access to this repository with Actions: Read and write, then run the workflow again.`,
  reviewed_workflow_required: "The update controller workflow (.github/workflows/upgrade-web.yml) is missing or disabled. Restore and enable it on main, then run the workflow again.",
  selection_credential_must_be_distinct: `${selectionSecretName} is the same token as ${dispatchSecretName}. Create a second token with Contents: Read and write on only this repository.`,
  selection_credential_rejected: `GitHub rejected ${selectionSecretName}: it expired or was revoked. Create a new token, replace the secret, then run the workflow again.`,
  selection_credential_access_denied: `${selectionSecretName} cannot read the deployment repository. Give the token access to this repository with Contents: Read and write, then run the workflow again.`,
  token_expiration_unreadable: "GitHub reported a token expiry in an unexpected format. Run the workflow again later.",
  fixed_account_resources_required: "Some production environment values are missing or wrong: LANCERLOGIN_INSTALLATION_SLUG, LANCERLOGIN_DATABASE_ID, LANCERLOGIN_API_URL, CLOUDFLARE_ACCOUNT_ID or CLOUDFLARE_API_TOKEN. Copy them from the run summary of Install or upgrade LancerLogin.",
  credential_target_unavailable: "Cloudflare did not find this installation's database or Worker. Check CLOUDFLARE_ACCOUNT_ID, LANCERLOGIN_DATABASE_ID, LANCERLOGIN_INSTALLATION_SLUG and the permissions of CLOUDFLARE_API_TOKEN.",
  account_token_invalid: "CLOUDFLARE_API_TOKEN is not active. Create a new Cloudflare Account API token and replace the secret.",
  database_identity_mismatch: "LANCERLOGIN_DATABASE_ID does not match this installation's database. Copy it from the run summary of Install or upgrade LancerLogin.",
  worker_database_mismatch: "The installation's Worker is not bound to LANCERLOGIN_DATABASE_ID. Check the variable against the run summary of Install or upgrade LancerLogin.",
  credential_upload_failed: "Cloudflare did not accept the Worker secrets. Check that CLOUDFLARE_API_TOKEN has Workers Scripts: Edit, then run the workflow again.",
  run_cancelled: "The run was cancelled before it finished. Run the workflow again.",
  run_timed_out: "The run took too long and was stopped. Run the workflow again.",
  run_skipped: "The run was skipped. Run it from the main branch of the private deployment repository.",
};
/** What the latest "Refresh web update credential" failure means, in plain words. */
export function refreshFailureText(run: RefreshRun, filesCurrent = false): string {
  if (run.reason === "unreadable") return `The run failed${run.failedStep ? ` at the step "${run.failedStep}"` : ""}. To see the reason here, add Checks: Read-only to the GitHub token, or open the run on GitHub.`;
  if (run.reason === "coded" && run.code) return refreshFailures[run.code] ?? `The run failed with the code ${run.code}. Open the run on GitHub to see how to fix it.`;
  return `The run stopped without saying why. ${filesCurrent ? "Open the run on GitHub to see the error." : refreshScriptOld}`;
}
export const refreshFailureCodes = Object.keys(refreshFailures);
const errorLinks: Record<string, readonly LinkKind[]> = {
  not_configured: ["install"],
  credential_required: [...credentialLinkKinds, "install"],
  credential_expired: credentialLinkKinds, credential_expiring: credentialLinkKinds, dispatch_credential_rejected: credentialLinkKinds,
  selection_credential_required: credentialLinkKinds, selection_credential_expired: credentialLinkKinds, selection_credential_rejected: credentialLinkKinds,
  workflow_required: ["controller"], workflow_invalid: ["controller"], controller_upgrade_required: ["controller"], dispatch_unresolved: ["controller"],
};
/** Pages that fix the failure a code names, when the deployment repository is known. workflows: repositoryWorkflows(setup). */
export function webUpdateErrorLinks(code: string | null | undefined, repository?: string | null, workflows?: RepositoryWorkflows | null): FixLink[] {
  return code && errorLinks[code] ? fixLinks(errorLinks[code]!, repository, workflows) : [];
}
const migrationLabels: Record<string, string> = { carpool: "Carpool", "hour-tracking": "Outreach Participation" };
/** workflows: repositoryWorkflows(setup), so a message names the installation workflow this repository has. */
export function webUpdateError(code?: string | null, fallback = "The web update could not be completed.", workflows?: RepositoryWorkflows | null) {
  if (code?.startsWith("module_migration_required")) {
    const names = code.split(":")[1]?.split(",").filter(Boolean).map((id) => migrationLabels[id] ?? id) ?? [];
    return `${names.length ? names.join(" and ") : "A module"} ${names.length > 1 ? "are" : "is"} in use and now a separate module. Nothing changed. Keep it by adding it in Settings > Modules, or turn it off there, then prepare the update again.`;
  }
  return code ? errors[code]?.replaceAll("{install}", installWorkflowPhrase(workflows)) ?? fallback : fallback;
}
export function webUpdateStatus(request: WebUpdateRequest) {
  const statuses: Record<WebUpdateRequest["state"], string> = {
    prepared: "Update prepared. Nothing changes until you confirm that you saved its backup.",
    dispatching: "Submitting this update to GitHub. Dispatch alone does not confirm installation.",
    queued: "Update queued in GitHub. Waiting for the workflow to start.",
    awaiting_approval: "Waiting for production approval in GitHub. An authorized reviewer must approve the run there.",
    running: "Update running. Builds and recovery checkpoints precede deployment.",
    verifying: "Verifying the API, dashboard and installation health. Completion is not yet confirmed.",
    succeeded: request.reloadReady ? "Update verified successfully. Both web releases and installation health are confirmed." : "Workflow completed. Waiting for verified installation health before reloading.",
    failed: "Update failed. Inspect the diagnostic run before deliberately preparing another update.",
    recovery_required: "Recovery required. Do not start another update. Open the diagnostic run in GitHub, then follow Manual recovery in the installation guide to repair the installation.",
    expired: "This prepared update expired. Prepare a new update and download its associated backup.",
  };
  const subject = request.mode === "modules" ? `Module changes for ${request.targetTag}` : `Update to ${request.targetTag}`;
  // A prepared request withdrawn with Cancel (POST /admin/web-updates/cancel) is recorded as expired with this code.
  if (request.state === "expired" && request.errorCode === "cancelled") return `${subject}. Cancelled before it started; nothing changed.`;
  return `${subject}. ${statuses[request.state]}${request.errorCode ? ` ${webUpdateError(request.errorCode)}` : ""}${request.maintenance ? " Installation writes are paused; kiosk scans remain queued for replay." : ""}`;
}
/** sessionStorage key naming the request whose verified update last reloaded this tab by itself. */
export const autoReloadKey = "lancerlogin-web-update-auto-reload";
export type ReloadMemory = { read: (key: string) => string | null; write: (key: string, value: string) => void };
/**
 * Whether this tab may reload by itself for a verified request: once per request, and only when the claim can be read
 * back, so a tab whose storage is blocked keeps the Reload updated dashboard button instead of reloading in a loop.
 */
export function claimAutoReload(requestId: string, memory: ReloadMemory): boolean {
  if (!requestId || memory.read(autoReloadKey) === requestId) return false;
  memory.write(autoReloadKey, requestId);
  return memory.read(autoReloadKey) === requestId;
}
/**
 * What a parent's start signal asks of the update card. A signal above the last handled one starts the flow when the card
 * can start right now (idle and its button enabled). The only wait is the card's first status read (`loading`); once
 * that has answered or failed, a signal the card cannot act on at once (backing up, ready to update, an error, nothing
 * available, another request active) is dropped, so it can never start the flow later by surprise. The parent sends a
 * signal only after it has loaded what the card needs, such as its committed pending changes.
 */
export function startSignalAction(signal: number | undefined, handled: number, startable: boolean, loading: boolean): "ignore" | "wait" | "start" | "drop" {
  if (signal === undefined || signal <= handled) return "ignore";
  if (startable) return "start";
  return loading ? "wait" : "drop";
}
/**
 * Whether the card may reload the tab by itself now. Never while a dialog is open or the Admin is typing in a field, so
 * an automatic reload cannot discard input; the card then keeps its Reload updated dashboard button instead.
 */
export function autoReloadAllowed(view: { activeElement: Element | null; querySelector: (selector: string) => Element | null }): boolean {
  if (view.querySelector("[role='dialog'], [role='alertdialog'], dialog[open]")) return false;
  const active = view.activeElement as (Element & { isContentEditable?: boolean }) | null;
  if (!active) return true;
  return !["INPUT", "TEXTAREA", "SELECT"].includes(active.tagName) && !active.isContentEditable;
}
/** A module-changes request keeps the release version, so a tab loaded before it finished needs a reload to use it. */
export function canReloadPluginChanges(request: WebUpdateRequest | undefined, loadedAt: number) {
  return Boolean(request && request.mode === "modules" && request.state === "succeeded" && request.reloadReady && !request.maintenance && Date.parse(request.updatedAt) > loadedAt);
}
export function canReloadWebUpdate(request: WebUpdateRequest, bundledVersion: string, installedVersion = request.targetTag) {
  return request.state === "succeeded" && request.reloadReady === true && !request.maintenance
    && isNewerRelease(request.targetTag, bundledVersion)
    && hasComparableStableVersions({ tag_name: request.targetTag, channel: request.channel, prerelease: request.targetTag.includes("-beta.") }, installedVersion)
    && !isNewerRelease(installedVersion, request.targetTag);
}
export function isCompletedWebUpdateHistory(request: WebUpdateRequest, installedVersion: string, bundledVersion: string) {
  if (request.state !== "succeeded" || !request.reloadReady || request.maintenance
    || !hasComparableStableVersions({ tag_name: request.targetTag, channel: request.channel, prerelease: request.targetTag.includes("-beta.") }, installedVersion)) return false;
  // A later manual deployment can supersede the last durable update request.
  return isNewerRelease(installedVersion, request.targetTag)
    || (installedVersion.replace(/^v/, "") === request.targetTag.replace(/^v/, "")
      && hasComparableStableVersions({ tag_name: request.targetTag, channel: request.channel, prerelease: request.targetTag.includes("-beta.") }, bundledVersion)
      && !isNewerRelease(request.targetTag, bundledVersion));
}
export function diagnosticUrl(value?: string | null) {
  try { const url = new URL(value ?? ""); return url.protocol === "https:" && !url.username && !url.password ? url.href : undefined; } catch { return undefined; }
}
