// Dashboard-side module interfaces. Plugin dashboard code imports only from this SDK and declares React as a peer dependency,
// so the composed dashboard and every plugin share one React instance.
export { dashboardSlots } from "../../../apps/dashboard/src/module-contributions.ts";
export type {
  DashboardMeetingReference,
  DashboardModuleContribution,
  DashboardModuleWalkthrough,
  DashboardNavigate,
  DashboardPageContext,
  DashboardPathParams,
  DashboardPublicPage,
  DashboardPublicPageContext,
  DashboardRole,
  DashboardSettingsPage,
  DashboardSetupProps,
  DashboardSlotId,
  DashboardSlotProps,
  DashboardWorkspaceRoute,
} from "../../../apps/dashboard/src/module-contributions.ts";
export { useModuleSlotData } from "../../../apps/dashboard/src/module-slots.tsx";
/** Same-origin JSON client for the module's own API routes. */
export { api as dashboardApi, apiBaseUrl as dashboardApiBaseUrl } from "../../../apps/dashboard/src/dashboard-api.ts";
/** Walkthrough definitions for a module's `walkthroughs`; the page ID must be one the manifest declares in `walkthroughs`. */
export type { WalkthroughExperienceDefinition } from "../../../apps/dashboard/src/page-walkthrough.tsx";
/**
 * The month calendar and calendar/table toggle used by Core's meeting pages, with the pencil icon of compact edit buttons.
 * `useCalendarSelection` keeps the shown month and selected day, optionally per browser.
 */
export { CalendarViewToggle, MonthCalendar, PencilIcon } from "../../../apps/dashboard/src/mobile-calendar.tsx";
export { useCalendarSelection } from "../../../apps/dashboard/src/calendar-selection.ts";

// Core UI behavior a module page shares with Core pages, so plugin dialogs, links and settings sections behave identically.
/** Trap focus in an open dialog, restore it on close, and call `onEscape` for Escape unless `busy`. */
export { useModalFocus } from "../../../apps/dashboard/src/modal-focus.ts";
/**
 * Client-side navigation: `usePath` reads the current path and search and navigates; `RouteLink` is an anchor that navigates
 * in place. Listen for `routeWillChangeEvent` on window and call `preventDefault()` to keep unsaved work before navigation.
 * Anything that opens a record or page is a real link so Ctrl/Cmd/middle-click opens a new tab: `AppLink` is an anchor
 * without RouteLink's active state, `followInApp` is the click handler for your own `<a href>`, `followRowInApp` handles a
 * clickable row that also contains the record's link, and `isModifiedClick` tells the browser's clicks from plain ones.
 * A `MonthCalendar` `desktopDayOpen` result with `href` renders that day as a link too.
 */
export { AppLink, followInApp, followRowInApp, isModifiedClick, RouteLink, routeWillChangeEvent, usePath } from "../../../apps/dashboard/src/router.tsx";
/** Section links (with a narrow-screen picker) for a module settings page that has several sections, as Core settings pages use. */
export { SettingsSectionNavigation, settingsSectionHref } from "../../../apps/dashboard/src/settings-section-navigation.tsx";
/**
 * The module's reporting start date (operational baseline) for an Admin-only settings section, stored by Core. The
 * module's report datasets use it for the Operational baseline period. Since module SDK 1.5.0.
 */
export { ReportingStartDateField } from "../../../apps/dashboard/src/reporting-start-date-field.tsx";
/**
 * The picker for one Notion database a module declared in its manifest `notion.bindings`, for an Admin-only setup or
 * settings page. The Admin pastes the database's link; Core checks that its Notion connection can read it and stores the
 * choice. `onChanged` reports whether the binding has a database. Since module SDK 1.8.0. From SDK 1.12.0, a binding that
 * declared `columns` shows the column-matching table, and `onChanged` gets a second argument, `ready`: chosen and matched.
 */
export { NotionBindingField } from "../../../apps/dashboard/src/notion-binding-field.tsx";
/**
 * The name Notion shows on the module's comments, for an Admin-only settings page of a module that declared
 * `comments.create` on a Notion database. Core stores the name and sends it with every comment the module posts through
 * `services.notion`; left blank, comments carry the module's label. Since module SDK 1.9.0.
 */
export { NotionCommentNameField } from "../../../apps/dashboard/src/notion-comment-name-field.tsx";
/**
 * Core's "i" tip: a small button that shows `children` in a tooltip on hover, focus or tap, with Core's `.info-tip`
 * styles. `label` names the button for screen readers ("More information" by default); `glyph` replaces the "i" with
 * another icon and `tone` names its colour state for styling. Since module SDK 1.13.0.
 */
export { InfoTip } from "../../../apps/dashboard/src/info-tip.tsx";
/**
 * A roster label as Core shows it: a chip with Core's `.label-chip` styles. Pass the `color` that `listLabels` returns
 * (`#rrggbb` or null) and a label linked to a colored Discord role gets a colored left edge; anything other than
 * `#rrggbb` is ignored and the chip stays plain. The text keeps the theme's color. Since module SDK 1.14.0.
 */
export { LabelChip } from "../../../apps/dashboard/src/label-chip.tsx";

/**
 * The CSV import kit Core's roster and meeting imports use (SDK 1.4.0): delimited parsing (comma or tab, quotes, byte order
 * mark), loose header matching with aliases, MM/DD/YYYY or ISO dates shown as MM/DD/YYYY, 24-hour or AM/PM times,
 * durations, and the template download. Style previews with the dashboard's import classes (see MODULE-AUTHORING.md).
 */
export { csvFieldFor, csvText, delimiterFor, downloadCsvTemplate, formatCsvDate, formatCsvTime, formatCsvTimeRange, mapCsvHeader, normaliseCsvHeader, parseCsvDate, parseCsvDuration, parseCsvTime, parseDelimited } from "../../../apps/dashboard/src/csv-import.ts";
export type { CsvHeaderMapping, CsvHeaderSpec, CsvValue } from "../../../apps/dashboard/src/csv-import.ts";

import type { DashboardModuleContribution } from "../../../apps/dashboard/src/module-contributions.ts";

/** Identity helper that type-checks a module's dashboard contribution. */
export function defineDashboardModule(contribution: DashboardModuleContribution): DashboardModuleContribution {
  return contribution;
}
