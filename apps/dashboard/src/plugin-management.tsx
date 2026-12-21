import { FormEvent, useEffect, useId, useRef, useState } from "react";
import { apiBaseUrl } from "./dashboard-api";
import { readDashboardReleaseState, type DashboardReleaseState } from "./dashboard-release";
import { useModalFocus } from "./modal-focus";
import { WebUpdateCard } from "./web-update-card";
import { canReloadPluginChanges, deferredModulesText, diagnosticUrl, type WebUpdateResponse } from "./web-update";
import { passwordProof, type PasswordParams } from "./password-hashing";
import { incompatibleCommitRefused } from "./plugin-commit-rule";
import { attachPendingEnableRequest, pageLoadedAt, prunePendingEnables, rememberPendingEnable } from "./pending-module-enable";

type Phase = "disabled" | "enabled" | "retained" | "deleting" | "deleted" | null;
type Pending = { kind: "add" | "upgrade" | "remove" | "revert"; id: string; source?: string; commit?: string; installedCommit?: string; version?: string | null; installedVersion?: string | null };
type LatestRelease = { tag: string; kind: "stable" | "beta"; commit: string | null };
/** A newer release this installation is not offered, with the reason its module gives. */
type SkippedRelease = { tag: string; reason: string };
export type PluginState = {
  releaseVersion: string; repository: string | null;
  credential: { state: "ready" | "missing" | "expired"; expiresAt: string | null };
  selection: { sha: string; present: boolean; officialModules: boolean; modules: Array<{ id: string; source: string; commit: string; follow?: "stable" | null; phase: Phase }> } | null;
  installed: Array<{ id: string; source: string; commit: string; official: boolean; selected: boolean; follows?: boolean; phase: Phase; version?: string | null; latest?: LatestRelease | null; latestUnavailable?: boolean; latestPending?: boolean; updateAvailable?: boolean; skipped?: SkippedRelease; releasePinVersion?: string | null }>;
  pending: Pending[];
  allowlist: { state: "none" | "configured" | "invalid" | "unknown"; sources?: string[] };
  activeUpdate: { requestId: string; mode: string; state: string } | null;
  /** Modules whose last migration attempt was refused or failed, so their new code may be running against older tables. */
  updateFailures?: ModuleUpdateFailure[];
  error: { code: string; message: string } | null;
  /** Some modules' releases are still being looked up: the Worker looks up a few per request, so the page loads again. */
  releasesPending?: boolean;
};
/** How often, and how many times, the page loads again while module releases are still being looked up. */
export const releaseFollowUpDelayMs = 1_000;
export const releaseFollowUpLimit = 20;
export type ModuleUpdateFailure = { moduleId: string; code: string; message: string; firstFailedAt: string; lastTriedAt: string };
/** How the signed-in Admin can confirm their identity again. Only module access grants ask for it. */
export type IdentityOptions = { freshUntil: number | null; password: boolean; google: boolean };
type Action = "add" | "upgrade" | "remove";
/** Follow the module's stable releases from the commit, or hold it at exactly that commit. */
type FollowChoice = "stable" | "hold";
/**
 * A change to look up and review. label, installedVersion and installedCommit only describe it in the panel. follow is
 * the choice an addition makes (following is the default) and the one a mode change makes; an update leaves it out, so
 * the entry keeps what it says. mode marks a change that only switches a module between following and held.
 */
type Draft = { action: Action; id: string; source: string; commit: string; label?: string; installedVersion?: string | null; installedCommit?: string; follow?: FollowChoice; mode?: "follow" | "hold" };
type ChangeBody = { action: Action; id?: string; source?: string; commit?: string; follow?: FollowChoice };
type Review = {
  action: Action; id: string; label?: string; trustRequired?: boolean; source: string | null; commit: string | null; previousCommit: string | null; official: boolean; selectionSha: string; reviewToken?: string;
  /** following: the entry would follow the module's releases. follow: whether this source's releases can be followed. */
  following?: boolean; follow?: { available: boolean; reason?: string }; followStatement?: string;
  metadata: { state: "compatible" | "incompatible" | "unknown"; reason?: string; version?: string; contract?: number; core?: string; tablePrefix?: string; migrations?: string[]; adoptedCoreMigrations?: number; upgradeRequiresMigrations?: string[] } | null;
  declaredNote: string; trustStatement: string; allowlist: string;
  /**
   * For a module ID LancerLogin knows, the Worker's check of the source against that module's own repository. When it
   * does not match, label is the module ID, and the review warns that the repository is not the known module's.
   */
  knownSource?: { label: string; source: string; matches: boolean };
};
type ReleaseLookup = { release: { tag: string; kind: "stable" | "beta"; commit: string; url: string | null } | null; reason?: string; skipped?: SkippedRelease };
/** A committed change. startUpdate: start the update card's backup step for it now. */
export type Committed = { message: string; saved: string; action: Action; id: string; commit?: string; label: string; startUpdate: boolean };
/** Whether the form still describes the reviewed change: source, module ID (when one was entered), commit and follow choice. */
function reviewMatches(form: Draft, change: ChangeBody): boolean {
  if (change.action === "remove") return form.id === change.id;
  const id = form.id.trim();
  return form.source.trim() === change.source && form.commit.trim().toLowerCase() === change.commit && form.follow === change.follow
    && (id ? id === change.id : form.action === "add");
}
export class RequestError extends Error { constructor(message: string, readonly code?: string) { super(message); } }

/** GET, or POST a JSON body, with the session cookie; failures carry the Worker's message and stable code. */
export async function request<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${apiBaseUrl}${path}`, { credentials: "include", cache: "no-store", ...(body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
  const result = await response.json().catch(() => ({})) as T & { error?: string; code?: string };
  if (!response.ok) throw new RequestError(result.error ?? "The request could not be completed.", result.code);
  return result;
}
/**
 * Identity confirmation with the Admin's own password: the Worker gives this Admin's salt, the browser computes the scrypt
 * result, and the Worker compares a SHA-256 of it. The caller's busy state covers the hashing. Module access grants use it.
 */
export async function confirmIdentityWithPassword(password: string, purpose?: "module_access"): Promise<{ freshUntil: number | null }> {
  const proof = await passwordProof(password, await request<PasswordParams>("/admin/plugins/reauthenticate/params", {}));
  return request<{ freshUntil: number | null }>("/admin/plugins/reauthenticate", { ...proof, ...(purpose ? { purpose } : {}) });
}
const short = (sha?: string | null) => sha ? sha.slice(0, 12) : "";
// A release version when the commit is a known release, otherwise the short commit.
const versionOr = (version: string | null | undefined, sha?: string | null) => version || short(sha);
const pendingText: Record<Pending["kind"], (change: Pending) => string> = {
  add: (change) => `Add ${change.id} at ${versionOr(change.version, change.commit)}`,
  upgrade: (change) => `Update ${change.id} from ${versionOr(change.installedVersion, change.installedCommit)} to ${versionOr(change.version, change.commit)}`,
  remove: (change) => `Remove ${change.id} (installed at ${versionOr(change.installedVersion, change.installedCommit)})`,
  revert: (change) => `Return ${change.id} to the version LancerLogin pins for this release`,
};
const commitPattern = /^[0-9a-f]{40}$/;
/** A repository as people read it: without the protocol or a trailing .git, for example github.com/owner/repository. */
const repositoryName = (source: string) => source.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/\/+$/, "").replace(/\.git$/i, "");
/** The review's warning when a repository declares a known module's ID but is not that module's repository. */
const knownSourceWarning = (known: { label: string; source: string }) => `This repository uses the ID of ${known.label}, but it is not ${known.label}'s repository (${repositoryName(known.source)}).`;
const repositoryPattern = /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.git$/;
/**
 * Fresh authentication for module access grants in Settings > Modules: the Admin's own password, or signing in with Google
 * again. Either lasts ten minutes. `onConfirm` posts the password and resolves true when the identity was confirmed.
 */
export function IdentityConfirmation({ options, freshUntil, busy, action, onConfirm }: { options: IdentityOptions; freshUntil: number | null; busy: boolean; action: string; onConfirm: (password: string) => Promise<boolean> }) {
  const [password, setPassword] = useState("");
  if (freshUntil && freshUntil > Date.now()) return <p className="field-help" role="status">Identity confirmed until {new Date(freshUntil).toLocaleTimeString()}.</p>;
  return <div className="plugin-reauth"><p>Confirm your identity to {action}. Confirmation lasts ten minutes.</p>
    {options.password && <form className="ui-form" onSubmit={(event) => { event.preventDefault(); void onConfirm(password).then((confirmed) => { if (confirmed) setPassword(""); }); }}><label>Your password<input className="ui-control" type="password" autoComplete="current-password" value={password} disabled={busy} required onChange={(event) => setPassword(event.target.value)} /></label><button className="ui-button" type="submit" disabled={busy || !password}>Confirm identity</button></form>}
    {options.google && <a className="ui-button" href={`${apiBaseUrl}/auth/google/start?reauth=modules`}>Sign in again with Google</a>}
    {!options.password && !options.google && <p className="ui-status" data-tone="error">Sign out and sign in again to confirm your identity.</p>}
  </div>;
}

const removalBlocked = (phase: Phase) => phase === "enabled" ? "Turn this module off and save before removing it." : phase === "retained" || phase === "deleting" ? "Its retained data must be deleted before the module can be removed." : "";

/**
 * Add, update or remove one module. Update looks up the module's newest stable release and checks it by itself;
 * Add does the same from the repository URL alone, reading the module ID from the repository. One button then commits
 * the change, and on Settings > Modules starts the update that installs it (startsUpdate). The trust acknowledgement is
 * asked only when the Worker's review says it is required: adding a module, or a change of source.
 */
function ChangeDialog({ draft, state, startsUpdate, onClose, onCommitted }: { draft: Draft; state: PluginState; startsUpdate: boolean; onClose: () => void; onCommitted: (result: Committed) => void }) {
  // Adding a module follows its releases unless the Admin chooses to hold it, or its releases cannot be followed.
  const [form, setForm] = useState<Draft>(() => draft.action === "add" && !draft.follow ? { ...draft, follow: "stable" } : draft);
  const [followBlocked, setFollowBlocked] = useState("");
  const [review, setReview] = useState<Review>();
  // The request the review answered. Commit posts this, never the live form, so the commit that is pinned is the one
  // the Admin was shown, whatever happens to the form afterwards.
  const [reviewedChange, setReviewedChange] = useState<ChangeBody>();
  const [release, setRelease] = useState<ReleaseLookup>();
  const [phase, setPhase] = useState<"" | "lookup" | "review" | "commit">("");
  const [trusted, setTrusted] = useState(false);
  const [error, setError] = useState<{ message: string; code?: string }>();
  // Adding by URL needs the module ID only when the repository's package.json cannot be read here.
  const [idNeeded, setIdNeeded] = useState(draft.action === "add" && Boolean(draft.id));
  const [detailsOpen, setDetailsOpen] = useState(false);
  const checkRun = useRef(0); const sourceTimer = useRef(0);
  const dialog = useRef<HTMLElement>(null);
  const id = useId();
  useModalFocus(dialog, true, phase === "commit", onClose);
  const busy = phase !== "";
  const adding = draft.action === "add"; const removing = draft.action === "remove";
  const body = (value: Draft): ChangeBody => value.action === "remove" ? { action: "remove", id: value.id }
    : { action: value.action, ...(value.action !== "add" || value.id.trim() ? { id: value.id.trim() } : {}), source: value.source.trim(), commit: value.commit.trim().toLowerCase(), ...(value.follow ? { follow: value.follow } : {}) };
  /** Looks up the newest stable release (lookup) and reviews it, or reviews the form's commit. Later runs win. */
  async function check(value: Draft, lookup: boolean) {
    const current = ++checkRun.current;
    window.clearTimeout(sourceTimer.current);
    setReview(undefined); setReviewedChange(undefined); setTrusted(false); setError(undefined);
    let next = value;
    try {
      if (lookup) {
        setPhase("lookup"); setRelease(undefined);
        const result = await request<ReleaseLookup>("/admin/plugins/release", { ...(value.id.trim() ? { id: value.id.trim() } : {}), source: value.source.trim() });
        if (current !== checkRun.current) return;
        setRelease(result);
        if (!result.release) { setDetailsOpen(true); return; }
        next = { ...value, commit: result.release.commit };
        setForm((latest) => ({ ...latest, commit: result.release!.commit }));
      }
      if (next.action !== "remove" && !commitPattern.test(next.commit.trim().toLowerCase())) return;
      setPhase("review");
      let change = body(next);
      let result = await request<Review>("/admin/plugins/review", change);
      if (current !== checkRun.current) return;
      // Releases that cannot be read cannot be followed: an addition is then held at the exact commit, reviewed as such,
      // and the dialog says why. A change that only asks to follow keeps its review, which shows the reason.
      if (next.action === "add" && change.follow === "stable" && result.follow && !result.follow.available) {
        setFollowBlocked(result.follow.reason ?? "This module's releases cannot be followed.");
        setForm((latest) => ({ ...latest, follow: "hold" }));
        change = { ...change, follow: "hold" };
        result = await request<Review>("/admin/plugins/review", change);
        if (current !== checkRun.current) return;
      } else if (next.action === "add" && result.follow?.available) setFollowBlocked("");
      setReviewedChange({ ...change, id: result.id }); setReview(result);
    } catch (cause) {
      if (current !== checkRun.current) return;
      const code = (cause as RequestError).code;
      setError({ message: (cause as Error).message, code });
      if (code === "module_id_required") { setIdNeeded(true); setDetailsOpen(true); }
    } finally { if (current === checkRun.current) setPhase(""); }
  }
  useEffect(() => {
    if (removing || draft.commit) void check(form, false);
    else if (draft.action === "upgrade" && form.source) void check(form, true);
    return () => { checkRun.current++; window.clearTimeout(sourceTimer.current); };
  }, []);
  /** A repository URL: looked up and checked a moment after it looks complete. */
  function changeSource(source: string) {
    // Another repository is another question: following is the default again until its releases prove unreadable.
    const next = { ...form, source, commit: "", ...(idNeeded ? {} : { id: "" }), ...(followBlocked ? { follow: "stable" as const } : {}) };
    checkRun.current++; window.clearTimeout(sourceTimer.current);
    setFollowBlocked(""); setForm(next); setReview(undefined); setReviewedChange(undefined); setRelease(undefined); setError(undefined); setPhase("");
    if (repositoryPattern.test(source.trim())) sourceTimer.current = window.setTimeout(() => void check(next, true), 400);
  }
  /**
   * The Commit SHA, Module ID or follow choice under Details. The review no longer describes the form, so it and the trust tick are
   * withdrawn at once (the install button is disabled with them), and the new values are checked a moment after a typed
   * commit looks complete, or with Check this commit.
   */
  function editDetails(patch: Partial<Draft>) {
    const next = { ...form, ...patch };
    checkRun.current++; window.clearTimeout(sourceTimer.current);
    setForm(next); setReview(undefined); setReviewedChange(undefined); setTrusted(false); setError(undefined); setPhase("");
    if (next.source.trim() && commitPattern.test(next.commit.trim().toLowerCase())) sourceTimer.current = window.setTimeout(() => void check(next, false), 400);
  }
  async function commit() {
    const change = reviewedChange;
    // Commits only when the form still says what was reviewed; see editDetails.
    if (!review || !change?.id || !reviewMatches(form, change)) return;
    setPhase("commit"); setError(undefined);
    const trust = change.action !== "remove" && review.trustRequired !== false;
    try {
      await request("/admin/plugins/change", { ...change, selectionSha: review.selectionSha, reviewToken: review.reviewToken, ...(trust ? { trustConfirmed: true } : {}) });
    } catch (cause) {
      const code = (cause as RequestError).code;
      setError({ message: (cause as Error).message, code });
      // A stale review cannot be committed; it is checked again from the button that replaces it.
      if (code === "selection_changed" || code === "review_required") { setReview(undefined); setReviewedChange(undefined); }
      setPhase("");
      return;
    }
    const label = review.label ?? draft.label ?? change.id;
    const startUpdate = startsUpdate && change.action !== "remove" && !draft.mode;
    const at = versionOr(draft.installedVersion, change.commit);
    const message = draft.mode === "follow" ? `${label} now follows its own releases. Each update installs its newest release that this LancerLogin can run.`
      : draft.mode === "hold" ? `${label} is held at ${at}. It stays there until you update it or follow its releases again.`
      : change.action === "remove" ? `Removed ${change.id} in the private deployment repository. Select Apply changes to deploy it.`
      : startUpdate ? `${change.action === "add" ? `Added ${label}` : `Updating ${label} to ${target ?? short(change.commit)}`}. Save the backup below, then confirm to install it.${change.action === "add" ? ` ${label} turns on once the update is verified.` : ""}`
      : `${change.action === "add" ? "Added" : "Pinned"} ${change.id} in the private deployment repository. Select Apply changes to deploy it.`;
    const saved = draft.mode ? message : change.action === "add" ? `Added ${label}` : `Committed the update of ${label} to ${target ?? short(change.commit)}`;
    onCommitted({ message, saved, action: change.action, id: change.id, commit: change.commit, label, startUpdate });
  }
  const name = review?.label ?? draft.label ?? review?.id ?? draft.id;
  const offered = release?.release ?? undefined;
  // The release a review is for, when the reviewed commit is the release the lookup offered.
  const target = offered && review && offered.commit === review.commit ? offered.tag : undefined;
  const notesUrl = diagnosticUrl(offered?.url);
  const refused = Boolean(review && incompatibleCommitRefused(review, state));
  const trustAsked = Boolean(review && review.action !== "remove" && review.trustRequired !== false);
  const following = Boolean(review?.following);
  const heldAt = versionOr(draft.installedVersion, draft.commit);
  // A change that only asks to follow releases that cannot be followed is refused, with the reason.
  const followRefused = draft.mode === "follow" && review?.follow?.available === false;
  const title = draft.mode === "follow" ? `Follow releases of ${draft.label ?? draft.id}` : draft.mode === "hold" ? `Hold ${draft.label ?? draft.id} at ${heldAt}` : adding ? "Add module" : removing ? "Remove module" : `Update ${draft.label ?? draft.id}`;
  const primary = draft.mode === "follow" ? "Follow releases" : draft.mode === "hold" ? `Hold at ${heldAt}` : adding ? review ? `Add ${name}` : "Add module" : removing ? "Commit removal" : `Update ${name}`;
  const followText = "Follows its own releases: each update installs the module's newest stable release that this LancerLogin can run, without a review of each commit.";
  const holdText = "Held at this commit: it stays exactly here until you update it yourself.";
  const statusText = phase === "lookup" ? "Looking up the newest Stable release…"
    : phase === "review" ? `Checking ${offered?.tag ?? "the commit"}…`
    : phase === "commit" ? "Committing…"
    : !review && release && !release.release ? release.reason ?? ""
    : adding && !form.source.trim() ? "Enter the module's repository URL. LancerLogin reads the module from the repository and looks up its newest Stable release."
    : "";
  const compatibility = review?.metadata ? review.metadata.state === "compatible" ? "Compatible with this installation" : review.metadata.state === "incompatible" ? "Incompatible with this installation" : "Not determined here" : "";
  const compatibilityRow = review?.metadata && <div><dt>Compatibility</dt><dd>{compatibility}{review.metadata.version ? `. Module version ${review.metadata.version}` : ""}{review.metadata.contract ? `, module contract ${review.metadata.contract}` : ""}{review.metadata.core ? `, supports LancerLogin ${review.metadata.core}` : ""}.{review.metadata.reason ? ` ${review.metadata.reason}` : ""}</dd></div>;
  const commitRow = review?.commit && <div><dt>Commit</dt><dd><code title={review.commit}>{short(review.commit)}</code>{notesUrl && target && <> · <a href={notesUrl} target="_blank" rel="noreferrer">Release notes</a></>}</dd></div>;
  const commitValid = commitPattern.test(form.commit.trim().toLowerCase());
  return <div className="dialog-backdrop"><section ref={dialog} className="ui-dialog plugin-change-dialog" role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} aria-describedby={`${id}-intro`} tabIndex={-1}>
    <div className="dialog-heading"><div><h2 id={`${id}-title`}>{title}</h2><p id={`${id}-intro`}>{draft.mode ? "The choice is committed to lancerlogin.modules.json in the private deployment repository. The installed module is unchanged, so there is nothing to install."
      : removing ? "The removal is committed to lancerlogin.modules.json in the private deployment repository. Nothing is deployed until you select Apply changes in Settings > Modules."
      : startsUpdate ? `${adding ? "Adding" : "Updating"} commits the change to the private deployment repository, then backs up this installation. Nothing is installed until you confirm the backup.`
      : "The change is committed to lancerlogin.modules.json in the private deployment repository and installed by the next update."}</p></div><button type="button" className="ui-button" aria-label="Close module dialog" disabled={phase === "commit"} onClick={onClose}>×</button></div>
    {adding && <form className="ui-form plugin-change-form" onSubmit={(event: FormEvent) => { event.preventDefault(); if (!busy && repositoryPattern.test(form.source.trim())) void check(form, !commitValid); }}>
      <label>Git repository URL<input className="ui-control" required type="url" inputMode="url" value={form.source} autoComplete="off" spellCheck={false} placeholder="https://github.com/owner/repository.git" aria-describedby={`${id}-source-help`} data-modal-initial-focus="" disabled={phase === "commit"} onChange={(event) => changeSource(event.target.value)} /></label>
      <p id={`${id}-source-help`} className="field-help">An https URL ending in .git, without credentials. The repository names its module.</p>
    </form>}
    <p className="field-help plugin-change-status" role="status" aria-live="polite">{statusText}</p>
    {error && <p className="ui-status" data-tone="error" role="alert">{error.message}</p>}
    {error && !review && !busy && !removing && (form.source.trim() || form.commit) && <div className="module-actions"><button className="ui-button" type="button" onClick={() => void check(form, !commitValid)}>Check again</button></div>}
    {review && <div className="plugin-review" aria-labelledby={`${id}-review-title`} role="group">
      <h3 id={`${id}-review-title`}>{draft.mode ? `${name}: ${draft.mode === "follow" ? "follow releases" : `hold at ${heldAt}`}` : removing ? `Remove ${review.id}` : adding ? `${name}${name !== review.id ? ` (${review.id})` : ""}` : `${name}: ${versionOr(draft.installedVersion, draft.installedCommit ?? review.previousCommit)} → ${target ?? short(review.commit)}`}</h3>
      <dl className="plugin-review-details">
        {removing ? <>
          <div><dt>Source</dt><dd>{review.source ?? "Unknown"}</dd></div>
          {review.previousCommit && <div><dt>Selected commit</dt><dd><code>{review.previousCommit}</code></dd></div>}
        </> : adding ? <>
          <div><dt>Version</dt><dd>{target ?? review.metadata?.version ?? "Unreleased commit"}</dd></div>
          <div><dt>Source</dt><dd>{review.source ?? "Unknown"}</dd></div>
          <div><dt>Releases</dt><dd>{following ? followText : holdText}</dd></div>
          {commitRow}{compatibilityRow}
          {review.metadata && <div><dt>Tables</dt><dd>{review.metadata.tablePrefix ? `Tables named ${review.metadata.tablePrefix}*.` : "Not determined here."}{review.metadata.migrations ? ` ${review.metadata.migrations.length ? `Migrations: ${review.metadata.migrations.join(", ")}.` : "No migrations."}` : ""}{review.metadata.adoptedCoreMigrations ? ` Adopts ${review.metadata.adoptedCoreMigrations} historical LancerLogin migrations.` : ""}{review.metadata.upgradeRequiresMigrations?.length ? ` Installations upgrading to it must already have applied ${review.metadata.upgradeRequiresMigrations.join(", ")}; this one can install it.` : ""}</dd></div>}
          {review.metadata && <div><dt>Routes, jobs and Discord commands</dt><dd>{review.declaredNote}</dd></div>}
        </> : draft.mode ? <>
          <div><dt>Source</dt><dd>{review.source ?? "Unknown"}</dd></div>
          <div><dt>Releases</dt><dd>{draft.mode === "follow" ? `${followText} It starts from ${heldAt} and never goes below it.` : `Held at ${heldAt}, the version installed now. Updates stop moving it until you update it yourself or follow its releases again.`}</dd></div>
          {commitRow}
        </> : <>
          <div><dt>Source</dt><dd>{review.trustRequired === false ? "Same source as installed: " : "Changed source: "}{review.source ?? "Unknown"}</dd></div>
          {commitRow}{compatibilityRow}
        </>}
      </dl>
      {review.knownSource && !review.knownSource.matches && <p className="ui-status plugin-refusal plugin-source-mismatch" data-tone="warning" role="status">{knownSourceWarning(review.knownSource)}</p>}
      {release?.skipped && release.release && <p className="ui-status plugin-release-skipped" role="status">{release.skipped.tag} is newer but is not offered yet. {release.skipped.reason}</p>}
      {followRefused && <p className="ui-status plugin-refusal" data-tone="error" role="status">{name} can't follow its releases. {review.follow?.reason}</p>}
      {refused && <p className="ui-status plugin-refusal" data-tone="error" role="status">{name} can't be {adding ? "added" : "updated"} to this commit: {review.metadata?.reason ?? "it is incompatible with this installation."}</p>}
      {removing && <p>{review.official ? "The module follows its own releases again: the next update installs its newest release that this LancerLogin can run." : "The module's code is removed when the change is applied. It is already turned off with no retained data."}</p>}
      {trustAsked && <><p className="settings-callout plugin-trust">{review.trustStatement}{following && review.followStatement ? ` ${review.followStatement}` : ""}</p>
        <label className="module-choice"><input type="checkbox" className="ui-checkbox" checked={trusted} disabled={busy} onChange={(event) => setTrusted(event.target.checked)} /><span>{following ? "I trust this source, and its later releases can be installed without my review of each commit." : "I trust this source and reviewed this exact commit."}</span></label></>}
    </div>}
    {!removing && !draft.mode && <details className="settings-disclosure plugin-change-details" open={detailsOpen} onToggle={(event) => setDetailsOpen(event.currentTarget.open)}>
      <summary>Details</summary>
      <div className="plugin-change-form">
        {adding && idNeeded && <><label>Module ID<input className="ui-control" value={form.id} autoComplete="off" spellCheck={false} aria-describedby={`${id}-id-help`} disabled={busy} onChange={(event) => editDetails({ id: event.target.value })} /></label>
          <p id={`${id}-id-help`} className="field-help">The ID the repository declares for its module, for example carpool. Needed only when LancerLogin cannot read it from the repository.</p></>}
        <label>Commit SHA<input className="ui-control" value={form.commit} autoComplete="off" spellCheck={false} pattern="[0-9a-fA-F]{40}" aria-describedby={`${id}-commit-help`} disabled={busy} onChange={(event) => editDetails({ commit: event.target.value })} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); if (!busy && commitValid) void check(form, false); } }} /></label>
        <p id={`${id}-commit-help`} className="field-help">Filled in from the newest release. To pin another commit, enter its full 40 characters; branches, tags and shortened SHAs are not accepted.</p>
        <div className="plugin-release-lookup"><button className="ui-button" type="button" disabled={busy || !commitValid || !form.source.trim()} onClick={() => void check(form, false)}>Check this commit</button><button className="ui-button" type="button" disabled={busy || !form.source.trim()} onClick={() => void check(form, true)}>Find newest release</button></div>
        {adding && <fieldset className="plugin-follow-choice" aria-describedby={followBlocked ? `${id}-follow-blocked` : undefined}>
          <legend>After this version</legend>
          <label className="module-choice"><input type="radio" name={`${id}-follow`} checked={form.follow !== "hold"} disabled={busy || Boolean(followBlocked)} onChange={() => editDetails({ follow: "stable" })} /><span><strong>Follow releases</strong><small>Each update installs the module's newest stable release that this LancerLogin can run. The commit above is where it starts, and it never goes below it.</small></span></label>
          <label className="module-choice"><input type="radio" name={`${id}-follow`} checked={form.follow === "hold"} disabled={busy} onChange={() => editDetails({ follow: "hold" })} /><span><strong>Hold at this commit</strong><small>The module stays at exactly the commit above until you update it yourself.</small></span></label>
          {followBlocked && <p id={`${id}-follow-blocked`} className="field-help plugin-follow-blocked" role="status">{followBlocked}</p>}
        </fieldset>}
      </div>
    </details>}
    <div className="module-actions">
      <button className={`ui-button ui-button--primary primary-button${removing ? " ui-button--danger" : ""}`} type="button" disabled={busy || !review || !reviewedChange || !reviewMatches(form, reviewedChange) || refused || followRefused || trustAsked && !trusted} onClick={() => void commit()}>{phase === "commit" ? "Committing…" : primary}</button>
      <button className="ui-button" type="button" disabled={phase === "commit"} onClick={onClose}>Cancel</button>
    </div>
  </section></div>;
}

type Row = { id: string; source: string; commit: string; official: boolean; selected: boolean; follows?: boolean; phase: Phase; version?: string | null; latest?: LatestRelease | null; latestUnavailable?: boolean; latestPending?: boolean; updateAvailable?: boolean; skipped?: SkippedRelease; releasePinVersion?: string | null; notInstalled?: boolean };
type Notice = { tone: "success" | "warning" | "error"; text: string };
/** A module Update all will update: from and to versions, and for a held module the change and the review it was shown with. */
type PlanItem = { id: string; name: string; from: string; to: string; detail: string; change?: ChangeBody; review?: Review };
/** A module Update all leaves where it is, and why. */
type PlanSkip = { id: string; headline: string; stays: string; reason: string };
/** What the Update all dialog lists. changed: the list was checked again after a stale review, and says so. */
export type UpdatePlan = { will: PlanItem[]; skipped: PlanSkip[]; changed?: string };
/**
 * Settings > Modules: the modules this installation runs from git repositories, read from the private deployment repository.
 * Each repository supplies exactly one module, so Admins see modules only; the plugin names stay internal.
 */
export type ModulePackages = {
  state?: PluginState; release?: DashboardReleaseState; error: string; notice?: Notice; draft?: Draft;
  ready: boolean; locked: boolean; updateActive: boolean;
  /** Raised once a committed change should start the update card; see WebUpdateCard's startSignal. */
  startSignal: number;
  /** The update card started the backup step for a change this tab committed; Pending changes then reads as the update in progress. */
  flow: boolean;
  /** Raised to bring the update card into view and move focus to it. */
  focusRequest: number;
  /** The update card's last status, for the pending enable after an added module is installed. */
  cardStatus?: WebUpdateResponse;
  /** Update all: the progress line while it checks the modules. */
  updatingAll: string;
  /** Update all: what its dialog lists, once every module was checked; nothing is committed until it is confirmed. */
  updatePlan?: UpdatePlan; planCommitting: boolean;
  confirmUpdateAll: () => Promise<void>; cancelUpdateAll: () => void;
  open: (draft: Draft) => void; close: () => void; committed: (result: Committed) => void; setUpdateActive: (active: boolean) => void;
  setCardStatus: (status: WebUpdateResponse) => void; updateAll: (label: (id: string) => string) => Promise<void>;
  /** Install a newer release of a module that follows its own releases (an official module, or one the installation chose to follow): starts the module update, with no change to the private repository. `what` names it, such as "Outreach v1.6.0". */
  updateOfficial: (what: string) => void;
  /** What an update of modules that follow their releases, started here, installs, while it is being installed. */
  officialUpdate: string;
  /** The prepared update did not look up these modules' releases: the notice that said they were being updated is corrected. */
  deferred: (modules: ReadonlyArray<{ id: string; label?: string }>) => void;
  /** The update card acted on a start signal (see WebUpdateCard's onSignal). */
  signalOutcome: (outcome: "started" | "dropped") => void;
  /** The update card in this tab began a request; startedHere says whether this tab began one. */
  began: (requestId: string) => void; startedHere: (requestId: string) => boolean;
  /** The signed-in Admin's user ID: a wish to turn an added module on belongs to the Admin who made it. */
  userId: string;
};
export function useModulePackages(enabled: boolean, userId: string): ModulePackages {
  const [state, setState] = useState<PluginState>();
  const [release, setRelease] = useState<DashboardReleaseState>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState<Notice>();
  const [draft, setDraft] = useState<Draft>();
  const [updateActive, setUpdateActive] = useState(false);
  const [startSignal, setStartSignal] = useState(0);
  const [flow, setFlow] = useState(false);
  const [focusRequest, setFocusRequest] = useState(0);
  const [cardStatus, setCardStatus] = useState<WebUpdateResponse>();
  const [updatingAll, setUpdatingAll] = useState("");
  const [officialUpdate, setOfficialUpdate] = useState("");
  async function load(): Promise<PluginState | undefined> {
    try {
      const [value, releaseState] = await Promise.all([request<PluginState>("/admin/plugins"), readDashboardReleaseState().catch(() => undefined)]);
      setState(value); setRelease(releaseState); setError("");
      // A module that was to be turned on after its addition is forgotten once that addition is no longer pending.
      if (value.selection) prunePendingEnables(userId, value.pending);
      return value;
    } catch (cause) { setError((cause as Error).message); return undefined; }
  }
  // The Worker looks up a few modules' releases per request (ledger N54): while some are still being checked, load the
  // module list again. After releaseFollowUpLimit loads, or when a load fails, the rows still being checked read as
  // unavailable.
  const followUps = useRef(0);
  useEffect(() => {
    if (!state?.releasesPending) { followUps.current = 0; return; }
    const stopChecking = () => setState((current) => current && { ...current, releasesPending: false, installed: current.installed.map((row) => ({ ...row, latestPending: false })) });
    if (followUps.current >= releaseFollowUpLimit) { stopChecking(); return; }
    const timer = window.setTimeout(() => { followUps.current++; void request<PluginState>("/admin/plugins").then(setState, stopChecking); }, releaseFollowUpDelayMs);
    return () => window.clearTimeout(timer);
  }, [state]);
  useEffect(() => {
    if (!enabled) return;
    void load();
    if (new URLSearchParams(window.location.search).get("reauthenticated") === "1") setNotice({ tone: "success", text: "Identity confirmed. Make your module access change within ten minutes." });
  }, [enabled]);
  const droppedText = useRef("");
  const startedRequests = useRef(new Set<string>());
  /**
   * After a commit: reload the selection, then ask the update card to start its backup step. The card reads its status
   * again first, and reports whether it started (the section then reads as the update in progress and takes focus) or
   * could not, in which case the change waits under Pending changes and `saved` says so.
   */
  async function startAfterCommit(saved: string) {
    const next = await load();
    const pendingText = `${saved}, but its update did not start. It is listed under Pending changes; select Apply changes to install it.`;
    setFlow(false);
    if (!next || !next.pending.length || next.activeUpdate || updateActive) { setNotice({ tone: "warning", text: pendingText }); return; }
    droppedText.current = pendingText;
    setStartSignal((value) => value + 1);
  }
  function signalOutcome(outcome: "started" | "dropped") {
    if (outcome === "started") { setFlow(true); setFocusRequest((value) => value + 1); }
    else { setFlow(false); setOfficialUpdate(""); setNotice({ tone: "warning", text: droppedText.current }); }
  }
  /**
   * A module that follows its own releases needs no commit to the private repository for a newer one: the module
   * update looks the release up when it is prepared and installs it after the same backup and confirmation.
   */
  function updateOfficial(what: string) {
    if (!state || state.activeUpdate || updateActive) return;
    setNotice({ tone: "success", text: `Updating ${what}. Save the backup below, then confirm to install it.` });
    droppedText.current = `The update to ${what} did not start. Select Update again.`;
    setOfficialUpdate(what);
    setStartSignal((value) => value + 1);
  }
  const ready = state?.credential.state === "ready" && Boolean(state.repository) && Boolean(state.selection) && !state.error;
  const locked = Boolean(state?.activeUpdate) || updateActive;
  const [updatePlan, setUpdatePlan] = useState<UpdatePlan>();
  const [planCommitting, setPlanCommitting] = useState(false);
  const labelFor = useRef<(id: string) => string>((id) => id);
  /**
   * Update all, first step (ledger N28 c): look up and review every module with a newer stable release, from the source
   * it already has, then show what would change in the Update all dialog. Nothing is committed here. The lookups and
   * reviews are the ones Update all always made, one module at a time, so the Worker does no more per module.
   */
  async function checkAll(current: PluginState, changed?: string) {
    const label = labelFor.current;
    const targets = updatableRows(current, Boolean(ready));
    const will: PlanItem[] = []; const skipped: PlanSkip[] = [];
    for (const [index, row] of targets.entries()) {
      const name = label(row.id);
      const from = versionOr(row.version, row.commit);
      setUpdatingAll(`Checking ${index + 1} of ${targets.length}: ${name}…`);
      // A module that follows its releases needs no commit: the update installs its newest release.
      if (followsReleases(current, row)) { will.push({ id: row.id, name, from, to: row.latest?.tag ?? "its newest release", detail: `Follows its own releases${row.official ? " · Included with LancerLogin" : ""}` }); continue; }
      const entry = current.selection?.modules.find((item) => item.id === row.id);
      const source = entry?.source ?? row.source;
      try {
        const lookup = await request<ReleaseLookup>("/admin/plugins/release", { id: row.id, source });
        if (!lookup.release) {
          const tag = lookup.skipped?.tag ?? row.latest?.tag;
          skipped.push({ id: row.id, headline: `${tag ? `${name} ${tag}` : name} ${lookup.skipped ? "can't run on this LancerLogin" : "has no release to install"}`, stays: from, reason: lookup.skipped?.reason ?? lookup.reason ?? "No stable release was found." });
          continue;
        }
        const change: ChangeBody = { action: "upgrade", id: row.id, source, commit: lookup.release.commit };
        const review = await request<Review>("/admin/plugins/review", change);
        // Update all never changes a source or accepts a refused commit; those are done one module at a time.
        if (review.trustRequired !== false) { skipped.push({ id: row.id, headline: `${name} ${lookup.release.tag} comes from a different source`, stays: from, reason: "Update it on its own to review the new source." }); continue; }
        if (incompatibleCommitRefused(review, current)) { skipped.push({ id: row.id, headline: `${name} ${lookup.release.tag} can't run on this LancerLogin`, stays: from, reason: `${review.metadata?.reason ?? "It is incompatible with this installation."} Update LancerLogin under Settings > Updates, then update ${name} on its own.` }); continue; }
        will.push({ id: row.id, name, from, to: lookup.release.tag, detail: `${source} · commit ${short(lookup.release.commit)}`, change, review });
      } catch (cause) {
        skipped.push({ id: row.id, headline: `${name} could not be checked`, stays: from, reason: (cause as Error).message });
      }
    }
    // Newer releases the page already knows are not offered here: listed without a lookup.
    for (const row of current.installed) {
      if (!row.skipped || targets.some((target) => target.id === row.id) || current.pending.some((change) => change.id === row.id)) continue;
      skipped.push({ id: row.id, headline: `${label(row.id)} ${row.skipped.tag} is not offered yet`, stays: versionOr(row.version, row.commit), reason: row.skipped.reason });
    }
    setUpdatePlan({ will, skipped, ...(changed ? { changed } : {}) });
  }
  /** Update all: check every module first; the dialog then lists what would change before anything is committed. */
  async function updateAll(label: (id: string) => string) {
    if (!state || updatingAll || updatePlan) return;
    labelFor.current = label;
    setNotice(undefined);
    try { await checkAll(state); } finally { setUpdatingAll(""); }
  }
  /** After a commit was refused as stale, or a module's review changed: check everything again and show the new list. */
  async function recheck(committedNames: string[]) {
    const next = await load();
    if (!next) { setUpdatePlan(undefined); setNotice({ tone: "error", text: "Update all stopped: the module list could not be read again. Nothing else was changed." }); return; }
    const already = committedNames.length ? ` Already committed: ${committedNames.join(" and ")}; ${committedNames.length === 1 ? "it waits" : "they wait"} under Pending changes, and this update installs ${committedNames.length === 1 ? "it" : "them"} too.` : "";
    try { await checkAll(next, `The list changed since it was checked, so it was checked again. Review it before you confirm.${already}`); } finally { setUpdatingAll(""); }
  }
  /**
   * Update all, second step: commit exactly the modules the dialog listed, each with the review the Admin was shown.
   * Each commit changes the selection, and a review is bound to the selection it read, so every module after the first is
   * reviewed again at the same commit before it is committed; a review that no longer matches what was shown, or a
   * commit refused as stale, re-checks the list and shows it again instead of committing something unseen. Then one update
   * installs them all, with one backup and one confirmation.
   */
  async function confirmUpdateAll() {
    const plan = updatePlan;
    if (!plan || planCommitting || !state) return;
    setPlanCommitting(true);
    const done: string[] = []; const committedNames: string[] = [];
    try {
      for (const item of plan.will) {
        if (!item.change || !item.review) { done.push(`${item.name} ${item.to}`); continue; }
        try {
          let review = item.review;
          if (committedNames.length) {
            const again = await request<Review>("/admin/plugins/review", item.change);
            if (again.commit !== review.commit || again.trustRequired !== false || again.metadata?.state !== review.metadata?.state) { setPlanCommitting(false); await recheck(committedNames); return; }
            review = again;
          }
          await request("/admin/plugins/change", { ...item.change, selectionSha: review.selectionSha, reviewToken: review.reviewToken });
          done.push(`${item.name} ${item.to}`); committedNames.push(`${item.name} ${item.to}`);
        } catch (cause) {
          const code = (cause as RequestError).code;
          if (code === "selection_changed" || code === "review_required") { setPlanCommitting(false); await recheck(committedNames); return; }
          const committedText = committedNames.length ? `Committed ${committedNames.join(" and ")}; ${committedNames.length === 1 ? "it is" : "they are"} listed under Pending changes, and Apply changes installs ${committedNames.length === 1 ? "it" : "them"}.` : "Nothing was changed.";
          setUpdatePlan(undefined);
          setNotice({ tone: "error", text: `Update all stopped: ${item.name} could not be updated. ${(cause as Error).message} ${committedText}` });
          await load();
          return;
        }
      }
      setUpdatePlan(undefined);
      // Modules committed before a re-check are installed by this update too.
      const earlier = plan.changed && state.pending.length ? true : false;
      setNotice({ tone: "success", text: `Updating ${done.join(" and ")}. Save the backup below, then confirm to install ${done.length === 1 && !earlier ? "it" : "them"}.` });
      if (committedNames.length || earlier) { setOfficialUpdate(""); await startAfterCommit(`Committed ${done.join(" and ")}`); }
      else updateOfficial(done.join(" and "));
    } finally { setPlanCommitting(false); }
  }
  return {
    state, release, error, notice, draft, updateActive, setUpdateActive, startSignal, flow, focusRequest, cardStatus, setCardStatus, updatingAll, updateAll, signalOutcome, updateOfficial, officialUpdate,
    updatePlan, planCommitting, confirmUpdateAll, cancelUpdateAll: () => { if (!planCommitting) setUpdatePlan(undefined); },
    began: (requestId) => { startedRequests.current.add(requestId); }, startedHere: (requestId) => startedRequests.current.has(requestId),
    deferred: (modules) => { setOfficialUpdate(""); setNotice({ tone: "warning", text: deferredModulesText(modules) }); },
    ready, locked, userId,
    open: (next) => { setNotice(undefined); setDraft(next); },
    close: () => setDraft(undefined),
    committed: (result) => {
      setDraft(undefined); setNotice({ tone: "success", text: result.message });
      if (result.startUpdate && result.action === "add" && result.commit) rememberPendingEnable(userId, result.id, result.commit);
      if (result.startUpdate) void startAfterCommit(result.saved); else void load();
    },
  };
}

/** Every module from a git repository: installed ones, then ones committed to the selection but not deployed yet. */
export function moduleRepositoryRows(packages: ModulePackages): Row[] {
  const { state } = packages;
  if (!state) return [];
  return [...state.installed, ...(state.selection?.modules ?? []).filter((entry) => !state.installed.some((item) => item.id === entry.id)).map((entry) => ({ ...entry, official: false, selected: true, notInstalled: true }))];
}
const pendingFor = (packages: ModulePackages, id: string) => packages.state?.pending.find((change) => change.id === id);
/** Installed modules with a newer stable release and no committed change waiting: what Update all updates. */
function updatableRows(state: PluginState, ready: boolean): Row[] {
  // Without the module management credential only modules that follow their own releases can be updated.
  return state.installed.filter((row) => versionStatus(row) === "update" && !state.pending.some((change) => change.id === row.id) && (ready || followsReleases(state, row)));
}
/**
 * A module that follows its own releases, so an update installs the newest with no change to the private repository:
 * one whose entry in the installation's selection says so, or an official module the installation does not list. A
 * held entry never does. Without a readable selection, what the installed build was composed from decides.
 */
function followsReleases(state: PluginState, row: Row): boolean {
  if (row.notInstalled) return false;
  const entry = state.selection?.modules.find((item) => item.id === row.id);
  if (entry) return entry.follow === "stable";
  return row.official && !row.selected || !state.selection && Boolean(row.follows);
}
/** Row attributes for a module from a git repository: its pending change and version status. */
export function moduleRowAttributes(packages: ModulePackages, id: string): Record<string, string | undefined> {
  const row = moduleRepositoryRows(packages).find((item) => item.id === id);
  if (!row) return {};
  return { "data-pending": pendingFor(packages, id)?.kind, "data-version-status": versionStatus(row) };
}
function versionStatus(row: Row) {
  return !row.notInstalled && row.latestPending ? "checking" : row.notInstalled || row.latestUnavailable !== false ? "unavailable" : row.updateAvailable ? "update" : row.version && row.latest ? "current" : "unknown";
}

/** The "Not deployed" badge for a module whose committed change is waiting for Apply changes. */
export function NotDeployedBadge({ packages, id }: { packages: ModulePackages; id: string }) {
  return pendingFor(packages, id) ? <span className="ui-status module-choice-badge module-pending-badge" data-tone="warning">Not deployed</span> : null;
}

/** The newer stable release Update offers, when there is one. */
const updateTarget = (row: Row) => versionStatus(row) === "update" ? row.latest?.tag : undefined;

/**
 * A module from a git repository, inside its row: one status line (installed version and whether it is current), a line
 * when it differs from the version this LancerLogin release ships, and the source and commit behind Details.
 */
// `part` splits the row where a switch's <label> holds the status lines: a <details> may not sit inside a label (only
// phrasing content may), and a click in it could toggle the switch, so the module list places it after the label.
export function ModuleSourceDetails({ packages, id, part = "all" }: { packages: ModulePackages; id: string; part?: "all" | "status" | "details" }) {
  const { state } = packages;
  const row = moduleRepositoryRows(packages).find((item) => item.id === id);
  if (!state || !row) return null;
  const entry = state.selection?.modules.find((item) => item.id === id);
  // Unpinned included modules follow LancerLogin's pin; without the selection that is unknown.
  const pinText = followsReleases(state, row) ? " · Follows its own releases" : "";
  // Versions come from the module's published releases; without one, the short commit stands in for the version.
  const status = versionStatus(row);
  const installed = versionOr(row.version, row.commit);
  const statusText = status === "checking" ? "Checking for the latest version…" : status === "unavailable" ? "Latest version unavailable" : status === "update" ? `${row.latest?.tag ?? "A newer release"} available` : status === "current" ? "Up to date" : !row.version ? "Unreleased commit" : "No published release on Stable";
  const shipsDifferent = Boolean(row.releasePinVersion && row.releasePinVersion !== row.version);
  const blocked = entry && !row.official ? removalBlocked(row.phase) : "";
  const details = <details className="module-source-details">
      <summary>Details</summary>
      <div className="module-source-details-body">
        <small className="module-source">{row.source}</small>
        <small>Commit <code>{short(row.commit)}</code>{row.official ? " · Included with LancerLogin" : ""}{row.selected && !pinText ? " · Pinned by this installation" : ""}{pinText}</small>
        {status !== "unavailable" && status !== "checking" && <small>Latest on Stable: {row.skipped ? `${row.skipped.tag} (not offered here)` : row.latest?.tag ?? "no published release"}</small>}
        {row.releasePinVersion && !shipsDifferent && <small>Included with LancerLogin {state.releaseVersion}: {row.releasePinVersion}</small>}
      </div>
    </details>;
  if (part === "details") return details;
  return <>
    {row.notInstalled ? <small>Added but not deployed yet. Apply changes to install it.</small> : <small className="plugin-version">{installed} · <span className="plugin-version-status">{statusText}</span></small>}
    {!row.notInstalled && shipsDifferent && <small className="plugin-release-pin">LancerLogin {state.releaseVersion} ships {row.releasePinVersion}.</small>}
    {!row.notInstalled && row.skipped && <small className="plugin-release-skipped">{row.skipped.tag} is not offered yet. {row.skipped.reason}</small>}
    {blocked && <small>{blocked}</small>}
    {part === "all" && details}
  </>;
}

const updateFailureFor = (packages: ModulePackages, id: string) => packages.state?.updateFailures?.find((failure) => failure.moduleId === id);

/** The "Update not finished" badge beside the module's name. */
export function UpdateFailureBadge({ packages, id }: { packages: ModulePackages; id: string }) {
  return updateFailureFor(packages, id) ? <span className="ui-status module-choice-badge" data-tone="warning">Update not finished</span> : null;
}

/**
 * A module whose installed code is newer than its database: its migrations were refused (an upgrade that skips a required
 * earlier release) or failed, so some of its pages may not work. LancerLogin keeps retrying; the notice goes away once
 * an attempt succeeds.
 */
export function ModuleUpdateFailureNotice({ packages, id }: { packages: ModulePackages; id: string }) {
  const failure = updateFailureFor(packages, id);
  if (!failure) return null;
  const since = failure.firstFailedAt !== failure.lastTriedAt ? ` Failing since ${new Date(failure.firstFailedAt).toLocaleString()}.` : "";
  return <div className="ui-status settings-notice module-update-failure" data-tone="warning" role="status" data-code={failure.code}>
    <p><strong>Update not finished:</strong> {failure.message}</p>
    <small>Last tried {new Date(failure.lastTriedAt).toLocaleString()}.{since} LancerLogin tries again automatically, and this notice clears once the update finishes.</small>
  </div>;
}

/** Update and Remove for a module from a git repository. Update installs the change straight away; Remove commits it for Apply changes. */
export function ModuleRepositoryActions({ packages, id, label }: { packages: ModulePackages; id: string; label: string }) {
  const { state, ready, locked } = packages;
  const row = moduleRepositoryRows(packages).find((item) => item.id === id);
  if (!state || !row) return null;
  const entry = state.selection?.modules.find((item) => item.id === id);
  const blocked = entry && !row.official ? removalBlocked(row.phase) : "";
  const target = updateTarget(row);
  const busy = Boolean(packages.updatingAll);
  const follows = followsReleases(state, row);
  // A module that follows its releases is updated without a change to the private repository, so without the module
  // management credential; with nothing newer there is nothing to do.
  const update = follows ? target && <button className="ui-button ui-button--primary primary-button" type="button" disabled={locked || busy || !state.repository} aria-label={`Update ${label} to ${target}`} onClick={() => packages.updateOfficial(`${label} to ${target}`)}>{`Update to ${target}`}</button>
    : !row.notInstalled && <button className={`ui-button${versionStatus(row) === "update" ? " ui-button--primary primary-button" : ""}`} type="button" disabled={!ready || locked || busy} aria-label={target ? `Update ${label} to ${target}` : `Update ${label}`} onClick={() => packages.open({ action: "upgrade", id, source: entry?.source ?? row.source, commit: "", label, installedVersion: row.version, installedCommit: row.commit })}>{target ? `Update to ${target}` : "Update"}</button>;
  // Following or holding is the installation's choice for its own entry, committed like any other change. An official
  // module's entry is a pin of LancerLogin's own choice instead: removing it (below) follows releases again.
  const installed = versionOr(row.version, row.commit);
  // Holding names the commit this build runs, which belongs to the source it runs: not offered while the selection
  // points the module at another source that is not installed yet.
  const mode = entry && !row.notInstalled && (follows
    ? entry.source === row.source && <button className="ui-button" type="button" disabled={!ready || locked || busy} aria-label={`Hold ${label} at ${installed}`} onClick={() => packages.open({ action: "upgrade", id, source: entry.source, commit: row.commit, label, installedVersion: row.version, installedCommit: row.commit, follow: "hold", mode: "hold" })}>Hold at this version</button>
    : !row.official && <button className="ui-button" type="button" disabled={!ready || locked || busy} aria-label={`Follow releases of ${label}`} onClick={() => packages.open({ action: "upgrade", id, source: entry.source, commit: entry.commit, label, installedVersion: entry.commit === row.commit ? row.version : undefined, installedCommit: row.commit, follow: "stable", mode: "follow" })}>Follow releases</button>);
  const remove = entry && <button className="ui-button" type="button" disabled={!ready || locked || busy || Boolean(blocked)} aria-label={row.notInstalled ? `Remove pending ${label}` : row.official ? follows ? `Use the version of ${label} included with LancerLogin` : `Follow releases of ${label}` : `Remove ${label}`} onClick={() => packages.open({ action: "remove", id, source: "", commit: "", label })}>{row.official ? follows ? "Use included version" : "Follow releases" : "Remove"}</button>;
  return update || mode || remove ? <div className="module-actions module-row-actions">{update}{mode}{remove}</div> : null;
}

export function AddModuleButton({ packages }: { packages: ModulePackages }) {
  return <button className="ui-button ui-button--primary primary-button" type="button" disabled={!packages.ready || packages.locked || Boolean(packages.updatingAll)} onClick={() => packages.open({ action: "add", id: "", source: "", commit: "" })}>Add module</button>;
}

/** Update all (N): shown only when more than one installed module has a newer release. */
export function UpdateAllButton({ packages, label }: { packages: ModulePackages; label: (id: string) => string }) {
  const { state, ready, locked, updatingAll } = packages;
  if (!state) return null;
  const count = updatableRows(state, Boolean(ready)).length;
  if (count < 2 && !updatingAll && !packages.updatePlan) return null;
  return <button className="ui-button" type="button" disabled={locked || Boolean(updatingAll) || Boolean(packages.updatePlan)} aria-describedby="module-update-all-help" onClick={() => void packages.updateAll(label)}>{updatingAll && !packages.updatePlan ? "Checking…" : `Update all (${count})`}</button>;
}

/**
 * Update all's confirmation (ledger N28 c): every module's version change and every module that is not updated, with the
 * reason, checked when Update all was selected. Confirming commits exactly the modules listed under Will update.
 */
function UpdateAllDialog({ packages }: { packages: ModulePackages }) {
  const { updatePlan: plan, planCommitting, updatingAll } = packages;
  const dialog = useRef<HTMLElement>(null);
  const id = useId();
  const busy = planCommitting || Boolean(updatingAll);
  useModalFocus(dialog, Boolean(plan), busy, packages.cancelUpdateAll);
  if (!plan) return null;
  const count = plan.will.length;
  const modules = `${count} module${count === 1 ? "" : "s"}`;
  return <div className="dialog-backdrop"><section ref={dialog} className="ui-dialog plugin-change-dialog update-all-dialog" role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} aria-describedby={`${id}-intro`} tabIndex={-1}>
    <div className="dialog-heading"><div><h2 id={`${id}-title`}>{count ? `Update ${modules}` : "Nothing to update"}</h2><p id={`${id}-intro`}>{count ? "The changes are committed to lancerlogin.modules.json in the private deployment repository, then installed by one update with one backup and one confirmation." : "None of these modules can be updated now. Nothing is committed."}</p></div><button type="button" className="ui-button" aria-label="Close module dialog" disabled={busy} onClick={packages.cancelUpdateAll}>×</button></div>
    {plan.changed && <p className="ui-status" data-tone="warning" role="status">{plan.changed}</p>}
    <p className="field-help update-all-status" role="status" aria-live="polite">{planCommitting ? "Committing…" : updatingAll || "Versions checked just now. If the module selection changes before you confirm, the list is checked again and shown before anything is committed."}</p>
    {count > 0 && <><p className="update-all-label" id={`${id}-will`}>Will update</p>
      <ul className="plugin-list update-all-list" aria-labelledby={`${id}-will`}>{plan.will.map((item) => <li key={item.id} className="plugin-row" data-module={item.id}><div><strong className="update-all-version">{item.name} {item.from}<span className="update-all-arrow"> → </span><span className="update-all-to">{item.to}</span></strong><small>{item.detail}</small></div></li>)}</ul></>}
    {plan.skipped.length > 0 && <><p className="update-all-label" id={`${id}-skipped`}>Not updated</p>
      <div className="update-all-skipped-list" role="group" aria-labelledby={`${id}-skipped`}>{plan.skipped.map((item) => <p key={item.id} className="update-all-skipped" data-module={item.id}><span><strong>{item.headline};</strong> stays on {item.stays}.</span><span className="update-all-reason">{item.reason}</span></p>)}</div></>}
    <div className="module-actions update-all-actions">
      {count ? <><button className="ui-button" type="button" disabled={busy} onClick={packages.cancelUpdateAll}>Cancel</button>
        <button className="ui-button ui-button--primary primary-button" type="button" disabled={busy} data-modal-initial-focus="" onClick={() => void packages.confirmUpdateAll()}>{planCommitting ? "Committing…" : `Update ${modules}`}</button></>
        : <button className="ui-button" type="button" disabled={busy} data-modal-initial-focus="" onClick={packages.cancelUpdateAll}>Close</button>}
    </div>
  </section></div>;
}

/** Whether modules can be added, updated and removed from the dashboard, and the result of the last change. */
export function ModuleRepositoryStatus({ packages }: { packages: ModulePackages }) {
  const { state, error, notice, ready, locked, updatingAll } = packages;
  const credentialText = !state ? "" : state.credential.state === "missing" ? "Adding, updating and removing modules from the dashboard is not set up yet. Settings > Updates shows how to add the GitHub token." : state.credential.state === "expired" ? "The GitHub token has expired. Create a new one and paste it under Settings > Updates > Setup." : !state.repository ? "The private deployment repository is not configured." : `Module changes are committed to ${state.repository}. ${state.credential.expiresAt ? `Credential valid until ${new Date(state.credential.expiresAt).toLocaleDateString()}.` : "The credential has no expiry."}`;
  // The selection credential is optional: without it the installation works and the selection is edited in the repository.
  const optionalCredentialText = "Reading and changing the module selection from the dashboard needs the optional GitHub token with Actions and Contents: Read and write, pasted under Settings > Updates > Setup. Without it, installed modules keep working; edit lancerlogin.modules.json in the private deployment repository instead. See \"Module management credential\" in docs/MODULE-PLUGINS.md.";
  if (!state && !error && !notice) return null;
  return <div className="module-repository-status">
    {notice && <p className="ui-status settings-notice" data-tone={notice.tone} role={notice.tone === "error" ? "alert" : "status"}>{notice.text}</p>}
    {updatingAll && <p id="module-update-all-help" className="ui-status" role="status">{updatingAll}</p>}
    {error && <p className="ui-status" data-tone="error" role="alert">{error}</p>}
    {state && <>
      <p className="ui-status" data-tone={ready || !state.error && state.credential.state === "missing" ? "neutral" : "warning"}>{state.error ? state.error.message : credentialText}</p>
      {state.credential.state === "missing" && !state.error && <p className="field-help module-optional-credential">{optionalCredentialText}</p>}
      {state.allowlist.state === "configured" && <p className="field-help">Allowed module sources: {state.allowlist.sources!.join(", ")}.</p>}
      {state.allowlist.state === "invalid" && <p className="ui-status" data-tone="error">The module source allowlist in the private repository is invalid, so no module can be added or updated.</p>}
      {locked && <p className="ui-status" data-tone="warning" role="status">An update is in progress. Adding, updating and removing modules is locked until it finishes.</p>}
    </>}
  </div>;
}

/**
 * The update card for module changes. It shows while this tab installs a change it just committed, while a module update
 * runs or has just finished, and as Pending changes, the recovery state, when the committed selection holds changes that
 * are not deployed (an update that did not start or failed, Update all that stopped part-way, or a direct edit of the
 * repository file). Otherwise it stays mounted but hidden, so a committed change can start it.
 */
export function PendingModuleChanges({ packages }: { packages: ModulePackages }) {
  const { state, release, ready, updateActive, flow, startSignal, focusRequest, cardStatus, officialUpdate } = packages;
  const id = useId();
  const section = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!focusRequest) return;
    section.current?.scrollIntoView({ block: "start", behavior: "smooth" });
    section.current?.focus({ preventScroll: true });
  }, [focusRequest]);
  if (!state) return null;
  const applying = state.activeUpdate?.mode === "modules" || updateActive;
  const ownRequest = cardStatus?.activeRequest?.mode === "modules";
  const reloadable = canReloadPluginChanges(cardStatus?.latestCompletedRequest ?? undefined, pageLoadedAt);
  const recovery = state.pending.length > 0 && !flow;
  // A newer release of a module that follows its releases can be installed without the module management credential.
  const officialOffered = updatableRows(state, false).length > 0;
  const visible = recovery || flow || applying || ownRequest || reloadable;
  return <section ref={section} className="plugin-pending" data-state={recovery ? "pending" : "updating"} hidden={!visible} tabIndex={-1} aria-labelledby={`${id}-pending-title`}>
    <h3 id={`${id}-pending-title`}>{recovery ? <>Pending changes <span className="plugin-pending-badge">Not deployed</span></> : "Installing module changes"}</h3>
    {state.pending.length > 0 && <><p className="field-help">{recovery ? "Committed in the private deployment repository and waiting for Apply changes. Installed modules are unchanged until then." : "Back up this installation, then confirm to install:"}</p>
      <ul className="plugin-list">{state.pending.map((change) => <li key={`${change.kind}:${change.id}`} className="plugin-row" data-pending={change.kind}><div><strong>{pendingText[change.kind](change)}</strong>{change.source && <small>{change.source}</small>}</div></li>)}</ul></>}
    {!state.pending.length && officialUpdate && !recovery && <p className="field-help">Back up this installation, then confirm to install {officialUpdate}.</p>}
    {release && (state.selection || applying || officialOffered || flow) && <WebUpdateCard mode="modules" current={release.worker || state.releaseVersion} served={release.served} running={release.running} converged={release.converged} reloadAvailable={false} available={(Boolean(ready) && state.pending.length > 0 || officialOffered) && !state.activeUpdate} workflowUrl={release.workflowUrl} startSignal={startSignal} onSignal={packages.signalOutcome} onBegin={packages.began} onStatus={(status: WebUpdateResponse) => { packages.setCardStatus(status); if (status.deferredModules?.length) packages.deferred(status.deferredModules); attachPendingEnableRequest(packages.userId, status, state.pending, packages.startedHere); packages.setUpdateActive(Boolean(status.activeRequest && status.activeRequest.state !== "prepared")); }} />}
  </section>;
}

export function ModuleChangeDialog({ packages }: { packages: ModulePackages }) {
  return <>
    {packages.draft && packages.state && <ChangeDialog draft={packages.draft} state={packages.state} startsUpdate onClose={packages.close} onCommitted={packages.committed} />}
    <UpdateAllDialog packages={packages} />
  </>;
}

type RequiredMigration = { id: string; label: string; plugin: { source: string; commit: string } | null };
/**
 * Settings > Updates: a module that moved out of LancerLogin into its own repository, still in use and missing from the next
 * build. The Admin keeps it by adding it through the module change flow, or removes it by turning it off in Settings > Modules.
 */
export function ModuleMigrationNotice({ onRequired }: { onRequired?: (required: boolean) => void }) {
  const [required, setRequired] = useState<RequiredMigration[]>([]);
  const [state, setState] = useState<PluginState>();
  const [draft, setDraft] = useState<Draft>();
  const [notice, setNotice] = useState("");
  async function load() {
    try {
      const result = await request<{ required: RequiredMigration[] }>("/admin/plugins/migrations");
      setRequired(result.required); onRequired?.(result.required.length > 0);
      if (result.required.length) setState(await request<PluginState>("/admin/plugins").catch(() => undefined));
    } catch { setRequired([]); onRequired?.(false); }
  }
  useEffect(() => { void load(); }, []);
  if (!required.length && !notice) return null;
  const ready = state?.credential.state === "ready" && Boolean(state.selection) && !state.activeUpdate;
  return <section className="module-migration-notices" aria-label="Modules that moved into their own repositories">
    {notice && <p className="ui-status settings-notice" data-tone="success" role="status">{notice}</p>}
    {required.map((module) => <div key={module.id} className="settings-callout module-migration" role="group" aria-labelledby={`migration-${module.id}`}>
      <p id={`migration-${module.id}`}><strong>{module.label} is in use and is now a separate module.</strong></p>
      <p>{module.label} is now installed from its own repository, and updating without it would stop {module.label}. Keep it by adding the module, which carries its data and settings over unchanged, or remove it: turn it off in Settings &gt; Modules, where its data is retained for seven days.</p>
      {!ready && state && <p className="field-help">{state.credential.state !== "ready" ? "Adding a module from the dashboard needs the GitHub token; Setup below shows how to add it. You can instead add the module to lancerlogin.modules.json in the private deployment repository." : "Module changes are locked while a web update is in progress."}</p>}
      <div className="module-actions">
        <button className="ui-button ui-button--primary primary-button" type="button" disabled={!ready || !module.plugin} onClick={() => { setNotice(""); setDraft({ action: "add", id: module.id, source: module.plugin!.source, commit: module.plugin!.commit, label: module.label }); }}>Keep {module.label} (add module)</button>
        <a className="ui-button" href="/settings/modules">Remove {module.label}</a>
      </div>
    </div>)}
    {draft && state && <ChangeDialog draft={draft} state={state} startsUpdate={false} onClose={() => setDraft(undefined)} onCommitted={() => { setDraft(undefined); setNotice(`Added the ${draft.id} module. The next update installs LancerLogin and the module together.`); void load(); }} />}
  </section>;
}
