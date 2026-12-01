import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, ApiError } from "./dashboard-api";
import { NotionBindingControl, notionUsable, type NotionBindingStatus, type NotionStatus } from "./notion-binding-field";
import { useTimeFieldTab } from "./use-time-field-tab";
import {
  isNotionPeopleStatus, notionBindingKey, NotionPeopleOverview, notionPeopleBusy, notionPeopleNeedsAdoption, notionPeoplePath, notionPeoplePill, notionPeopleProblemText, notionPeopleReady, type NotionPeopleNotice, type NotionPeopleStatus,
} from "./notion-people-model";

// Settings > Integrations > Notion > People matching: which roster member is which Notion account. Core keeps a Notion
// People database in step with the active roster and any module reads the matches. An Admin chooses the People database
// (and, optionally, a task database to suggest accounts from) and matches the People columns in Core's column table, as
// every Notion link does; the databases are then verified by themselves. The Admin turns people matching on and leaves
// dry-run when the counts look right. The section shows where the sync is while it is queued or running.

/** The module ID Core's own Notion databases are listed under. */
export const coreNotionModuleId = "core";
export const coreNotionBindings = (status: Pick<NotionStatus, "bindings">): NotionBindingStatus[] => status.bindings.filter((binding) => binding.moduleId === coreNotionModuleId);
const pollMs = 3_000;
/** "HH:00" for a stored sync hour, the value a time input shows. */
export const syncTimeValue = (hour: number) => `${String(hour).padStart(2, "0")}:00`;
/** The hour a time input's value names, with any minutes dropped, or undefined while the field is empty or invalid. */
export function syncHourFromTime(value: string): number | undefined {
  const match = /^(\d{2}):(\d{2})/.exec(value); if (!match) return undefined;
  const hour = Number(match[1]); return hour >= 0 && hour <= 23 ? hour : undefined;
}

/** The section inside the Notion card. `integration` is the card's status; `onIntegration` receives it after a database is chosen or cleared. */
export function NotionPeopleSettings({ integration, onIntegration }: { integration: NotionStatus; onIntegration: (status: NotionStatus) => void }) {
  const [status, setStatus] = useState<NotionPeopleStatus>();
  const [loadError, setLoadError] = useState("");
  const [draft, setDraft] = useState<NotionPeopleStatus["settings"]>();
  const [view, setView] = useState("");
  const [busy, setBusy] = useState<"verify" | "settings" | "view" | "sync">();
  const [notice, setNotice] = useState<NotionPeopleNotice>();
  // The People database last adopted for (see notionPeopleNeedsAdoption), and the bindings last verified by themselves.
  const [adopted, setAdopted] = useState<string>();
  const adopting = useRef(""); const verifiedFor = useRef("");
  const mounted = useRef(true); const syncTab = useTimeFieldTab();
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const bindings = coreNotionBindings(integration);
  // The chosen databases and their column matches decide whether the saved layout still counts, so the status is read again when one changes.
  const chosen = bindings.map(notionBindingKey).join("|");
  const connection = `${integration.saved}:${integration.enabled}:${integration.readable}`;

  /** Show a status the server sent. The form follows it unless the Admin has unsaved choices for the same revision. */
  function show(next: NotionPeopleStatus, reset: boolean) {
    setStatus(next); setLoadError("");
    setDraft((current) => reset || !current || current.revision !== next.settings.revision ? next.settings : current);
    if (reset) setView(next.needsAccountViewUrl ?? "");
  }
  async function load(reset: boolean) {
    try {
      const next = await api<unknown>(notionPeoplePath);
      if (!mounted.current) return;
      if (isNotionPeopleStatus(next)) show(next, reset); else setLoadError("People matching could not be loaded.");
    } catch (error) { if (mounted.current) setLoadError((error as Error).message); }
  }
  useEffect(() => { void load(status === undefined); }, [chosen, connection]);
  // While a sync is queued or running the section looks again every few seconds, so its progress is visible.
  const watching = notionPeopleBusy(status);
  useEffect(() => {
    if (!watching) return;
    const timer = window.setInterval(() => { void load(false); }, pollMs);
    return () => window.clearInterval(timer);
  }, [watching]);

  async function change(kind: NonNullable<typeof busy>, request: () => Promise<unknown>, done: string, reset = false) {
    setBusy(kind); setNotice(undefined);
    try {
      const next = await request();
      if (isNotionPeopleStatus(next)) show(next, reset);
      setNotice({ tone: "success", text: done });
    } catch (error) {
      setNotice({ tone: "error", text: (error as Error).message });
      // Someone else saved since this page loaded: show what is saved now, so the next try starts from it.
      if (error instanceof ApiError && error.status === 409) await load(true);
    } finally { setBusy(undefined); }
  }
  const send = (path: string, method: "PUT" | "POST", body: unknown) => api<unknown>(`${notionPeoplePath}${path}`, { method, body: JSON.stringify(body) });
  const verify = () => change("verify", () => send("/verify", "POST", {}), "The databases have the columns people matching needs.");

  const usable = notionUsable(integration);
  const peopleKey = bindings.find((binding) => binding.id === "people")?.dataSourceId ?? "";
  const adopt = usable && notionPeopleNeedsAdoption(bindings, status?.verifiedAt);
  useEffect(() => {
    if (!adopt || adopting.current === peopleKey) return;
    adopting.current = peopleKey;
    void (async () => {
      try {
        const next = await send("/verify", "POST", {});
        if (mounted.current && isNotionPeopleStatus(next)) show(next, false);
        const refreshed = await api<NotionStatus>("/admin/integrations/notion");
        if (mounted.current) onIntegration(refreshed);
      } catch { /* The table reads the columns itself and shows what needs attention. */ }
      finally { if (mounted.current) setAdopted(peopleKey); }
    })();
  }, [adopt, peopleKey]);
  // Every People column matched and the databases not checked as they are now: check them, once for each change.
  const ready = notionPeopleReady(bindings);
  useEffect(() => {
    if (!usable || !ready || status?.problem !== "not_verified" || busy || verifiedFor.current === chosen) return;
    verifiedFor.current = chosen;
    void verify();
  }, [usable, ready, status?.problem, chosen, busy]);
  function saveSettings(event: FormEvent) {
    event.preventDefault();
    if (!draft || !status) return;
    void change("settings", () => send("/settings", "PUT", { revision: status.settings.revision, enabled: draft.enabled, dryRun: draft.dryRun, syncHour: draft.syncHour }), "Settings saved.", true);
  }

  if (!bindings.length) return null;
  const working = busy !== undefined;
  // Until People's columns are adopted, the table would show guesses from names instead of the columns in use.
  const holding = usable && !loadError && bindings.some((binding) => binding.id === "people" && binding.bound && binding.columns && !binding.matches) && (status === undefined || adopt && adopted !== peopleKey);
  const pill = status ? notionPeoplePill(status) : undefined;
  const problem = status ? notionPeopleProblemText(status) : undefined;
  const unsaved = Boolean(status && draft && (draft.enabled !== status.settings.enabled || draft.dryRun !== status.settings.dryRun || draft.syncHour !== status.settings.syncHour));
  const canSync = Boolean(status && status.settings.enabled && !status.problem);
  return <section className="notion-section notion-people" aria-labelledby="notion-people-title">
    <div className="notion-section-heading"><h3 id="notion-people-title">People matching</h3>{pill && <span className="status-pill ui-status" data-tone={pill.tone === "neutral" ? undefined : pill.tone}>{pill.text}</span>}</div>
    <p className="notion-note">LancerLogin keeps a People database in Notion in step with the active roster, so modules know which Notion account belongs to which member. It adds a row for each active member (Name, LancerLogin member ID, Active), corrects names, and unticks Active for members who leave. With the optional LancerLogin labels column matched, it also keeps each member's active labels there, overwriting changes made in Notion. It never deletes a row and never fills in Notion account: each person does that. A suggestion is never treated as a match.</p>
    <ul className="notion-bindings">{bindings.map((binding) => <li key={binding.id}>{holding && binding.id === "people" ? <p className="ui-status" role="status">Reading the People database's columns…</p> : <NotionBindingControl binding={binding} usable={usable} onChanged={onIntegration} />}</li>)}</ul>
    <p className="notion-note">The People columns can have any names: match each in the table, or let LancerLogin create the ones that are missing. The task database needs any person property. Other columns are left alone.</p>
    {loadError && <p className="ui-status" data-tone="error" role="alert">{loadError}</p>}
    {!status && !loadError && <p className="ui-status" role="status">Loading people matching…</p>}
    {status && <>
      {problem && <p className="ui-status" data-tone="warning" role="status">{problem}</p>}
      {!problem && status.verifiedAt && <p className="notion-note">Databases verified.</p>}
      <div className="notion-actions">
        <button className={`ui-button${status.problem === "not_verified" ? " ui-button--primary" : ""}`} type="button" disabled={working || !usable || !status.databases.people} onClick={() => void verify()}>{busy === "verify" ? "Checking with Notion…" : "Verify databases"}</button>
        <button className={`ui-button${canSync && status.problem !== "not_verified" ? " ui-button--primary" : ""}`} type="button" disabled={working || !canSync || notionPeopleBusy(status)} onClick={() => void change("sync", () => send("/sync", "POST", {}), "Sync requested.")}>{busy === "sync" ? "Requesting…" : "Sync people now"}</button>
      </div>
      {!canSync && <p className="notion-note">Sync people now is available once the databases are verified and people matching is on.</p>}
      {notice && <p className="ui-status" data-tone={notice.tone === "neutral" ? undefined : notice.tone} role={notice.tone === "error" ? "alert" : "status"}>{notice.text}</p>}
      {draft && <form className="ui-form notion-people-form" aria-label="People matching settings" autoComplete="off" noValidate onSubmit={saveSettings}>
        {/* The label says what is saved; a pending change is named until Save settings stores it. */}
        <label className="integration-toggle"><input type="checkbox" role="switch" checked={draft.enabled} disabled={working} onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })} /><span>People matching is {status.settings.enabled ? "on" : "off"}{draft.enabled !== status.settings.enabled && <span className="switch-pending"> · Turns {draft.enabled ? "on" : "off"} when you save</span>}</span></label>
        <label className="notion-people-choice"><input type="checkbox" checked={draft.dryRun} disabled={working} onChange={(event) => setDraft({ ...draft, dryRun: event.target.checked })} /><span>Dry-run: read Notion and count what would change, but write nothing</span></label>
        {/* Whole hours only: the sync is scheduled by the hour, so the minutes are fixed at :00. */}
        <label htmlFor="integration-notion-people-hour">Daily sync time<input id="integration-notion-people-hour" name="integration-notion-people-hour" className="ui-control" type="time" {...syncTab} step={3600} required disabled={working} value={syncTimeValue(draft.syncHour)} aria-describedby="integration-notion-people-hour-help" onChange={(event) => { const hour = syncHourFromTime(event.target.value); if (hour !== undefined) setDraft({ ...draft, syncHour: hour }); }} /></label>
        <p id="integration-notion-people-hour-help" className="field-help">Runs once a day at the start of this hour, in this installation's time zone.</p>
        <div className="notion-actions"><button className={`ui-button${unsaved ? " ui-button--primary" : ""}`} type="submit" disabled={working || !unsaved}>{busy === "settings" ? "Saving…" : "Save settings"}</button></div>
      </form>}
      <NotionPeopleOverview status={status} />
      <form className="ui-form notion-people-form" aria-label="Needs a Notion account view" autoComplete="off" noValidate onSubmit={(event) => { event.preventDefault(); void change("view", () => send("/view", "PUT", { url: view.trim() || null }), view.trim() ? "View link saved." : "View link cleared.", true); }}>
        <label htmlFor="integration-notion-people-view">Link to a "Needs a Notion account" view (optional)<input id="integration-notion-people-view" name="integration-notion-people-view" className="ui-control" type="text" inputMode="url" autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={2000} disabled={working} value={view} onChange={(event) => setView(event.target.value)} /></label>
        <div className="notion-actions">
          <button className="ui-button" type="submit" disabled={working || view.trim() === (status.needsAccountViewUrl ?? "")}>{busy === "view" ? "Saving…" : "Save link"}</button>
        </div>
      </form>
    </>}
  </section>;
}
