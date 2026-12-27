import { useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { dashboardColumns, dashboardWidgetShapes, maxDashboardWidgetHeight, maxDashboardWidgets } from "../../../packages/shared/src/report-dashboard.ts";
import { api } from "./dashboard-api";
import { useDashboardLoadingOverlay } from "./loading-overlay";
import { useFocusAfterRender } from "./modal-focus";
import { useArrange, type ArrangeAction } from "./report-dashboard-arrange";
import { WidgetDialog } from "./report-dashboard-editor";
import { builtInLayout, moveWidget, placeWidgets, resizeWidget, resizeWidgetHeight, type Layout, type Widget } from "./report-dashboard-model";
import { createDashboardReader, WidgetBody, type WidgetContext } from "./report-dashboard-widgets";
import { ReportConfirmDialog, type ReportEditorHandle, type ReportSaveResult } from "./report-leave-dialog";
import type { ReportCatalog, ReportDefinition, SavedReport } from "./saved-reports";
import "./report-dashboard.css";

type Stored = { layout: Layout | null; errors: string[]; revision: number; updatedAt: string };
type Dashboards = { personal: Stored | null; team: Stored | null; canSetDefault: boolean };
type Confirm = "reset" | "set-default" | "remove-default";

const widthText = (width: number) => `${Math.round(width / dashboardColumns * 100)}%`;
/** The error's own words, with what to fix listed when the Worker says. */
function failureText(error: unknown) { const { message, details } = error as Error & { details?: unknown }; return [message, ...(Array.isArray(details) ? details.filter((item): item is string => typeof item === "string") : [])].join(" "); }

/**
 * Reports > Overview: the widgets an Admin or Operator arranged. Someone who hasn't customized sees the team default, or
 * the built-in dashboard when no Admin has set one.
 */
export function ReportDashboard({ catalog, reports, pages, path, navigate, onOpenDefinition, onDirtyChange, editorRef }: { catalog: ReportCatalog; reports: SavedReport[]; pages: WidgetContext["pages"]; path: string; navigate: (path: string) => void; onOpenDefinition: (title: string, definition: ReportDefinition) => void; onDirtyChange: (dirty: boolean) => void; editorRef: React.Ref<ReportEditorHandle> }) {
  const [stored, setStored] = useState<Dashboards>(); const [error, setError] = useState(""); const [notice, setNotice] = useState(""); const [attempt, setAttempt] = useState(0);
  const [draft, setDraft] = useState<Widget[]>(); const [busy, setBusy] = useState(false); const pending = useRef(false); const [confirming, setConfirming] = useState<Confirm>();
  const [dialog, setDialog] = useState<{ widget?: Widget }>(); const alive = useRef(true); const focusAfterRender = useFocusAfterRender();
  useDashboardLoadingOverlay(!stored && !error, "Loading overview…");
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => { let active = true; setError(""); void api<Dashboards>("/reports/dashboard").then((value) => { if (active) setStored(value); }).catch((failure: Error) => { if (active) setError(failure.message); }); return () => { active = false; }; }, [attempt]);
  const builtIn = useMemo(() => builtInLayout(catalog), [catalog]); const reader = useMemo(() => createDashboardReader(), [catalog, attempt]);
  const saved = (stored?.personal?.layout ?? (stored?.personal ? undefined : stored?.team?.layout) ?? builtIn).widgets; const widgets = draft ?? saved; const customizing = draft !== undefined;
  const dirty = customizing && JSON.stringify(draft) !== JSON.stringify(saved);
  useEffect(() => { onDirtyChange(dirty); }, [dirty]); useEffect(() => () => onDirtyChange(false), []);
  useEffect(() => { if (!dirty) return; const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; }; window.addEventListener("beforeunload", warn); return () => window.removeEventListener("beforeunload", warn); }, [dirty]);
  const context: WidgetContext = { catalog, reports, pages, reader, path, navigate, onOpenDefinition };

  async function send(method: "PUT" | "DELETE", team: boolean, done: string, keepEditing = false): Promise<ReportSaveResult> {
    if (pending.current || !stored) return { ok: false, error: "Another change is still being saved." };
    pending.current = true; setBusy(true); setError(""); setNotice(""); const revision = (team ? stored.team : stored.personal)?.revision ?? 0; const base = team ? "/reports/dashboard/team" : "/reports/dashboard";
    try {
      const next = await api<Dashboards>(method === "DELETE" ? `${base}?revision=${revision}` : base, method === "DELETE" ? { method } : { method, body: JSON.stringify({ layout: { version: 1, widgets }, revision }) });
      if (alive.current) { setStored(next); if (!keepEditing) setDraft(undefined); setNotice(done); } return { ok: true };
    } catch (failure) { const message = failureText(failure); if (alive.current) setError(message); return { ok: false, error: message }; }
    finally { pending.current = false; if (alive.current) setBusy(false); }
  }
  const save = () => send("PUT", false, "Your dashboard is saved.");
  useImperativeHandle(editorRef, () => ({ save }));
  const customizeButton = () => document.getElementById("dashboard-customize");
  async function confirmed() {
    const action = confirming; const personal = Boolean(stored?.personal);
    if (action === "reset") await send("DELETE", false, stored?.team ? "You now see the team default." : "You now see the built-in dashboard.");
    // An Admin with a dashboard of their own keeps it, along with any edits not saved yet.
    else if (action === "set-default") await send("PUT", true, "This is now the team default.", personal);
    else if (action === "remove-default") await send("DELETE", true, "The team default is removed. Everyone who hasn't customized sees the built-in dashboard.", true);
    if (alive.current) { setConfirming(undefined); focusAfterRender(() => customizeButton() ?? document.getElementById("dashboard-save")); }
  }
  function begin() { setNotice(""); setError(""); setDraft([...saved]); focusAfterRender("dashboard-add"); }
  function cancel() { setDraft(undefined); setError(""); focusAfterRender(customizeButton); }
  const control = (widget: Widget, name: "move" | "width" | "height") => () => document.querySelector<HTMLElement>(`[data-widget-control="${name}:${CSS.escape(widget.id)}"]`);
  function arranged(next: Widget[], id: string, action: ArrangeAction) {
    const index = next.findIndex((item) => item.id === id), widget = next[index]!; setDraft(next);
    setNotice(action === "move" ? `${widget.title} is now ${index + 1} of ${next.length}${widget.width === widgets.find((item) => item.id === id)?.width ? "" : ` and fills ${widthText(widget.width)} of the row`}.` : action === "height" ? `${widget.title} is now ${widget.height} steps tall.` : `${widget.title} now fills ${widthText(widget.width)} of the row.`);
  }
  const arrange = useArrange(widgets, arranged); const shown = arrange.shown?.widgets ?? widgets; const places = placeWidgets(shown), stacked = placeWidgets(shown, 1);
  /** The same changes from the keyboard, one step for each arrow key. */
  function step(event: React.KeyboardEvent, widget: Widget, action: "move" | "right" | "height") {
    const back = event.key === "ArrowLeft" || event.key === "ArrowUp", on = event.key === "ArrowRight" || event.key === "ArrowDown"; if (!back && !on || busy) return; event.preventDefault(); const by = back ? -1 : 1;
    arranged(action === "move" ? moveWidget(widgets, widget.id, by) : action === "height" ? resizeWidgetHeight(widgets, widget.id, by) : resizeWidget(widgets, widget.id, "right", by), widget.id, action);
    focusAfterRender(control(widget, action === "right" ? "width" : action));
  }
  // Pressing a handle must not select text: the browser would take the next press on that text as dragging it away.
  const keepSelection = (event: React.MouseEvent) => { if (!(event.target as Element).closest("button")) event.preventDefault(); };
  const hold = (event: React.PointerEvent, widget: Widget, action: ArrangeAction) => { if (busy) return; if (action !== "move" || !(event.target as Element).closest("button:not([data-widget-control])")) arrange.begin(event, widget.id, action); };
  function remove(widget: Widget) { setDraft(widgets.filter((item) => item.id !== widget.id)); setNotice(`${widget.title} removed. Cancel brings it back.`); focusAfterRender("dashboard-add"); }
  function finishDialog(widget: Widget) { setDraft(widgets.some((item) => item.id === widget.id) ? widgets.map((item) => item.id === widget.id ? widget : item) : [...widgets, widget]); setDialog(undefined); }

  if (!stored) return error ? <section className="task-card ui-card"><p className="ui-status" data-tone="error" role="alert">The dashboard couldn't be loaded. {error}</p><button className="ui-button" type="button" onClick={() => setAttempt(attempt + 1)}>Try again</button></section> : <p className="setup-status" role="status">Loading overview…</p>;
  const source = stored.personal ? "Your dashboard" : stored.team ? "Team default" : "Built-in dashboard"; const full = widgets.length >= maxDashboardWidgets;
  return <section className="dashboard-overview" aria-label="Overview" aria-busy={busy}>
    <div className="dashboard-controls" data-walkthrough="reports-customize"><span className="dashboard-widget-note">{customizing ? dirty ? "Unsaved changes" : "Customizing" : source}</span>
      <div>{customizing ? <><button id="dashboard-add" className="ui-button" type="button" disabled={busy || full} onClick={() => setDialog({})}>Add widget</button><button className="ui-button" type="button" disabled={busy} onClick={cancel}>Cancel</button><button id="dashboard-save" className="ui-button ui-button--primary" type="button" disabled={busy || !dirty} onClick={() => void save()}>{busy ? "Saving…" : "Save"}</button></>
        : <button id="dashboard-customize" className="ui-button" type="button" onClick={begin}>Customize</button>}</div></div>
    {customizing && (stored.personal || stored.canSetDefault) && <div className="dashboard-default-actions">
      {stored.personal && <button className="ui-button" type="button" disabled={busy} onClick={() => setConfirming("reset")}>{stored.team ? "Reset to team default" : "Reset to built-in dashboard"}</button>}
      {stored.canSetDefault && <button className="ui-button" type="button" disabled={busy} onClick={() => setConfirming("set-default")}>Set as team default</button>}
      {stored.canSetDefault && stored.team && <button className="ui-button" type="button" disabled={busy} onClick={() => setConfirming("remove-default")}>Remove team default</button>}</div>}
    {error && <p className="ui-status dashboard-message" data-tone="error" role="alert">{error}</p>}
    {full && customizing && <p className="report-field-help">A dashboard holds up to {maxDashboardWidgets} widgets. Remove one to add another.</p>}
    {!customizing && stored.personal && !stored.personal.layout && <p className="ui-status dashboard-message" data-tone="warning">Your saved dashboard can't be read, so this is the built-in one. Customize and save to replace it.</p>}
    <p className="dashboard-message" role="status">{notice}</p>
    {customizing && widgets.length > 0 && <p className="report-field-help dashboard-arrange-help" id="dashboard-arrange-help">Drag the top of a widget to move it, or onto the side of another to share its line. Drag a border to resize. With a keyboard, select a handle and use the arrow keys.</p>}
    {widgets.length ? <div ref={arrange.grid} className="dashboard-grid" data-walkthrough="reports-widgets" data-holding={arrange.shown?.action}>{widgets.map((item) => {
      const index = shown.findIndex((entry) => entry.id === item.id), widget = shown[index]!, place = places[index]!; const { minWidth, minHeight } = dashboardWidgetShapes[widget.type]; const held = arrange.shown?.id === widget.id;
      return <div className="dashboard-slot" key={widget.id} data-widget-slot={widget.id} data-column={place.column} data-held={held ? arrange.shown!.action : undefined} style={{ "--column": place.column + 1, "--row": place.row + 1, "--stacked-row": stacked[index]!.row + 1, "--width": widget.width, "--height": widget.height } as React.CSSProperties}>
        <article className="ui-card dashboard-widget" aria-labelledby={`dashboard-widget-${widget.id}`}>
          <header className="dashboard-widget-heading" data-movable={customizing || undefined} onMouseDown={customizing ? keepSelection : undefined} onPointerDown={customizing ? (event) => hold(event, widget, "move") : undefined}>
            {customizing && <button className="dashboard-grip" type="button" disabled={busy} data-widget-control={`move:${widget.id}`} aria-label={`Move ${widget.title}`} aria-describedby="dashboard-arrange-help" onKeyDown={(event) => step(event, widget, "move")}><span aria-hidden="true">⠿</span></button>}
            <h2 id={`dashboard-widget-${widget.id}`}>{widget.title}</h2>
            {customizing && <div className="dashboard-widget-controls" role="group" aria-label={`${widget.title} controls`}>
              <button className="ui-button" type="button" disabled={busy} aria-label={`Edit ${widget.title}`} onClick={() => setDialog({ widget })}>Edit</button>
              <button className="ui-button" type="button" disabled={busy} aria-label={`Remove ${widget.title}`} onClick={() => remove(widget)}>Remove</button></div>}</header>
          <WidgetBody widget={widget} context={context} />
          {customizing && <>
            {place.column > 0 && <span className="dashboard-border" data-side="left" aria-hidden="true" onMouseDown={keepSelection} onPointerDown={(event) => hold(event, widget, "left")} />}
            <span className="dashboard-border" data-side="right" data-widget-control={`width:${widget.id}`} role="separator" aria-orientation="vertical" tabIndex={0} aria-label={`Width of ${widget.title}`} aria-describedby="dashboard-arrange-help" aria-valuemin={minWidth} aria-valuemax={dashboardColumns} aria-valuenow={widget.width} aria-valuetext={`${widthText(widget.width)} of the row`} onMouseDown={keepSelection} onPointerDown={(event) => hold(event, widget, "right")} onKeyDown={(event) => step(event, widget, "right")} />
            <span className="dashboard-border" data-side="bottom" data-widget-control={`height:${widget.id}`} role="separator" aria-orientation="horizontal" tabIndex={0} aria-label={`Height of ${widget.title}`} aria-describedby="dashboard-arrange-help" aria-valuemin={minHeight} aria-valuemax={maxDashboardWidgetHeight} aria-valuenow={widget.height} onMouseDown={keepSelection} onPointerDown={(event) => hold(event, widget, "height")} onKeyDown={(event) => step(event, widget, "height")} /></>}
          {held && (arrange.shown!.action === "left" || arrange.shown!.action === "right" || arrange.shown!.action === "move" && widget.width !== item.width) && <output className="dashboard-held-size" aria-hidden="true">{widthText(widget.width)}</output>}
        </article></div>; })}</div>
      : <section className="task-card ui-card" data-walkthrough="reports-widgets"><p className="dashboard-widget-message">{customizing ? "Add a widget to start your dashboard." : "This dashboard has no widgets. Choose Customize to add some."}</p></section>}
    {dialog && <WidgetDialog widget={dialog.widget} context={context} onDone={finishDialog} onCancel={() => setDialog(undefined)} />}
    {confirming === "reset" && <ReportConfirmDialog title={stored.team ? "Reset to the team default?" : "Reset to the built-in dashboard?"} description="This deletes your own dashboard, including any changes you haven't saved. It can't be undone. Saved reports aren't affected." confirmLabel="Reset dashboard" busyLabel="Resetting…" danger onConfirm={confirmed} onCancel={() => setConfirming(undefined)} />}
    {confirming === "set-default" && <ReportConfirmDialog title="Set this as the team default?" description={`This changes the Overview for every Admin and Operator who hasn't customized theirs${stored.team ? ", and replaces the current team default" : ""}. People with their own dashboard keep it.`} confirmLabel="Set as team default" busyLabel="Setting…" onConfirm={confirmed} onCancel={() => setConfirming(undefined)} />}
    {confirming === "remove-default" && <ReportConfirmDialog title="Remove the team default?" description="Every Admin and Operator who hasn't customized theirs goes back to the built-in dashboard. People with their own dashboard keep it. It can't be undone." confirmLabel="Remove team default" busyLabel="Removing…" danger onConfirm={confirmed} onCancel={() => setConfirming(undefined)} />}
  </section>;
}
