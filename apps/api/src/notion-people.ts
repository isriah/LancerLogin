// People matching: which roster member is which Notion account. Core owns it, so any module can read the matches
// (core-notion-people-projection.ts) without keeping a copy of its own.
//
// The Notion People database is the only link between a member and a Notion account. Each row carries the member ID
// members type (the roster's external ID), never the internal ID. A member is matched when exactly one row carries their
// member ID, Active is ticked and Notion account holds exactly one person. People fill in Notion account themselves.
//
// The sync reads every People row into notion_people, then makes the rows follow the active roster: it creates a row
// for an active member without one, corrects a changed name, ticks Active again for a returning member and unticks it
// for a member no longer active. With the optional LancerLogin labels column matched, it also keeps that column equal to
// each active member's labels (archived labels left out), writing only rows whose labels changed. It never deletes a row
// and never writes Notion account: every write is checked against an allow-list (Name, LancerLogin member ID, Active,
// Suggested account, LancerLogin labels) before it reaches the connection. With
// a task database chosen it then scans that database's people properties and writes Suggested account on a row only
// when the row's name matches exactly one account by normalised name and its Notion account is empty. A suggestion is
// never a match. In dry-run it reads and counts what it would write, and writes nothing to Notion.
//
// Core is a caller of its own Notion connection (module-notion.ts) under the module ID `core`, with two bindings an
// Admin chooses on Settings > Integrations > Notion: `people` and the optional `task`. Each scheduler slice does one
// step: one query, one create, or one update (two requests when the connection first checks the page belongs to
// People). It keeps its place in notion_people_sync, which is what Workers Free's limits ask of a job.
//
// Every failure is recorded: a code in last_error, a longer wait after each failed run in a row, and both are shown
// on the panel. That includes failures that are not Notion's answer (a D1 error, a refused cursor, a slice the platform
// stopped), which once retried the same step every five minutes with nothing shown.
import type { ModuleNotionDefinition } from "../../../packages/shared/src/module-platform.ts";
import { sameNotionPropertyId, type NotionColumnDefinition, type NotionColumnMatches } from "../../../packages/shared/src/notion-columns.ts";
import { decodedNotionPropertyId, formatNotionId, notionLink, sameNotionId, validNotionUrl } from "../../../packages/shared/src/notion-ids.ts";
import { installationTimeZone } from "./core-installation-projection.ts";
import type { D1Database, D1Result, D1Statement } from "./d1-usage.ts";
import { HttpError } from "./http-error.ts";
import { notionCallsPerInvocation, type NotionBinding, type NotionCaller, type NotionColumnsOptions, type NotionService, type NotionServiceStatus } from "./module-notion.ts";
import type { NotionJson } from "./notion-client.ts";
import { SchedulerBudgetError, type PassCost } from "./scheduler-budget.ts";

const installationId = "primary";

// ---- Core as a caller of its own Notion connection

/** The module ID Core's own Notion bindings are stored under. No module may take it (module-platform.ts). */
export const coreNotionModuleId = "core";
export const notionPeopleBindingIds = ["people", "task"] as const;
export type NotionPeopleBindingId = (typeof notionPeopleBindingIds)[number];
/**
 * The People database's columns. An Admin matches each to a column of the chosen database in Core's table (or Core matches
 * them by exact name), and Core keeps the matches by Notion's property IDs, so a column renamed in Notion stays matched.
 * The task database declares none: it needs any person property, which a column declaration can't say (mapTask).
 */
export const peopleColumns: readonly NotionColumnDefinition[] = Object.freeze([
  { id: "name", label: "Name", types: ["title"], required: true, help: "The member's name. LancerLogin writes it." },
  { id: "memberId", label: "LancerLogin member ID", types: ["rich_text"], required: true, help: "The member ID members type. LancerLogin writes it.", aliases: ["Member ID"] },
  { id: "account", label: "Notion account", types: ["people"], required: true, help: "Each person fills this in. LancerLogin never writes it.", aliases: ["Notion user", "Account"] },
  { id: "suggested", label: "Suggested account", types: ["people"], required: true, help: "LancerLogin suggests an account here for a person to confirm.", aliases: ["Suggested user", "Suggestion"] },
  { id: "active", label: "Active", types: ["checkbox"], required: true, help: "Ticked for active members. LancerLogin writes it." },
  // Optional, and matched by its exact name or by an Admin only: LancerLogin overwrites what it holds.
  { id: "labels", label: "LancerLogin labels", types: ["multi_select"], required: false, help: "Optional. The member's active labels. LancerLogin writes it and overwrites changes made in Notion." },
] satisfies NotionColumnDefinition[]);
const notionPeopleDeclaration: ModuleNotionDefinition = Object.freeze({
  bindings: Object.freeze([
    Object.freeze({
      id: "people", label: "People database", required: true, kind: "data_source" as const,
      reason: "LancerLogin keeps one row here for each active member and reads which Notion account each person filled in. It never deletes a row and never writes Notion account.",
      operations: Object.freeze(["retrieve", "query", "pages.create", "pages.update"] as const),
      columns: peopleColumns,
    }),
    Object.freeze({
      id: "task", label: "Task database", required: false, kind: "data_source" as const,
      reason: "Read only. People who appear on tasks are offered as suggested accounts for rows with the same name.",
      operations: Object.freeze(["retrieve", "query"] as const),
    }),
  ]),
});
/** Core's entry in the list of Notion callers: what Settings > Integrations > Notion shows and checks bindings against. */
export const coreNotionModule = Object.freeze({ id: coreNotionModuleId, label: "People matching", available: true, notion: notionPeopleDeclaration });
/** The caller to build Core's `notionService` with. */
export const coreNotionCaller: NotionCaller = Object.freeze({ moduleId: coreNotionModuleId, definition: coreNotionModule });

// ---- Limits

/** People rows per query: small enough that upserting a page stays within a slice's CPU share on Workers Free. */
export const peoplePageSize = 25;
export const taskPageSize = 100;
/** 2,000 task rows at most per run. People who work on tasks tend to appear on recent ones. */
export const maximumTaskPages = 20;
/** A backstop on writes in one run, above any real roster: the sync reads at most 500 active members. */
export const maximumWritesPerRun = 600;
/** The longest wait after failed runs in a row: 5, 10, 20 and 40 minutes, then every hour. */
export const retryMs = 60 * 60_000;
export const firstRetryMs = 5 * 60_000;
export const rateLimitFallbackMs = 60_000;
/** While an Admin's Stop or a restore pauses outbound delivery, look again after this long. */
export const deliveryPausedRetryMs = 5 * 60_000;
/** Outlasts the longest run: `cronSlices` steps of `maximumRequestsPerStep` requests, each up to the 20 s Notion timeout. */
export const leaseMs = 180_000;
/** Steps per run under the cron fallback, which has no one-step-per-slice mode. The per-invocation Notion cap also applies. */
export const cronSlices = 3;
/** The most Notion requests one step makes: an update of a page not seen in this invocation, with its page check. */
export const maximumRequestsPerStep = 2;
/** What one step may cost, checked against the scheduler's budget before the step starts. */
export const stepCost: PassCost = Object.freeze({ d1: 6, external: maximumRequestsPerStep });
/** Runs the platform stopped in a row (a lease never released) before the sync gives the run up and waits. */
export const interruptedLimit = 3;
/**
 * Writes Notion may reject for single rows in one run before the run stops. A rejection about one row (a value that row
 * cannot hold, a row deleted since it was read) is skipped; this many in a row of them looks like a wrong layout.
 */
export const maximumRejectedWritesPerRun = 5;
/**
 * How old the copy of People may be when a run goes on writing from it. A run found in a write phase longer than this
 * after its last step (it was stopped, switched off or paused meanwhile) reads People again first. It outlasts the
 * longest wait Notion can ask for after a rate limit (10 minutes).
 */
export const resumeWritesWithinMs = 15 * 60_000;
/** The longest member ID kept (notion_people.external_id). A longer one is skipped, never written to Notion. */
export const maximumMemberIdLength = 200;
/** The sync reads at most this many active members, as the roster projection does. A full page may be cut short. */
export const rosterLimit = 500;
const maximumNames = 2000;

/** The wait before the next run after `failures` failed runs in a row. */
export const retryAfterFailures = (failures: number) => Math.min(retryMs, firstRetryMs * 2 ** Math.max(0, Math.min(failures, 10) - 1));

// ---- Errors

/**
 * A failure of people matching with a stable code: `notion_<status>` for an answer from Notion, the connection's own
 * code for a call it refused, `delivery_paused`, `schema` for a database that does not have the layout, and
 * `write_not_allowed` for a property outside the allow-list. Messages are fixed text: nothing from Notion's reply.
 */
export class NotionPeopleError extends Error {
  readonly code: string;
  /** True when Notion may have done the work anyway. An uncertain create is never sent again automatically. */
  readonly uncertain: boolean;
  readonly retryAfterMs: number | undefined;
  /** The binding the failure is about, when one is known, so the page can point at the right picker. */
  binding?: NotionPeopleBindingId;
  constructor(message: string, code: string, options: { readonly uncertain?: boolean; readonly retryAfterMs?: number } = {}) {
    super(message);
    this.name = "NotionPeopleError";
    this.code = code; this.uncertain = options.uncertain === true; this.retryAfterMs = options.retryAfterMs;
  }
}

const statusMessage = (status: number) => status === 401 ? "Notion rejected the saved token. Save a new one in Settings > Integrations > Notion."
  : status === 403 ? "The Notion connection lacks permission. It needs Read content, Insert content and Update content."
  : status === 404 ? "Notion cannot open that database or page. Add the connection to the database in Notion and choose it again."
  : status === 429 ? "Notion is rate limiting requests. People matching waits and tries again."
  : status === 400 ? "Notion rejected the request. Verify the People databases again."
  : status === 409 ? "Notion reported a conflict. Check the database before trying again."
  : "Notion did not confirm the operation. Check the database before trying again.";
const codeMessages: Readonly<Record<string, string>> = {
  notion_network: "Could not confirm the Notion response.",
  notion_response: "Notion returned an unreadable response.",
  notion_not_configured: "Notion is not connected. Save the integration token first.",
  notion_disabled: "The Notion connection is turned off. Turn it on first.",
  notion_unreadable: "The saved Notion token can't be read. Save it again first.",
  notion_unbound: "Choose the People database first.",
  notion_call_limit: "This request reached its limit of Notion calls. Try again in a moment.",
  notion_not_declared: "People matching asked Notion for something it may not do. Nothing was sent.",
  notion_out_of_scope: "That Notion page is not in the People database. Nothing was changed.",
  delivery_paused: "Outbound delivery is paused, so nothing was sent to Notion.",
};

/**
 * A failure from the Notion connection as a NotionPeopleError, or undefined for anything that is not the connection's
 * answer (a D1 error, the scheduler's budget, a refused argument), which the sync records under its own code.
 */
export function notionPeopleFailure(notion: Pick<NotionService, "errorCode" | "providerStatus" | "retryAfterMs" | "uncertain">, error: unknown): NotionPeopleError | undefined {
  if (error instanceof NotionPeopleError) return error;
  const code = notion.errorCode(error);
  // The connection's refusal of a write while an Admin's Stop or a restore pauses outbound delivery.
  if (code === undefined) return error instanceof HttpError && error.status === 409 && /delivery is paused/i.test(error.message) ? new NotionPeopleError(codeMessages.delivery_paused!, "delivery_paused") : undefined;
  const status = notion.providerStatus(error);
  const retryAfterMs = notion.retryAfterMs(error);
  // An answer that arrived but could not be read carries Notion's 2xx status; its code says more than the status.
  const answered = status !== undefined && (status < 200 || status >= 300);
  return new NotionPeopleError(answered ? statusMessage(status) : codeMessages[code] ?? "Notion could not be reached. Try again in a moment.", answered ? `notion_${status}` : code,
    { uncertain: notion.uncertain(error), ...(retryAfterMs && retryAfterMs > 0 ? { retryAfterMs } : {}) });
}

// ---- The databases' layouts

export type PropertyMapping = { readonly id: string; readonly type: string };
/** The required People columns the sync reads, by their column IDs in `peopleColumns`. Any other property is ignored and never written. */
export const peopleFields = ["name", "memberId", "account", "suggested", "active"] as const;
export type PeopleField = (typeof peopleFields)[number];
/** The optional People columns: used only when matched. */
export type OptionalPeopleField = "labels";
/** The account column's usual name, refused as a property key even where Notion would read it as a name. */
const accountLabel = "Notion account";
/** The only People properties Core may write. "Notion account" is deliberately absent. */
export const peopleWritable: readonly (PeopleField | OptionalPeopleField)[] = ["name", "memberId", "active", "suggested", "labels"];
export type PeopleSchema = {
  readonly databaseId: string; readonly dataSourceId: string; readonly name?: string;
  readonly properties: Readonly<Record<PeopleField, PropertyMapping>> & { readonly labels?: PropertyMapping };
};
export type TaskSchema = { readonly databaseId: string; readonly dataSourceId: string; readonly name?: string; readonly peoplePropertyIds: readonly string[] };
export type NotionPeopleSchema = { readonly people: PeopleSchema; readonly task?: TaskSchema };

const sourceTitle = (source: NotionJson): string => Array.isArray(source.title) ? source.title.map((part: NotionJson) => String(part?.plain_text ?? "")).join("") : "";
const named = (name: string) => name.trim() ? { name: name.trim().slice(0, 200) } : {};

/**
 * The People layout from Core's column check (`services.notion.columns`): each column by the property it is matched to.
 * Extra properties are allowed. Throws a `schema` error with the check's words when a column needs an Admin.
 */
export function mapPeople(check: { readonly matches: NotionColumnMatches; readonly messages: readonly string[]; readonly source: NotionJson }, databaseId: string, listedName = ""): PeopleSchema {
  if (check.messages.length) throw new NotionPeopleError(`People database: ${check.messages.join(" ")} Nothing was changed.`, "schema");
  const properties = {} as Record<PeopleField, PropertyMapping> & { labels?: PropertyMapping };
  for (const field of peopleFields) {
    const match = Object.hasOwn(check.matches, field) ? check.matches[field] : undefined;
    const column = peopleColumns.find((item) => item.id === field)!;
    if (!match || !(column.types as readonly string[]).includes(match.type)) throw new NotionPeopleError(`People database: choose a column for ${column.label}. Nothing was changed.`, "schema");
    properties[field] = { id: String(match.propertyId), type: match.type };
  }
  // The optional labels column counts only when matched to a multi-select; otherwise labels are not written at all.
  const labels = Object.hasOwn(check.matches, "labels") ? check.matches.labels : undefined;
  if (labels && labels.type === "multi_select") properties.labels = { id: String(labels.propertyId), type: labels.type };
  return { databaseId, dataSourceId: String(check.source?.id ?? ""), ...named(listedName || sourceTitle(check.source)), properties };
}
/** The property IDs a verified layout recorded, as Core's column check takes them: kept for columns renamed since. */
export const knownPeopleColumns = (schema: PeopleSchema): NonNullable<NotionColumnsOptions["known"]> => ({
  ...Object.fromEntries(peopleFields.map((field) => [field, { propertyId: schema.properties[field].id }])),
  ...(schema.properties.labels ? { labels: { propertyId: schema.properties.labels.id } } : {}),
});

/** The optional task database only needs a people property to scan. */
export function mapTask(source: NotionJson, databaseId: string, listedName = ""): TaskSchema {
  const peoplePropertyIds = (Object.values(source.properties ?? {}) as NotionJson[]).filter((property) => property?.type === "people").map((property) => String(property.id)).slice(0, 50);
  if (!peoplePropertyIds.length) throw new NotionPeopleError("Task database: it needs at least one people property to suggest accounts from.", "schema");
  return { databaseId, dataSourceId: String(source.id), ...named(listedName || sourceTitle(source)), peoplePropertyIds };
}

const text = (value: string) => [{ type: "text", text: { content: value } }];
export type PeopleValues = { readonly name?: string; readonly memberId?: string; readonly active?: boolean; readonly suggested?: readonly string[]; readonly labels?: readonly string[] };

// ---- Labels in Notion

/** The most label options read from or written to one row, and the longest option name Notion keeps. */
export const maximumLabelsPerRow = 100;
const maximumLabelNameLength = 100;
/**
 * A roster label's name as a Notion option. Notion refuses a comma in an option name, so each comma, with the spaces
 * around it, becomes " · " (a middle dot): "Build, Mechanical" is "Build · Mechanical" in Notion. Runs of spaces become
 * one and the ends are trimmed.
 */
export const notionLabelName = (name: string) => name.replace(/\s*,\s*/g, " \u00b7 ").replace(/\s+/g, " ").trim().slice(0, maximumLabelNameLength);
/** Option names as the copy keeps them: no blanks, no repeats, sorted, so two sets compare by their JSON. */
export const canonicalLabels = (names: readonly string[]): string[] =>
  [...new Set(names.map((name) => name.trim()).filter(Boolean))].sort((a, b) => a < b ? -1 : a > b ? 1 : 0).slice(0, maximumLabelsPerRow);
/** A member's labels as the People row should hold them. */
export const notionLabels = (labels: readonly string[]): string[] => canonicalLabels(labels.map(notionLabelName));
/** The longest labels_json the copy keeps (migration 0113's CHECK). */
export const maximumStoredLabelsLength = 20_000;
/**
 * What the copy stores for a row's labels: their canonical JSON, or, when that is longer than the copy keeps (options
 * full of quotes or backslashes typed in Notion escape to twice their length), a JSON string that no canonical array
 * equals, so the row is written again at the next sync. Null when the labels column is not matched.
 */
export const overlongLabels = '"too_long"';
export const storedLabels = (labels: readonly string[] | null | undefined): string | null => {
  if (!labels) return null;
  const json = JSON.stringify(labels);
  return json.length > maximumStoredLabelsLength ? overlongLabels : json;
};

/** People properties for the given values, keyed by property ID. */
export function peopleProperties(schema: NotionPeopleSchema, values: PeopleValues): NotionJson {
  const map = schema.people.properties;
  const properties: NotionJson = {};
  if (values.name !== undefined) properties[map.name.id] = { title: text(values.name.slice(0, 2000)) };
  if (values.memberId !== undefined) properties[map.memberId.id] = { rich_text: text(values.memberId.slice(0, 2000)) };
  if (values.active !== undefined) properties[map.active.id] = { checkbox: values.active };
  if (values.suggested !== undefined) properties[map.suggested.id] = { people: values.suggested.map((id) => ({ object: "user", id })) };
  if (values.labels !== undefined && map.labels) properties[map.labels.id] = { multi_select: values.labels.map((name) => ({ name })) };
  return properties;
}

/** Refuse any property outside the allow-list, and Notion account by name, before anything is sent. */
export function assertWritable(schema: NotionPeopleSchema, properties: NotionJson): void {
  const map = schema.people.properties;
  const allowed = new Set(peopleWritable.flatMap((field) => { const mapping = map[field]; return mapping ? [decodedNotionPropertyId(mapping.id)] : []; }));
  const forbidden = decodedNotionPropertyId(map.account.id);
  const keys = Object.keys(properties);
  if (!keys.length || keys.some((key) => !allowed.has(decodedNotionPropertyId(key)) || decodedNotionPropertyId(key) === forbidden || key === accountLabel)) throw new NotionPeopleError("People matching may not write that Notion property.", "write_not_allowed");
}

/** A property of a page by its mapped ID, compared decoded. */
export const pageProperty = (page: NotionJson, mapping: PropertyMapping): NotionJson | undefined =>
  (Object.values(page?.properties ?? {}) as NotionJson[]).find((item) => decodedNotionPropertyId(item?.id) === decodedNotionPropertyId(mapping.id));
const plainText = (value: unknown): string => Array.isArray(value) ? value.map((part: NotionJson) => String(part?.plain_text ?? part?.text?.content ?? "")).join("") : "";
/** Person IDs in a people property, bots left out. */
const peopleIds = (property: NotionJson | undefined): string[] =>
  ((property?.people ?? []) as NotionJson[]).flatMap((user) => { const id = user?.type === "bot" ? undefined : formatNotionId(user?.id); return id ? [id] : []; });

// ---- The connection, with a count of what each call costs

type QueryPage = { readonly results: readonly NotionJson[]; readonly next?: string };

/**
 * The People and task databases through Core's bindings. Each method is one Notion request, except an update of a page
 * the connection has not returned in this invocation, which it checks with one more read first. `spent` counts them
 * that way, so the job can stop before the per-invocation cap. Failures of the connection are NotionPeopleErrors.
 */
export class PeopleNotion {
  readonly #notion: NotionService;
  readonly #known = new Set<string>();
  #spent = 0;
  constructor(notion: NotionService) { this.#notion = notion; }

  get spent(): number { return this.#spent; }
  get remaining(): number { return notionCallsPerInvocation - this.#spent; }

  async #call<T>(cost: number, work: () => Promise<T>): Promise<T> {
    this.#spent += cost;
    try { return await work(); }
    catch (error) { throw notionPeopleFailure(this.#notion, error) ?? error; }
  }

  /**
   * Both databases' layouts, checked: at most two requests. Each failure names its binding. People's columns come from
   * Core's column check; `previous`, the layout verified before, supplies the property IDs it recorded for the same
   * database, which Core uses only until it has matches of its own (an installation verified before columns were matched).
   */
  async readSchema(previous?: NotionPeopleSchema): Promise<NotionPeopleSchema> {
    const tagged = async <T>(binding: NotionPeopleBindingId, work: () => T | Promise<T>): Promise<T> => {
      try { return await work(); } catch (error) { const failure = notionPeopleFailure(this.#notion, error); if (failure) { failure.binding ??= binding; throw failure; } throw error; }
    };
    const read = (binding: NotionPeopleBindingId) => tagged(binding, async () => {
      const bound = await this.#call(0, () => this.#notion.binding(binding));
      return bound ? { bound, source: await this.#call(1, () => this.#notion.dataSource(binding)) } : undefined;
    });
    const people = await tagged("people", async () => {
      const bound = await this.#call(0, () => this.#notion.binding("people"));
      if (!bound) return undefined;
      const known = previous && sameNotionId(previous.people.dataSourceId, bound.dataSourceId) ? { known: knownPeopleColumns(previous.people) } : {};
      return { bound, check: await this.#call(1, () => this.#notion.columns("people", known)) };
    });
    if (!people) { const error = new NotionPeopleError(codeMessages.notion_unbound!, "notion_unbound"); error.binding = "people"; throw error; }
    // The layout is kept under the data source the binding names, which is what every later call uses.
    const peopleSchema = { ...await tagged("people", () => mapPeople(people.check, people.bound.databaseId, people.bound.name)), dataSourceId: people.bound.dataSourceId };
    const task = await read("task");
    const taskSchema = task ? { ...await tagged("task", () => mapTask(task.source, task.bound.databaseId, task.bound.name)), dataSourceId: task.bound.dataSourceId } : undefined;
    if (taskSchema && sameNotionId(taskSchema.dataSourceId, peopleSchema.dataSourceId)) { const error = new NotionPeopleError("The task database must be a different Notion database from People.", "schema"); error.binding = "task"; throw error; }
    return { people: peopleSchema, ...(taskSchema ? { task: taskSchema } : {}) };
  }

  /**
   * One page of rows, oldest first so paging stays stable as rows are added. Rows carry every property. The connection
   * refuses a malformed reply rather than reading it as no rows.
   */
  async query(binding: NotionPeopleBindingId, pageSize: number, cursor?: string): Promise<QueryPage> {
    const page = await this.#call(1, () => this.#notion.query(binding, { pageSize, ...(cursor ? { cursor } : {}), sorts: [{ timestamp: "created_time", direction: "ascending" }] }));
    for (const row of page.results) { const id = formatNotionId(row?.id); if (id) this.#known.add(id); }
    return { results: page.results, ...(page.nextCursor ? { next: page.nextCursor } : {}) };
  }

  /** Create a People row for a member: Name, LancerLogin member ID, Active ticked and, when given, LancerLogin labels. Never Notion account. */
  async createPeopleRow(schema: NotionPeopleSchema, values: { readonly name: string; readonly memberId: string; readonly labels?: readonly string[] }): Promise<string> {
    const properties = peopleProperties(schema, { name: values.name, memberId: values.memberId, active: true, ...(values.labels ? { labels: values.labels } : {}) });
    assertWritable(schema, properties);
    const page = await this.#call(1, () => this.#notion.createPage("people", { properties }));
    const id = formatNotionId(page.id);
    if (!id) throw new NotionPeopleError("Notion accepted the request, but did not return the new row. Check the database.", "notion_response", { uncertain: true });
    this.#known.add(id);
    return id;
  }

  /** Change allow-listed People properties on one row. */
  async updatePeopleRow(schema: NotionPeopleSchema, pageId: string, values: PeopleValues): Promise<void> {
    const properties = peopleProperties(schema, values);
    assertWritable(schema, properties);
    const id = formatNotionId(pageId);
    if (!id) throw new NotionPeopleError("That is not a Notion page ID.", "validation");
    await this.#call(this.#known.has(id) ? 1 : 2, () => this.#notion.updatePage("people", id, { properties }));
  }
}

// ---- Pure helpers: reading rows, matching, and planning writes

/** `labels`: the labels column's option names, canonical, or null when no column is matched to it. */
export type PeopleRow = { readonly pageId: string; readonly externalId: string; readonly name: string; readonly active: boolean; readonly accounts: readonly string[]; readonly suggested: readonly string[]; readonly labels: readonly string[] | null };
/** `labels`: the member's active label names as the roster has them, read only when the labels column is matched. */
export type Member = { readonly id: string; readonly externalId: string; readonly firstName: string; readonly lastName: string; readonly labels?: readonly string[] };
/** `labels`: notion_people.labels_json, the labels column as last read or written, or null. */
export type StoredRow = {
  readonly pageId: string; readonly externalId: string; readonly memberId: string | null; readonly name: string; readonly active: number;
  readonly accountCount: number; readonly notionUserId: string | null; readonly suggestedUserId: string | null; readonly matchState: string; readonly labels?: string | null;
};

/** One People page as the sync needs it, read by the mapped property IDs. A page without a usable ID has an empty `pageId`. */
export function readPeopleRow(schema: NotionPeopleSchema, page: NotionJson): PeopleRow {
  const map = schema.people.properties;
  return {
    pageId: formatNotionId(page?.id) ?? "",
    externalId: plainText(pageProperty(page, map.memberId)?.rich_text).trim(),
    name: plainText(pageProperty(page, map.name)?.title).trim(),
    active: pageProperty(page, map.active)?.checkbox === true,
    accounts: peopleIds(pageProperty(page, map.account)),
    suggested: peopleIds(pageProperty(page, map.suggested)),
    labels: map.labels ? canonicalLabels(((pageProperty(page, map.labels)?.multi_select ?? []) as NotionJson[]).flatMap((option) => typeof option?.name === "string" ? [option.name.slice(0, maximumLabelNameLength)] : [])) : null,
  };
}

export const fullName = (member: Pick<Member, "firstName" | "lastName">) => `${member.firstName} ${member.lastName}`.replace(/\s+/g, " ").trim();
/** Names compared loosely: accents, case, punctuation and spacing do not count. */
export const normaliseName = (name: string) => name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

const byExternalId = <T extends { readonly externalId: string }>(items: readonly T[]) => {
  const map = new Map<string, T[]>();
  for (const item of items) { const key = item.externalId.trim(); if (key) map.set(key, [...map.get(key) ?? [], item]); }
  return map;
};

/** A row as the match reads it. `memberId` is the member the row was last decided to be (notion_people.member_id). */
type HeldRow = { readonly pageId: string; readonly externalId: string; readonly memberId?: string | null; readonly accountCount?: number };
/** A member the active roster does not list who may still own a row: `externalId` is their current member ID. */
export type HeldMember = { readonly memberId: string; readonly externalId: string; readonly active: boolean };
/**
 * Members a row can belong to besides the active roster (N34), read by `heldSelect`. `inactive`: inactive members some
 * row is bound to, by internal ID. `formerIds`: for rows bound to nobody, the member each row's text names as a former
 * member ID (Core's member_former_ids), keyed by that ID in lower case.
 */
export type HeldMembers = { readonly inactive?: ReadonlyMap<string, HeldMember>; readonly formerIds?: ReadonlyMap<string, HeldMember> };
/**
 * The member each row belongs to (N34). A row that already has a member who is still active stays that member's
 * whatever its member ID text says: the member's ID was changed in LancerLogin, and the row, its Notion account and its
 * labels go with the member. A row whose member is inactive stays theirs too (`dormant`), so it is theirs again when they
 * return, whatever their ID is by then, and never passes to whoever holds its old ID. Only a row with no member is matched
 * by its text. So a row is never handed from one member to another because the first one's old ID was given to the
 * second. A member ID typed over in Notion is different: storing the row as read clears its member (upsertRow), and the
 * text then decides. A row with no member ID belongs to nobody.
 *
 * Repair of rows an older sync orphaned (it cleared the member when the ID changed): a row with no member whose text
 * nobody active holds, and which is a former member ID of one member, is that member's again, when no other such row
 * names them and they have no row of their own, or none with a Notion account while this one has one. A member's working
 * row is never put at stake; when both rows are theirs, a person chooses, as with any member with two rows.
 */
function rowMembers<T extends HeldRow>(rows: readonly T[], roster: readonly Member[], held: HeldMembers = {}) {
  const named = roster.filter((member) => member.externalId.trim());
  const byId = new Map(named.map((member) => [member.id, member]));
  const byText = new Map(named.map((member) => [member.externalId.trim(), member]));
  const memberOf = new Map<string, Member>();
  const rowsOf = new Map<string, T[]>();
  const dormant = new Map<string, HeldMember>();
  const orphans: [T, HeldMember][] = [];
  const add = (row: T, member: Member) => { memberOf.set(row.pageId, member); rowsOf.set(member.id, [...rowsOf.get(member.id) ?? [], row]); };
  for (const row of rows) {
    const key = row.externalId.trim();
    if (!key) continue;
    const bound = row.memberId ? byId.get(row.memberId) : undefined;
    if (bound) { add(row, bound); continue; }
    const away = row.memberId ? held.inactive?.get(row.memberId) : undefined;
    if (away) { dormant.set(row.pageId, away); continue; }
    const member = byText.get(key);
    if (member) { add(row, member); continue; }
    const former = held.formerIds?.get(key.toLowerCase());
    if (former) orphans.push([row, former]);
  }
  const claims = new Map<string, number>();
  for (const [, former] of orphans) claims.set(former.memberId, (claims.get(former.memberId) ?? 0) + 1);
  for (const [row, former] of orphans) {
    if (claims.get(former.memberId) !== 1) continue;
    if (!former.active) { if (![...dormant.values()].some((other) => other.memberId === former.memberId)) dormant.set(row.pageId, former); continue; }
    const member = byId.get(former.memberId);
    const others = member ? rowsOf.get(member.id) ?? [] : [];
    if (member && (!others.length || row.accountCount === 1 && others.every((other) => other.accountCount === 0))) add(row, member);
  }
  return { memberOf, rowsOf, dormant };
}

/**
 * Which member each row belongs to and whether it is a match. A row belongs to the active member it already had, else
 * to the active member whose member ID it carries (rowMembers). Matched: that member has no other row, Active is ticked
 * and Notion account holds exactly one person. Two rows of one member are both ambiguous, and so are two rows with one
 * member ID that is nobody's. A row of an inactive member keeps that member (so it is theirs when they return) and is no
 * match; the projection reports no member for it, as it joins active members only.
 */
export function matchRows(rows: readonly (Pick<StoredRow, "pageId" | "externalId" | "active" | "accountCount"> & { readonly memberId?: string | null })[], roster: readonly Member[], held: HeldMembers = {}) {
  const { memberOf, rowsOf, dormant } = rowMembers(rows, roster, held);
  const strays = byExternalId(rows.filter((row) => !memberOf.has(row.pageId) && !dormant.has(row.pageId)));
  return rows.map((row) => {
    const key = row.externalId.trim();
    const member = memberOf.get(row.pageId);
    const away = dormant.get(row.pageId);
    const shared = member ? rowsOf.get(member.id)!.length > 1 : !away && (strays.get(key)?.length ?? 0) > 1;
    const state = !key ? "unmatched" : shared ? "ambiguous" : member && row.active === 1 && row.accountCount === 1 ? "matched" : "unmatched";
    return { pageId: row.pageId, memberId: member?.id ?? away?.memberId ?? null, matchState: state };
  });
}

export type PeopleAction =
  | { readonly kind: "create"; readonly memberId: string; readonly externalId: string; readonly name: string; readonly labels?: readonly string[] }
  | { readonly kind: "update"; readonly pageId: string; readonly memberId?: string; readonly name?: string; readonly active?: true; readonly labels?: readonly string[] }
  | { readonly kind: "untick"; readonly pageId: string; readonly labels?: readonly string[] };

/** Active members whose member ID is too long to keep. They get no People row; the summary counts them. */
export const overlongMembers = (roster: readonly Member[]) => roster.filter((member) => member.externalId.trim().length > maximumMemberIdLength);

/**
 * Every write that would make People follow the active roster, in a stable order. Rows with no member ID are left
 * alone, members with an over-long ID are skipped, and with `untick: false` (a roster that may be cut short) no row is
 * unticked. A member's row is theirs as rowMembers decides: a row whose member changed ID in LancerLogin is updated in
 * place with the new ID (`memberId`), never replaced by a new row, and those updates come first, so an old ID given to
 * another member is off the first member's row before the other member's row is created. With `labels: true` (the labels column is matched) a member's row is also written when its labels as last
 * read differ from the member's labels, and a new row carries them; otherwise labels are never written. A row that is
 * unticked has its labels cleared in the same write. A row of an inactive member (`held`) is unticked whatever its text,
 * and when it is that member's only row it is also rewritten to their current ID, so it never shows an old ID that
 * someone else may hold now and is theirs, unchanged, when they return.
 */
export function planPeopleWrites(rows: readonly (Pick<StoredRow, "pageId" | "externalId" | "name" | "active"> & { readonly memberId?: string | null; readonly accountCount?: number; readonly labels?: string | null })[], roster: readonly Member[], options: { readonly untick?: boolean; readonly labels?: boolean; readonly held?: HeldMembers } = {}): PeopleAction[] {
  const { memberOf, rowsOf, dormant } = rowMembers(rows, roster, options.held);
  const renumbered: PeopleAction[] = [];
  const actions: PeopleAction[] = [];
  const seen = new Set<string>();
  for (const member of roster) {
    const key = member.externalId.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (key.length > maximumMemberIdLength) { seen.add(key.slice(0, maximumMemberIdLength)); continue; }
    const found = rowsOf.get(member.id) ?? [];
    const name = fullName(member);
    const labels = options.labels ? notionLabels(member.labels ?? []) : undefined;
    if (!found.length) { actions.push({ kind: "create", memberId: member.id, externalId: key, name, ...(labels ? { labels } : {}) }); continue; }
    // Two rows of one member need a person to choose; the sync changes neither.
    if (found.length > 1) continue;
    const row = found[0]!;
    // The member's ID changed in LancerLogin since the row was written (capitals count): the row shows the new one.
    const renumber = row.externalId.trim() !== key;
    const rename = row.name !== name;
    const relabel = labels !== undefined && row.labels !== JSON.stringify(labels);
    if (renumber || rename || row.active !== 1 || relabel) (renumber ? renumbered : actions).push({ kind: "update", pageId: row.pageId, ...(renumber ? { memberId: key } : {}), ...(rename ? { name } : {}), ...(row.active !== 1 ? { active: true as const } : {}), ...(relabel ? { labels } : {}) });
  }
  const awayRows = new Map<string, number>();
  for (const away of dormant.values()) awayRows.set(away.memberId, (awayRows.get(away.memberId) ?? 0) + 1);
  for (const row of rows) {
    const away = dormant.get(row.pageId); const key = away?.externalId.trim();
    if (away && key && key.length <= maximumMemberIdLength && awayRows.get(away.memberId) === 1 && row.externalId.trim() !== key) renumbered.push({ kind: "update", pageId: row.pageId, memberId: key });
  }
  if (options.untick !== false) for (const row of rows) {
    const key = row.externalId.trim();
    // A row that is an active member's is never unticked, also when its text is still the member's old ID; an inactive
    // member's row always is, also when an active member holds its text now.
    if (key && row.active === 1 && !memberOf.has(row.pageId) && (dormant.has(row.pageId) || !seen.has(key))) actions.push({ kind: "untick", pageId: row.pageId, ...(options.labels ? { labels: [] } : {}) });
  }
  return [...renumbered, ...actions];
}

/** Add one task page's people to the names found so far. A name seen with two different accounts is marked "*". */
export function mergeTaskPeople(found: Record<string, string>, pages: readonly NotionJson[], propertyIds: readonly string[]): Record<string, string> {
  const next = { ...found };
  let size = Object.keys(next).length;
  for (const page of pages) for (const id of propertyIds) {
    for (const user of (pageProperty(page, { id, type: "people" })?.people ?? []) as NotionJson[]) {
      if (!user?.id || user.type === "bot" || typeof user.name !== "string") continue;
      const name = normaliseName(user.name);
      const account = formatNotionId(user.id);
      if (!name || !account) continue;
      if (next[name] === undefined) { if (size < maximumNames) { next[name] = account; size += 1; } }
      else if (next[name] !== account) next[name] = "*";
    }
  }
  return next;
}

/**
 * Suggested account writes: a row with Active ticked, a member ID, an empty Notion account and a name that exactly one
 * People row has and exactly one found account has, where that account is nobody's Notion account yet. A row already
 * suggesting it is skipped, and so is one where a person suggested several.
 */
export function planSuggestions(rows: readonly Pick<StoredRow, "pageId" | "externalId" | "name" | "active" | "accountCount" | "notionUserId" | "suggestedUserId">[], found: Record<string, string>) {
  const nameCounts = new Map<string, number>();
  for (const row of rows) { const name = normaliseName(row.name); if (name) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1); }
  const taken = new Set(rows.map((row) => row.notionUserId).filter(Boolean));
  const suggestions: { readonly pageId: string; readonly notionUserId: string }[] = [];
  for (const row of rows) {
    const name = normaliseName(row.name);
    const account = name ? found[name] : undefined;
    if (!account || account === "*" || nameCounts.get(name) !== 1 || row.active !== 1 || !row.externalId.trim() || row.accountCount !== 0) continue;
    if (taken.has(account) || row.suggestedUserId === account || row.suggestedUserId === "*") continue;
    suggestions.push({ pageId: row.pageId, notionUserId: account });
  }
  return suggestions;
}

// ---- Local time: the daily sync runs at an hour of the installation's day

type Parts = { readonly year: number; readonly month: number; readonly day: number; readonly hour: number; readonly minute: number; readonly second: number };
function parts(ms: number, zone: string): Parts {
  const values: Record<string, number> = {};
  for (const part of new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(ms)) {
    if (part.type !== "literal") values[part.type] = Number(part.value);
  }
  return { year: values.year!, month: values.month!, day: values.day!, hour: values.hour! % 24, minute: values.minute!, second: values.second! };
}
/** The zone's offset from UTC at an instant, in milliseconds. */
function offset(ms: number, zone: string): number {
  const p = parts(ms, zone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - (ms - (((ms % 1000) + 1000) % 1000));
}
/** The instant a local wall-clock hour starts. In a DST gap it lands on the first valid time after it. */
function localHourToUtc(year: number, month: number, day: number, hour: number, zone: string): number {
  const wall = Date.UTC(year, month - 1, day, hour);
  return wall - offset(wall - offset(wall, zone), zone);
}
/** The next start of the given local hour strictly after `now`. */
export function nextLocalHour(now: number, zone: string, hour: number): number {
  const today = parts(now, zone);
  for (let add = 0; add < 3; add++) {
    const date = new Date(Date.UTC(today.year, today.month - 1, today.day + add));
    const at = localHourToUtc(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), hour, zone);
    if (at > now) return at;
  }
  return now + 24 * 60 * 60_000;
}
/** The installation's IANA time zone, or UTC when none is configured or it is not one this runtime knows. */
async function timeZone(db: D1Database): Promise<string> {
  try { const zone = await installationTimeZone(db, installationId); new Intl.DateTimeFormat("en-US", { timeZone: zone }); return zone; } catch (error) { if (error instanceof SchedulerBudgetError) throw error; return "UTC"; }
}
/** The installation-local date (YYYY-MM-DD) at an instant. */
export function localDate(ms: number, zone: string): string {
  const p = parts(ms, zone);
  return `${String(p.year).padStart(4, "0")}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

// ---- Stored state

type SettingsRow = {
  readonly enabled: number; readonly dryRun: number; readonly hour: number; readonly schemaJson: string | null; readonly verifiedMs: number | null;
  readonly rejectionCode: string | null; readonly rejectedMs: number | null; readonly viewUrl: string | null; readonly revision: number;
};
const settingsSelect = (db: D1Database) => db.prepare(`SELECT enabled,dry_run AS dryRun,sync_hour AS hour,schema_json AS schemaJson,verified_ms AS verifiedMs,rejection_code AS rejectionCode,
  rejected_ms AS rejectedMs,needs_account_view_url AS viewUrl,revision FROM notion_people_settings WHERE installation_id=?`).bind(installationId);

type Counts = { created: number; updated: number; unticked: number; suggested: number };
/**
 * A run's counts. `skipped` counts members with an over-long member ID, who get no row; `codes` says why something was
 * left undone (`member_id_too_long`, `roster_truncated`, `write_rejected_notion_<status>`). `rejected` counts writes
 * Notion rejected for one row, which the run skipped. Codes and counts only, never names.
 */
export type NotionPeopleSummary = Counts & { readonly dryRun: boolean; planned: Counts | null; writes: number; skipped?: number; rejected?: number; codes?: string[] };
type Sync = {
  readonly phase: string; readonly cursor: string | null; readonly pages: number; readonly generation: number; readonly dataJson: string | null; readonly summaryJson: string | null;
  readonly nextDue: number; readonly leaseUntil: number; readonly leaseToken: string | null; readonly pendingWrite: string | null; readonly requestedMs: number | null;
  readonly startedMs: number | null; readonly finishedMs: number | null; readonly lastError: string | null; readonly failedMs: number | null; readonly failures: number;
  readonly steppedMs: number | null; readonly skippedJson: string | null; readonly labelsDate: string | null;
};
const syncSelect = (db: D1Database) => db.prepare(`SELECT phase,cursor,pages,generation,data_json AS dataJson,summary_json AS summaryJson,next_due_ms AS nextDue,lease_until_ms AS leaseUntil,
  lease_token AS leaseToken,pending_write AS pendingWrite,requested_ms AS requestedMs,started_ms AS startedMs,finished_ms AS finishedMs,last_error AS lastError,failed_ms AS failedMs,failures,stepped_ms AS steppedMs,skipped_json AS skippedJson,
  labels_date AS labelsDate FROM notion_people_sync WHERE installation_id=?`).bind(installationId);
const ensureSync = (db: D1Database) => db.prepare("INSERT INTO notion_people_sync(installation_id) VALUES (?) ON CONFLICT(installation_id) DO NOTHING").bind(installationId);

/** The copy of People. With a generation, only rows read or written in that run: anything an earlier run left is ignored. */
const rowsSelect = (db: D1Database, generation?: number) => db.prepare(`SELECT page_id AS pageId,external_id AS externalId,member_id AS memberId,name,active,account_count AS accountCount,notion_user_id AS notionUserId,
  suggested_user_id AS suggestedUserId,match_state AS matchState,labels_json AS labels FROM notion_people WHERE installation_id=?${generation === undefined ? "" : " AND scan_generation=?"} ORDER BY page_id`)
  .bind(installationId, ...generation === undefined ? [] : [generation]);
/** Active members as the roster projection lists them, without email addresses, which the sync never needs. */
const rosterSelect = (db: D1Database) => db.prepare("SELECT id,external_id AS externalId,first_name AS firstName,last_name AS lastName FROM members WHERE installation_id=? AND active=1 ORDER BY last_name,first_name,id LIMIT ?").bind(installationId, rosterLimit);
const resultRows = <T>(result: D1Result | undefined): T[] => (result?.results ?? []) as T[];
/**
 * Members a row can still belong to although the active roster does not list them (N34), for `HeldMembers`: inactive
 * members some row is bound to, and the members whose former member ID is the text of a row bound to nobody (rows an
 * older sync orphaned). One query, bounded by the copy of People; no Notion request.
 */
const heldSelect = (db: D1Database) => db.prepare(`SELECT 'inactive' AS kind,m.id AS memberId,m.external_id AS externalId,m.active,NULL AS formerId FROM members m
  WHERE m.installation_id=? AND m.active=0 AND m.id IN (SELECT p.member_id FROM notion_people p WHERE p.installation_id=? AND p.member_id IS NOT NULL)
  UNION ALL SELECT 'former',m.id,m.external_id,m.active,f.external_id FROM member_former_ids f JOIN members m ON m.installation_id=f.installation_id AND m.id=f.member_id
  WHERE f.installation_id=? AND f.external_id IN (SELECT trim(p.external_id) FROM notion_people p WHERE p.installation_id=? AND trim(p.external_id)<>''
    AND (p.member_id IS NULL OR NOT EXISTS(SELECT 1 FROM members x WHERE x.installation_id=p.installation_id AND x.id=p.member_id))) LIMIT ?`).bind(installationId, installationId, installationId, installationId, rosterLimit * 4);
const heldMembers = (result: D1Result | undefined): HeldMembers => {
  const inactive = new Map<string, HeldMember>(); const formerIds = new Map<string, HeldMember>();
  for (const row of resultRows<{ kind: string; memberId: string; externalId: string | null; active: number; formerId: string | null }>(result)) {
    const member = { memberId: row.memberId, externalId: String(row.externalId ?? ""), active: Number(row.active) === 1 };
    if (row.kind === "inactive") inactive.set(row.memberId, member); else if (row.formerId) formerIds.set(row.formerId.trim().toLowerCase(), member);
  }
  return { inactive, formerIds };
};
/**
 * The labels active members hold on the installation-local date `localDate`, archived labels left out: Core's label fold
 * (core-roster-projection.ts) done in SQL, where the latest change of each member and label decides. Only labels held
 * come back, so the Worker does no fold of its own.
 */
const rosterLabelsSelect = (db: D1Database, localDate: string) => db.prepare(`SELECT x.member_id AS memberId,l.name AS name FROM (SELECT c.member_id,c.label_id,c.action,
  ROW_NUMBER() OVER (PARTITION BY c.member_id,c.label_id ORDER BY c.effective_date DESC,c.created_at DESC,c.id DESC) AS n FROM member_label_changes c
  JOIN members m ON m.installation_id=c.installation_id AND m.id=c.member_id AND m.active=1 WHERE c.installation_id=? AND c.effective_date<=?) x
  JOIN member_labels l ON l.installation_id=? AND l.id=x.label_id AND l.active=1 WHERE x.n=1 AND x.action='add' ORDER BY x.member_id,l.name`).bind(installationId, localDate, installationId);
/** The roster with each member's labels from `rosterLabelsSelect`. */
const withLabels = (roster: readonly Member[], result: D1Result | undefined): Member[] => {
  const held = new Map<string, string[]>();
  for (const row of resultRows<{ memberId: string; name: string }>(result)) held.set(row.memberId, [...held.get(row.memberId) ?? [], row.name]);
  return roster.map((member) => ({ ...member, labels: held.get(member.id) ?? [] }));
};

type SyncFields = Partial<{
  phase: string; cursor: string | null; pages: number; generation: number; dataJson: string | null; summary: NotionPeopleSummary; nextDue: number; startedMs: number; finishedMs: number;
  lastError: string | null; failedMs: number | null; failures: number; pendingWrite: string | null; requestedMs: number | null; steppedMs: number; skippedJson: string | null; labelsDate: string | null;
}>;
const syncColumns: Readonly<Record<keyof SyncFields, string>> = {
  phase: "phase", cursor: "cursor", pages: "pages", generation: "generation", dataJson: "data_json", summary: "summary_json", nextDue: "next_due_ms", startedMs: "started_ms", finishedMs: "finished_ms",
  lastError: "last_error", failedMs: "failed_ms", failures: "failures", pendingWrite: "pending_write", requestedMs: "requested_ms", steppedMs: "stepped_ms", skippedJson: "skipped_json",
  labelsDate: "labels_date",
};
/**
 * Change the sync's row. With `token`, only while that runner still holds the lease: verifying another People database
 * resets the sync and clears the lease, so a slice still running for the old database changes nothing.
 */
function setSync(db: D1Database, fields: SyncFields, token?: string): D1Statement {
  const entries = (Object.entries(fields) as [keyof SyncFields, unknown][]).filter(([, value]) => value !== undefined);
  return db.prepare(`UPDATE notion_people_sync SET ${entries.map(([name]) => `${syncColumns[name]}=?`).join(",")} WHERE installation_id=?${token === undefined ? "" : " AND lease_token=?"}`)
    .bind(...entries.map(([name, value]) => name === "summary" ? JSON.stringify(value) : value), installationId, ...token === undefined ? [] : [token]);
}

/** True in SQL only while the given runner holds the lease, so a slice whose lease was taken adds nothing to the copy. */
const leaseHeld = "EXISTS(SELECT 1 FROM notion_people_sync s WHERE s.installation_id=? AND s.lease_token=?)";
/** True in SQL when the row just read differs from the stored one in a field its match rests on. */
const matchFieldsChanged = "notion_people.external_id IS NOT excluded.external_id OR notion_people.active IS NOT excluded.active OR notion_people.account_count IS NOT excluded.account_count OR notion_people.notion_user_id IS NOT excluded.notion_user_id";
/**
 * Store one row as just read. A row whose member ID, Active or Notion account changed stops being a match in the same
 * statement, until the end of the read decides again: nobody reading the copy meanwhile sees a match put together from
 * two reads. Only a member ID typed over in Notion also clears the row's member, so the text decides whose it is; a row
 * whose Active or Notion account was edited stays its member's (N34), also when that member's ID changed in LancerLogin
 * since the row was last written.
 */
const upsertRow = (db: D1Database, row: PeopleRow, generation: number, now: number, token: string) => db.prepare(`INSERT INTO notion_people(installation_id,page_id,external_id,name,active,account_count,notion_user_id,suggested_user_id,match_state,scan_generation,seen_ms,labels_json)
  SELECT ?,?,?,?,?,?,?,?,'unmatched',?,?,? WHERE ${leaseHeld} ON CONFLICT(installation_id,page_id) DO UPDATE SET member_id=CASE WHEN notion_people.external_id IS NOT excluded.external_id THEN NULL ELSE notion_people.member_id END,
  match_state=CASE WHEN ${matchFieldsChanged} THEN 'unmatched' ELSE notion_people.match_state END,external_id=excluded.external_id,name=excluded.name,active=excluded.active,
  account_count=excluded.account_count,notion_user_id=excluded.notion_user_id,suggested_user_id=excluded.suggested_user_id,scan_generation=excluded.scan_generation,seen_ms=excluded.seen_ms,labels_json=excluded.labels_json`)
  .bind(installationId, row.pageId, row.externalId.slice(0, maximumMemberIdLength), row.name.slice(0, 400), row.active ? 1 : 0, row.accounts.length, row.accounts.length === 1 ? row.accounts[0] : null,
    row.suggested.length === 1 ? row.suggested[0] : row.suggested.length > 1 ? "*" : null, generation, now, storedLabels(row.labels), installationId, token);

export function parseNotionPeopleSchema(json: string | null | undefined): NotionPeopleSchema | undefined {
  if (!json) return undefined;
  try {
    const schema = JSON.parse(json) as NotionPeopleSchema;
    const properties = schema?.people?.properties;
    if (!formatNotionId(schema?.people?.dataSourceId) || !properties || peopleFields.some((field) => typeof properties[field]?.id !== "string")) return undefined;
    if (properties.labels !== undefined && typeof properties.labels?.id !== "string") return undefined;
    if (schema.task !== undefined && (!formatNotionId(schema.task?.dataSourceId) || !Array.isArray(schema.task.peoplePropertyIds))) return undefined;
    return schema;
  } catch { return undefined; }
}

// ---- The connection's state, and whether the checked layout still describes it

type CoreState = { readonly status: NotionServiceStatus; readonly bindings: Readonly<Record<NotionPeopleBindingId, NotionBinding | undefined>> };
/** The connection and both bindings: one D1 read, shared by every later Notion call in this request or run. */
async function readCore(notion: NotionService): Promise<CoreState> {
  const [status, people, task] = await Promise.all([notion.status(), notion.binding("people"), notion.binding("task")]);
  return { status, bindings: { people, task } };
}
/**
 * The saved layouts describe the databases bound now, the optional task database included or left out alike, and People's
 * columns as an Admin matched them in Core's table. Matches changed since the check (or saved matches missing a column)
 * need a new check before anything is written by the old IDs. A layout verified before Core kept matches still counts.
 */
function verifiedForBindings(row: SettingsRow | null, core: CoreState): boolean {
  const schema = parseNotionPeopleSchema(row?.schemaJson);
  if (!schema || !row?.verifiedMs) return false;
  const checked: Record<NotionPeopleBindingId, string | undefined> = { people: schema.people.dataSourceId, task: schema.task?.dataSourceId };
  if (!notionPeopleBindingIds.every((id) => core.bindings[id] ? sameNotionId(checked[id], core.bindings[id]!.dataSourceId) : checked[id] === undefined)) return false;
  const matches = core.bindings.people?.columns;
  if (!matches) return true;
  // The optional labels column too: matched or unmatched since the check, the layout is checked again before labels are written by it.
  const labels = Object.hasOwn(matches, "labels") && matches.labels!.type === "multi_select" ? matches.labels! : undefined;
  const checkedLabels = schema.people.properties.labels;
  if (labels ? !checkedLabels || !sameNotionPropertyId(labels.propertyId, checkedLabels.id) : checkedLabels !== undefined) return false;
  return peopleFields.every((field) => Object.hasOwn(matches, field) && sameNotionPropertyId(matches[field]!.propertyId, schema.people.properties[field].id));
}
/** Why people matching cannot use Notion, if anything, in the order an Admin fixes it. */
function connectionProblem(row: SettingsRow | null, core: CoreState): string | undefined {
  const { status } = core;
  if (!status.saved) return "notion_not_configured";
  if (!status.readable) return "notion_unreadable";
  if (!status.enabled) return "notion_disabled";
  if (!core.bindings.people) return "people_unbound";
  if (!verifiedForBindings(row, core)) return "not_verified";
  return undefined;
}
const refusalProblem = (row: SettingsRow | null) => !row?.rejectionCode ? undefined : row.rejectionCode === "notion_401" ? "notion_token_rejected" : "notion_access_lost";

/**
 * Remember that Notion refused a call: 401, 403 or 404. `verified_ms` in the WHERE means a slow call made before an
 * Admin verified again cannot mark the new layout. A failure to write this never changes the caller's answer.
 */
async function recordRefusal(db: D1Database, row: SettingsRow | null, code: string, now: number): Promise<void> {
  if (code !== "notion_401" && code !== "notion_403" && code !== "notion_404" || !row?.verifiedMs || row.rejectionCode === code) return;
  await db.prepare("UPDATE notion_people_settings SET rejection_code=?,rejected_ms=? WHERE installation_id=? AND verified_ms=?").bind(code, now, installationId, row.verifiedMs).run().catch(() => undefined);
}
/** A Notion call worked, so whatever refused it before has passed. No write unless a refusal is recorded. */
async function clearRefusal(db: D1Database, row: SettingsRow | null): Promise<void> {
  if (!row?.rejectionCode) return;
  await db.prepare("UPDATE notion_people_settings SET rejection_code=NULL,rejected_ms=NULL WHERE installation_id=?").bind(installationId).run().catch(() => undefined);
}

// ---- The sync

const emptyCounts = (): Counts => ({ created: 0, updated: 0, unticked: 0, suggested: 0 });
const parseSummary = (json: string | null, dryRun: boolean): NotionPeopleSummary => {
  try { const summary = JSON.parse(json ?? "") as NotionPeopleSummary; if (summary && typeof summary.writes === "number") return summary; } catch { /* a fresh summary */ }
  return { ...emptyCounts(), dryRun, planned: null, writes: 0 };
};
const countKinds = (actions: readonly PeopleAction[]): Counts => ({ created: actions.filter((action) => action.kind === "create").length, updated: actions.filter((action) => action.kind === "update").length, unticked: actions.filter((action) => action.kind === "untick").length, suggested: 0 });
/**
 * A scan's working set: the names found so far and the task data source they, and the sync's cursor, came from.
 * Undefined when it belongs to another task database or cannot be read, and then the cursor is not used either.
 */
const scanData = (taskDataSourceId: string, found: Record<string, string>) => JSON.stringify({ task: taskDataSourceId, found });
function parseScan(json: string | null, taskDataSourceId: string): Record<string, string> | undefined {
  try {
    const data = JSON.parse(json ?? "null") as { task?: unknown; found?: unknown } | null;
    const found = data?.found;
    return data && sameNotionId(data.task, taskDataSourceId) && found && typeof found === "object" && !Array.isArray(found) ? found as Record<string, string> : undefined;
  } catch { return undefined; }
}
const parseSkipped = (json: string | null): string[] => {
  try { const keys = JSON.parse(json ?? "[]") as unknown; return Array.isArray(keys) ? keys.filter((key): key is string => typeof key === "string") : []; } catch { return []; }
};
/** A rejection Notion confirmed that is about one row's write: not the token, a capability, a rate limit, or a write that may have happened. */
const rowRejection = (error: unknown) => error instanceof NotionPeopleError && !error.uncertain && ["notion_400", "notion_404", "notion_409"].includes(error.code) ? error : undefined;
/**
 * The audit entry of a run that changed something in Notion, finished or not: counts and codes only, never names. The
 * counts are read from the sync's own row in the statement, so they are what was recorded, and only the runner holding
 * the lease writes it. A run that changed nothing leaves none.
 */
const auditRun = (db: D1Database, token: string, outcome: "finished" | "failed", error: string | null, now: number) => db.prepare(`INSERT INTO audit_log(id,installation_id,actor_user_id,action,target_type,target_id,metadata_json,created_at)
  SELECT ?,?,NULL,'integration.notion_people_synced','integration','notion:people',
    json_object('outcome',?,'error',?,'created',c.created,'updated',c.updated,'unticked',c.unticked,'suggested',c.suggested,'rejected',c.rejected,'skipped',c.skipped,'codes',json(c.codes)),?
  FROM (SELECT COALESCE(json_extract(summary_json,'$.created'),0) AS created,COALESCE(json_extract(summary_json,'$.updated'),0) AS updated,COALESCE(json_extract(summary_json,'$.unticked'),0) AS unticked,
    COALESCE(json_extract(summary_json,'$.suggested'),0) AS suggested,COALESCE(json_extract(summary_json,'$.rejected'),0) AS rejected,COALESCE(json_extract(summary_json,'$.skipped'),0) AS skipped,
    COALESCE(json_extract(summary_json,'$.codes'),'[]') AS codes FROM notion_people_sync WHERE installation_id=? AND lease_token=? AND json_valid(summary_json)) c
  WHERE c.created+c.updated+c.unticked+c.suggested>0`).bind(crypto.randomUUID(), installationId, outcome, error, new Date(now).toISOString(), installationId, token);

type StepContext = { readonly db: D1Database; readonly schema: NotionPeopleSchema; readonly client: PeopleNotion; readonly now: number; readonly dryRun: boolean; readonly hour: number; readonly token: string };

/** Finish the run: back to idle until the next daily hour, with the counts kept for the panel and nothing left of an earlier failure. */
async function finish(context: StepContext, summary: NotionPeopleSummary): Promise<false> {
  const { db, now } = context;
  const next = nextLocalHour(now, await timeZone(db), context.hour);
  await db.batch([
    setSync(db, { phase: "idle", cursor: null, pages: 0, dataJson: null, pendingWrite: null, skippedJson: null, labelsDate: null, summary, nextDue: next, finishedMs: now, steppedMs: now, lastError: null, failedMs: null, failures: 0, requestedMs: null }, context.token),
    auditRun(db, context.token, "finished", null, now),
  ]);
  return false;
}
const afterWrites = (context: StepContext, summary: NotionPeopleSummary) =>
  context.schema.task ? setSync(context.db, { phase: "scan", cursor: null, pages: 0, dataJson: scanData(context.schema.task.dataSourceId, {}), summary, steppedMs: context.now }, context.token).run().then(() => true) : finish(context, summary);
/**
 * Record that a Notion write is about to be sent. False when this runner no longer holds the lease, and then nothing
 * is sent. The marker is cleared in the same batch that records the write locally.
 */
const markWrite = async (context: StepContext, kind: string) =>
  (await setSync(context.db, { pendingWrite: JSON.stringify({ kind, at: context.now }) }, context.token).run()).meta?.changes === 1;

/** One step of the run, with at most two Notion requests. Returns whether the run has more to do. */
async function step(context: StepContext, current: Sync): Promise<boolean> {
  const { db, schema, client, now, dryRun, token } = context;
  // Every step records when it was taken, which is how old the copy of People is while the run is writing from it.
  const set = (fields: SyncFields) => setSync(db, { ...fields, steppedMs: now }, token);
  let sync = current;
  let summary = parseSummary(sync.summaryJson, dryRun);
  const labelled = schema.people.properties.labels !== undefined;
  if (sync.phase === "idle") {
    summary = { ...emptyCounts(), dryRun, planned: null, writes: 0 };
    // The date labels are read on is fixed for the whole run, so every step plans from the same labels.
    const labelsDate = labelled ? localDate(now, await timeZone(db)) : null;
    sync = { ...sync, phase: "read", cursor: null, pages: 0, generation: sync.generation + 1, skippedJson: null, labelsDate };
    await set({ phase: "read", cursor: null, pages: 0, generation: sync.generation, dataJson: null, pendingWrite: null, skippedJson: null, summary, startedMs: now, nextDue: 0, requestedMs: null, labelsDate }).run();
  }
  /**
   * The roster's labels when the labels column is matched: the date this run reads them on, fixed when it started. A run
   * that started before the column was matched (or before this version) fixes it now, once.
   */
  const labelsStatement = async () => {
    if (!labelled) return undefined;
    if (!sync.labelsDate) { const labelsDate = localDate(now, await timeZone(db)); await set({ labelsDate }).run(); sync = { ...sync, labelsDate }; }
    return rosterLabelsSelect(db, sync.labelsDate!);
  };

  // Two reasons to read People again before writing anything more. A write was sent but never recorded (the local batch
  // failed, or the run stopped): it may have happened, and reading adopts a row Notion created rather than sending the
  // same write twice. Or the run was away from its writes for a while (stopped, switched off, paused): people change
  // Notion meanwhile, and a plan made from the old copy could add a second row for a member or suggest an account on a
  // row that has one by now.
  if ((sync.phase === "write" || sync.phase === "suggest") && (sync.pendingWrite || now - (sync.steppedMs ?? 0) > resumeWritesWithinMs)) {
    await set({ phase: "read", cursor: null, pages: 0, dataJson: null, pendingWrite: null }).run();
    return true;
  }
  // Writes Notion rejected for one row earlier in this run. They are not planned again until the next run.
  const skippedKeys = parseSkipped(sync.skippedJson);
  /**
   * A write failed. A rejection that is about that one row is recorded with a code and skipped, so the writes ordered
   * after it still happen; anything else, and one rejection too many, fails the run as before.
   */
  const skipRejected = async (error: unknown, key: string): Promise<true> => {
    const rejection = rowRejection(error); const rejected = summary.rejected ?? 0;
    if (!rejection || rejected >= maximumRejectedWritesPerRun) throw error;
    summary = { ...summary, rejected: rejected + 1, codes: [...new Set([...(summary.codes ?? []), `write_rejected_${rejection.code}`])] };
    await set({ summary, pendingWrite: null, skippedJson: JSON.stringify([...skippedKeys, key]) }).run();
    return true;
  };

  if (sync.phase === "read") {
    const page = await client.query("people", peoplePageSize, sync.cursor ?? undefined);
    const upserts = page.results.map((result) => readPeopleRow(schema, result)).filter((row) => row.pageId).map((row) => upsertRow(db, row, sync.generation, now, token));
    if (page.next) { await db.batch([...upserts, set({ cursor: page.next, pages: sync.pages + 1 })]); return true; }
    // Every row is read: drop what an earlier run left, then decide which member each row belongs to and whether it is a match.
    const labels = dryRun ? await labelsStatement() : undefined;
    const read = await db.batch([...upserts, db.prepare("DELETE FROM notion_people WHERE installation_id=? AND scan_generation<?").bind(installationId, sync.generation), rowsSelect(db, sync.generation), rosterSelect(db), heldSelect(db), ...labels ? [labels] : []]);
    const at = upserts.length + 1;
    const stored = resultRows<StoredRow>(read[at]); const roster = labels ? withLabels(resultRows<Member>(read[at + 1]), read[at + 3]) : resultRows<Member>(read[at + 1]);
    const held = heldMembers(read[at + 2]);
    const before = new Map(stored.map((row) => [row.pageId, row]));
    // Only rows whose member or state changed are written, so a daily run of an unchanged database writes none.
    const matches = matchRows(stored, roster, held).filter((match) => { const row = before.get(match.pageId); return !row || row.memberId !== match.memberId || row.matchState !== match.matchState; });
    const skipped = overlongMembers(roster).length;
    const truncated = roster.length >= rosterLimit;
    const codes = [...skipped ? ["member_id_too_long"] : [], ...truncated ? ["roster_truncated"] : []];
    summary = { ...summary, skipped, codes, ...(dryRun ? { planned: countKinds(planPeopleWrites(stored, roster, { untick: !truncated, labels: labelled, held })) } : {}) };
    await db.batch([
      ...matches.map((match) => db.prepare("UPDATE notion_people SET member_id=?,match_state=? WHERE installation_id=? AND page_id=? AND scan_generation=?").bind(match.memberId, match.matchState, installationId, match.pageId, sync.generation)),
      set({ phase: "write", cursor: null, pages: 0, summary }),
    ]);
    return true;
  }

  if (sync.phase === "write") {
    if (dryRun) return afterWrites(context, summary);
    // One batch, so the labels cost no request of their own.
    const labels = await labelsStatement();
    const read = await db.batch([rowsSelect(db, sync.generation), rosterSelect(db), heldSelect(db), ...labels ? [labels] : []]);
    const stored = resultRows<StoredRow>(read[0]); const roster = labels ? withLabels(resultRows<Member>(read[1]), read[3]) : resultRows<Member>(read[1]);
    const held = heldMembers(read[2]);
    // A full page of members may be cut short: unticking then could mark real members inactive.
    const keyOf = (item: PeopleAction) => item.kind === "create" ? `create:${item.memberId}` : `${item.kind}:${item.pageId}`;
    const action = summary.writes < maximumWritesPerRun ? planPeopleWrites(stored, roster, { untick: roster.length < rosterLimit, labels: labelled, held }).find((item) => !skippedKeys.includes(keyOf(item))) : undefined;
    if (!action) return afterWrites(context, summary);
    if (!await markWrite(context, action.kind)) return false;
    summary = { ...summary, writes: summary.writes + 1 };
    if (action.kind === "create") {
      let pageId: string;
      try { pageId = await client.createPeopleRow(schema, { name: action.name, memberId: action.externalId, ...(action.labels ? { labels: action.labels } : {}) }); } catch (error) { return skipRejected(error, keyOf(action)); }
      summary.created++;
      await db.batch([
        db.prepare(`INSERT INTO notion_people(installation_id,page_id,external_id,member_id,name,active,account_count,match_state,scan_generation,seen_ms,labels_json) SELECT ?,?,?,?,?,1,0,'unmatched',?,?,? WHERE ${leaseHeld}
          ON CONFLICT(installation_id,page_id) DO NOTHING`).bind(installationId, pageId, action.externalId, action.memberId, action.name.slice(0, 400), sync.generation, now, storedLabels(action.labels), installationId, token),
        set({ summary, pendingWrite: null }),
      ]);
    } else if (action.kind === "update") {
      try { await client.updatePeopleRow(schema, action.pageId, { ...(action.memberId !== undefined ? { memberId: action.memberId } : {}), ...(action.name !== undefined ? { name: action.name } : {}), ...(action.active ? { active: true } : {}), ...(action.labels ? { labels: action.labels } : {}) }); } catch (error) { return skipRejected(error, keyOf(action)); }
      summary.updated++;
      await db.batch([
        // The copy takes the new member ID with the write, so the next read finds the row unchanged and keeps its member.
        db.prepare(`UPDATE notion_people SET external_id=COALESCE(?,external_id),name=COALESCE(?,name),active=CASE WHEN ? THEN 1 ELSE active END,labels_json=COALESCE(?,labels_json),
          match_state=CASE WHEN match_state<>'ambiguous' AND account_count=1 AND (? OR active=1)
            AND EXISTS(SELECT 1 FROM members m WHERE m.installation_id=notion_people.installation_id AND m.id=notion_people.member_id AND m.active=1) THEN 'matched' ELSE match_state END WHERE installation_id=? AND page_id=?`)
          .bind(action.memberId ?? null, action.name?.slice(0, 400) ?? null, action.active ? 1 : 0, storedLabels(action.labels), action.active ? 1 : 0, installationId, action.pageId),
        set({ summary, pendingWrite: null }),
      ]);
    } else {
      // With the labels column matched, a departed member's labels are cleared in the same request.
      try { await client.updatePeopleRow(schema, action.pageId, { active: false, ...(action.labels ? { labels: action.labels } : {}) }); } catch (error) { return skipRejected(error, keyOf(action)); }
      summary.unticked++;
      await db.batch([
        db.prepare("UPDATE notion_people SET active=0,labels_json=COALESCE(?,labels_json),match_state=CASE WHEN match_state='matched' THEN 'unmatched' ELSE match_state END WHERE installation_id=? AND page_id=?").bind(storedLabels(action.labels), installationId, action.pageId),
        set({ summary, pendingWrite: null }),
      ]);
    }
    return true;
  }

  if (sync.phase === "scan") {
    const task = schema.task;
    if (!task) return finish(context, summary);
    // The cursor and the names found so far belong to the task database they came from. With another one bound now,
    // both are dropped and the scan starts at that database's first page.
    const kept = parseScan(sync.dataJson, task.dataSourceId);
    const page = await client.query("task", taskPageSize, kept ? sync.cursor ?? undefined : undefined);
    const found = scanData(task.dataSourceId, mergeTaskPeople(kept ?? {}, page.results, task.peoplePropertyIds));
    const pages = (kept ? sync.pages : 0) + 1;
    await set(page.next && pages < maximumTaskPages ? { cursor: page.next, pages, dataJson: found } : { phase: "suggest", cursor: null, pages: 0, dataJson: found }).run();
    return true;
  }

  // suggest
  const names = schema.task ? parseScan(sync.dataJson, schema.task.dataSourceId) : {};
  // Names found in a task database that is no longer the one bound: scan the one that is.
  if (!names) { await set({ phase: "scan", cursor: null, pages: 0, dataJson: null }).run(); return true; }
  const suggestions = planSuggestions(resultRows<StoredRow>(await rowsSelect(db, sync.generation).all<StoredRow>()), names).filter((item) => !skippedKeys.includes(`suggest:${item.pageId}`));
  if (dryRun) return finish(context, { ...summary, planned: { ...(summary.planned ?? emptyCounts()), suggested: suggestions.length } });
  const next = summary.writes < maximumWritesPerRun ? suggestions[0] : undefined;
  if (!next) return finish(context, summary);
  if (!await markWrite(context, "suggest")) return false;
  summary = { ...summary, writes: summary.writes + 1 };
  try { await client.updatePeopleRow(schema, next.pageId, { suggested: [next.notionUserId] }); } catch (error) { return skipRejected(error, `suggest:${next.pageId}`); }
  summary = { ...summary, suggested: summary.suggested + 1 };
  await db.batch([
    db.prepare("UPDATE notion_people SET suggested_user_id=? WHERE installation_id=? AND page_id=?").bind(next.notionUserId, installationId, next.pageId),
    set({ summary, pendingWrite: null }),
  ]);
  return true;
}

const readsNotion = (phase: string) => phase === "idle" || phase === "read" || phase === "scan";
/** The code recorded for a failure that is not the Notion connection's answer. Never the error's own text. */
const internalCode = (error: unknown) => error instanceof SchedulerBudgetError ? "scheduler_budget" : error instanceof NotionPeopleError ? error.code
  : error instanceof HttpError ? `core_${error.status}` : "internal_error";

export type NotionPeopleJobDeps = {
  readonly db: D1Database; readonly notion: NotionService; readonly now: () => number;
  /** One step, answering `{ more, cursor }`, as a Durable Object slice asks; otherwise up to `cronSlices` steps. */
  readonly steps: boolean;
  /** Whether the scheduler's budget still covers this much. A step that does not fit is left for the next slice. */
  readonly fits?: (cost: PassCost) => boolean;
  readonly log?: (entry: Record<string, unknown>) => void;
};

/**
 * The `core.notion-people` job. It exits before any Notion call when people matching is switched off, the sync is not
 * due, the connection or the People database is missing, or the databases have not been verified as bound now. With
 * `steps` it does one step and answers `{ more, cursor }`; under the cron fallback it does up to `cronSlices` steps
 * while the per-invocation Notion cap and the scheduler's budget leave room. Returns counts, phases and codes only,
 * never names.
 *
 * A failed run always records why (last_error), waits longer after each failure in a row and starts again from the
 * top, where reading People finds anything an unrecorded write left. Only the scheduler's own budget error is thrown,
 * after it is recorded, so the scheduler can account for it.
 */
export async function runNotionPeopleSync(deps: NotionPeopleJobDeps): Promise<Record<string, unknown>> {
  const { db, notion } = deps;
  const now = deps.now();
  const opened = await db.batch([settingsSelect(db), syncSelect(db)]);
  const settings = resultRows<SettingsRow>(opened[0])[0] ?? null; const existing = resultRows<Sync>(opened[1])[0];
  // A run that cannot go on does not keep a write phase: whenever it comes back, it reads People before it writes.
  const parkWrites = async () => {
    if (existing && (existing.phase === "write" || existing.phase === "suggest") && existing.leaseUntil <= now) await db.prepare("UPDATE notion_people_sync SET phase='read',cursor=NULL,pages=0,data_json=NULL,pending_write=NULL WHERE installation_id=? AND phase IN ('write','suggest') AND lease_until_ms<=?").bind(installationId, now).run();
  };
  if (!settings || settings.enabled !== 1) { await parkWrites(); return { skipped: "disabled" }; }
  if (existing && existing.nextDue > now) return { skipped: "not due" };
  if (existing && existing.leaseUntil > now) return { skipped: "busy" };
  const schema = parseNotionPeopleSchema(settings.schemaJson);
  const problem = connectionProblem(settings, await readCore(notion));
  if (problem || !schema) { await parkWrites(); return { skipped: problem ?? "not_verified" }; }
  // The row must exist before any failure, or there would be nowhere to record it.
  if (!existing) await ensureSync(db).run();
  const token = crypto.randomUUID();
  const claimed = await db.batch([
    db.prepare("UPDATE notion_people_sync SET lease_until_ms=?,lease_token=? WHERE installation_id=? AND lease_until_ms<=? AND next_due_ms<=?").bind(now + leaseMs, token, installationId, now, now),
    syncSelect(db),
  ]);
  let sync = resultRows<Sync>(claimed[1])[0];
  if (claimed[0]?.meta?.changes !== 1 || !sync || sync.leaseToken !== token) return { skipped: "busy" };
  const release = () => db.prepare("UPDATE notion_people_sync SET lease_until_ms=0,lease_token=NULL WHERE installation_id=? AND lease_token=?").bind(installationId, token);
  /**
   * Give the run up: record why, wait longer after each failure in a row, and start from the top next time. What the
   * run had already changed in Notion gets its audit entry here, since no later run will count it.
   */
  const failRun = (code: string, failures: number) => db.batch([
    auditRun(db, token, "failed", code.slice(0, 60), now),
    setSync(db, { phase: "idle", cursor: null, pages: 0, dataJson: null, pendingWrite: null, skippedJson: null, labelsDate: null, requestedMs: null, nextDue: now + retryAfterFailures(failures), lastError: code.slice(0, 60), failedMs: now, failures }, token),
    release(),
  ]);

  // The last runner never released its lease: the platform stopped it part-way (a deploy, an eviction, or a step that
  // costs too much). Once is usually not the step's fault, so the run carries on; at the limit it is given up.
  let failures = sync.failures;
  if (existing?.leaseToken) {
    failures += 1;
    if (failures >= interruptedLimit) { await failRun("interrupted", failures); return { failed: "interrupted", phase: sync.phase }; }
    await setSync(db, { lastError: "interrupted", failedMs: now, failures }, token).run();
  }

  const client = new PeopleNotion(notion);
  const context: StepContext = { db, schema, client, now, dryRun: settings.dryRun === 1, hour: settings.hour, token };
  let phase = sync.phase;
  try {
    for (let run = 0; run < (deps.steps ? 1 : cronSlices) && client.remaining >= maximumRequestsPerStep; run++) {
      if (deps.fits && !deps.fits(stepCost)) break;
      // A run that starts goes straight on to its first read of People.
      phase = sync.phase === "idle" ? "read" : sync.phase;
      const more = await step(context, sync);
      if (readsNotion(phase)) await clearRefusal(db, settings);
      // The wait Notion or a Stop asked for is over and the step went through, so the panel stops showing it.
      if (sync.lastError === "notion_429" || sync.lastError === "delivery_paused") await setSync(db, { lastError: null, failedMs: null }, token).run();
      if (!more) { await release().run(); return { done: true, dryRun: context.dryRun, notionRequests: client.spent }; }
      const next = await syncSelect(db).first<Sync>();
      if (!next) { await release().run(); return { done: true, notionRequests: client.spent }; }
      sync = next;
    }
  } catch (caught) {
    const error = notionPeopleFailure(notion, caught);
    if (!error || error.code === "schema" || error.code === "validation" || error.code === "write_not_allowed") {
      // Not Notion's answer: a D1 failure, the scheduler's budget, an argument the connection refused. A write may have
      // been sent without being recorded, so the next run starts from the top and reads People before it plans anything.
      // If even this record fails, the lease expires, the pending-write marker sends the next run back to reading, and
      // the next runner counts the run as interrupted.
      const code = internalCode(error ?? caught);
      try { deps.log?.({ event: "notion_people_sync_failed", phase, code, message: caught instanceof Error ? caught.message.slice(0, 300) : "" }); } catch { /* Logging never fails the job. */ }
      await failRun(code, failures + 1).catch(() => undefined);
      if (caught instanceof SchedulerBudgetError) throw caught;
      return { failed: code, phase };
    }
    // A failure Notion confirmed (not uncertain) means nothing was written, so the marker can go.
    const marker = error.uncertain ? {} : { pendingWrite: null };
    const keepPlace = async (wait: number, extra: Record<string, unknown> = {}, place: SyncFields = {}) => {
      await db.batch([setSync(db, { nextDue: now + wait, lastError: error.code, failedMs: now, ...marker, ...place }, token), release()]);
      return { failed: error.code, phase, ...extra };
    };
    // Keep the place and wait as long as Notion asked (10 minutes at most, inside what a write phase may wait).
    if (error.code === "notion_429") {
      const wait = error.retryAfterMs && error.retryAfterMs > 0 ? error.retryAfterMs : rateLimitFallbackMs;
      return keepPlace(wait, { retryAfterMs: wait });
    }
    // A pause can last a day, so a run stopped at a write goes back to reading: it does not keep a write phase.
    if (error.code === "delivery_paused") return keepPlace(deliveryPausedRetryMs, {}, phase === "write" || phase === "suggest" ? { phase: "read", cursor: null, pages: 0, dataJson: null, pendingWrite: null } : {});
    // The connection refused before sending anything: the rest continues in the next slice.
    if (error.code === "notion_call_limit") { await db.batch([setSync(db, { pendingWrite: null }, token), release()]); return { more: true, cursor: phase }; }
    // Only codes reach the record. The next run starts from the top, so an uncertain create is found by reading, not repeated.
    await failRun(error.code, failures + 1);
    if (error.code === "notion_401" || readsNotion(phase) && (error.code === "notion_403" || error.code === "notion_404")) await recordRefusal(db, settings, error.code, now);
    return { failed: error.code, phase };
  }
  await release().run();
  return { more: true, cursor: sync.phase };
}

/**
 * Start the sync again from the top for a different People database: empty the copy, move to a new generation and
 * take the lease from any runner still working on the old database, whose later writes to the sync then change
 * nothing. The row is kept, so the generation only ever grows and an old run's rows can never pass for the new run's.
 */
const resetSyncStatements = (db: D1Database): D1Statement[] => [
  db.prepare("DELETE FROM notion_people WHERE installation_id=?").bind(installationId),
  ensureSync(db),
  db.prepare(`UPDATE notion_people_sync SET phase='idle',cursor=NULL,pages=0,data_json=NULL,summary_json=NULL,pending_write=NULL,requested_ms=NULL,generation=generation+1,next_due_ms=0,lease_until_ms=0,lease_token=NULL,
    started_ms=NULL,finished_ms=NULL,stepped_ms=NULL,skipped_json=NULL,labels_date=NULL,last_error=NULL,failed_ms=NULL,failures=0 WHERE installation_id=?`).bind(installationId),
];

// ---- Settings > Integrations > Notion > People matching. Each function is the body of one Admin route; the Worker
// checks the role and the dashboard origin and writes the audit entry. Names never appear: counts, codes and the
// databases' own names only.

export type NotionPeopleAdminDeps = { readonly db: D1Database; readonly notion: NotionService; readonly now: () => number };
export type NotionPeopleSettings = { readonly enabled: boolean; readonly dryRun: boolean; readonly syncHour: number; readonly revision: number };
export type NotionPeopleDatabase = { readonly name: string; readonly link: string; readonly verified: boolean };
export type NotionPeopleStatus = {
  readonly settings: NotionPeopleSettings;
  /** Why people matching cannot run, in the order an Admin fixes it, or null. */
  readonly problem: "notion_not_configured" | "notion_unreadable" | "notion_disabled" | "people_unbound" | "not_verified" | "notion_token_rejected" | "notion_access_lost" | null;
  readonly rejectedAt: string | null;
  readonly verifiedAt: string | null;
  readonly databases: { readonly people: NotionPeopleDatabase | null; readonly task: NotionPeopleDatabase | null };
  readonly needsAccountViewUrl: string | null;
  /** Active members by match, and People rows with a suggestion waiting for a person to confirm it. */
  readonly counts: { readonly activeMembers: number; readonly matched: number; readonly unmatched: number; readonly ambiguous: number; readonly noMemberId: number; readonly suggested: number };
  readonly sync: {
    /** `queued`: asked for and waiting for the scheduler. `running`: part-way through a run. `waiting`: part-way, holding until `nextDueAt`. */
    readonly state: "idle" | "queued" | "running" | "waiting";
    readonly phase: "read" | "write" | "scan" | "suggest" | null;
    readonly requestedAt: string | null; readonly startedAt: string | null; readonly finishedAt: string | null; readonly nextDueAt: string | null;
    readonly lastError: string | null; readonly failedAt: string | null; readonly failures: number;
    readonly summary: NotionPeopleSummary | null;
  };
};

const iso = (ms: number | null | undefined) => typeof ms === "number" && ms > 0 ? new Date(ms).toISOString() : null;
const settingsOf = (row: SettingsRow | null): NotionPeopleSettings => ({ enabled: row?.enabled === 1, dryRun: row ? row.dryRun !== 0 : true, syncHour: Number(row?.hour ?? 2), revision: Number(row?.revision ?? 0) });
const countsSelect = (db: D1Database) => db.prepare(`SELECT COUNT(*) AS activeMembers,
  COALESCE(SUM(CASE WHEN m.member_key='' THEN 1 ELSE 0 END),0) AS noMemberId,
  COALESCE(SUM(CASE WHEN m.member_key<>'' AND EXISTS(SELECT 1 FROM notion_people p WHERE p.installation_id=? AND p.external_id=m.member_key AND p.match_state='ambiguous') THEN 1 ELSE 0 END),0) AS ambiguous,
  COALESCE(SUM(CASE WHEN m.member_key<>'' AND NOT EXISTS(SELECT 1 FROM notion_people p WHERE p.installation_id=? AND p.external_id=m.member_key AND p.match_state='ambiguous')
    AND EXISTS(SELECT 1 FROM notion_people p WHERE p.installation_id=? AND p.external_id=m.member_key AND p.match_state='matched') THEN 1 ELSE 0 END),0) AS matched,
  (SELECT COUNT(*) FROM notion_people p WHERE p.installation_id=? AND p.account_count=0 AND p.suggested_user_id IS NOT NULL AND p.suggested_user_id<>'*') AS suggested
  FROM (SELECT trim(external_id) AS member_key FROM members WHERE installation_id=? AND active=1 ORDER BY last_name,first_name,id LIMIT ?) m`).bind(installationId, installationId, installationId, installationId, installationId, rosterLimit);

/** `GET /admin/integrations/notion/people`: two D1 queries, no Notion request. */
export async function notionPeopleStatus(deps: NotionPeopleAdminDeps): Promise<NotionPeopleStatus> {
  const { db } = deps; const now = deps.now();
  const [read, core] = await Promise.all([db.batch([settingsSelect(db), syncSelect(db), countsSelect(db)]), readCore(deps.notion)]);
  const row = resultRows<SettingsRow>(read[0])[0] ?? null; const sync = resultRows<Sync>(read[1])[0];
  const counted = resultRows<{ activeMembers: number; noMemberId: number; ambiguous: number; matched: number; suggested: number }>(read[2])[0];
  const activeMembers = Number(counted?.activeMembers ?? 0), noMemberId = Number(counted?.noMemberId ?? 0), ambiguous = Number(counted?.ambiguous ?? 0), matched = Number(counted?.matched ?? 0);
  const verified = verifiedForBindings(row, core);
  const database = (id: NotionPeopleBindingId): NotionPeopleDatabase | null => { const bound = core.bindings[id]; return bound ? { name: bound.name, link: notionLink(bound.databaseId), verified } : null; };
  const phase = sync && sync.phase !== "idle" ? sync.phase as "read" | "write" | "scan" | "suggest" : null;
  let summary: NotionPeopleSummary | null = null;
  try { summary = sync?.summaryJson ? JSON.parse(sync.summaryJson) as NotionPeopleSummary : null; } catch { summary = null; }
  return {
    settings: settingsOf(row),
    problem: (connectionProblem(row, core) ?? refusalProblem(row) ?? null) as NotionPeopleStatus["problem"],
    rejectedAt: iso(row?.rejectedMs), verifiedAt: verified ? iso(row?.verifiedMs) : null,
    databases: { people: database("people"), task: database("task") },
    needsAccountViewUrl: validNotionUrl(row?.viewUrl) ?? null,
    counts: { activeMembers, matched, unmatched: Math.max(0, activeMembers - noMemberId - ambiguous - matched), ambiguous, noMemberId, suggested: Number(counted?.suggested ?? 0) },
    sync: {
      state: phase ? sync!.nextDue > now ? "waiting" : "running" : sync?.requestedMs ? "queued" : "idle", phase,
      requestedAt: iso(sync?.requestedMs), startedAt: iso(sync?.startedMs), finishedAt: iso(sync?.finishedMs), nextDueAt: iso(sync?.nextDue),
      lastError: sync?.lastError ?? null, failedAt: iso(sync?.failedMs), failures: Number(sync?.failures ?? 0), summary,
    },
  };
}

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
export type NotionPeopleSettingsChange = "enabled" | "disabled" | "dry_run_on" | "dry_run_off" | "sync_hour_changed";

/**
 * `PUT /admin/integrations/notion/people/settings` with `{ revision, enabled?, dryRun?, syncHour? }`. `revision` is the
 * one the page loaded (0 before anything is saved); a save made since then answers 409 and nothing is written.
 * Returns what changed, for the audit log.
 */
export async function saveNotionPeopleSettings(deps: NotionPeopleAdminDeps, value: unknown): Promise<NotionPeopleSettingsChange[]> {
  const { db } = deps; const now = deps.now();
  if (!isObject(value)) throw new HttpError(400, "Request body must be an object");
  if (Object.keys(value).some((key) => !["revision", "enabled", "dryRun", "syncHour"].includes(key))) throw new HttpError(400, "Send only revision, enabled, dryRun and syncHour");
  if (!Number.isSafeInteger(value.revision) || Number(value.revision) < 0) throw new HttpError(400, "Send the revision this page loaded");
  for (const key of ["enabled", "dryRun"]) if (value[key] !== undefined && typeof value[key] !== "boolean") throw new HttpError(400, `${key} must be true or false`);
  if (value.syncHour !== undefined && (!Number.isSafeInteger(value.syncHour) || Number(value.syncHour) < 0 || Number(value.syncHour) > 23)) throw new HttpError(400, "Choose an hour from 0 to 23");
  const stale = () => new HttpError(409, "These settings changed since this page loaded. Review them and try again.", undefined, "notion_people_settings_changed");
  const current = settingsOf(await settingsSelect(db).first<SettingsRow>());
  if (current.revision !== Number(value.revision)) throw stale();
  const next = {
    enabled: typeof value.enabled === "boolean" ? value.enabled : current.enabled,
    dryRun: typeof value.dryRun === "boolean" ? value.dryRun : current.dryRun,
    syncHour: typeof value.syncHour === "number" ? value.syncHour : current.syncHour,
  };
  // A first save inserts revision 1, so a second first save racing it finds a row it did not load and is refused.
  const written = await db.prepare(`INSERT INTO notion_people_settings(installation_id,enabled,dry_run,sync_hour,revision,updated_at) VALUES (?,?,?,?,1,?)
    ON CONFLICT(installation_id) DO UPDATE SET enabled=excluded.enabled,dry_run=excluded.dry_run,sync_hour=excluded.sync_hour,revision=notion_people_settings.revision+1,updated_at=excluded.updated_at
    WHERE notion_people_settings.revision=?`).bind(installationId, next.enabled ? 1 : 0, next.dryRun ? 1 : 0, next.syncHour, new Date(now).toISOString(), current.revision).run();
  if (written.meta?.changes !== 1) throw stale();
  // Only an idle sync is waiting for its daily hour; one that is waiting after a failure keeps that wait.
  if (next.syncHour !== current.syncHour) {
    const due = nextLocalHour(now, await timeZone(db), next.syncHour);
    await db.prepare("UPDATE notion_people_sync SET next_due_ms=? WHERE installation_id=? AND phase='idle' AND next_due_ms>0 AND last_error IS NULL").bind(due, installationId).run();
  }
  return [
    ...(next.enabled !== current.enabled ? [next.enabled ? "enabled" as const : "disabled" as const] : []),
    ...(next.dryRun !== current.dryRun ? [next.dryRun ? "dry_run_on" as const : "dry_run_off" as const] : []),
    ...(next.syncHour !== current.syncHour ? ["sync_hour_changed" as const] : []),
  ];
}

/** How a failure reads to an Admin: an HttpError with a stable code and, when one is known, the binding to fix. */
function adminFailure(notion: NotionService, caught: unknown): never {
  const error = notionPeopleFailure(notion, caught);
  if (!error) throw caught;
  const extra = error.binding ? { binding: error.binding } : undefined;
  if (error.code === "schema") throw new HttpError(422, error.message, undefined, "schema_mismatch", extra);
  if (error.code === "notion_401") throw new HttpError(422, error.message, undefined, "notion_token_rejected", extra);
  if (error.code === "notion_403" || error.code === "notion_404") throw new HttpError(422, error.message, undefined, error.code, extra);
  if (error.code === "notion_429" || error.code === "notion_call_limit") throw new HttpError(503, error.message, undefined, "notion_rate_limited", extra);
  if (["notion_not_configured", "notion_disabled", "notion_unreadable", "notion_unbound", "delivery_paused"].includes(error.code)) throw new HttpError(409, error.message, undefined, error.code, extra);
  throw new HttpError(502, "Notion could not be reached or did not answer as expected. Try again.", undefined, "notion_unavailable", extra);
}

/**
 * `POST /admin/integrations/notion/people/verify` with `{}`: read the layout of the People database and, when one is
 * chosen, the task database (at most two Notion requests), check it and save it. A failed check saves nothing and
 * names the binding to fix. Verifying a different People database empties the copy and starts the sync from the top,
 * and a different task database restarts a run that was part-way through the old one. It also clears a recorded
 * refusal, having just read everything.
 */
export async function verifyNotionPeople(deps: NotionPeopleAdminDeps, value: unknown): Promise<void> {
  const { db } = deps; const now = deps.now();
  if (!isObject(value) || Object.keys(value).length) throw new HttpError(400, "Send an empty body. The databases are chosen above.");
  const previous = parseNotionPeopleSchema((await settingsSelect(db).first<SettingsRow>())?.schemaJson);
  let schema: NotionPeopleSchema;
  try { schema = await new PeopleNotion(deps.notion).readSchema(previous); } catch (error) { adminFailure(deps.notion, error); }
  const json = JSON.stringify(schema);
  if (json.length > 8000) throw new HttpError(422, "The databases have too many people properties to keep. Remove some from the task database.", undefined, "schema_mismatch", { binding: "task" });
  await db.batch([
    db.prepare(`INSERT INTO notion_people_settings(installation_id,schema_json,verified_ms,updated_at) VALUES (?,?,?,?)
      ON CONFLICT(installation_id) DO UPDATE SET schema_json=excluded.schema_json,verified_ms=excluded.verified_ms,rejection_code=NULL,rejected_ms=NULL,updated_at=excluded.updated_at`)
      .bind(installationId, json, now, new Date(now).toISOString()),
    ...(!sameNotionId(previous?.people.dataSourceId, schema.people.dataSourceId) ? resetSyncStatements(db) : [
      ensureSync(db),
      // A different task database: a run that is part-way through the old one starts again, and the runner still on it
      // loses its lease, so its place in the old database is never used against the new one.
      ...(previous?.task?.dataSourceId === schema.task?.dataSourceId || sameNotionId(previous?.task?.dataSourceId, schema.task?.dataSourceId) ? [] : [
        db.prepare("UPDATE notion_people_sync SET phase='idle',cursor=NULL,pages=0,data_json=NULL,pending_write=NULL,next_due_ms=0,lease_until_ms=0,lease_token=NULL WHERE installation_id=? AND phase IN ('scan','suggest')").bind(installationId),
      ]),
    ]),
  ]);
}

/** `PUT /admin/integrations/notion/people/view` with `{ url }`: the People database's "Needs a Notion account" view, or null to clear it. */
export async function saveNotionPeopleView(deps: NotionPeopleAdminDeps, value: unknown): Promise<"set" | "cleared"> {
  if (!isObject(value) || Object.keys(value).length !== 1 || !("url" in value)) throw new HttpError(400, "Send the view link only");
  const url = value.url === null || value.url === "" ? null : typeof value.url === "string" && value.url.length <= 2000 ? validNotionUrl(value.url.trim()) : undefined;
  if (url === undefined || url !== null && url.length > 2000) throw new HttpError(400, "Use the view's Notion link: https and a notion.so, notion.com or notion.site address.", undefined, "invalid_link");
  await deps.db.prepare(`INSERT INTO notion_people_settings(installation_id,needs_account_view_url,updated_at) VALUES (?,?,?)
    ON CONFLICT(installation_id) DO UPDATE SET needs_account_view_url=excluded.needs_account_view_url,updated_at=excluded.updated_at`).bind(installationId, url, new Date(deps.now()).toISOString()).run();
  return url === null ? "cleared" : "set";
}

const problemMessages: Readonly<Record<string, string>> = {
  notion_not_configured: "Connect Notion first.", notion_unreadable: "The saved Notion token can't be read. Save it again first.", notion_disabled: "Turn the Notion connection on first.",
  people_unbound: "Choose the People database first.", not_verified: "Verify the databases first.",
};

/**
 * `POST /admin/integrations/notion/people/sync` with `{}`: ask for a sync as soon as the scheduler next runs the job,
 * whatever wait a failure left. A run already under way carries on. Refused with 409 while people matching is off or
 * cannot run, so a sync is never shown as queued when nothing would start it. Returns whether a new run was queued.
 */
export async function requestNotionPeopleSync(deps: NotionPeopleAdminDeps, value: unknown): Promise<boolean> {
  const { db } = deps;
  if (!isObject(value) || Object.keys(value).length) throw new HttpError(400, "Send an empty body");
  const row = await settingsSelect(db).first<SettingsRow>();
  if (row?.enabled !== 1) throw new HttpError(409, "Turn people matching on first. The sync runs only while it is on.", undefined, "notion_people_disabled");
  const problem = connectionProblem(row, await readCore(deps.notion));
  if (problem) throw new HttpError(409, problemMessages[problem] ?? "People matching can't use Notion yet.", undefined, problem);
  const results = await db.batch([ensureSync(db), db.prepare("UPDATE notion_people_sync SET next_due_ms=0,requested_ms=? WHERE installation_id=? AND phase='idle'").bind(deps.now(), installationId)]);
  return results[1]?.meta?.changes === 1;
}
