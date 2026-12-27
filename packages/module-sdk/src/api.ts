// Worker-side module interfaces. Plugins import only from this SDK, never from Core source.
export type { D1Database, D1Result, D1Statement } from "../../../apps/api/src/d1-usage.ts";
export { HttpError } from "../../../apps/api/src/http-error.ts";
export type {
  ApiModuleContribution,
  CoreModuleServices,
  ModuleInterfaceCallContext,
  ModuleInterfaceCaller,
  ModuleInterfaceClient,
  ModuleInterfaceHandler,
  ModuleJobContext,
  ModuleJobScheduler,
  ModuleLifecycleContext,
  ModulePrincipal,
  ModuleRole,
  // From SDK 1.18.0: `respondReadOnly` on the route context, for a request that changed nothing (it wakes no job).
  ModuleRouteContext,
  ModuleRouteHandler,
  ModuleSetupBinding,
  SqlPredicate,
  ModuleBackupAdapter,
  ModuleBackupRestoreContext,
  ModuleBackupSource,
  ModuleBackupTables,
  ModuleReportFilterHandler,
  ModuleReportFilterOption,
  ModuleRosterReferences,
  // From SDK 1.13.0: `kiosk: { checkIn, checkOut }` on the API contribution, called on kiosk scans.
  KioskCheckOutDecision,
  KioskScanContext,
  KioskScanNotice,
  ModuleKioskHooks,
  // From SDK 1.14.0: `notion.page` on a check-out's context.
  KioskNotionReader,
} from "../../../apps/api/src/module-contributions.ts";
export type { CleanupStep } from "../../../apps/api/src/module-cleanup.ts";
export type { ModuleCredentials } from "../../../apps/api/src/integration-crypto.ts";
export type { ModuleEmailMessage } from "../../../apps/api/src/module-email.ts";
export type { FirstDataService, FirstLegacyCredential, FirstLookup, FirstProgram, FirstProgramStatus, FirstSearchResult, FirstTeam, FirstUnavailableReason } from "../../../apps/api/src/first-data.ts";
// From SDK 1.8.0: Notion through Core's one connection (`services.notion`). Declare databases in the manifest's `notion` field.
export type { NotionBinding, NotionCapabilities, NotionCapability, NotionCapabilityState, NotionLegacyConnection, NotionQuery, NotionService, NotionServiceStatus, NotionUser } from "../../../apps/api/src/module-notion.ts";
export type { NotionJson } from "../../../apps/api/src/notion-client.ts";
// From SDK 1.12.0: declare `columns` on a Notion binding and Core matches them to the chosen database with the Admin, then
// `services.notion.columns(bindingId)` checks the saved matches; write properties by each match's `propertyId`.
export type { NotionColumnsCheck, NotionColumnsOptions } from "../../../apps/api/src/module-notion.ts";
export type { NotionColumnDefinition, NotionColumnMatch, NotionColumnMatches, NotionColumnOption, NotionColumnProblem, NotionColumnProblemCode, NotionColumnType } from "../../../packages/shared/src/notion-columns.ts";
// From SDK 1.17.0: buttons, dropdowns and forms (`discordActions`), cards, channel replies, and Core services and the linked member
// in every Discord handler. `discordMessageBody(manifest, message)` and `discordFormBody(manifest, form)` check against Discord's limits in a test;
// at run time use `services.discord.message(message)`.
export { discordFormBody, discordMessageBody, DiscordMessageError } from "../../../apps/api/src/module-discord-message.ts";
export type { DiscordActionButton, DiscordCard, DiscordDropdown, DiscordDropdownChoice, DiscordForm, DiscordFormPick, DiscordFormReply, DiscordFormText, DiscordLinkButton, DiscordMessageBody, DiscordMessageContent, DiscordReply, DiscordRow } from "../../../apps/api/src/module-discord-message.ts";
export type { DiscordCommandContext, DiscordCommandOptions, DiscordLinkedMember, DiscordModuleAction, DiscordModuleActionHandler, DiscordModuleContext } from "../../../apps/api/src/module-discord.ts";
export type { DiscordModuleAutocompleteHandler, DiscordModuleAutocompleteRequest, DiscordModuleInteraction, DiscordModuleInteractionHandler, DiscordModuleSuggestion } from "../../../apps/api/src/module-discord.ts";
export type { ReportProjectionContext, ReportProjectionHandler, ReportRosterMember } from "../../../apps/api/src/module-reporting.ts";

// Report projection helpers. Member-level datasets read roster fields and label membership with `reportRosterData`, fill the
// shared roster cells with `reportMemberValues`, apply Core's roster and label filters with `reportMemberIncluded`, read their
// own module filter with `reportFilterSelection`, build rows with `reportRow`, and finish with `filterAndSortReportRows`.
export { reportMemberIncluded, reportMemberValues, reportRosterData, reportRow } from "../../../apps/api/src/module-reporting.ts";
export { filterAndSortReportRows, reportFilterSelection } from "../../../apps/api/src/report-builder.ts";
export type { NormalizedReportDefinition, ReportCell, ReportResultRow } from "../../../apps/api/src/report-builder.ts";

// Permission-scoped Core projections. Pass the module's captured database from the request or job context.
export { activeRosterIdentity, listActiveRosterIdentities, listActiveRosterWithLabels, type ActiveRosterMemberWithLabels } from "../../../apps/api/src/core-roster-projection.ts";
// From SDK 1.7.0: one organization-local day of Attendance, read-only; each returns undefined while Attendance is unavailable.
export { expectedMembersForDay, meetingsOnLocalDate, presentMembersForDay, type AttendanceDayOptions, type DayExpectation, type DayExpectationReason, type DayMeeting, type DayPresence } from "../../../apps/api/src/attendance-day-projection.ts";
export { installationTimeZone } from "../../../apps/api/src/core-installation-projection.ts";
// From SDK 1.11.0: every roster label, including empty ones, and a module's reporting start date (Attendance's with
// "attendance"). Report datasets can use another module's date with `baselineModule`.
export { listLabels, type RosterLabel } from "../../../apps/api/src/core-roster-projection.ts";
// From SDK 1.19.0: find active members by a member ID someone typed, as Core does: case ignored, the current holder of an ID
// wins, and a former ID (kept when an Admin changes a member's ID) still finds its member.
export { activeRosterIdentitiesByTypedIds, activeRosterIdentityByTypedId, type TypedRosterIdentity } from "../../../apps/api/src/core-roster-projection.ts";
// From SDK 1.20.0: a week's meetings in one read, and an audit log entry to batch with the change it records. `listLabels` also
// returns the Discord role linked to each label.
export { meetingsInLocalDateRange, type RangeMeeting } from "../../../apps/api/src/attendance-day-projection.ts";
export { auditEntryStatement, type AuditEntry } from "../../../apps/api/src/core-audit-entry.ts";
export { reportingStartDate } from "../../../apps/api/src/core-installation-projection.ts";
// From SDK 1.10.0: which roster member is which Notion account, from Core's people matching (Settings > Integrations > Notion).
// Read-only and local: no Notion request. Returns undefined until an Admin has verified a People database.
export { listNotionPeopleAccounts, type NotionPersonAccount } from "../../../apps/api/src/core-notion-people-projection.ts";
export { createMeetingReferenceAccess, type MeetingReference, type MeetingReferenceAccess } from "../../../apps/api/src/attendance-meeting-reference.ts";

import type { ApiModuleContribution } from "../../../apps/api/src/module-contributions.ts";

/**
 * Identity helper that type-checks a module's Worker contribution. External modules receive no Worker environment: Core
 * passes them none, and composition refuses `cloudflare:` imports such as `cloudflare:workers`, which would expose it.
 * Plugins are still fully trusted code; this keeps Core secrets out of reach by accident, not by sandboxing.
 */
export function defineApiModule<Environment = unknown>(contribution: ApiModuleContribution<Environment>): ApiModuleContribution<Environment> {
  return contribution;
}
