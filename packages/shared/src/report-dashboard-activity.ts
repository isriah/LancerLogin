// The everyday changes a Reports dashboard's Activity feed can show. Each choice covers one or more audit log actions, and
// the Worker writes the sentence for each (worker/report-activity.ts). `admin` choices, about sign-in, security and
// integrations, are shown to Admins only; `attendance` choices need access to the Attendance module.
export type DashboardActivityEvent = { id: string; label: string; group: string; actions: readonly string[]; admin?: true; attendance?: true };

export const dashboardActivityEvents: readonly DashboardActivityEvent[] = [
  { id: "meeting.added", label: "Meetings added", group: "Meetings and attendance", attendance: true, actions: ["meeting.created", "meetings.imported"] },
  { id: "meeting.changed", label: "Meetings changed or restored", group: "Meetings and attendance", attendance: true, actions: ["meeting.updated", "meeting.series_updated", "meeting.restored", "meeting.series_restored"] },
  { id: "meeting.removed", label: "Meetings deleted", group: "Meetings and attendance", attendance: true, actions: ["meeting.deleted", "meeting.series_deleted", "meetings.bulk_deleted"] },
  { id: "attendance.corrected", label: "Attendance corrected", group: "Meetings and attendance", attendance: true, actions: ["attendance.corrected", "attendance.member_meeting_cleared"] },
  { id: "contest.resolved", label: "Contests resolved", group: "Meetings and attendance", attendance: true, actions: ["discord.contest_resolved"] },
  { id: "policy.changed", label: "Attendance rules changed", group: "Meetings and attendance", attendance: true, actions: ["attendance_policy.changed", "attendance.rules_updated", "attendance.member_setting_updated", "label.target_added", "label.target_removed"] },
  { id: "roster.added", label: "Members added or imported", group: "Roster", actions: ["roster.imported"] },
  { id: "roster.changed", label: "Members updated", group: "Roster", actions: ["roster.member_updated", "roster.member_id_changed", "roster.bulk_status_changed"] },
  { id: "roster.removed", label: "Members deleted", group: "Roster", actions: ["roster.member_deleted"] },
  { id: "label.changed", label: "Labels added or changed", group: "Roster", actions: ["label.created", "label.updated"] },
  { id: "label.membership", label: "Members' labels changed", group: "Roster", actions: ["label.membership_changed"] },
  { id: "report.changed", label: "Shared reports added, changed or deleted", group: "Reports", actions: ["report.created", "report.updated", "report.deleted"] },
  { id: "report.dashboard", label: "Team default dashboard changed", group: "Reports", actions: ["report.dashboard_default_updated", "report.dashboard_default_removed"] },
  { id: "user.changed", label: "Users and their access", group: "Admins only", admin: true, actions: ["user.created", "user.updated", "modules.assignments_updated"] },
  { id: "pin.changed", label: "Member PINs set, reset or locked", group: "Admins only", admin: true, actions: ["member_pin.set", "member_pin.reset", "member_pin.locked"] },
  { id: "kiosk.changed", label: "Kiosks paired or changed", group: "Admins only", admin: true, actions: ["kiosk.paired", "kiosk.renamed", "kiosk.retired", "kiosk.authentication_method_updated"] },
  { id: "integration.changed", label: "Integrations connected or removed", group: "Admins only", admin: true, actions: ["integration.saved", "integration.rotated", "integration.verified", "integration.removed"] },
  { id: "data.changed", label: "Backups and data deletion", group: "Admins only", admin: true, actions: ["data.backup_exported", "data.backup_restored", "data.attendance_deleted", "data.roster_deleted"] },
];
/** What a new Activity feed starts with. */
export const defaultDashboardActivity = ["meeting.added", "meeting.changed", "attendance.corrected", "contest.resolved", "roster.added", "label.membership"];

/** `omitted` says that some chosen activity isn't shown to this person. */
export type DashboardActivity = { entries: { id: string; at: string; text: string; href?: string }[]; omitted: boolean };
