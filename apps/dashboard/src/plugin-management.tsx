import { FormEvent, useEffect, useId, useRef, useState } from "react";
import { apiBaseUrl } from "./dashboard-api";
import { readDashboardReleaseState, type DashboardReleaseState } from "./dashboard-release";
import { useModalFocus } from "./modal-focus";
import { WebUpdateCard } from "./web-update-card";
import { canReloadPluginChanges, diagnosticUrl, type WebUpdateResponse } from "./web-update";
import { passwordProof, type PasswordParams } from "./password-hashing";
import { incompatibleCommitRefused } from "./plugin-commit-rule";
import { attachPendingEnableRequest, pageLoadedAt, prunePendingEnables, rememberPendingEnable } from "./pending-module-enable";

type Phase = "disabled" | "enabled" | "retained" | "deleting" | "deleted" | null;
type Track = "stable" | "nightly";
type Pending = { kind: "add" | "upgrade" | "remove" | "revert"; id: string; source?: string; commit?: string; installedCommit?: string; version?: string | null; installedVersion?: string | null };
type LatestRelease = { tag: string; kind: "stable" | "beta" | "nightly"; commit: string | null };
export type PluginState = {
  releaseVersion: string; repository: string | null;
  credential: { state: "ready" | "missing" | "expired"; expiresAt: string | null };
  selection: { sha: string; present: boolean; officialModules: boolean; modules: Array<{ id: string; source: string; commit: string; track?: Track; phase: Phase }> } | null;
  installed: Array<{ id: string; source: string; commit: string; official: boolean; selected: boolean; phase: Phase; track?: Track; version?: string | null; latest?: LatestRelease | null; latestUnavailable?: boolean; updateAvailable?: boolean; releasePinVersion?: string | null }>;
  pending: Pending[];
  allowlist: { state: "none" | "configured" | "invalid" | "unknown"; sources?: string[] };
  activeUpdate: { requestId: string; mode: string; state: string } | null;
  /** Modules whose last migration attempt was refused or failed, so their new code may be running against older tables. */
  updateFailures?: ModuleUpdateFailure[];
  error: { code: string; message: string } | null;
};
export type ModuleUpdateFailure = { moduleId: string; code: string; message: string; firstFailedAt: string; lastTriedAt: string };
/** How the signed-in Admin can confirm their identity again. Only module access grants ask for it. */
export type IdentityOptions = { freshUntil: number | null; password: boolean; google: boolean };
type Action = "add" | "upgrade" | "remove";
/** A change to look up and review. label, installedVersion and installedCommit only describe it in the panel. */
type Draft = { action: Action; id: string; source: string; commit: string; track?: Track; label?: string; installedVersion?: string | null; installedCommit?: string };
type ChangeBody = { action: Action; id?: string; source?: string; commit?: string; track?: Track };
type Review = {
  action: Action; id: string; label?: string; trustRequired?: boolean; source: string | null; commit: string | null; previousCommit: string | null; official: boolean; selectionSha: string; reviewToken?: string; track?: Track | null; previousTrack?: Track | null;
  metadata: { state: "compatible" | "incompatible" | "unknown"; reason?: string; version?: string; contract?: number; core?: string; tablePrefix?: string; migrations?: string[]; adoptedCoreMigrations?: number; upgradeRequiresMigrations?: string[] } | null;
  declaredNote: string; trustStatement: string; allowlist: string;
};
type ReleaseLookup = { track: Track; release: { tag: string; kind: "stable" | "beta" | "nightly"; commit: string; url: string | null } | null; reason?: string };
/** A committed change. startUpdate: start the update card's backup step for it now. */
export type Committed = { message: string; saved: string; action: Action; id: string; commit?: string; label: string; startUpdate: boolean };
/** Whether the form still describes the reviewed change: source, module ID (when one was entered), commit and track. */
function reviewMatches(form: Draft, change: ChangeBody): boolean {
  if (change.action === "remove") return form.id === change.id;
  const id = form.id.trim();
  return form.source.trim() === change.source && form.commit.trim().toLowerCase() === change.commit && (form.track ?? "stable") === change.track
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
const trackLabel: Record<Track, string> = { stable: "Stable", nightly: "Nightly (testing only)" };
const latestTrackName: Record<Track, string> = { stable: "Stable", nightly: "Nightly" };
const nightlyWarning = "Nightly releases are testing builds. Use the Nightly track only on a test installation, never on one people depend on.";
const commitPattern = /^[0-9a-f]{40}$/;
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
 * Add, update or remove one module. Update looks up the newest release on the module's track and checks it by itself;
 * Add does the same from the repository URL alone, reading the module ID from the repository. One button then commits
 * the change, and on Settings > Modules starts the update that installs it (startsUpdate). The trust acknowledgement is
 * asked only when the Worker's review says it is required: adding a module, or a change of source.
 */
function ChangeDialog({ draft, state, startsUpdate, onClose, onCommitted }: { draft: Draft; state: PluginState; startsUpdate: boolean; onClose: () => void; onCommitted: (result: Committed) => void }) {
  const [form, setForm] = useState<Draft>({ ...draft, track: draft.track ?? "stable" });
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
    : { action: value.action, ...(value.action !== "add" || value.id.trim() ? { id: value.id.trim() } : {}), source: value.source.trim(), commit: value.commit.trim().toLowerCase(), track: value.track ?? "stable" };
  /** Looks up the newest release on the track (lookup) and reviews it, or reviews the form's commit. Later runs win. */
  async function check(value: Draft, lookup: boolean) {
    const current = ++checkRun.current;
    window.clearTimeout(sourceTimer.current);
    setReview(undefined); setReviewedChange(undefined); setTrusted(false); setError(undefined);
    let next = value;
    try {
      if (lookup) {
        setPhase("lookup"); setRelease(undefined);
        const result = await request<ReleaseLookup>("/admin/plugins/release", { ...(value.id.trim() ? { id: value.id.trim() } : {}), source: value.source.trim(), track: value.track ?? "stable" });
        if (current !== checkRun.current) return;
        setRelease(result);
        if (!result.release) { setDetailsOpen(true); return; }
        next = { ...value, commit: result.release.commit };
        setForm((latest) => ({ ...latest, commit: result.release!.commit }));
      }
      if (next.action !== "remove" && !commitPattern.test(next.commit.trim().toLowerCase())) return;
      setPhase("review");
      const change = body(next);
      const result = await request<Review>("/admin/plugins/review", change);
      if (current !== checkRun.current) return;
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
    const next = { ...form, source, commit: "", ...(idNeeded ? {} : { id: "" }) };
    checkRun.current++; window.clearTimeout(sourceTimer.current);
    setForm(next); setReview(undefined); setReviewedChange(undefined); setRelease(undefined); setError(undefined); setPhase("");
    if (repositoryPattern.test(source.trim())) sourceTimer.current = window.setTimeout(() => void check(next, true), 400);
  }
  function changeTrack(track: Track) {
    const next = { ...form, track, commit: "" };
    setForm(next);
    if (form.source.trim()) void check(next, true);
  }
  /**
   * The Commit SHA or Module ID under Details. The review no longer describes the form, so it and the trust tick are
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
    const startUpdate = startsUpdate && change.action !== "remove";
    const nightly = change.action !== "remove" && change.track === "nightly" ? " on the Nightly track (testing only)" : "";
    const message = change.action === "remove" ? `Removed ${change.id} in the private deployment repository. Select Apply changes to deploy it.`
      : startUpdate ? `${change.action === "add" ? `Added ${label}` : `Updating ${label} to ${target ?? short(change.commit)}`}${nightly}. Save the backup below, then confirm to install it.${change.action === "add" ? ` ${label} turns on once the update is verified.` : ""}`
      : `${change.action === "add" ? "Added" : "Pinned"} ${change.id}${nightly} in the private deployment repository. Select Apply changes to deploy it.`;
    const saved = change.action === "add" ? `Added ${label}` : `Committed the update of ${label} to ${target ?? short(change.commit)}${nightly}`;
    onCommitted({ message, saved, action: change.action, id: change.id, commit: change.commit, label, startUpdate });
  }
  const name = review?.label ?? draft.label ?? review?.id ?? draft.id;
  const track = form.track ?? "stable";
  const offered = release?.release && release.track === track ? release.release : undefined;
  // The release a review is for, when the reviewed commit is the release the lookup offered.
  const target = offered && review && offered.commit === review.commit ? offered.tag : undefined;
  const notesUrl = diagnosticUrl(offered?.url);
  const refused = Boolean(review && incompatibleCommitRefused(review, state));
  const trustAsked = Boolean(review && review.action !== "remove" && review.trustRequired !== false);
  const title = adding ? "Add module" : removing ? "Remove module" : `Update ${draft.label ?? draft.id}`;
  const primary = adding ? review ? `Add ${name}` : "Add module" : removing ? "Commit removal" : `Update ${name}`;
  const statusText = phase === "lookup" ? `Looking up the newest ${trackLabel[track]} release…`
    : phase === "review" ? `Checking ${offered?.tag ?? "the commit"}…`
    : phase === "commit" ? "Committing…"
    : !review && release && !release.release ? release.reason ?? ""
    : adding && !form.source.trim() ? "Enter the module's repository URL. LancerLogin reads the module from the repository and looks up its newest Stable release."
    : "";
  const compatibility = review?.metadata ? review.metadata.state === "compatible" ? "Compatible with this installation" : review.metadata.state === "incompatible" ? "Incompatible with this installation" : "Not determined here" : "";
  const compatibilityRow = review?.metadata && <div><dt>Compatibility</dt><dd>{compatibility}{review.metadata.version ? `. Module version ${review.metadata.version}` : ""}{review.metadata.contract ? `, module contract ${review.metadata.contract}` : ""}{review.metadata.core ? `, supports LancerLogin ${review.metadata.core}` : ""}.{review.metadata.reason ? ` ${review.metadata.reason}` : ""}</dd></div>;
  const trackRow = review?.track && <div><dt>Release track</dt><dd>{trackLabel[review.track]}{review.previousTrack && review.previousTrack !== review.track ? `, changed from ${trackLabel[review.previousTrack]}` : ""}{target ? `. Release ${target}` : ""}.</dd></div>;
  const commitRow = review?.commit && <div><dt>Commit</dt><dd><code title={review.commit}>{short(review.commit)}</code>{notesUrl && target && <> · <a href={notesUrl} target="_blank" rel="noreferrer">Release notes</a></>}</dd></div>;
  const commitValid = commitPattern.test(form.commit.trim().toLowerCase());
  return <div className="dialog-backdrop"><section ref={dialog} className="ui-dialog plugin-change-dialog" role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} aria-describedby={`${id}-intro`} tabIndex={-1}>
    <div className="dialog-heading"><div><h2 id={`${id}-title`}>{title}</h2><p id={`${id}-intro`}>{removing ? "The removal is committed to lancerlogin.modules.json in the private deployment repository. Nothing is deployed until you select Apply changes in Settings > Modules."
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
      <h3 id={`${id}-review-title`}>{removing ? `Remove ${review.id}` : adding ? `${name}${name !== review.id ? ` (${review.id})` : ""}` : `${name}: ${versionOr(draft.installedVersion, draft.installedCommit ?? review.previousCommit)} → ${target ?? short(review.commit)}`}</h3>
      <dl className="plugin-review-details">
        {removing ? <>
          <div><dt>Source</dt><dd>{review.source ?? "Unknown"}</dd></div>
          {review.previousCommit && <div><dt>Selected commit</dt><dd><code>{review.previousCommit}</code></dd></div>}
        </> : adding ? <>
          <div><dt>Version</dt><dd>{target ?? review.metadata?.version ?? "Unreleased commit"}</dd></div>
          <div><dt>Source</dt><dd>{review.source ?? "Unknown"}</dd></div>
          {trackRow}{commitRow}{compatibilityRow}
          {review.metadata && <div><dt>Tables</dt><dd>{review.metadata.tablePrefix ? `Tables named ${review.metadata.tablePrefix}*.` : "Not determined here."}{review.metadata.migrations ? ` ${review.metadata.migrations.length ? `Migrations: ${review.metadata.migrations.join(", ")}.` : "No migrations."}` : ""}{review.metadata.adoptedCoreMigrations ? ` Adopts ${review.metadata.adoptedCoreMigrations} historical LancerLogin migrations.` : ""}{review.metadata.upgradeRequiresMigrations?.length ? ` Installations upgrading to it must already have applied ${review.metadata.upgradeRequiresMigrations.join(", ")}; this one can install it.` : ""}</dd></div>}
          {review.metadata && <div><dt>Routes, jobs and Discord commands</dt><dd>{review.declaredNote}</dd></div>}
        </> : <>
          <div><dt>Source</dt><dd>{review.trustRequired === false ? "Same source as installed: " : "Changed source: "}{review.source ?? "Unknown"}</dd></div>
          {trackRow}{commitRow}{compatibilityRow}
        </>}
      </dl>
      {review.track === "nightly" && <p className="ui-status plugin-nightly-warning" data-tone="warning">{nightlyWarning}</p>}
      {refused && <p className="ui-status plugin-refusal" data-tone="error" role="status">{name} can't be {adding ? "added" : "updated"} to this commit: {review.metadata?.reason ?? "it is incompatible with this installation."}</p>}
      {removing && <p>{review.official ? "The installation returns to the commit LancerLogin pins for this module." : "The module's code is removed when the change is applied. It is already turned off with no retained data."}</p>}
      {trustAsked && <><p className="settings-callout plugin-trust">{review.trustStatement}</p>
        <label className="module-choice"><input type="checkbox" className="ui-checkbox" checked={trusted} disabled={busy} onChange={(event) => setTrusted(event.target.checked)} /><span>I trust this source and reviewed this exact commit.</span></label></>}
    </div>}
    {!removing && <details className="settings-disclosure plugin-change-details" open={detailsOpen} onToggle={(event) => setDetailsOpen(event.currentTarget.open)}>
      <summary>Details</summary>
      <div className="plugin-change-form">
        {adding && idNeeded && <><label>Module ID<input className="ui-control" value={form.id} autoComplete="off" spellCheck={false} aria-describedby={`${id}-id-help`} disabled={busy} onChange={(event) => editDetails({ id: event.target.value })} /></label>
          <p id={`${id}-id-help`} className="field-help">The ID the repository declares for its module, for example carpool. Needed only when LancerLogin cannot read it from the repository.</p></>}
        <label>Release track<select className="ui-control ui-native-select" value={track} disabled={busy} aria-describedby={`${id}-track-help`} onChange={(event) => changeTrack(event.target.value as Track)}><option value="stable">{trackLabel.stable}</option><option value="nightly">{trackLabel.nightly}</option></select></label>
        <p id={`${id}-track-help`} className="field-help">Offers the newest published, immutable release on this track. Stable offers stable releases only; Nightly also offers beta and nightly prereleases.</p>
        {track === "nightly" && !review && <p className="ui-status plugin-nightly-warning" data-tone="warning">{nightlyWarning}</p>}
        <label>Commit SHA<input className="ui-control" value={form.commit} autoComplete="off" spellCheck={false} pattern="[0-9a-fA-F]{40}" aria-describedby={`${id}-commit-help`} disabled={busy} onChange={(event) => editDetails({ commit: event.target.value })} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); if (!busy && commitValid) void check(form, false); } }} /></label>
        <p id={`${id}-commit-help`} className="field-help">Filled in from the newest release. To pin another commit, enter its full 40 characters; branches, tags and shortened SHAs are not accepted.</p>
        <div className="plugin-release-lookup"><button className="ui-button" type="button" disabled={busy || !commitValid || !form.source.trim()} onClick={() => void check(form, false)}>Check this commit</button><button className="ui-button" type="button" disabled={busy || !form.source.trim()} onClick={() => void check(form, true)}>Find newest release</button></div>
      </div>
    </details>}
    <div className="module-actions">
      <button className={`ui-button ui-button--primary primary-button${removing ? " ui-button--danger" : ""}`} type="button" disabled={busy || !review || !reviewedChange || !reviewMatches(form, reviewedChange) || refused || trustAsked && !trusted} onClick={() => void commit()}>{phase === "commit" ? "Committing…" : primary}</button>
      <button className="ui-button" type="button" disabled={phase === "commit"} onClick={onClose}>Cancel</button>
    </div>
  </section></div>;
}

type Row = { id: string; source: string; commit: string; official: boolean; selected: boolean; phase: Phase; track?: Track; version?: string | null; latest?: LatestRelease | null; latestUnavailable?: boolean; updateAvailable?: boolean; releasePinVersion?: string | null; notInstalled?: boolean };
type Notice = { tone: "success" | "warning" | "error"; text: string };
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
  /** Update all: the progress line while it runs. */
  updatingAll: string;
  open: (draft: Draft) => void; close: () => void; committed: (result: Committed) => void; setUpdateActive: (active: boolean) => void;
  setCardStatus: (status: WebUpdateResponse) => void; updateAll: (label: (id: string) => string) => Promise<void>;
  /** The update card acted on a start signal (see WebUpdateCard's onSignal). */
  signalOutcome: (outcome: "started" | "dropped") => void;
  /** The update card in this tab began a request; startedHere says whether this tab began one. */
  began: (requestId: string) => void; startedHere: (requestId: string) => boolean;
};
export function useModulePackages(enabled: boolean): ModulePackages {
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
  async function load(): Promise<PluginState | undefined> {
    try {
      const [value, releaseState] = await Promise.all([request<PluginState>("/admin/plugins"), readDashboardReleaseState().catch(() => undefined)]);
      setState(value); setRelease(releaseState); setError("");
      // A module that was to be turned on after its addition is forgotten once that addition is no longer pending.
      if (value.selection) prunePendingEnables(value.pending);
      return value;
    } catch (cause) { setError((cause as Error).message); return undefined; }
  }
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
    else { setFlow(false); setNotice({ tone: "warning", text: droppedText.current }); }
  }
  const ready = state?.credential.state === "ready" && Boolean(state.repository) && Boolean(state.selection) && !state.error;
  const locked = Boolean(state?.activeUpdate) || updateActive;
  /**
   * Update all: every module with a newer release on its track, from the source it already has, one after another: look
   * up, review, commit. One refusal stops the run; what was already committed stays under Pending changes. Then one
   * update installs them all, with one backup and one confirmation.
   */
  async function updateAll(label: (id: string) => string) {
    if (!state || updatingAll) return;
    const targets = updatableRows(state);
    const done: string[] = [];
    setNotice(undefined);
    try {
      for (const [index, row] of targets.entries()) {
        const name = label(row.id);
        setUpdatingAll(`Updating ${index + 1} of ${targets.length}: ${name}…`);
        try {
          const entry = state.selection?.modules.find((item) => item.id === row.id);
          const track = entry?.track ?? row.track ?? "stable";
          const source = entry?.source ?? row.source;
          const lookup = await request<ReleaseLookup>("/admin/plugins/release", { id: row.id, source, track });
          if (!lookup.release) throw new Error(lookup.reason ?? `No release was found on the ${latestTrackName[track]} track.`);
          const change: ChangeBody = { action: "upgrade", id: row.id, source, commit: lookup.release.commit, track };
          const review = await request<Review>("/admin/plugins/review", change);
          // Update all never changes a source or accepts a refused commit; those are done one module at a time.
          if (review.trustRequired !== false) throw new Error("This update changes the module's source. Update it on its own to review the new source.");
          if (incompatibleCommitRefused(review, state)) throw new Error(review.metadata?.reason ?? "It is incompatible with this installation.");
          await request("/admin/plugins/change", { ...change, selectionSha: review.selectionSha, reviewToken: review.reviewToken });
          done.push(`${name} ${lookup.release.tag}`);
        } catch (cause) {
          const committed = done.length ? `Committed ${done.join(" and ")}; ${done.length === 1 ? "it is" : "they are"} listed under Pending changes, and Apply changes installs ${done.length === 1 ? "it" : "them"}.` : "Nothing was changed.";
          setNotice({ tone: "error", text: `Update all stopped: ${name} could not be updated. ${(cause as Error).message} ${committed}` });
          await load();
          return;
        }
      }
      setNotice({ tone: "success", text: `Updating ${done.join(" and ")}. Save the backup below, then confirm to install ${done.length === 1 ? "it" : "them"}.` });
      await startAfterCommit(`Committed ${done.join(" and ")}`);
    } finally { setUpdatingAll(""); }
  }
  return {
    state, release, error, notice, draft, updateActive, setUpdateActive, startSignal, flow, focusRequest, cardStatus, setCardStatus, updatingAll, updateAll, signalOutcome,
    began: (requestId) => { startedRequests.current.add(requestId); }, startedHere: (requestId) => startedRequests.current.has(requestId),
    ready, locked,
    open: (next) => { setNotice(undefined); setDraft(next); },
    close: () => setDraft(undefined),
    committed: (result) => {
      setDraft(undefined); setNotice({ tone: "success", text: result.message });
      if (result.startUpdate && result.action === "add" && result.commit) rememberPendingEnable(result.id, result.commit);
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
/** Installed modules with a newer release on their track and no committed change waiting: what Update all updates. */
function updatableRows(state: PluginState): Row[] {
  return state.installed.filter((row) => versionStatus(row) === "update" && !state.pending.some((change) => change.id === row.id));
}
/** Row attributes for a module from a git repository: its pending change, release track and version status. */
export function moduleRowAttributes(packages: ModulePackages, id: string): Record<string, string | undefined> {
  const row = moduleRepositoryRows(packages).find((item) => item.id === id);
  if (!row) return {};
  const entry = packages.state?.selection?.modules.find((item) => item.id === id);
  return { "data-pending": pendingFor(packages, id)?.kind, "data-track": entry ? entry.track ?? "stable" : undefined, "data-version-status": versionStatus(row) };
}
function versionStatus(row: Row) {
  return row.notInstalled || row.latestUnavailable !== false ? "unavailable" : row.updateAvailable ? "update" : row.version && row.latest ? "current" : "unknown";
}

/** The "Not deployed" badge for a module whose committed change is waiting for Apply changes. */
export function NotDeployedBadge({ packages, id }: { packages: ModulePackages; id: string }) {
  return pendingFor(packages, id) ? <span className="ui-status module-choice-badge module-pending-badge" data-tone="warning">Not deployed</span> : null;
}

/** The newer release Update offers, when the module's track has one. */
const updateTarget = (row: Row) => versionStatus(row) === "update" ? row.latest?.tag : undefined;

/**
 * A module from a git repository, inside its row: one status line (installed version and whether it is current), a line
 * when it differs from the version this LancerLogin release ships, and the source, commit and track behind Details.
 */
// `part` splits the row where a switch's <label> holds the status lines: a <details> may not sit inside a label (only
// phrasing content may), and a click in it could toggle the switch, so the module list places it after the label.
export function ModuleSourceDetails({ packages, id, part = "all" }: { packages: ModulePackages; id: string; part?: "all" | "status" | "details" }) {
  const { state } = packages;
  const row = moduleRepositoryRows(packages).find((item) => item.id === id);
  if (!state || !row) return null;
  const entry = state.selection?.modules.find((item) => item.id === id);
  const track = entry?.track ?? "stable";
  const trackName = latestTrackName[row.track ?? track];
  // A track label only describes a selection entry that was read; unpinned included modules follow LancerLogin's pin, and without the selection the track is unknown.
  const trackText = entry ? (track === "stable" ? " · Stable track" : "") : row.official && state.selection ? " · Pinned by LancerLogin" : "";
  // Versions come from the module's published releases; without one, the short commit stands in for the version.
  const status = versionStatus(row);
  const installed = versionOr(row.version, row.commit);
  const statusText = status === "unavailable" ? "Latest version unavailable" : status === "update" ? `${row.latest?.tag ?? "A newer release"} available` : status === "current" ? "Up to date" : !row.version ? "Unreleased commit" : `No published release on ${trackName}`;
  const shipsDifferent = Boolean(row.releasePinVersion && row.releasePinVersion !== row.version);
  const blocked = entry && !row.official ? removalBlocked(row.phase) : "";
  const details = <details className="module-source-details">
      <summary>Details</summary>
      <div className="module-source-details-body">
        <small className="module-source">{row.source}</small>
        <small>Commit <code>{short(row.commit)}</code>{row.official ? " · Included with LancerLogin" : ""}{row.selected ? " · Pinned by this installation" : ""}{trackText}</small>
        {status !== "unavailable" && <small>Latest on {trackName}: {row.latest?.tag ?? "no published release"}</small>}
        {row.releasePinVersion && !shipsDifferent && <small>Included with LancerLogin {state.releaseVersion}: {row.releasePinVersion}</small>}
      </div>
    </details>;
  if (part === "details") return details;
  return <>
    {row.notInstalled ? <small>Added but not deployed yet. Apply changes to install it.</small> : <small className="plugin-version">{installed} · <span className="plugin-version-status">{statusText}</span></small>}
    {!row.notInstalled && shipsDifferent && <small className="plugin-release-pin">LancerLogin {state.releaseVersion} ships {row.releasePinVersion}.</small>}
    {track === "nightly" && <span className="plugin-track-badge">Nightly track · testing only</span>}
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
  const track = entry?.track ?? "stable";
  const blocked = entry && !row.official ? removalBlocked(row.phase) : "";
  const target = updateTarget(row);
  const busy = Boolean(packages.updatingAll);
  const update = !row.notInstalled && <button className={`ui-button${versionStatus(row) === "update" ? " ui-button--primary primary-button" : ""}`} type="button" disabled={!ready || locked || busy} aria-label={target ? `Update ${label} to ${target}` : `Update ${label}`} onClick={() => packages.open({ action: "upgrade", id, source: entry?.source ?? row.source, commit: "", track, label, installedVersion: row.version, installedCommit: row.commit })}>{target ? `Update to ${target}` : "Update"}</button>;
  const remove = entry && <button className="ui-button" type="button" disabled={!ready || locked || busy || Boolean(blocked)} aria-label={row.notInstalled ? `Remove pending ${label}` : row.official ? `Use LancerLogin's pin for ${label}` : `Remove ${label}`} onClick={() => packages.open({ action: "remove", id, source: "", commit: "", label })}>{row.official ? "Use LancerLogin's pin" : "Remove"}</button>;
  return update || remove ? <div className="module-actions module-row-actions">{update}{remove}</div> : null;
}

export function AddModuleButton({ packages }: { packages: ModulePackages }) {
  return <button className="ui-button ui-button--primary primary-button" type="button" disabled={!packages.ready || packages.locked || Boolean(packages.updatingAll)} onClick={() => packages.open({ action: "add", id: "", source: "", commit: "" })}>Add module</button>;
}

/** Update all (N): shown only when more than one installed module has a newer release. */
export function UpdateAllButton({ packages, label }: { packages: ModulePackages; label: (id: string) => string }) {
  const { state, ready, locked, updatingAll } = packages;
  if (!state) return null;
  const count = updatableRows(state).length;
  if (count < 2 && !updatingAll) return null;
  return <button className="ui-button" type="button" disabled={!ready || locked || Boolean(updatingAll)} aria-describedby="module-update-all-help" onClick={() => void packages.updateAll(label)}>{updatingAll ? "Updating…" : `Update all (${count})`}</button>;
}

/** Whether modules can be added, updated and removed from the dashboard, and the result of the last change. */
export function ModuleRepositoryStatus({ packages }: { packages: ModulePackages }) {
  const { state, error, notice, ready, locked, updatingAll } = packages;
  const credentialText = !state ? "" : state.credential.state === "missing" ? "Adding, updating and removing modules from the dashboard is not set up yet. Settings > Updates shows how to add the module management credential." : state.credential.state === "expired" ? "The module management credential (LANCERLOGIN_MODULE_SELECTION_TOKEN) has expired. Replace the production environment secret with a new token, then run the \"Refresh web update credential\" workflow." : !state.repository ? "The private deployment repository is not configured." : `Module changes are committed to ${state.repository}. ${state.credential.expiresAt ? `Credential valid until ${new Date(state.credential.expiresAt).toLocaleDateString()}.` : "The credential has no expiry."}`;
  // The selection credential is optional: without it the installation works and the selection is edited in the repository.
  const optionalCredentialText = "Reading and changing the module selection from the dashboard needs the optional module management token, LANCERLOGIN_MODULE_SELECTION_TOKEN. Without it, installed modules keep working; edit lancerlogin.modules.json in the private deployment repository instead. See \"Module management credential\" in docs/MODULE-PLUGINS.md.";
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
  const { state, release, ready, updateActive, flow, startSignal, focusRequest, cardStatus } = packages;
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
  const visible = recovery || flow || applying || ownRequest || reloadable;
  return <section ref={section} className="plugin-pending" data-state={recovery ? "pending" : "updating"} hidden={!visible} tabIndex={-1} aria-labelledby={`${id}-pending-title`}>
    <h3 id={`${id}-pending-title`}>{recovery ? <>Pending changes <span className="plugin-pending-badge">Not deployed</span></> : "Installing module changes"}</h3>
    {state.pending.length > 0 && <><p className="field-help">{recovery ? "Committed in the private deployment repository and waiting for Apply changes. Installed modules are unchanged until then." : "Back up this installation, then confirm to install:"}</p>
      <ul className="plugin-list">{state.pending.map((change) => <li key={`${change.kind}:${change.id}`} className="plugin-row" data-pending={change.kind}><div><strong>{pendingText[change.kind](change)}</strong>{change.source && <small>{change.source}</small>}</div></li>)}</ul></>}
    {release && (state.selection || applying) && <WebUpdateCard mode="modules" current={release.worker || state.releaseVersion} served={release.served} running={release.running} converged={release.converged} reloadAvailable={false} available={ready && state.pending.length > 0 && !state.activeUpdate} workflowUrl={release.workflowUrl} startSignal={startSignal} onSignal={packages.signalOutcome} onBegin={packages.began} onStatus={(status: WebUpdateResponse) => { packages.setCardStatus(status); attachPendingEnableRequest(status, state.pending, packages.startedHere); packages.setUpdateActive(Boolean(status.activeRequest && status.activeRequest.state !== "prepared")); }} />}
  </section>;
}

export function ModuleChangeDialog({ packages }: { packages: ModulePackages }) {
  return packages.draft && packages.state ? <ChangeDialog draft={packages.draft} state={packages.state} startsUpdate onClose={packages.close} onCommitted={packages.committed} /> : null;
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
      {!ready && state && <p className="field-help">{state.credential.state !== "ready" ? "Adding a module from the dashboard needs the module management credential, LANCERLOGIN_MODULE_SELECTION_TOKEN; Setup below shows how to add it. You can instead add the module to lancerlogin.modules.json in the private deployment repository." : "Module changes are locked while a web update is in progress."}</p>}
      <div className="module-actions">
        <button className="ui-button ui-button--primary primary-button" type="button" disabled={!ready || !module.plugin} onClick={() => { setNotice(""); setDraft({ action: "add", id: module.id, source: module.plugin!.source, commit: module.plugin!.commit, label: module.label }); }}>Keep {module.label} (add module)</button>
        <a className="ui-button" href="/settings/modules">Remove {module.label}</a>
      </div>
    </div>)}
    {draft && state && <ChangeDialog draft={draft} state={state} startsUpdate={false} onClose={() => setDraft(undefined)} onCommitted={() => { setDraft(undefined); setNotice(`Added the ${draft.id} module. The next update installs LancerLogin and the module together.`); void load(); }} />}
  </section>;
}
