import { createElement, type ReactElement } from "react";
import { validNotionUrl } from "../../../packages/shared/src/notion-ids.ts";

// What Settings > Integrations > Notion > People matching shows, as plain data and words, with the read-only part of
// the panel (counts, where the sync is, the last error, the view link). It is written without JSX so it can be rendered
// and tested without a browser. Everything that comes from Notion or the server (database names, error codes, links) is
// rendered as text; a link is used only when it is an https link on one of Notion's own hosts.

export const notionPeoplePath = "/admin/integrations/notion/people";
/** What these helpers read of one of Core's Notion bindings on the Notion card's status (NotionBindingStatus). */
export type CoreNotionBinding = { id: string; bound: boolean; dataSourceId: string | null; columns: readonly unknown[] | null; matches: Readonly<Record<string, { propertyId: string }>> | null };
/** A binding's database and its saved column matches as one key, so a change to either is noticed. */
export const notionBindingKey = (binding: CoreNotionBinding) => `${binding.id}:${binding.dataSourceId ?? ""}:${binding.matches ? Object.entries(binding.matches).map(([column, match]) => `${column}=${match.propertyId}`).sort().join(",") : ""}`;
/** People is chosen and, where it declares columns, its matches are saved: what the verify needs before it can pass. */
export const notionPeopleReady = (bindings: readonly CoreNotionBinding[]) => { const people = bindings.find((binding) => binding.id === "people"); return Boolean(people?.bound && (!people.columns || people.matches)); };
/**
 * People was verified before Core kept column matches (an installation upgraded from before): one verify records, by ID,
 * the columns People matching already uses, even ones renamed since, before the table is shown.
 */
export const notionPeopleNeedsAdoption = (bindings: readonly CoreNotionBinding[], verifiedAt: string | null | undefined) => { const people = bindings.find((binding) => binding.id === "people"); return Boolean(people?.bound && people.columns && !people.matches && verifiedAt); };

export type NotionPeoplePhase = "read" | "write" | "scan" | "suggest";
export type NotionPeopleCounts = { created: number; updated: number; unticked: number; suggested: number };
export type NotionPeopleSummary = NotionPeopleCounts & { dryRun: boolean; planned: NotionPeopleCounts | null; writes: number; skipped?: number; rejected?: number; codes?: string[] };
export type NotionPeopleDatabase = { name: string; link: string; verified: boolean };
export type NotionPeopleStatus = {
  settings: { enabled: boolean; dryRun: boolean; syncHour: number; revision: number };
  problem: string | null; rejectedAt: string | null; verifiedAt: string | null;
  databases: { people: NotionPeopleDatabase | null; task: NotionPeopleDatabase | null };
  needsAccountViewUrl: string | null;
  counts: { activeMembers: number; matched: number; unmatched: number; ambiguous: number; noMemberId: number; suggested: number };
  sync: {
    state: "idle" | "queued" | "running" | "waiting"; phase: NotionPeoplePhase | null;
    requestedAt: string | null; startedAt: string | null; finishedAt: string | null; nextDueAt: string | null;
    lastError: string | null; failedAt: string | null; failures: number; summary: NotionPeopleSummary | null;
  };
};
export type NotionPeopleNotice = { tone: "success" | "error" | "warning" | "neutral"; text: string };

/** Whether the reply is a people matching status. Anything else, such as an older server's answer, shows no panel. */
export function isNotionPeopleStatus(value: unknown): value is NotionPeopleStatus {
  const status = value as Partial<NotionPeopleStatus> | null;
  return Boolean(status && typeof status === "object" && status.settings && typeof status.settings.revision === "number" && status.counts && status.sync && typeof status.sync.state === "string" && status.databases);
}

/** The section's one-line state. */
export function notionPeoplePill(status: Pick<NotionPeopleStatus, "settings">): NotionPeopleNotice {
  if (!status.settings.enabled) return { tone: "neutral", text: "Off" };
  return status.settings.dryRun ? { tone: "warning", text: "On, dry-run" } : { tone: "success", text: "On" };
}

const number = (value: unknown) => Number.isFinite(Number(value)) ? Math.max(0, Math.trunc(Number(value))) : 0;
/** A date and time in the reader's own format, or "" when the value is not a date. */
export const notionPeopleTime = (value: string | null | undefined) => { const date = value ? new Date(value) : undefined; return date && !Number.isNaN(date.getTime()) ? date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : ""; };

/** What is wrong, in the order an Admin fixes it, and what to do. Undefined when nothing is. */
export function notionPeopleProblemText(status: Pick<NotionPeopleStatus, "problem" | "rejectedAt">, time: (value: string | null) => string = notionPeopleTime): string | undefined {
  const when = time(status.rejectedAt) ? ` on ${time(status.rejectedAt)}` : "";
  switch (status.problem) {
    case null: return undefined;
    case "notion_not_configured": return "Save the Notion integration token above first.";
    case "notion_unreadable": return "The saved Notion token can't be read. Save it again above first.";
    case "notion_disabled": return "The Notion connection is turned off. Turn it on above first.";
    case "people_unbound": return "Choose the People database and match its columns.";
    case "not_verified": return "The chosen databases or the People columns changed since they were last checked. They are checked as soon as every People column is matched, or select Verify databases.";
    case "notion_token_rejected": return `Notion rejected the saved token${when}. Save a new token above.`;
    case "notion_access_lost": return `Notion refused access to the People database${when}. In Notion, add the integration to the database and check what it may do, then select Verify databases.`;
    default: return "People matching can't use Notion yet. Select Verify databases.";
  }
}

const errorTexts: Readonly<Record<string, string>> = {
  notion_401: "Notion rejected the saved token", notion_403: "Notion refused the request: the integration lacks access or a capability", notion_404: "Notion could not find the database or a row",
  notion_400: "Notion rejected a request; verify the databases again", notion_409: "Notion reported a conflict", notion_429: "Notion asked LancerLogin to slow down",
  notion_network: "Notion did not answer", notion_response: "Notion's answer could not be read", notion_not_configured: "Notion is not connected", notion_disabled: "the Notion connection is turned off",
  notion_unreadable: "the saved Notion token can't be read", notion_unbound: "no People database is chosen", notion_out_of_scope: "a row was not in the People database, so nothing was changed",
  delivery_paused: "outbound delivery is stopped", interrupted: "the sync was interrupted before it finished", scheduler_budget: "the sync ran out of its share of the background scheduler",
  internal_error: "LancerLogin could not save its progress", write_not_allowed: "a write outside the allowed properties was refused before it was sent",
};
/** A recorded error code in words. An unknown code is shown as it is, as text. */
export function notionPeopleErrorText(code: string): string {
  if (errorTexts[code]) return errorTexts[code]!;
  if (/^notion_5\d\d$/.test(code)) return "Notion had a problem of its own";
  if (/^core_\d{3}$/.test(code)) return "LancerLogin refused one of the sync's own requests";
  return `an unexpected problem (${String(code).slice(0, 60)})`;
}

const phaseWords: Readonly<Record<NotionPeoplePhase, string>> = { read: "reading the People database", write: "updating People rows", scan: "reading the task database", suggest: "writing suggested accounts" };
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** What the last finished run did, or in dry-run would have done. */
export function notionPeopleSummaryText(summary: NotionPeopleSummary | null): string {
  if (!summary) return "";
  const notes = [
    ...(number(summary.rejected) ? [`Notion rejected ${plural(number(summary.rejected), "write")} for single rows, which were skipped; the next sync tries them again.`] : []),
    ...(number(summary.skipped) ? [`${plural(number(summary.skipped), "member")} with a member ID longer than 200 characters got no row.`] : []),
    ...(Array.isArray(summary.codes) && summary.codes.includes("roster_truncated") ? ["The roster has 500 or more active members, so no row was unticked."] : []),
  ];
  const counts = summary.dryRun ? summary.planned : summary;
  if (!counts) return notes.join(" ");
  const text = summary.dryRun
    ? `Dry-run: it would add ${plural(number(counts.created), "row")}, update ${number(counts.updated)}, untick ${number(counts.unticked)} and suggest ${plural(number(counts.suggested), "account")}. Nothing was written to Notion.`
    : `It added ${plural(number(counts.created), "row")}, updated ${number(counts.updated)}, unticked ${number(counts.unticked)} and suggested ${plural(number(counts.suggested), "account")}.`;
  return [text, ...notes].join(" ");
}

/** Where the sync is: queued, running with what it is doing, waiting, or when it last finished. */
export function notionPeopleSyncLine(sync: NotionPeopleStatus["sync"], time: (value: string | null) => string = notionPeopleTime): NotionPeopleNotice {
  const doing = sync.phase && phaseWords[sync.phase] ? phaseWords[sync.phase] : "working";
  if (sync.state === "queued") return { tone: "neutral", text: "Sync queued. It usually starts within a few seconds, and within five minutes at most." };
  if (sync.state === "running") return { tone: "neutral", text: `Syncing now: ${doing}. A large roster takes a few minutes.` };
  if (sync.state === "waiting") return { tone: "warning", text: `The sync is part-way (${doing}) and waiting${time(sync.nextDueAt) ? ` until ${time(sync.nextDueAt)}` : ""}.` };
  if (time(sync.finishedAt)) return { tone: "neutral", text: `Last sync finished ${time(sync.finishedAt)}. ${notionPeopleSummaryText(sync.summary)}`.trim() };
  return { tone: "neutral", text: "No sync has finished yet." };
}

/** The last failure, until a run finishes: what stopped it and when it tries again. Undefined when there is none. */
export function notionPeopleErrorLine(sync: NotionPeopleStatus["sync"], time: (value: string | null) => string = notionPeopleTime): NotionPeopleNotice | undefined {
  if (!sync.lastError) return undefined;
  const failed = time(sync.failedAt) ? ` on ${time(sync.failedAt)}` : "";
  const next = sync.state === "idle" && time(sync.nextDueAt) ? ` It tries again ${time(sync.nextDueAt)}, or when you select Sync people now.` : "";
  return { tone: "warning", text: `The sync stopped${failed}: ${notionPeopleErrorText(String(sync.lastError))}.${next}` };
}

/** Whether the panel should look again soon: a sync is queued or running. */
export const notionPeopleBusy = (status: Pick<NotionPeopleStatus, "sync"> | undefined) => status?.sync.state === "queued" || status?.sync.state === "running";

export const notionPeopleCountRows = (counts: NotionPeopleStatus["counts"]): { id: string; label: string; value: number }[] => [
  { id: "active", label: "Active members", value: number(counts.activeMembers) },
  { id: "matched", label: "Matched to a Notion account", value: number(counts.matched) },
  { id: "unmatched", label: "No Notion account yet", value: number(counts.unmatched) },
  { id: "ambiguous", label: "Two People rows for one member ID", value: number(counts.ambiguous) },
  { id: "no-id", label: "No member ID in the roster", value: number(counts.noMemberId) },
  { id: "suggested", label: "Suggested accounts to confirm", value: number(counts.suggested) },
];

const notice = (key: string, value: NotionPeopleNotice, live: boolean) => createElement("p", { key, className: "ui-status", "data-tone": value.tone === "neutral" ? undefined : value.tone, role: live ? "status" : undefined }, value.text);

/**
 * The read-only part of the panel: counts of active members by match, where the sync is, the last error, and the link
 * to the "Needs a Notion account" view. Counts and codes only: no member's name is ever sent to this page.
 */
export function NotionPeopleOverview({ status, time = notionPeopleTime }: { status: NotionPeopleStatus; time?: (value: string | null) => string }): ReactElement {
  const error = notionPeopleErrorLine(status.sync, time);
  const view = validNotionUrl(status.needsAccountViewUrl);
  return createElement("div", { className: "notion-people-overview" },
    createElement("ul", { key: "counts", className: "notion-capabilities", "aria-label": "People matching counts" }, notionPeopleCountRows(status.counts).map((row) =>
      createElement("li", { key: row.id }, createElement("span", { className: "notion-capability-label" }, row.label), createElement("strong", null, String(row.value))))),
    notice("sync", notionPeopleSyncLine(status.sync, time), true),
    error ? notice("error", error, true) : null,
    view ? createElement("p", { key: "view", className: "notion-note" }, createElement("a", { href: view, target: "_blank", rel: "noreferrer" }, "Open \"Needs a Notion account\" in Notion", createElement("span", { className: "visually-hidden" }, " (opens in a new tab)"))) : null,
  );
}
