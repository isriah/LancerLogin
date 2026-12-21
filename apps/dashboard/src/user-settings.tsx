import { FormEvent, Fragment, KeyboardEvent, useEffect, useRef, useState } from "react";
import type { ModuleSnapshotItem } from "../../../packages/shared/src/module-platform.ts";
import { api, ApiError } from "./dashboard-api";
import { readModuleSnapshot } from "./module-client";
import { useDashboardLoadingOverlay } from "./loading-overlay";
import { InfoHeading } from "./info-tip";
import { useFocusAfterRender } from "./modal-focus";
import { minimumPasswordLength, newPasswordCredential } from "./password-hashing";

// Keeps password managers from filling the signed-in Admin's own sign-in details into fields for another account.
const passwordManagerIgnore = { "data-1p-ignore": "", "data-lpignore": "true", "data-bwignore": "", "data-form-type": "other" } as const;

export type RosterMember = { id: string; memberId: string; firstName: string; lastName: string; email?: string; discordUserId?: string; active: boolean | number; attendanceRequiredFrom?: string | null; rosterAddedAt?: string | null; hasDashboardAccess?: boolean | number; /** The IDs the member had before an Admin changed theirs. */ formerIds?: string[] };
type User = { id: string; email?: string | null; localUsername?: string | null; memberId?: string | null; memberExternalId?: string; memberFirstName?: string; memberLastName?: string; role: "admin" | "operator"; active: boolean | number; createdAt: string };
type Assignments = { userId: string; revision: number; capabilities: string[] };
/** Module grants for one account: loading, loaded, or unavailable. */
type Grants = { state: "loading" } | { state: "ready"; value: Assignments } | { state: "error"; message: string };
/** The open password fields in an edit panel. `problem` names the field a refused password needs corrected, if it was one. */
type PasswordReset = { password: string; confirmation: string; error?: string; problem?: "password" | "confirmation" };
type Draft = { role: User["role"]; memberId: string; email: string; capabilities: string[] };

const roleLabel = (role: User["role"]) => role === "admin" ? "Admin" : "Operator";
const accountName = (user: User) => user.memberId ? `${user.memberFirstName} ${user.memberLastName}` : user.email?.toLowerCase() ?? user.localUsername ?? "account";
const passwordChangedMessage = (user: User) => `Password changed. ${accountName(user)} was signed out everywhere.`;
const sameSet = (left: string[], right: string[]) => left.length === right.length && left.every((item) => right.includes(item));
/** Admins first, then Operators, alphabetical by name within each role. */
const sortAccounts = (users: User[]) => [...users].sort((left, right) => (left.role === right.role ? 0 : left.role === "admin" ? -1 : 1) || accountName(left).localeCompare(accountName(right), undefined, { sensitivity: "base" }));
/** Module assignments exist only for an active Operator; the server answers 404 for any other account. */
const assignable = (user: User) => user.role === "operator" && Boolean(user.active);
const draftFor = (user: User, grants?: Grants): Draft => ({ role: user.role, memberId: user.memberId ?? "", email: user.email?.toLowerCase() ?? "", capabilities: grants?.state === "ready" ? grants.value.capabilities : [] });

/** Module labels covered by an Operator's grants, for the Modules column. */
function moduleSummary(capabilities: string[], modules: ModuleSnapshotItem[]) {
  const labels = modules.filter((module) => module.permissions.some((permission) => capabilities.includes(permission.id))).map((module) => module.label);
  return labels.length ? labels.join(", ") : "None";
}

export function UserSettings({ members, currentUserId, passwordSignIn, onOwnPasswordChanged }: { members: RosterMember[]; currentUserId: string; passwordSignIn: boolean; onOwnPasswordChanged: () => void }) {
  const [users, setUsers] = useState<User[]>([]); const [loading, setLoading] = useState(true); const [notice, setNotice] = useState(""); const [error, setError] = useState("");
  const [modules, setModules] = useState<ModuleSnapshotItem[]>([]); const [grants, setGrants] = useState<Record<string, Grants>>({});
  const [creating, setCreating] = useState(false); const [method, setMethod] = useState<"local" | "google">("local"); const [identifier, setIdentifier] = useState(""); const [password, setPassword] = useState(""); const [confirmation, setConfirmation] = useState(""); const [role, setRole] = useState<"admin" | "operator">("operator"); const [memberId, setMemberId] = useState("");
  const [editing, setEditing] = useState<string>(); const [draft, setDraft] = useState<Draft>(); const [saving, setSaving] = useState(false); const [saved, setSaved] = useState(""); const [panelError, setPanelError] = useState(""); const [confirmingActive, setConfirmingActive] = useState(false); const [inactiveOpen, setInactiveOpen] = useState(false);
  const [passwordReset, setPasswordReset] = useState<PasswordReset>(); const [passwordChanged, setPasswordChanged] = useState(false);
  const editingRef = useRef<string>(undefined); editingRef.current = editing;
  const grantButton = useRef<HTMLButtonElement>(null); const statusLine = useRef<HTMLParagraphElement>(null); const savedTimer = useRef<number>(undefined);
  const focusAfterRender = useFocusAfterRender();
  useDashboardLoadingOverlay(loading, "Loading dashboard access…");

  async function loadGrants(user: User) {
    setGrants((current) => ({ ...current, [user.id]: { state: "loading" } }));
    try { const value = await api<Assignments>(`/admin/modules/assignments/${encodeURIComponent(user.id)}`); setGrants((current) => ({ ...current, [user.id]: { state: "ready", value } })); return value; }
    catch (caught) { setGrants((current) => ({ ...current, [user.id]: { state: "error", message: (caught as Error).message } })); return undefined; }
  }
  async function load() {
    const result = await api<{ users: User[] }>("/admin/users"); setUsers(result.users); setLoading(false);
    const operators = result.users.filter((user) => user.role === "operator");
    if (operators.length) void api<unknown>("/platform/modules").then((value) => setModules([...readModuleSnapshot(value).modules])).catch(() => undefined);
    // The server holds module assignments only for active Operators and answers 404 for anyone else.
    for (const user of operators.filter(assignable)) void loadGrants(user);
    return result.users;
  }
  useEffect(() => { void load().catch((caught: Error) => { setLoading(false); setError(caught.message); }); return () => window.clearTimeout(savedTimer.current); }, []);
  function announce(message: string) { setNotice(message); focusAfterRender(() => statusLine.current); }
  function showError(message: string) { setError(message); focusAfterRender("dashboard-access-error"); }

  function toggleCreate() {
    setError("");
    if (creating) { setCreating(false); grantButton.current?.focus(); return; }
    setCreating(true); window.requestAnimationFrame(() => document.getElementById("access-new-member")?.focus());
  }
  async function create(event: FormEvent) {
    event.preventDefault(); setError(""); if (method === "local" && password !== confirmation) { showError("Temporary password confirmation does not match."); return; }
    // The Worker receives only a salt and the scrypt result, so the length rule is checked here, with its old message.
    if (method === "local" && password.length < minimumPasswordLength) { showError("A local user needs a password of at least 12 characters"); return; }
    try { await api("/admin/users", { method: "POST", body: JSON.stringify(method === "local" ? { localUsername: identifier, localPasswordKey: await newPasswordCredential(password), memberId: memberId || null, role } : { email: identifier, memberId: memberId || null, role }) }); setIdentifier(""); setPassword(""); setConfirmation(""); setMemberId(""); setCreating(false); await load(); setNotice("Dashboard access created and audited."); grantButton.current?.focus(); }
    catch (caught) { showError((caught as Error).message); }
  }

  function closeEditor(focusRow = true) { const userId = editing; setEditing(undefined); setDraft(undefined); setPanelError(""); setSaved(""); setConfirmingActive(false); setPasswordReset(undefined); setPasswordChanged(false); if (focusRow && userId) window.requestAnimationFrame(() => document.getElementById(`access-edit-button-${userId}`)?.focus()); }
  /** One edit panel at a time: opening another account discards the open panel's unsaved changes. */
  function openEditor(user: User) {
    if (editing === user.id) { closeEditor(); return; }
    setEditing(user.id); setDraft(draftFor(user, grants[user.id])); setPanelError(""); setSaved(""); setConfirmingActive(false); setPasswordReset(undefined); setPasswordChanged(false);
    if (assignable(user) && grants[user.id]?.state !== "ready") void loadGrants(user).then((value) => { if (value && editingRef.current === user.id) setDraft((current) => current && { ...current, capabilities: value.capabilities }); });
    window.requestAnimationFrame(() => document.getElementById(`access-role-${user.id}`)?.focus());
  }
  async function save(event: FormEvent, user: User) {
    event.preventDefault(); if (!draft || saving || passwordReset) return;
    const patch: { role?: User["role"]; memberId?: string | null; email?: string | null } = {};
    if (draft.role !== user.role) patch.role = draft.role;
    if ((draft.memberId || null) !== (user.memberId ?? null)) patch.memberId = draft.memberId || null;
    const email = draft.email.trim().toLowerCase() || null; if (email !== (user.email?.toLowerCase() ?? null)) patch.email = email;
    const stored = grants[user.id]; const modulesChanged = draft.role === "operator" && stored?.state === "ready" && !sameSet(stored.value.capabilities, draft.capabilities);
    setPanelError(""); setSaved("");
    if (!Object.keys(patch).length && !modulesChanged) { setSaved("No changes to save."); return; }
    setSaving(true); setError(""); setNotice("");
    try {
      if (Object.keys(patch).length) await api(`/admin/users/${encodeURIComponent(user.id)}`, { method: "PATCH", body: JSON.stringify(patch) });
      if (modulesChanged && stored?.state === "ready") { const value = await api<Assignments>(`/admin/modules/assignments/${encodeURIComponent(user.id)}`, { method: "PUT", body: JSON.stringify({ capabilities: draft.capabilities, revision: stored.value.revision }) }); setGrants((current) => ({ ...current, [user.id]: { state: "ready", value } })); }
      const users = await load();
      // Another account's panel may have been opened meanwhile; its draft is not this account's to change.
      if (editingRef.current === user.id) setDraft((current) => current && { ...current, email: email ?? "" });
      // An account that just became an Operator can now have modules; show what the server holds for it.
      const now = users.find((item) => item.id === user.id);
      if (patch.role === "operator" && now && assignable(now)) { const value = await loadGrants(now); if (editingRef.current === user.id) setDraft((current) => current && { ...current, capabilities: value?.capabilities ?? [] }); }
      // Unlike announce, this leaves the focus in the panel that is open now.
      if (editingRef.current !== user.id) { setNotice(`Changes to ${accountName(user)} were saved.`); return; }
      setSaved("Saved");
      window.clearTimeout(savedTimer.current); savedTimer.current = window.setTimeout(() => setSaved(""), 4_000);
    } catch (caught) {
      if (editingRef.current === user.id) { setPanelError((caught as Error).message); focusAfterRender(`access-edit-error-${user.id}`); }
      else showError(`${accountName(user)}: ${(caught as Error).message}`);
      // A role or roster change may have saved before a later step failed; show what the server now holds.
      void load().catch(() => undefined);
    } finally { setSaving(false); }
  }
  function closePasswordReset(user: User) { setPasswordReset(undefined); focusAfterRender(`access-reset-password-${user.id}`); }
  /** Sets the password at once, apart from Save. The server ends every session of the account, this browser's too when it is the signed-in Admin's own. */
  async function resetPassword(user: User) {
    if (!passwordReset || saving) return;
    const { password, confirmation } = passwordReset; let sent = false;
    // The Worker never sees the password, so its length is checked here.
    const problem = password.length < minimumPasswordLength ? "password" : password !== confirmation ? "confirmation" : undefined;
    if (problem) {
      setPasswordReset({ password, confirmation, problem, error: problem === "password" ? `Enter a password of at least ${minimumPasswordLength} characters.` : "Passwords do not match." });
      focusAfterRender(problem === "password" ? `access-password-${user.id}` : `access-password-confirmation-${user.id}`); return;
    }
    setSaving(true); setError(""); setNotice(""); setPasswordReset({ password, confirmation });
    try {
      const localPasswordKey = await newPasswordCredential(password); sent = true;
      await api(`/admin/users/${encodeURIComponent(user.id)}`, { method: "PATCH", body: JSON.stringify({ localPasswordKey }) });
      if (user.id === currentUserId) { onOwnPasswordChanged(); return; }
      // Another account's panel may have been opened meanwhile; then the result belongs above the table.
      if (editingRef.current !== user.id) { announce(passwordChangedMessage(user)); return; }
      setPasswordReset(undefined); setPasswordChanged(true); focusAfterRender(`access-password-changed-${user.id}`);
    } catch (caught) {
      // A request that got no answer may still have been saved, and so may one the server failed after writing (a read after
      // the write that fails answers 500). Only the update maintenance pause refuses before anything is written.
      const serverFailed = caught instanceof ApiError && caught.status >= 500 && caught.code !== "update_maintenance";
      const unknown = sent && (serverFailed || !(caught instanceof ApiError));
      // A changed password has already ended your own session, so setting it again could not succeed; a reload shows which.
      const message = unknown ? `${serverFailed ? "The server did not confirm the change" : "The connection was lost"}, so the password may or may not have changed. ${user.id === currentUserId ? "Reload the page to check: if it changed, you need to sign in again." : "Set it again to be sure."}` : (caught as Error).message;
      if (editingRef.current !== user.id) { showError(unknown ? `${accountName(user)}: ${message}` : `The password for ${accountName(user)} was not changed. ${message}`); return; }
      setPasswordReset({ password, confirmation, error: message }); focusAfterRender(`access-password-error-${user.id}`);
    } finally { setSaving(false); }
  }
  async function changeActive(user: User) {
    setSaving(true); setPanelError(""); setError(""); setNotice("");
    try {
      await api(`/admin/users/${encodeURIComponent(user.id)}`, { method: "PATCH", body: JSON.stringify({ active: !user.active }) });
      // Another account's panel may have been opened meanwhile; it stays open and keeps the focus.
      if (editingRef.current === user.id) closeEditor(false);
      await load();
      const message = user.active ? `${accountName(user)} was deactivated and signed out.` : `${accountName(user)} was reactivated.`;
      if (editingRef.current) setNotice(message); else announce(message);
    } catch (caught) {
      if (editingRef.current === user.id) { setPanelError((caught as Error).message); focusAfterRender(`access-edit-error-${user.id}`); }
      else showError(`${accountName(user)}: ${(caught as Error).message}`);
    }
    finally { setSaving(false); }
  }

  const available = members.filter((member) => member.active && !users.some((user) => user.memberId === member.id));
  const sorted = sortAccounts(users); const active = sorted.filter((user) => user.active); const inactive = sorted.filter((user) => !user.active);
  const operatorPermissions = modules.flatMap((module) => module.permissions.filter((permission) => permission.operator).map((permission) => ({ module, permission })));
  const modulesCell = (user: User) => { if (user.role === "admin") return "All"; if (!user.active) return "None while inactive"; const value = grants[user.id]; return !value || value.state === "loading" ? "Loading…" : value.state === "error" ? "Unavailable" : moduleSummary(value.value.capabilities, modules); };

  /** Only an active account with a username has a password to set; a Google-only account has none, and an inactive one cannot sign in. */
  function passwordSection(user: User) {
    if (!user.localUsername || !user.active) return null;
    const own = user.id === currentUserId; const name = accountName(user); const id = user.id;
    if (!passwordReset) return <fieldset className="access-password-section"><legend>Password</legend><div className="access-password-row">{passwordChanged ? <p id={`access-password-changed-${id}`} className="ui-status" data-tone="success" role="status" tabIndex={-1}>{passwordChangedMessage(user)}</p> : <p className="field-help">{own ? "Change the password you use with your username." : "Set a new password if this person has lost theirs."}</p>}<button id={`access-reset-password-${id}`} type="button" aria-label={own ? undefined : `Reset password for ${name}`} disabled={saving} onClick={() => { setPasswordChanged(false); setPasswordReset({ password: "", confirmation: "" }); focusAfterRender(`access-password-${id}`); }}>{own ? "Change password" : "Reset password"}</button></div></fieldset>;
    const effect = own ? `You will be signed out everywhere, including here. ${passwordSignIn ? "Sign in again with the new password." : user.email ? "Password sign-in is off, so sign in again with Google." : "Password sign-in is off and this account has no Google email, so you could not sign in again. Cancel this reset and save a Google email first."}`
      : passwordSignIn ? `${name} will be signed out everywhere and needs the new password to sign in with their username.` : `${name} will be signed out everywhere. Password sign-in is off, so the new password cannot be used until it is turned on.`;
    const described = `access-password-help-${id}${passwordReset.error ? ` access-password-error-${id}` : ""}`;
    // Enter sets the password; the panel's Save is off while these fields are open. Only your own password belongs in your password manager.
    const field = { type: "password", autoComplete: "new-password", disabled: saving, "aria-describedby": described, onKeyDown: (event: KeyboardEvent) => { if (event.key === "Enter") { event.preventDefault(); void resetPassword(user); } }, ...(own ? {} : passwordManagerIgnore) } as const;
    return <fieldset className="access-password-section"><legend>Password</legend>
      <div className="access-edit-fields">
        <label htmlFor={`access-password-${id}`}>New password<input id={`access-password-${id}`} name={`access-password-${id}`} {...field} aria-invalid={passwordReset.problem === "password"} value={passwordReset.password} onChange={(event) => setPasswordReset({ password: event.target.value, confirmation: passwordReset.confirmation })} /></label>
        <label htmlFor={`access-password-confirmation-${id}`}>Confirm new password<input id={`access-password-confirmation-${id}`} name={`access-password-confirmation-${id}`} {...field} aria-invalid={passwordReset.problem === "confirmation"} value={passwordReset.confirmation} onChange={(event) => setPasswordReset({ password: passwordReset.password, confirmation: event.target.value })} /></label>
      </div>
      <p id={`access-password-help-${id}`} className="field-help">At least {minimumPasswordLength} characters. {effect}</p>
      {passwordReset.error && <p id={`access-password-error-${id}`} className="inline-messages error" role="alert" tabIndex={-1}>{passwordReset.error}</p>}
      <div className="access-password-buttons"><button className="primary-button" type="button" disabled={saving} onClick={() => void resetPassword(user)}>{saving ? "Setting password…" : own ? "Set password and sign out" : "Set new password"}</button><button type="button" disabled={saving} onClick={() => closePasswordReset(user)}>Cancel reset</button></div>
    </fieldset>;
  }
  function editPanel(user: User) {
    if (!draft) return null; const name = accountName(user); const grant = grants[user.id];
    return <form id={`access-edit-${user.id}`} className="access-edit-panel" autoComplete="off" aria-label={`Edit ${name}`} onSubmit={(event) => void save(event, user)}>
      <div className="access-edit-fields">
        <label htmlFor={`access-role-${user.id}`}>Role<select id={`access-role-${user.id}`} aria-label={`Role for ${user.email?.toLowerCase() ?? user.localUsername}`} value={draft.role} disabled={saving} onChange={(event) => setDraft({ ...draft, role: event.target.value as User["role"] })}><option value="operator">Operator</option><option value="admin">Admin</option></select></label>
        <label htmlFor={`access-member-${user.id}`}>Roster link<select id={`access-member-${user.id}`} aria-label={`Roster link for ${user.email?.toLowerCase() ?? user.localUsername}`} value={draft.memberId} disabled={saving} onChange={(event) => setDraft({ ...draft, memberId: event.target.value })}><option value="">Not on roster</option>{members.filter((member) => member.id === user.memberId || !users.some((item) => item.memberId === member.id)).map((member) => <option key={member.id} value={member.id}>{member.firstName} {member.lastName} · {member.memberId}</option>)}</select></label>
        <div className="access-readonly-field"><span id={`access-username-label-${user.id}`}>Local username</span><output aria-labelledby={`access-username-label-${user.id}`} className="account-identifier">{user.localUsername ?? "None"}</output><p className="field-help">Usernames cannot be changed.</p></div>
        <div className="access-email-field"><label htmlFor={`access-google-email-${user.id}`}>Google email<input id={`access-google-email-${user.id}`} name={`access-google-email-${user.id}`} type="email" autoComplete="off" autoCapitalize="off" spellCheck={false} {...passwordManagerIgnore} aria-label={`Google email for ${name}`} aria-invalid={Boolean(panelError)} aria-describedby={`access-email-help-${user.id}`} value={draft.email} disabled={saving} onChange={(event) => setDraft({ ...draft, email: event.target.value })} /></label><p id={`access-email-help-${user.id}`} className="field-help">Used for Sign in with Google. Leave it empty to remove it.</p></div>
      </div>
      {passwordSection(user)}
      <fieldset className="access-module-fieldset"><legend>Module access</legend>{draft.role === "admin" ? <p className="module-grants-summary">Admins can use every enabled module.</p> : user.role !== "operator" ? <p className="module-grants-summary">Modules can be assigned after the Operator role is saved.</p> : !user.active ? <p className="module-grants-summary">Inactive Operators cannot use modules. Modules can be assigned after the account is reactivated.</p> : !grant || grant.state === "loading" ? <p className="module-grants-summary" role="status">Loading module assignments…</p> : grant.state === "error" ? <p className="ui-status" data-tone="error" role="alert">Module assignments could not be loaded. {grant.message}</p> : <><p className="field-help">Operators need an explicit assignment for each module. Core roster and account access remain available without one.</p>{operatorPermissions.length ? <div className="access-module-choices">{operatorPermissions.map(({ module, permission }) => <label className="module-choice" key={permission.id}><input type="checkbox" checked={draft.capabilities.includes(permission.id)} disabled={saving || module.phase === "deleting" || module.phase === "deleted"} onChange={() => setDraft({ ...draft, capabilities: draft.capabilities.includes(permission.id) ? draft.capabilities.filter((item) => item !== permission.id) : [...draft.capabilities, permission.id] })} /><span>{permission.label}<small>{module.enabled ? "Module enabled" : "Assignment retained while module is disabled"}</small></span></label>)}</div> : <p className="module-grants-summary">No enabled module offers Operator access.</p>}</>}</fieldset>
      {panelError && <p id={`access-edit-error-${user.id}`} className="inline-messages error" role="alert" tabIndex={-1}>{panelError}</p>}
      <div className="access-edit-actions">
        <div className="access-edit-danger">{confirmingActive ? <div className="access-confirm" role="group" aria-label={user.active ? "Confirm deactivation" : "Confirm reactivation"}><p>{user.active ? `Deactivate ${name}? They are signed out everywhere and cannot sign in until reactivated.` : `Reactivate ${name}? They can sign in again with their existing role.`}</p><button id={`access-confirm-active-${user.id}`} className={user.active ? "danger-button" : "primary-button"} type="button" disabled={saving} onClick={() => void changeActive(user)}>{user.active ? "Confirm deactivate" : "Confirm reactivate"}</button><button type="button" disabled={saving} onClick={() => { setConfirmingActive(false); window.requestAnimationFrame(() => document.getElementById(`access-active-${user.id}`)?.focus()); }}>Keep as is</button></div> : <button id={`access-active-${user.id}`} className="danger-button" type="button" disabled={saving} onClick={() => { setConfirmingActive(true); window.requestAnimationFrame(() => document.getElementById(`access-confirm-active-${user.id}`)?.focus()); }}>{user.active ? "Deactivate account" : "Reactivate account"}</button>}</div>
        <div className="access-edit-save">{saved && <span className="ui-status" data-tone={saved === "Saved" ? "success" : "neutral"} role="status">{saved}</span>}<button type="button" disabled={saving} onClick={() => closeEditor()}>Cancel</button><button className="primary-button" type="submit" disabled={saving || Boolean(passwordReset)}>{saving && !passwordReset ? "Saving…" : "Save"}</button></div>
      </div>
    </form>;
  }
  function accountTable(rows: User[], label: string) {
    return <table className="access-table"><caption className="visually-hidden">{label}</caption><thead><tr><th scope="col">Name</th><th scope="col">Sign-in</th><th scope="col">Role</th><th scope="col">Modules</th><th scope="col"><span className="visually-hidden">Actions</span></th></tr></thead><tbody>{rows.map((user) => { const name = accountName(user); const open = editing === user.id; return <Fragment key={user.id}><tr className="settings-account" data-open={open}>
      <td data-label="Name"><strong className={user.memberId ? "" : "account-identifier"}>{name}</strong><small>{user.memberId ? user.memberExternalId : "Not on roster"}</small></td>
      <td data-label="Sign-in" className="account-identifier">{user.localUsername && <span>{user.localUsername} (local)</span>}{user.email && <span>{user.email.toLowerCase()}</span>}</td>
      <td data-label="Role"><span className="access-role-badge" data-role={user.role}>{roleLabel(user.role)}</span></td>
      <td data-label="Modules">{modulesCell(user)}</td>
      <td className="access-row-action"><button id={`access-edit-button-${user.id}`} className="access-edit-button" type="button" aria-label={`${open ? "Close" : "Edit"} ${name} access`} aria-expanded={open} aria-controls={open ? `access-edit-${user.id}` : undefined} onClick={() => openEditor(user)}>{open ? "Close" : "Edit"}</button></td>
    </tr>{open && <tr className="access-edit-row"><td colSpan={5}>{editPanel(user)}</td></tr>}</Fragment>; })}</tbody></table>;
  }

  return <section className="user-section" aria-labelledby="access-workspace-title">
    <div className="access-header"><div className="section-intro"><InfoHeading id="access-workspace-title" info="Grant Admin or Operator credentials to a roster member or an independent staff account. Only Admins can grant dashboard access or change roles.">Accounts and roles</InfoHeading><p className="access-count">{loading ? "Loading accounts…" : `${active.length} active ${active.length === 1 ? "account" : "accounts"}`}</p></div><button ref={grantButton} className={creating ? "" : "primary-button"} type="button" aria-expanded={creating} aria-controls="access-create-form" onClick={toggleCreate}>{creating ? "Cancel" : "Grant access"}</button></div>
    {notice && <p ref={statusLine} className="ui-status settings-notice" data-tone="success" role="status" tabIndex={-1}>{notice}</p>}
    {error && <p id="dashboard-access-error" className="inline-messages error" role="alert" tabIndex={-1}>{error}</p>}
    <div className="user-layout">{creating && <form id="access-create-form" className="task-card grant-access" autoComplete="off" aria-label="Grant dashboard access" onSubmit={create}>
      <label><span>Roster link <span>(optional)</span></span><select id="access-new-member" value={memberId} onChange={(event) => { const next = event.target.value; setMemberId(next); const member = members.find((item) => item.id === next); if (method === "google" && member?.email) setIdentifier(member.email.toLowerCase()); }}><option value="">Non-rostered Admin or Operator</option>{available.map((member) => <option key={member.id} value={member.id}>{member.firstName} {member.lastName} · {member.memberId}</option>)}</select></label>
      <fieldset className="method-switch"><legend>Sign-in method</legend><div className="method-switch-options"><label className={method === "local" ? "selected" : ""}><input type="radio" name="user-method" checked={method === "local"} onChange={() => setMethod("local")} /> <span>Local login</span></label><label className={method === "google" ? "selected" : ""}><input type="radio" name="user-method" checked={method === "google"} onChange={() => setMethod("google")} /> <span>Google email</span></label></div></fieldset>
      <label>{method === "local" ? "Username" : "Google email"}<input id="access-new-identifier" name="access-new-identifier" required type={method === "google" ? "email" : "text"} autoComplete="off" autoCapitalize="off" spellCheck={false} {...passwordManagerIgnore} value={identifier} onChange={(event) => setIdentifier(event.target.value)} /></label>
      {method === "local" && <><label>Temporary password<input id="access-new-password" name="access-new-password" required type="password" minLength={12} autoComplete="new-password" value={password} onChange={(event) => setPassword(event.target.value)} /></label><label>Confirm temporary password<input id="access-new-password-confirmation" name="access-new-password-confirmation" required type="password" minLength={12} autoComplete="new-password" value={confirmation} aria-invalid={confirmation !== "" && password !== confirmation} aria-describedby={confirmation !== "" && password !== confirmation ? "password-confirmation-error" : undefined} onChange={(event) => setConfirmation(event.target.value)} /></label>{confirmation && password !== confirmation && <p id="password-confirmation-error" className="inline-messages error" role="alert">Passwords do not match.</p>}</>}
      <label>Role<select value={role} onChange={(event) => setRole(event.target.value as User["role"])}><option value="operator">Operator</option><option value="admin">Admin</option></select></label><button className="primary-button" type="submit">Create access</button>
    </form>}<div className="user-list">{!loading && !users.length ? <p className="empty-state">No dashboard accounts yet.</p> : accountTable(active, "Active accounts")}{inactive.length > 0 && <details className="settings-disclosure access-inactive" open={inactiveOpen} onToggle={(event) => setInactiveOpen(event.currentTarget.open)}><summary>Inactive accounts ({inactive.length})</summary>{accountTable(inactive, "Inactive accounts")}</details>}</div></div>
  </section>;
}
