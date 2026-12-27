// Saved Reports dashboards (migration 0124): each Admin's or Operator's own, and the team default an Admin sets.
import { dashboardReportIds, type DashboardLayout } from "../../../../packages/shared/src/report-dashboard.ts";
import { validateDashboardLayout } from "../report-dashboard.ts";
import { type D1Database } from "../d1-usage.ts";
import { HttpError } from "../http-error.ts";
import { type Env, type Principal, parseJson, requireDatabase, requireRole, response, writeAudit } from "./core.ts";

type DashboardRow = { id: string; layoutJson: string; revision: number; updatedAt: string };
const changed = () => new HttpError(409, "This dashboard changed after you opened it. Reload and reapply your changes.", undefined, "report_dashboard_changed");

function storedDashboard(row: DashboardRow | undefined) {
  if (!row) return null;
  let value: unknown; try { value = JSON.parse(row.layoutJson); } catch { value = undefined; }
  const { layout, errors } = validateDashboardLayout(value, { stored: true });
  // An unreadable layout still answers with its revision, so it can be replaced or reset.
  return { layout: layout ?? null, errors, revision: Number(row.revision), updatedAt: row.updatedAt };
}
async function dashboards(db: D1Database, principal: Principal) {
  const { results } = await db.prepare("SELECT id, layout_json AS layoutJson, revision, updated_at AS updatedAt FROM report_dashboards WHERE installation_id = 'primary' AND id IN ('team', ?)").bind(`user:${principal.userId}`).all<DashboardRow>();
  const row = (id: string) => storedDashboard(results?.find((item) => item.id === id));
  return { personal: row(`user:${principal.userId}`), team: row("team"), canSetDefault: principal.role === "admin" };
}

/** Everyone can open the team default, so every report it names must be shared. */
async function requireSharedReports(db: D1Database, principal: Principal, layout: DashboardLayout) {
  const ids = dashboardReportIds(layout); if (!ids.length) return;
  const { results } = await db.prepare(`SELECT id, name, scope, owner_user_id AS ownerUserId FROM saved_report_views WHERE installation_id = 'primary' AND id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(ids)).all<{ id: string; name: string; scope: string; ownerUserId: string }>();
  const reports = new Map((results ?? []).map((report) => [report.id, report] as const));
  const blocked = ids.filter((id) => reports.get(id)?.scope !== "shared"); if (!blocked.length) return;
  // Another person's private report is never named.
  const problems = [...new Set(blocked.map((id) => { const report = reports.get(id); return report?.ownerUserId === principal.userId ? `“${report.name}” is private. Share it, or remove its widget or link.` : "A report is no longer available. Remove its widget or link."; }))];
  throw new HttpError(400, "The team default can only use shared reports", problems, "report_dashboard_private_reports");
}

/** GET, PUT and DELETE /reports/dashboard (your own) and PUT and DELETE /reports/dashboard/team (the team default, Admins only). */
export async function reportDashboard(request: Request, env: Env, scope: "personal" | "team"): Promise<Response> {
  const principal = await requireRole(request, env, scope === "team" ? ["admin"] : ["admin", "operator"]); const db = requireDatabase(env);
  if (request.method === "GET") return response(await dashboards(db, principal));
  const owner = scope === "team" ? null : principal.userId; const id = owner === null ? "team" : `user:${owner}`;
  if (request.method === "DELETE") {
    const revision = Number(new URL(request.url).searchParams.get("revision")); if (!Number.isSafeInteger(revision) || revision < 1) throw new HttpError(400, "Dashboard revision is required");
    const result = await db.prepare("DELETE FROM report_dashboards WHERE installation_id = 'primary' AND id = ? AND revision = ?").bind(id, revision).run();
    if (!result.meta?.changes) throw changed();
    if (scope === "team") await writeAudit(db, principal, "report.dashboard_default_removed", "report_dashboard", id, {});
    return response(await dashboards(db, principal));
  }
  const input = await parseJson<{ layout?: unknown; revision?: unknown }>(request); const revision = input.revision;
  if (!Number.isSafeInteger(revision) || Number(revision) < 0) throw new HttpError(400, "Dashboard revision is required");
  // A personal dashboard starts from the team default, so its widgets count as saved too.
  const current = await dashboards(db, principal); const kept = [current.personal, current.team].flatMap((saved) => saved?.layout?.widgets ?? []);
  const { layout, errors } = validateDashboardLayout(input.layout, { kept }); if (!layout) throw new HttpError(400, "Invalid dashboard", errors);
  if (scope === "team") await requireSharedReports(db, principal, layout);
  const json = JSON.stringify(layout), now = new Date().toISOString();
  // Revision 0 means none was saved when the page loaded, so it never replaces one saved since. Revisions follow the clock, so
  // a dashboard saved after a reset or a restore never repeats one that an open page still holds.
  const result = revision === 0
    ? await db.prepare("INSERT INTO report_dashboards (installation_id, id, owner_user_id, layout_json, revision, updated_by, updated_at) VALUES ('primary', ?, ?, ?, ?, ?, ?) ON CONFLICT (installation_id, id) DO NOTHING").bind(id, owner, json, Date.parse(now), principal.userId, now).run()
    : await db.prepare("UPDATE report_dashboards SET layout_json = ?, revision = MAX(revision + 1, ?), updated_by = ?, updated_at = ? WHERE installation_id = 'primary' AND id = ? AND revision = ?").bind(json, Date.parse(now), principal.userId, now, id, revision).run();
  if (!result.meta?.changes) throw changed();
  if (scope === "team") await writeAudit(db, principal, "report.dashboard_default_updated", "report_dashboard", id, { widgets: layout.widgets.length });
  return response(await dashboards(db, principal));
}
