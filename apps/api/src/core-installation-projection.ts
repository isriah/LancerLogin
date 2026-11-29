import type { D1Database } from "./d1-usage.ts";
import { HttpError } from "./http-error.ts";

/** Stable Core projection: the installation's IANA time zone, for modules that show or interpret local dates and times. */
export async function installationTimeZone(db: D1Database, installationId: string): Promise<string> {
  const row = await db.prepare("SELECT time_zone AS timeZone FROM organization_settings WHERE installation_id=?").bind(installationId).first<{ timeZone: string }>();
  if (!row?.timeZone) throw new HttpError(409, "The installation time zone is not configured");
  return row.timeZone;
}

/**
 * A module's reporting start date (operational baseline) as an organization-local YYYY-MM-DD, or null when an Admin has
 * not set one (SDK 1.11.0). "attendance" reads Attendance's, set in Settings > Attendance > Configuration. A module that
 * counts "this season" can start from it, as its reports do when a dataset names that module in `baselineModule`. One D1
 * query. The date may be after today.
 */
export async function reportingStartDate(db: D1Database, installationId: string, moduleId: string): Promise<string | null> {
  const row = moduleId === "attendance"
    ? await db.prepare("SELECT attendance_reporting_starts_on AS startsOn FROM organization_settings WHERE installation_id=?").bind(installationId).first<{ startsOn: string | null }>()
    : await db.prepare("SELECT starts_on AS startsOn FROM module_report_baselines WHERE installation_id=? AND module_id=?").bind(installationId, moduleId).first<{ startsOn: string | null }>();
  return row?.startsOn ?? null;
}
