// quick-check: covers apps/api/migrations/**
// People matching (notion-people.ts, core-notion-people-projection.ts) against real SQLite with every Core migration and
// Core's real Notion connection (module-notion.ts): matching by member ID, the writes that make People follow the
// roster, the allow-list, the task-database suggestions, the job's steps inside the scheduler's budgets, every failure
// recorded with a wait, the Admin routes, and the SDK projection. Notion is a fake at the fetch boundary; no request
// leaves the test. Every person, ID and token here is synthetic.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import worker, { type Env } from "../apps/api/src/index.ts";
import { TestD1Database } from "./fixtures/d1-database.ts";
import type { D1Database, D1Statement } from "../apps/api/src/d1-usage.ts";
import { HttpError } from "../apps/api/src/http-error.ts";
import { encryptIntegration, moduleCredentials } from "../apps/api/src/integration-crypto.ts";
import { notionCallsPerInvocation, notionIntegrationStatus, notionService, removeNotionBinding, setNotionBinding, type NotionDeps } from "../apps/api/src/module-notion.ts";
import {
  assertWritable, coreNotionCaller, coreNotionModule, cronSlices, peopleColumns, interruptedLimit, leaseMs, mapPeople, mapTask, matchRows, maximumRejectedWritesPerRun, maximumRequestsPerStep, mergeTaskPeople, normaliseName, notionPeopleStatus, NotionPeopleError,
  notionLabelName, notionLabels, peopleProperties, planPeopleWrites, planSuggestions, requestNotionPeopleSync, retryAfterFailures, retryMs, runNotionPeopleSync, saveNotionPeopleSettings, saveNotionPeopleView, verifyNotionPeople, type NotionPeopleSchema,
} from "../apps/api/src/notion-people.ts";
import { listNotionPeopleAccounts } from "../apps/api/src/core-notion-people-projection.ts";
import { createSessionCodec } from "../apps/api/src/runtime-security.ts";
import { SchedulerBudget, SchedulerBudgetError, scheduledPassLimits, scheduledSliceLimits } from "../apps/api/src/scheduler-budget.ts";
import { notionPeopleJobId, registeredCoreSchedulerJobs, schedulerPokesFor } from "../apps/api/src/worker/scheduler.ts";
import { bundledModuleRegistry, createModuleRegistry, firstPartyModules } from "../packages/shared/src/module-platform.ts";
import { checkNotionColumns, exactNotionColumns, notionProperties, suggestNotionColumns, validateNotionColumns, type NotionColumnChoices } from "../packages/shared/src/notion-columns.ts";

const secret = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const token = "ntn_synthetic_people_token_0001";
const start = Date.parse("2026-11-27T12:00:00.000Z");
const ids = {
  peopleDatabase: "33333333-3333-4333-8333-333333333333", peopleSource: "a3333333-3333-4333-8333-333333333333",
  taskDatabase: "44444444-4444-4444-8444-444444444444", taskSource: "a4444444-4444-4444-8444-444444444444",
  otherDatabase: "55555555-5555-4555-8555-555555555555", otherSource: "a5555555-5555-4555-8555-555555555555",
};
const personA = "c0000000-0000-4000-8000-00000000000a", personB = "c0000000-0000-4000-8000-00000000000b";

// ---- A fake Notion: two databases and their rows in memory, with responses shaped like Notion's.

type Call = { readonly method: string; readonly path: string; readonly body: any };
const reply = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
function peopleSource(id = ids.peopleSource, database = ids.peopleDatabase): any {
  return { object: "data_source", id, title: [{ plain_text: "Test People" }], parent: { type: "database_id", database_id: database }, properties: {
    Name: { id: "title", type: "title", title: {} }, "LancerLogin member ID": { id: "mb%3Aid", type: "rich_text", rich_text: {} },
    "Notion account": { id: "ac%3Act", type: "people", people: {} }, "Suggested account": { id: "sugg", type: "people", people: {} },
    Active: { id: "actv", type: "checkbox", checkbox: {} },
    // An extra formula for a "Needs a Notion account" view. Schema checks ignore it and nothing writes it.
    "Needs account": { id: "need", type: "formula", formula: { expression: "" } },
  } };
}
function taskSource(): any {
  return { object: "data_source", id: ids.taskSource, title: [{ plain_text: "Test Tasks" }], parent: { type: "database_id", database_id: ids.taskDatabase }, properties: {
    Task: { id: "title", type: "title", title: {} }, Owner: { id: "ownr", type: "people", people: {} },
  } };
}
const user = (id: string, name: string) => ({ object: "user", id, type: "person", name, person: { email: "never.shared@example.test" } });
/** A People row as Notion returns it. */
function peopleRow(input: { name: string; memberId: string; active?: boolean; accounts?: { id: string; name: string }[]; suggested?: { id: string; name: string }[]; source?: string; labels?: string[] }): any {
  const row = labelled(input.labels, { object: "page", id: crypto.randomUUID(), url: "https://www.notion.so/test-person", parent: { type: "data_source_id", data_source_id: input.source ?? ids.peopleSource }, properties: {
    Name: { id: "title", type: "title", title: [{ plain_text: input.name, text: { content: input.name } }] },
    "LancerLogin member ID": { id: "mb%3Aid", type: "rich_text", rich_text: input.memberId ? [{ plain_text: input.memberId, text: { content: input.memberId } }] : [] },
    "Notion account": { id: "ac%3Act", type: "people", people: (input.accounts ?? []).map((account) => user(account.id, account.name)) },
    "Suggested account": { id: "sugg", type: "people", people: (input.suggested ?? []).map((account) => user(account.id, account.name)) },
    Active: { id: "actv", type: "checkbox", checkbox: input.active ?? true },
  } });
  return row;
}
/** A People database with the optional LancerLogin labels column. */
function labelledSource(): any {
  const source = peopleSource();
  source.properties["LancerLogin labels"] = { id: "lb%3Als", type: "multi_select", multi_select: { options: [] } };
  return source;
}
/** A row with the labels column when labels are given. */
const labelled = (labels: string[] | undefined, row: any) => {
  if (labels) row.properties["LancerLogin labels"] = { id: "lb%3Als", type: "multi_select", multi_select: labels.map((name) => ({ id: `option-${name}`, name, color: "default" })) };
  return row;
};
const labelsOf = (row: any): string[] | undefined => row.properties["LancerLogin labels"]?.multi_select.map((option: any) => option.name);
function taskRow(owners: { id: string; name: string; type?: string }[]): any {
  return { object: "page", id: crypto.randomUUID(), parent: { type: "data_source_id", data_source_id: ids.taskSource }, properties: {
    Task: { id: "title", type: "title", title: [{ plain_text: "Test task" }] },
    Owner: { id: "ownr", type: "people", people: owners.map((owner) => ({ object: "user", id: owner.id, type: owner.type ?? "person", name: owner.name })) },
  } };
}
/** A written property value as Notion reads it back: text gains plain_text, people gain their user fields. */
const stored = (value: any) => ({
  ...value,
  ...(value.title ? { title: value.title.map((part: any) => ({ plain_text: part.text.content, text: part.text })) } : {}),
  ...(value.rich_text ? { rich_text: value.rich_text.map((part: any) => ({ plain_text: part.text.content, text: part.text })) } : {}),
  ...(value.people ? { people: value.people.map((person: any) => ({ object: "user", id: person.id, type: "person", name: "Test Person" })) } : {}),
});
const propertyNames = (source: any) => Object.fromEntries(Object.entries(source.properties).map(([name, property]: [string, any]) => [decodeURIComponent(property.id), name]));
// Notion's sorted-query cursors are long and opaque (214 characters when measured); the fake's are as long.
const cursorFor = (offset: number) => `cursor-${"x".repeat(200)}-${offset}`;
const offsetOf = (cursor: unknown) => typeof cursor === "string" ? Number(cursor.split("-").at(-1)) : 0;

function fakeNotion() {
  const overrides: { match: RegExp; answer: (call: Call) => Response | Promise<Response> }[] = [];
  const state = {
    calls: [] as Call[], rows: new Map<string, any[]>([[ids.peopleSource, []], [ids.taskSource, []]]), pages: new Map<string, any>(),
    sources: new Map<string, any>([[ids.peopleSource, peopleSource()], [ids.taskSource, taskSource()]]), pageSize: 100,
    /** Replace the answer to matching calls ("METHOD /path"). */
    on(match: RegExp, answer: (call: Call) => Response | Promise<Response>) { overrides.unshift({ match, answer }); },
    seed(sourceId: string, rows: any[]) { for (const row of rows) { state.rows.get(sourceId)!.push(row); state.pages.set(row.id, row); } },
  };
  const fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    assert.ok(url.startsWith("https://api.notion.com/v1/"), url);
    const path = url.slice("https://api.notion.com/v1".length);
    const call: Call = { method: init.method ?? "GET", path, body: typeof init.body === "string" ? JSON.parse(init.body) : undefined };
    state.calls.push(call);
    const line = `${call.method} ${path}`;
    const override = overrides.find((item) => item.match.test(line));
    if (override) return override.answer(call);
    if (new Headers(init.headers).get("authorization") !== `Bearer ${token}`) return reply({ object: "error", status: 401 }, 401);
    let match: RegExpMatchArray | null;
    if ((match = line.match(/^GET \/data_sources\/([0-9a-f-]{36})$/))) { const source = state.sources.get(match[1]!); return source ? reply(source) : reply({ object: "error", status: 404 }, 404); }
    if ((match = line.match(/^POST \/data_sources\/([0-9a-f-]{36})\/query$/))) {
      assert.deepEqual(call.body.sorts, [{ timestamp: "created_time", direction: "ascending" }], "rows are read oldest first, so paging is stable");
      const rows = state.rows.get(match[1]!) ?? []; const from = offsetOf(call.body.start_cursor); const size = Math.min(call.body.page_size ?? 100, state.pageSize);
      const more = from + size < rows.length;
      return reply({ object: "list", results: rows.slice(from, from + size), has_more: more, next_cursor: more ? cursorFor(from + size) : null });
    }
    if (line === "POST /pages") {
      const sourceId = call.body.parent?.data_source_id; const source = state.sources.get(sourceId);
      if (!source) return reply({ object: "error", status: 404 }, 404);
      const names = propertyNames(source); const properties: Record<string, any> = {};
      for (const [id, value] of Object.entries(call.body.properties as Record<string, any>)) {
        const name = names[decodeURIComponent(id)];
        if (!name) return reply({ object: "error", status: 400 }, 400);
        properties[name] = { id: source.properties[name].id, type: source.properties[name].type, ...stored(value) };
      }
      const page = { object: "page", id: crypto.randomUUID(), url: "https://www.notion.so/created", parent: { type: "data_source_id", data_source_id: sourceId }, properties };
      state.pages.set(page.id, page); state.rows.get(sourceId)!.push(page);
      return reply(page);
    }
    if ((match = line.match(/^GET \/pages\/([0-9a-f-]{36})$/))) { const page = state.pages.get(match[1]!); return page ? reply(page) : reply({ object: "error", status: 404 }, 404); }
    if ((match = line.match(/^PATCH \/pages\/([0-9a-f-]{36})$/))) {
      const page = state.pages.get(match[1]!);
      if (!page) return reply({ object: "error", status: 404 }, 404);
      assert.equal(call.body.in_trash, undefined, "people matching never trashes a row");
      const names = propertyNames(state.sources.get(page.parent.data_source_id));
      for (const [id, value] of Object.entries(call.body.properties as Record<string, any>)) {
        const name = names[decodeURIComponent(id)];
        if (!name) return reply({ object: "error", status: 400 }, 400);
        page.properties[name] = { ...page.properties[name], ...stored(value) };
      }
      return reply(page);
    }
    return reply({ object: "error", status: 404 }, 404);
  }) as typeof fetch;
  return Object.assign(state, { fetch });
}

/** The database with some statements made to fail, as a D1 error would, by their SQL text. */
function failingDatabase(database: D1Database, state: { fail?: (sql: string) => boolean }): D1Database {
  const originals = new WeakMap<D1Statement, { statement: D1Statement; sql: string }>();
  // `fail` answers true for a failure like D1's own, or throws the error it wants seen.
  const check = (sql: string) => { if (state.fail?.(sql)) throw new Error("D1_ERROR: simulated failure"); };
  const wrap = (statement: D1Statement, sql: string): D1Statement => {
    const wrapped: D1Statement = {
      bind: (...values) => wrap(statement.bind(...values), sql),
      first: async <T>() => { check(sql); return statement.first<T>(); }, all: async <T>() => { check(sql); return statement.all<T>(); }, run: async () => { check(sql); return statement.run(); },
    };
    originals.set(wrapped, { statement, sql });
    return wrapped;
  };
  return {
    prepare: (sql) => wrap(database.prepare(sql), sql),
    batch: async (statements) => { const found = statements.map((statement) => originals.get(statement)!); for (const item of found) check(item.sql); return database.batch(found.map((item) => item.statement)); },
  };
}

type Slice = { outcome: Record<string, any>; cost: { d1: number; external: number; notion: number } };

function setup() {
  const db = new TestD1Database();
  db.sqlite.exec(`INSERT INTO installations(id,created_at,auth_mode) VALUES('primary','2026-01-01T00:00:00.000Z','local');
    INSERT INTO organization_settings(installation_id,time_zone) VALUES('primary','America/Los_Angeles');
    INSERT INTO users(id,installation_id,local_username,role,created_at) VALUES('admin','primary','admin','admin','2026-01-01'),('operator','primary','operator','operator','2026-01-01');
    INSERT INTO platform_module_administration VALUES('primary',0,1); INSERT INTO platform_module_administration_epochs VALUES('primary',0);
    INSERT INTO platform_module_epochs VALUES('primary','attendance',1);
    INSERT INTO platform_modules(installation_id,module_id,contract_version,generation,phase,setup_version,setup_complete,deletion_cursor) VALUES('primary','attendance',1,1,'enabled',2,1,0);
    INSERT INTO members(id,installation_id,external_id,first_name,last_name,email,created_at) VALUES('m-a','primary','9001','Test Student','A','student.a@example.test','2026-01-01'),('m-b','primary','9002','Test Student','B','student.b@example.test','2026-01-01');`);
  const notion = fakeNotion();
  const d1 = { fail: undefined as ((sql: string) => boolean) | undefined };
  let now = start; let deliveryPausedUntil: number | null = null;
  const deps: NotionDeps = { db, fetch: notion.fetch, now: () => now, credentials: moduleCredentials(secret), deliveryPausedUntil: async () => deliveryPausedUntil };
  const run = (sql: string, ...values: unknown[]) => { db.sqlite.prepare(sql).run(...values as never[]); };
  const rows = <T = Record<string, any>>(sql: string, ...values: unknown[]) => db.sqlite.prepare(sql).all(...values as never[]).map((row) => ({ ...row })) as T[];
  /** What an Admin route gets: a fresh Notion service for one request. */
  const admin = () => ({ db, notion: notionService(deps, coreNotionCaller), now: () => now });
  const bind = (binding: "people" | "task", databaseId: string, dataSourceId: string) => run(`INSERT INTO notion_bindings(installation_id,module_id,binding_id,database_id,data_source_id,name,updated_at) VALUES('primary','core',?,?,?,'Test database','2026-11-27T00:00:00.000Z')
    ON CONFLICT(installation_id,module_id,binding_id) DO UPDATE SET database_id=excluded.database_id,data_source_id=excluded.data_source_id`, binding, databaseId, dataSourceId);
  /**
   * One scheduler invocation of the job under the real budget: a Durable Object slice (one step) or a cron pass. The
   * budget refuses, as the scheduler's would, any query or request past its limit.
   */
  async function slice(steps = true): Promise<Slice> {
    const budget = new SchedulerBudget(steps ? scheduledSliceLimits : scheduledPassLimits);
    // The scheduler's own opening read comes out of the same budget.
    budget.chargeD1();
    const counted = budget.database(failingDatabase(db, d1)); const before = notion.calls.length;
    const service = notionService({ ...deps, db: counted, authority: async () => budget.chargeExternal() }, coreNotionCaller);
    const outcome = await runNotionPeopleSync({ db: counted, notion: service, now: () => now, steps, fits: (cost) => budget.allows(cost) });
    assert.equal(budget.refused, 0, "the job stays inside its budget without being refused");
    return { outcome, cost: { d1: budget.d1, external: budget.external, notion: notion.calls.length - before } };
  }
  return {
    db, notion, d1, deps, run, rows, admin, bind, slice,
    advance(ms: number) { now += ms; }, now: () => now, pauseDelivery(until: number | null) { deliveryPausedUntil = until; },
    async connectNotion() {
      const encrypted = await encryptIntegration({ token }, secret);
      run("INSERT INTO notion_connection(installation_id,ciphertext,iv,enabled,checked_at,updated_at) VALUES('primary',?,?,1,'2026-11-27T00:00:00.000Z','2026-11-27T00:00:00.000Z')", encrypted.ciphertext, encrypted.iv);
    },
    /** The connection, the People database (and the task database when asked), verified through the real function. */
    async connect(withTask = false) {
      await this.connectNotion(); bind("people", ids.peopleDatabase, ids.peopleSource);
      if (withTask) bind("task", ids.taskDatabase, ids.taskSource);
      await verifyNotionPeople(admin(), {});
      notion.calls.length = 0;
    },
    settings(values: { enabled?: boolean; dryRun?: boolean }) {
      run("INSERT INTO notion_people_settings(installation_id,updated_at) VALUES('primary','2026-11-27T00:00:00.000Z') ON CONFLICT(installation_id) DO NOTHING");
      if (values.enabled !== undefined) run("UPDATE notion_people_settings SET enabled=?", values.enabled ? 1 : 0);
      if (values.dryRun !== undefined) run("UPDATE notion_people_settings SET dry_run=?", values.dryRun ? 1 : 0);
    },
    /** The job until it stops asking for more, as the scheduler would run it. */
    async runJob(steps = true, limit = 200) {
      const slices: Slice[] = [];
      for (let index = 0; index < limit; index++) { const result = await slice(steps); slices.push(result); if (!result.outcome.more) break; }
      return slices;
    },
    sync: () => rows("SELECT * FROM notion_people_sync")[0],
    status: () => notionPeopleStatus(admin()),
  };
}

const writes = (notion: ReturnType<typeof fakeNotion>) => notion.calls.filter((call) => call.method === "POST" && call.path === "/pages" || call.method === "PATCH");
const accountWritten = (notion: ReturnType<typeof fakeNotion>) => writes(notion).some((call) => Object.keys(call.body?.properties ?? {}).some((key) => decodeURIComponent(key) === "ac:ct" || key === "Notion account"));
// One step's share of a slice (scheduledSliceLimits): well inside 40 subrequests, and inside the Notion cap.
const withinBudget = (cost: Slice["cost"], label: string, steps = true) => {
  assert.ok(cost.d1 + cost.external <= (steps ? 20 : scheduledPassLimits.total - scheduledPassLimits.reserve), `${label}: ${cost.d1} D1 queries and ${cost.external} provider requests`);
  assert.ok(cost.notion <= (steps ? maximumRequestsPerStep : notionCallsPerInvocation), `${label}: ${cost.notion} Notion requests`);
  assert.equal(cost.external, cost.notion, `${label}: every Notion request is charged as a provider request`);
};
const httpError = async (work: Promise<unknown>, status: number, code?: string) => {
  await assert.rejects(work, (error: unknown) => { assert.ok(error instanceof HttpError, String(error)); assert.equal(error.status, status, error.message); if (code) assert.equal(error.code, code); return true; });
};

// ---- Pure helpers, ported from the Chores plugin's tests

test("a member matches only through one active People row with their member ID and exactly one Notion account", () => {
  const roster = [{ id: "m-a", externalId: "9001", firstName: "Test Student", lastName: "A" }, { id: "m-b", externalId: "9002", firstName: "Test Student", lastName: "B" }, { id: "m-c", externalId: "9003", firstName: "Test Student", lastName: "C" }];
  const rows = [
    { pageId: "p1", externalId: "9001", active: 1, accountCount: 1 },
    { pageId: "p2", externalId: " 9002 ", active: 1, accountCount: 0 },
    { pageId: "p3", externalId: "9003", active: 1, accountCount: 1 }, { pageId: "p4", externalId: "9003", active: 1, accountCount: 1 },
    { pageId: "p5", externalId: "", active: 1, accountCount: 1 },
    { pageId: "p6", externalId: "9999", active: 1, accountCount: 1 },
  ];
  assert.deepEqual(matchRows(rows, roster), [
    { pageId: "p1", memberId: "m-a", matchState: "matched" },
    { pageId: "p2", memberId: "m-b", matchState: "unmatched" },
    { pageId: "p3", memberId: "m-c", matchState: "ambiguous" }, { pageId: "p4", memberId: "m-c", matchState: "ambiguous" },
    { pageId: "p5", memberId: null, matchState: "unmatched" },
    { pageId: "p6", memberId: null, matchState: "unmatched" },
  ]);
  // An unticked row is not a match even with an account, and two accounts are not a match either.
  assert.equal(matchRows([{ pageId: "p1", externalId: "9001", active: 0, accountCount: 1 }], roster)[0]!.matchState, "unmatched");
  assert.equal(matchRows([{ pageId: "p1", externalId: "9001", active: 1, accountCount: 2 }], roster)[0]!.matchState, "unmatched");
});

test("People follows the active roster: create, rename, re-tick and untick, never delete, and leave duplicates alone", () => {
  const roster = [{ id: "m-a", externalId: "9001", firstName: "Test Student", lastName: "A" }, { id: "m-b", externalId: "9002", firstName: "Test  Student", lastName: "B" }, { id: "m-d", externalId: "9004", firstName: "Test Student", lastName: "D" }, { id: "m-e", externalId: "9005", firstName: "Test Student", lastName: "E" }];
  const rows = [
    { pageId: "p1", externalId: "9001", name: "Test Student A", active: 1 },
    { pageId: "p2", externalId: "9002", name: "Old Name", active: 0 },
    { pageId: "p3", externalId: "9003", name: "Test Student C", active: 1 },
    { pageId: "p5", externalId: "9005", name: "x", active: 1 }, { pageId: "p6", externalId: "9005", name: "y", active: 1 },
    { pageId: "p7", externalId: "", name: "No ID", active: 1 },
  ];
  assert.deepEqual(planPeopleWrites(rows, roster), [
    { kind: "update", pageId: "p2", name: "Test Student B", active: true },
    { kind: "create", memberId: "m-d", externalId: "9004", name: "Test Student D" },
    { kind: "untick", pageId: "p3" },
  ]);
  // A roster that may be cut short unticks nobody.
  assert.equal(planPeopleWrites(rows, roster, { untick: false }).some((action) => action.kind === "untick"), false);
});

test("a suggestion needs a unique name on both sides, an empty Notion account and an account nobody has yet", () => {
  let found = mergeTaskPeople({}, [taskRow([{ id: personA, name: "Test Student A" }, { id: personB, name: "Test Student B" }, { id: "b1000000-0000-4000-8000-000000000000", name: "Bot", type: "bot" }])], ["ownr"]);
  found = mergeTaskPeople(found, [taskRow([{ id: "c0000000-0000-4000-8000-0000000000ff", name: "test student b" }])], ["ownr"]);
  assert.deepEqual(found, { [normaliseName("Test Student A")]: personA, [normaliseName("Test Student B")]: "*" });
  assert.equal(normaliseName("  Tést-Student   Á "), "test student a");
  const rows = [
    { pageId: "p1", externalId: "9001", name: "Test Student A", active: 1, accountCount: 0, notionUserId: null, suggestedUserId: null },
    { pageId: "p2", externalId: "9002", name: "Test Student B", active: 1, accountCount: 0, notionUserId: null, suggestedUserId: null },
  ];
  assert.deepEqual(planSuggestions(rows, found), [{ pageId: "p1", notionUserId: personA }]);
  assert.deepEqual(planSuggestions([{ ...rows[0]!, accountCount: 1, notionUserId: "someone" }], found), []);
  assert.deepEqual(planSuggestions([{ ...rows[0]!, suggestedUserId: personA }], found), []);
  assert.deepEqual(planSuggestions([{ ...rows[0]!, suggestedUserId: "*" }], found), [], "a person suggested several: left alone");
  assert.deepEqual(planSuggestions([rows[0]!, { ...rows[0]!, pageId: "p9", externalId: "9009" }], found), [], "two rows with one name");
  assert.deepEqual(planSuggestions([rows[0]!, { ...rows[1]!, name: "Someone Else", accountCount: 1, notionUserId: personA }], found), [], "the account is already someone's");
});

/** Core's column check of a People database as `services.notion.columns()` answers it, from exact names only. */
function columnCheck(source: any, choices?: NotionColumnChoices) {
  const properties = notionProperties(source);
  const picked = choices ?? Object.fromEntries(Object.entries(exactNotionColumns(peopleColumns, properties)).map(([id, hit]) => [id, hit.propertyId ? { propertyId: hit.propertyId } : {}]));
  const { matches, problems } = checkNotionColumns(peopleColumns, properties, picked);
  return { matches, messages: problems.map((problem) => `${problem.column}:${problem.code}`), source };
}

test("People declares its columns for Core's table, guessed from usual names and aliases", () => {
  validateNotionColumns(peopleColumns, ["task"]);
  assert.deepEqual(peopleColumns.map((column) => [column.id, column.label, column.types, column.required]), [
    ["name", "Name", ["title"], true], ["memberId", "LancerLogin member ID", ["rich_text"], true], ["account", "Notion account", ["people"], true],
    ["suggested", "Suggested account", ["people"], true], ["active", "Active", ["checkbox"], true], ["labels", "LancerLogin labels", ["multi_select"], false],
  ]);
  const people = coreNotionModule.notion.bindings.find((binding) => binding.id === "people")!;
  const task = coreNotionModule.notion.bindings.find((binding) => binding.id === "task")!;
  assert.equal(people.columns, peopleColumns);
  assert.equal("columns" in task, false, "the task database needs any person property, which columns can't say");
  // A database whose columns have other names: the table guesses each from a loose name or an alias.
  const renamed = { id: ids.peopleSource, properties: {
    "Full name": { id: "title", type: "title", title: {} }, "Member id": { id: "mb%3Aid", type: "rich_text", rich_text: {} },
    "Notion user": { id: "ac%3Act", type: "people", people: {} }, Suggestion: { id: "sugg", type: "people", people: {} }, active: { id: "actv", type: "checkbox", checkbox: {} },
  } };
  const suggested = suggestNotionColumns(peopleColumns, notionProperties(renamed));
  assert.deepEqual(Object.fromEntries(Object.entries(suggested).map(([id, hit]) => [id, [hit.propertyId, hit.reason]])), {
    name: ["title", "only"], memberId: ["mb%3Aid", "alias"], account: ["ac%3Act", "alias"], suggested: ["sugg", "alias"], active: ["actv", "similar"], labels: [undefined, undefined],
  });
});

test("the layout check names what is missing, and the allow-list refuses Notion account before anything is sent", () => {
  const schema: NotionPeopleSchema = { people: mapPeople(columnCheck(peopleSource()), ids.peopleDatabase, "Test People") };
  assert.deepEqual(Object.keys(schema.people.properties).sort(), ["account", "active", "memberId", "name", "suggested"]);
  assert.deepEqual([schema.people.dataSourceId, schema.people.name, schema.people.properties.memberId], [ids.peopleSource, "Test People", { id: "mb%3Aid", type: "rich_text" }]);
  const missing = peopleSource(); delete missing.properties["Suggested account"];
  assert.throws(() => mapPeople(columnCheck(missing), ids.peopleDatabase), (error: unknown) => error instanceof NotionPeopleError && error.code === "schema" && /suggested:unmatched/.test(error.message));
  const wrongType = peopleSource(); wrongType.properties.Active.type = "select";
  assert.throws(() => mapPeople(columnCheck(wrongType), ids.peopleDatabase), /active:unmatched/);
  // An Admin's choices may match any columns, but never one column twice: Notion account can't double as Suggested account.
  const twice = columnCheck(peopleSource(), { name: { propertyId: "title" }, memberId: { propertyId: "mb%3Aid" }, account: { propertyId: "ac%3Act" }, suggested: { propertyId: "ac%3Act" }, active: { propertyId: "actv" } });
  assert.throws(() => mapPeople(twice, ids.peopleDatabase), /suggested:duplicate/);
  // A check that reports no problem but lacks a column is still refused.
  assert.throws(() => mapPeople({ ...columnCheck(peopleSource()), matches: {} }, ids.peopleDatabase), /choose a column for Name/);
  assert.throws(() => mapTask({ id: ids.taskSource, properties: { Task: { id: "title", type: "title" } } }, ids.taskDatabase), /at least one people property/);
  assert.deepEqual(mapTask(taskSource(), ids.taskDatabase).peoplePropertyIds, ["ownr"]);

  // Every value people matching can write, and nothing else.
  const all = peopleProperties(schema, { name: "Test Student A", memberId: "9001", active: true, suggested: [personA] });
  assert.deepEqual(Object.keys(all).sort(), ["actv", "mb%3Aid", "sugg", "title"]);
  assertWritable(schema, all);
  const refused = (properties: Record<string, unknown>) => assert.throws(() => assertWritable(schema, properties), (error: unknown) => error instanceof NotionPeopleError && error.code === "write_not_allowed");
  // The account property by its ID, encoded or plain, by its name, alone or beside an allowed one; and anything unknown.
  refused({ "ac%3Act": { people: [{ id: personA }] } }); refused({ "ac:ct": { people: [] } }); refused({ "Notion account": { people: [] } });
  refused({ title: { title: [] }, "ac%3Act": { people: [] } }); refused({ need: { formula: {} } }); refused({});
});

test("Core's Notion bindings are its own: `core` is no module's ID, and the Notion settings list and store them like any other", async () => {
  assert.throws(() => createModuleRegistry([...firstPartyModules, { ...firstPartyModules[0]!, id: "core" }]), /Invalid module definition/);
  assert.equal(bundledModuleRegistry.get("core"), undefined, "Core is not a module: no lifecycle, no cleanup, no listing");
  const t = setup(); await t.connectNotion();
  const callers = [coreNotionModule, ...bundledModuleRegistry.modules];
  const listed = (await notionIntegrationStatus(t.deps, callers)).bindings.filter((binding) => binding.moduleId === "core");
  assert.deepEqual(listed.map((binding) => [binding.moduleLabel, binding.id, binding.label, binding.required, binding.bound, binding.operations]), [
    ["People matching", "people", "People database", true, false, ["retrieve", "query", "pages.create", "pages.update"]],
    // The page adds "(optional)" itself, so the label must not.
    ["People matching", "task", "Task database", false, false, ["retrieve", "query"]],
  ]);
  t.notion.on(/^GET \/databases\//, () => reply({ object: "database", id: ids.peopleDatabase, data_sources: [{ id: ids.peopleSource, name: "Test People" }] }));
  assert.deepEqual(await setNotionBinding(t.deps, callers, "core", "people", { database: ids.peopleDatabase }), { bound: true });
  assert.deepEqual(t.rows("SELECT module_id,binding_id,data_source_id,name FROM notion_bindings"), [{ module_id: "core", binding_id: "people", data_source_id: ids.peopleSource, name: "Test People" }]);
  await httpError(setNotionBinding(t.deps, callers, "core", "orders", { database: ids.peopleDatabase }), 404);
  await httpError(setNotionBinding(t.deps, bundledModuleRegistry.modules, "core", "people", { database: ids.peopleDatabase }), 404);
  // The service refuses what Core did not declare for itself: no trash, no comments, no users.
  const service = notionService(t.deps, coreNotionCaller);
  assert.deepEqual((await service.status()).bindings, [{ id: "people", required: true, bound: true }, { id: "task", required: false, bound: false }]);
  await assert.rejects(service.trashPage("people", crypto.randomUUID()), /did not declare/);
  await assert.rejects(service.createComment("people", crypto.randomUUID(), { richText: [{ text: { content: "x" } }] }), /did not declare/);
  await assert.rejects(service.users.list(), /did not declare/);
  await assert.rejects(service.createPage("task", { properties: { title: {} } }), /did not declare/);
  assert.equal(await removeNotionBinding(t.deps, "core", "people"), true);
});

// ---- The sync

test("the job makes no Notion request while people matching is off, Notion is not connected, or the databases are not verified as bound", async () => {
  const t = setup();
  assert.deepEqual((await t.slice()).outcome, { skipped: "disabled" });
  t.settings({ enabled: true, dryRun: false });
  assert.deepEqual((await t.slice()).outcome, { skipped: "notion_not_configured" });
  await t.connectNotion();
  assert.deepEqual((await t.slice()).outcome, { skipped: "people_unbound" });
  t.bind("people", ids.peopleDatabase, ids.peopleSource);
  assert.deepEqual((await t.slice()).outcome, { skipped: "not_verified" });
  await verifyNotionPeople(t.admin(), {}); t.notion.calls.length = 0;
  // The People binding now points somewhere the layout was not checked against.
  t.bind("people", ids.otherDatabase, ids.otherSource);
  assert.deepEqual((await t.slice()).outcome, { skipped: "not_verified" });
  // So does a task database chosen after verifying.
  t.bind("people", ids.peopleDatabase, ids.peopleSource); t.bind("task", ids.taskDatabase, ids.taskSource);
  assert.deepEqual((await t.slice()).outcome, { skipped: "not_verified" });
  t.run("UPDATE notion_connection SET enabled=0");
  assert.deepEqual((await t.slice()).outcome, { skipped: "notion_disabled" });
  assert.equal(t.notion.calls.length, 0);
  // A switched-off or not-due job costs one D1 query beyond the scheduler's own.
  t.settings({ enabled: false });
  assert.equal((await t.slice()).cost.d1, 2);
});

test("a sync creates rows for members without one, fixes names, unticks departed members, never writes Notion account, within slice budgets", async () => {
  const t = setup(); await t.connect(); t.settings({ enabled: true, dryRun: false });
  const kept = peopleRow({ name: "Old Name", memberId: "9001", active: true, accounts: [{ id: personA, name: "Test Student A" }] });
  const departed = peopleRow({ name: "Test Student Z", memberId: "9099", active: true, accounts: [{ id: personB, name: "Test Student Z" }] });
  t.notion.seed(ids.peopleSource, [kept, departed]);
  const slices = await t.runJob(true);
  assert.equal(slices.at(-1)!.outcome.done, true, JSON.stringify(slices.at(-1)!.outcome));
  slices.forEach((slice, index) => withinBudget(slice.cost, `slice ${index}`));
  assert.ok(slices.slice(0, -1).every((slice) => slice.outcome.more === true && ["read", "write", "scan", "suggest"].includes(slice.outcome.cursor)), "each step answers { more, cursor }");

  const people = t.notion.rows.get(ids.peopleSource)!;
  assert.equal(people.length, 3, "one row created, none deleted");
  const created = people[2]!;
  assert.equal(created.properties.Name.title[0].plain_text, "Test Student B");
  assert.equal(created.properties["LancerLogin member ID"].rich_text[0].plain_text, "9002");
  assert.equal(created.properties.Active.checkbox, true);
  assert.equal(created.properties["Notion account"], undefined, "created without Notion account");
  assert.equal(kept.properties.Name.title[0].plain_text, "Test Student A");
  assert.equal(departed.properties.Active.checkbox, false);
  assert.equal(accountWritten(t.notion), false, "Notion account is never written");
  assert.equal(kept.properties["Notion account"].people[0].id, personA, "the account column came back untouched");

  assert.deepEqual(t.rows("SELECT external_id AS externalId,match_state AS state,member_id AS memberId,notion_user_id AS account FROM notion_people ORDER BY external_id"),
    [{ externalId: "9001", state: "matched", memberId: "m-a", account: personA }, { externalId: "9002", state: "unmatched", memberId: "m-b", account: null }, { externalId: "9099", state: "unmatched", memberId: null, account: personB }]);
  // Nothing names a person in the job's answers, the sync's record or the audit entry.
  const audit = t.rows("SELECT actor_user_id,target_id,metadata_json FROM audit_log WHERE action='integration.notion_people_synced'");
  assert.deepEqual(audit.map((row) => [row.actor_user_id, row.target_id, JSON.parse(row.metadata_json)]), [[null, "notion:people", { outcome: "finished", error: null, created: 1, updated: 1, unticked: 1, suggested: 0, rejected: 0, skipped: 0, codes: [] }]]);
  assert.doesNotMatch(JSON.stringify(slices.map((slice) => slice.outcome)) + JSON.stringify(t.rows("SELECT summary_json,data_json,last_error FROM notion_people_sync")) + JSON.stringify(audit), /Test Student|9001|9002|example\.test/);
  // The next run is the next 02:00 in the installation's time zone (Los Angeles, UTC-8 in November).
  const sync = t.sync();
  assert.deepEqual([sync.phase, sync.lease_token, sync.last_error, sync.failures, sync.cursor], ["idle", null, null, 0, null]);
  assert.equal(new Date(sync.next_due_ms).toISOString(), "2026-11-28T10:00:00.000Z");
  assert.deepEqual((await t.slice()).outcome, { skipped: "not due" });

  // A second run writes nothing new, in Notion or (beyond the rows it read) locally, and leaves no audit entry.
  t.run("UPDATE notion_people_sync SET next_due_ms=0"); t.notion.calls.length = 0;
  assert.equal((await t.runJob(true)).at(-1)!.outcome.done, true);
  assert.equal(writes(t.notion).length, 0);
  assert.equal(t.rows("SELECT 1 FROM audit_log WHERE action='integration.notion_people_synced'").length, 1);
});

test("the cron fallback does several steps in one pass, inside the pass budget and the Notion cap, and finishes the same", async () => {
  const t = setup(); await t.connect(); t.settings({ enabled: true, dryRun: false });
  for (let index = 3; index <= 9; index++) t.run("INSERT INTO members(id,installation_id,external_id,first_name,last_name,created_at) VALUES (?,'primary',?,'Test Student',?,'2026-01-01')", `m-${index}`, String(9000 + index), String.fromCharCode(64 + index));
  t.notion.seed(ids.peopleSource, Array.from({ length: 6 }, (_, index) => peopleRow({ name: `Wrong ${index}`, memberId: String(9001 + index), active: false })));
  const slices = await t.runJob(false);
  assert.equal(slices.at(-1)!.outcome.done, true);
  slices.forEach((slice, index) => withinBudget(slice.cost, `cron pass ${index}`, false));
  assert.ok(slices.some((slice) => slice.cost.notion > maximumRequestsPerStep), "some passes did more than one step");
  assert.ok(slices.every((slice) => slice.cost.notion <= cronSlices * maximumRequestsPerStep));
  assert.equal(t.notion.rows.get(ids.peopleSource)!.length, 9);
  assert.equal(accountWritten(t.notion), false);
});

test("People is read 25 rows a request with Notion's long cursors, and an update to a row read in an earlier slice pays the page check", async () => {
  const t = setup(); await t.connect(); t.settings({ enabled: true, dryRun: false });
  t.notion.seed(ids.peopleSource, [peopleRow({ name: "Old Name", memberId: "9001" }), ...Array.from({ length: 60 }, (_, index) => peopleRow({ name: `Test Former ${index}`, memberId: "", active: false }))]);
  const slices = await t.runJob(true);
  assert.equal(slices.at(-1)!.outcome.done, true, JSON.stringify(slices.at(-1)!.outcome));
  const queries = t.notion.calls.filter((call) => call.path.endsWith("/query"));
  assert.deepEqual(queries.map((call) => call.body.page_size), [25, 25, 25]);
  assert.equal(queries[1]!.body.start_cursor.length > 200, true, "a cursor far longer than a scheduler cursor is kept in the sync's own row");
  const patch = t.notion.calls.findIndex((call) => call.method === "PATCH");
  assert.ok(patch > 0); assert.equal(t.notion.calls[patch - 1]!.method, "GET", "the connection read the page to check its database first");
  assert.equal(t.rows("SELECT COUNT(*) AS n FROM notion_people")[0]!.n, 62);
  assert.equal(t.rows("SELECT 1 FROM audit_log WHERE action='integration.notion_refused'").length, 0);
});

test("dry-run reads People and counts what it would write, and writes nothing", async () => {
  const t = setup(); await t.connect(true); t.settings({ enabled: true });
  assert.equal(t.rows("SELECT dry_run FROM notion_people_settings")[0]!.dry_run, 1, "people matching starts in dry-run");
  t.notion.seed(ids.peopleSource, [peopleRow({ name: "Old Name", memberId: "9001" }), peopleRow({ name: "Test Student B", memberId: "9002" })]);
  t.notion.seed(ids.taskSource, [taskRow([{ id: personB, name: "Test Student B" }])]);
  const slices = await t.runJob(true);
  assert.equal(slices.at(-1)!.outcome.dryRun, true);
  assert.equal(writes(t.notion).length, 0);
  const summary = JSON.parse(t.sync().summary_json);
  assert.deepEqual(summary.planned, { created: 0, updated: 1, unticked: 0, suggested: 1 });
  assert.deepEqual([summary.created, summary.updated, summary.suggested, summary.dryRun], [0, 0, 0, true]);
  assert.equal(t.rows("SELECT 1 FROM audit_log WHERE action='integration.notion_people_synced'").length, 0, "a run that changed nothing in Notion leaves no audit entry");
});

test("with a task database, a unique name match writes only Suggested account, never Notion account, and is never a match", async () => {
  const t = setup(); await t.connect(true); t.settings({ enabled: true, dryRun: false });
  const row = peopleRow({ name: "Test Student A", memberId: "9001" });
  t.notion.seed(ids.peopleSource, [row, peopleRow({ name: "Test Student B", memberId: "9002", accounts: [{ id: personB, name: "Test Student B" }] })]);
  t.notion.seed(ids.taskSource, [taskRow([{ id: personA, name: "Test Student A" }, { id: personB, name: "Test Student B" }])]);
  const slices = await t.runJob(true);
  assert.equal(slices.at(-1)!.outcome.done, true);
  slices.forEach((slice, index) => withinBudget(slice.cost, `slice ${index}`));
  assert.deepEqual(row.properties["Suggested account"].people.map((person: any) => person.id), [personA]);
  assert.deepEqual(row.properties["Notion account"].people, []);
  assert.equal(accountWritten(t.notion), false);
  assert.deepEqual(t.rows("SELECT external_id,match_state,notion_user_id,suggested_user_id FROM notion_people ORDER BY external_id"), [
    { external_id: "9001", match_state: "unmatched", notion_user_id: null, suggested_user_id: personA },
    { external_id: "9002", match_state: "matched", notion_user_id: personB, suggested_user_id: null },
  ]);
  const status = await t.status();
  assert.deepEqual(status.counts, { activeMembers: 2, matched: 1, unmatched: 1, ambiguous: 0, noMemberId: 0, suggested: 1 });
  // The projection lists rows with an account: the suggestion is not one.
  assert.deepEqual(await listNotionPeopleAccounts(t.db, "primary"), [{ memberId: "m-b", externalId: "9002", name: "Test Student B", notionUserId: personB, matched: true }]);
});

test("a rate limit keeps the sync's place and waits as long as Notion asked; a paused delivery waits and reads People again before it writes", async () => {
  const t = setup(); await t.connect(); t.settings({ enabled: true, dryRun: false });
  t.notion.on(/^POST \/pages$/, () => reply({ object: "error", status: 429 }, 429, { "retry-after": "30" }));
  const last = (await t.runJob(true)).at(-1)!.outcome;
  assert.deepEqual([last.failed, last.retryAfterMs, last.phase], ["notion_429", 30_000, "write"]);
  let sync = t.sync();
  assert.deepEqual([sync.phase, sync.next_due_ms, sync.last_error, sync.failures, sync.pending_write, sync.lease_token], ["write", t.now() + 30_000, "notion_429", 0, null, null]);
  assert.deepEqual((await t.slice()).outcome, { skipped: "not due" });
  const waiting = (await t.status()).sync;
  assert.deepEqual([waiting.state, waiting.phase, waiting.lastError, waiting.nextDueAt], ["waiting", "write", "notion_429", new Date(t.now() + 30_000).toISOString()]);

  // The wait is over, but an Admin's Stop now holds outbound delivery.
  t.advance(10 * 60_000); t.run("UPDATE notion_connection SET paused_until_ms=0"); t.pauseDelivery(t.now() + 60_000);
  const paused = (await t.slice()).outcome;
  assert.equal(paused.failed, "delivery_paused");
  sync = t.sync();
  // A pause can last a day, so the run does not keep its write phase: it reads People again when delivery resumes.
  assert.deepEqual([sync.phase, sync.next_due_ms, sync.last_error, sync.pending_write], ["read", t.now() + 5 * 60_000, "delivery_paused", null]);
  assert.equal(t.notion.calls.filter((call) => call.method === "POST" && call.path === "/pages").length, 1, "nothing was sent while delivery was paused");
  // Delivery resumes: the run reads People, and the panel stops showing the wait once a step goes through.
  t.pauseDelivery(null); t.advance(5 * 60_000);
  t.notion.on(/^POST \/pages$/, (call) => { const page = peopleRow({ name: call.body.properties.title.title[0].text.content, memberId: call.body.properties["mb%3Aid"].rich_text[0].text.content }); t.notion.seed(ids.peopleSource, [page]); return reply(page); });
  assert.deepEqual((await t.slice()).outcome, { more: true, cursor: "write" });
  assert.deepEqual([t.sync().last_error, t.sync().failed_ms, (await t.status()).sync.state], [null, null, "running"]);
  assert.equal((await t.runJob(true)).at(-1)!.outcome.done, true);
  assert.equal(t.notion.rows.get(ids.peopleSource)!.length, 2);
});

test("an uncertain create is never sent again blindly: the next run reads People first and adopts the row", async () => {
  const t = setup(); await t.connect(); t.settings({ enabled: true, dryRun: false });
  t.run("UPDATE members SET active=0 WHERE id='m-b'");
  let first = true;
  t.notion.on(/^POST \/pages$/, () => {
    if (!first) throw new Error("a second create was sent");
    first = false;
    // Notion made the row, then the answer was lost.
    t.notion.seed(ids.peopleSource, [peopleRow({ name: "Test Student A", memberId: "9001" })]);
    return reply({ object: "error", status: 502 }, 502);
  });
  assert.equal((await t.runJob(true)).at(-1)!.outcome.failed, "notion_502");
  const sync = t.sync();
  assert.deepEqual([sync.phase, sync.last_error, sync.failures, sync.next_due_ms], ["idle", "notion_502", 1, t.now() + retryAfterFailures(1)]);
  t.advance(retryAfterFailures(1));
  assert.equal((await t.runJob(true)).at(-1)!.outcome.done, true);
  assert.equal(t.notion.rows.get(ids.peopleSource)!.length, 1);
  assert.deepEqual([t.sync().last_error, t.sync().failures], [null, 0], "a finished run clears what the failed one recorded");
});

test("a 403 on reading People records lost access for the Admin, and the next good run clears it", async () => {
  const t = setup(); await t.connect(); t.settings({ enabled: true });
  t.notion.on(/^POST \/data_sources\/.*\/query$/, () => reply({ object: "error", status: 403 }, 403));
  assert.equal((await t.slice()).outcome.failed, "notion_403");
  let status = await t.status();
  assert.deepEqual([status.problem, status.rejectedAt, status.sync.lastError], ["notion_access_lost", new Date(t.now()).toISOString(), "notion_403"]);
  t.notion.on(/^POST \/data_sources\/.*\/query$/, () => reply({ object: "list", results: [], has_more: false, next_cursor: null }));
  t.run("UPDATE notion_people_sync SET next_due_ms=0"); t.run("UPDATE notion_connection SET capabilities_json='{}'");
  await t.runJob(true);
  status = await t.status();
  assert.deepEqual([status.problem, status.rejectedAt, status.sync.lastError], [null, null, null]);
  // A rejected token reads differently.
  t.notion.on(/^POST \/data_sources\/.*\/query$/, () => reply({ object: "error", status: 401 }, 401));
  t.run("UPDATE notion_people_sync SET next_due_ms=0");
  assert.equal((await t.slice()).outcome.failed, "notion_401");
  assert.equal((await t.status()).problem, "notion_token_rejected");
});

test("a failure that is not Notion's answer is recorded in every phase, waits longer each time, shows on the panel, and never loops", async (context) => {
  // The defect this replaces: such a failure rethrew with nothing recorded, so the scheduler ran the same step again
  // every five minutes for good and the Admin saw nothing.
  // `again`: whether the same statement runs on the next try. After a write whose record failed, the next run finds
  // the row or the suggestion in Notion by reading, so the failing record is not attempted a second time.
  const phases: { phase: string; task: boolean; dryRun: boolean; again: boolean; fail: (sql: string) => boolean }[] = [
    // Reading: the batch that stores a page of People rows.
    { phase: "read", task: false, dryRun: false, again: true, fail: (sql) => sql.startsWith("INSERT INTO notion_people(installation_id,page_id,external_id,name") },
    // Writing: the local record of a created row.
    { phase: "write", task: false, dryRun: false, again: false, fail: (sql) => sql.startsWith("INSERT INTO notion_people(installation_id,page_id,external_id,member_id") },
    // Scanning the task database: the write of what was found.
    { phase: "scan", task: true, dryRun: true, again: true, fail: (sql) => sql.startsWith("UPDATE notion_people_sync SET") && sql.includes("data_json=?") && !sql.includes("generation=?") && !sql.includes("summary_json=?") && !sql.includes("last_error=?") },
    // Suggesting: the local record of the suggestion.
    { phase: "suggest", task: true, dryRun: false, again: false, fail: (sql) => sql.startsWith("UPDATE notion_people SET suggested_user_id=?") },
  ];
  for (const scenario of phases) await context.test(scenario.phase, async () => {
    const t = setup(); await t.connect(scenario.task); t.settings({ enabled: true, dryRun: scenario.dryRun });
    t.notion.seed(ids.peopleSource, [peopleRow({ name: "Test Student A", memberId: "9001" })]);
    t.notion.seed(ids.taskSource, [taskRow([{ id: personA, name: "Test Student A" }])]);
    let failed = 0;
    t.d1.fail = (sql) => { if (!scenario.fail(sql)) return false; failed += 1; return true; };
    const slices = await t.runJob(true);
    const last = slices.at(-1)!.outcome;
    assert.deepEqual([last.failed, last.phase], ["internal_error", scenario.phase], JSON.stringify(slices.map((slice) => slice.outcome)));
    assert.equal(failed, 1);
    // Recorded with a code, never the error's own text; back to the top, with a wait.
    let sync = t.sync();
    assert.deepEqual([sync.phase, sync.last_error, sync.failed_ms, sync.failures, sync.next_due_ms, sync.lease_token, sync.pending_write, sync.cursor],
      ["idle", "internal_error", t.now(), 1, t.now() + retryAfterFailures(1), null, null, null]);
    // The panel shows it.
    const status = (await t.status()).sync;
    assert.deepEqual([status.state, status.lastError, status.failedAt, status.failures, status.nextDueAt], ["idle", "internal_error", new Date(t.now()).toISOString(), 1, new Date(t.now() + retryAfterFailures(1)).toISOString()]);
    // It does not loop: the scheduler's next rounds send nothing to Notion and run no step until the wait is over.
    const before = t.notion.calls.length;
    for (let round = 0; round < 3; round++) { t.advance(60_000); assert.deepEqual((await t.slice()).outcome, { skipped: "not due" }); }
    assert.equal(t.notion.calls.length, before);
    t.advance(retryAfterFailures(1));
    if (scenario.again) {
      // A failure that keeps happening waits longer each time, up to an hour.
      assert.equal((await t.runJob(true)).at(-1)!.outcome.failed, "internal_error");
      sync = t.sync();
      assert.deepEqual([sync.failures, sync.next_due_ms], [2, t.now() + retryAfterFailures(2)]);
      assert.ok(retryAfterFailures(2) > retryAfterFailures(1));
      t.advance(retryAfterFailures(2));
    }
    // Once the cause is gone the next run finishes, with one row per member: the unrecorded write was found by reading.
    t.d1.fail = undefined;
    assert.equal((await t.runJob(true)).at(-1)!.outcome.done, true);
    assert.deepEqual(t.notion.rows.get(ids.peopleSource)!.map((row) => row.properties["LancerLogin member ID"].rich_text[0].plain_text).sort(), scenario.dryRun ? ["9001"] : ["9001", "9002"]);
    assert.deepEqual([t.sync().last_error, t.sync().failures], [null, 0]);
    assert.equal(accountWritten(t.notion), false);
  });
  assert.deepEqual([1, 2, 3, 4, 5, 6, 20].map(retryAfterFailures), [5 * 60_000, 10 * 60_000, 20 * 60_000, 40 * 60_000, retryMs, retryMs, retryMs]);
});

test("an argument Core's own connection refuses, such as an over-long cursor, is recorded and waits instead of retrying the same step", async () => {
  const t = setup(); await t.connect(); t.settings({ enabled: true });
  t.notion.pageSize = 1;
  t.notion.seed(ids.peopleSource, [peopleRow({ name: "Test Student A", memberId: "9001" }), peopleRow({ name: "Test Student B", memberId: "9002" })]);
  assert.deepEqual((await t.slice()).outcome, { more: true, cursor: "read" });
  // A cursor the connection will not send: longer than its bound, as a 214-character cursor once was.
  t.db.sqlite.exec("PRAGMA ignore_check_constraints=ON"); t.run("UPDATE notion_people_sync SET cursor=?", "z".repeat(2001)); t.db.sqlite.exec("PRAGMA ignore_check_constraints=OFF");
  const calls = t.notion.calls.length;
  const failed = (await t.slice()).outcome;
  assert.deepEqual([failed.failed, failed.phase], ["core_400", "read"]);
  assert.equal(t.notion.calls.length, calls, "nothing was sent");
  const sync = t.sync();
  assert.deepEqual([sync.phase, sync.cursor, sync.last_error, sync.failures, sync.next_due_ms], ["idle", null, "core_400", 1, t.now() + retryAfterFailures(1)]);
  assert.deepEqual((await t.slice()).outcome, { skipped: "not due" });
  assert.equal((await t.status()).sync.lastError, "core_400");
});

test("a run the platform stopped is counted when its lease is found, carries on once, and is given up at the limit with a wait", async () => {
  const t = setup(); await t.connect(); t.settings({ enabled: true, dryRun: false });
  assert.ok(leaseMs > cronSlices * maximumRequestsPerStep * 20_000, "the lease outlasts steps x requests x the 20 s Notion timeout");
  assert.deepEqual((await t.slice()).outcome, { more: true, cursor: "write" });
  // A slice took the lease, marked a write as about to be sent, and was stopped before it recorded anything.
  const abandon = () => t.run("UPDATE notion_people_sync SET lease_token='stopped-runner',lease_until_ms=?,pending_write='{\"kind\":\"create\"}'", t.now() + leaseMs);
  abandon();
  assert.deepEqual((await t.slice()).outcome, { skipped: "busy" });
  t.advance(leaseMs + 1);
  // Found once: the run carries on, and because a write may have been sent it reads People again first.
  assert.deepEqual((await t.slice()).outcome, { more: true, cursor: "read" });
  assert.deepEqual([t.sync().last_error, t.sync().failures, t.sync().pending_write], ["interrupted", 1, null]);
  assert.equal(writes(t.notion).length, 0);
  for (let count = 2; count < interruptedLimit; count++) { abandon(); t.advance(leaseMs + 1); assert.equal((await t.slice()).outcome.more, true); assert.equal(t.sync().failures, count); }
  // At the limit the step itself is the likely cause: the run is given up, recorded, and waits.
  abandon(); t.advance(leaseMs + 1);
  const given = (await t.slice()).outcome;
  assert.equal(given.failed, "interrupted");
  const sync = t.sync();
  assert.deepEqual([sync.phase, sync.last_error, sync.failures, sync.next_due_ms, sync.lease_token, sync.pending_write], ["idle", "interrupted", interruptedLimit, t.now() + retryAfterFailures(interruptedLimit), null, null]);
  assert.deepEqual((await t.slice()).outcome, { skipped: "not due" });
  assert.equal((await t.status()).sync.lastError, "interrupted");
});

test("the scheduler's own budget error is recorded when it can be and then thrown, so the scheduler accounts for it", async () => {
  const t = setup(); await t.connect(); t.settings({ enabled: true });
  let thrown = false;
  const database = failingDatabase(t.db, { fail: (sql) => { if (thrown || !sql.startsWith("DELETE FROM notion_people WHERE")) return false; thrown = true; throw new SchedulerBudgetError("D1 query"); } });
  await assert.rejects(runNotionPeopleSync({ db: database, notion: notionService({ ...t.deps, db: database }, coreNotionCaller), now: t.now, steps: true }), SchedulerBudgetError);
  assert.deepEqual([t.sync().phase, t.sync().last_error, t.sync().failures, t.sync().lease_token], ["idle", "scheduler_budget", 1, null]);
  // A step the budget cannot cover is not started: the job asks for another slice and nothing is recorded as a failure.
  t.run("UPDATE notion_people_sync SET next_due_ms=0,last_error=NULL,failures=0");
  const calls = t.notion.calls.length;
  const held = await runNotionPeopleSync({ db: t.db, notion: notionService(t.deps, coreNotionCaller), now: t.now, steps: true, fits: () => false });
  assert.deepEqual(held, { more: true, cursor: "idle" });
  assert.equal(t.notion.calls.length, calls);
  assert.deepEqual([t.sync().phase, t.sync().last_error, t.sync().lease_token], ["idle", null, null]);
});

test("a member ID longer than 200 characters is skipped before any Notion call, with a recorded code", async () => {
  const t = setup(); await t.connect(); t.settings({ enabled: true, dryRun: false });
  const long = "9".repeat(201);
  t.run("INSERT INTO members(id,installation_id,external_id,first_name,last_name,created_at) VALUES ('m-long','primary',?,'Test Student','L','2026-01-01')", long);
  assert.equal((await t.runJob(true)).at(-1)!.outcome.done, true);
  assert.ok(!t.notion.calls.some((call) => JSON.stringify(call.body ?? {}).includes(long.slice(0, 50))), "the long ID never reached Notion");
  assert.equal(t.notion.rows.get(ids.peopleSource)!.length, 2, "the other members still got rows");
  const summary = JSON.parse(t.sync().summary_json);
  assert.deepEqual([summary.skipped, summary.codes], [1, ["member_id_too_long"]]);
  assert.match(t.rows("SELECT metadata_json FROM audit_log WHERE action='integration.notion_people_synced'")[0]!.metadata_json, /member_id_too_long/);
});

test("a full roster page (500) may be cut short, so nobody is unticked and the run records why", async () => {
  const t = setup(); await t.connect(); t.settings({ enabled: true, dryRun: false });
  const insert = t.db.sqlite.prepare("INSERT INTO members(id,installation_id,external_id,first_name,last_name,created_at) VALUES (?,'primary',?,'Test Student',?,'2026-01-01')");
  for (let index = 3; index <= 500; index++) insert.run(`m-${index}`, String(10_000 + index), `N${index}`);
  const departed = peopleRow({ name: "Test Student Z", memberId: "9099", active: true });
  t.notion.seed(ids.peopleSource, [peopleRow({ name: "Test Student A", memberId: "9001" }), peopleRow({ name: "Test Student B", memberId: "9002" }),
    ...Array.from({ length: 498 }, (_, offset) => peopleRow({ name: `Test Student N${offset + 3}`, memberId: String(10_003 + offset) })), departed]);
  const slices = await t.runJob(true, 400);
  assert.equal(slices.at(-1)!.outcome.done, true);
  slices.forEach((slice, index) => withinBudget(slice.cost, `slice ${index}`));
  assert.equal(departed.properties.Active.checkbox, true, "not unticked");
  assert.equal(writes(t.notion).length, 0);
  assert.deepEqual(JSON.parse(t.sync().summary_json).codes, ["roster_truncated"]);
  assert.deepEqual((await t.status()).counts, { activeMembers: 500, matched: 0, unmatched: 500, ambiguous: 0, noMemberId: 0, suggested: 0 });
});

test("a runner releases only its own lease, and a slice whose lease was taken changes nothing", async () => {
  const t = setup(); await t.connect(); t.settings({ enabled: true });
  // While this runner waits on Notion, another runner takes the lease over (as after an expiry).
  t.notion.on(/^POST \/data_sources\/.*\/query$/, () => {
    t.run("UPDATE notion_people_sync SET lease_token='other-runner',lease_until_ms=?", t.now() + 120_000);
    return reply({ object: "list", results: [], has_more: false, next_cursor: null });
  });
  await t.slice();
  const lease = t.sync();
  assert.deepEqual([lease.lease_token, lease.lease_until_ms, lease.phase], ["other-runner", t.now() + 120_000, "read"], "the other runner keeps its lease, and the stale step changed nothing");
});

test("verifying a different People database keeps the sync row, moves to a new generation, and a slice still running for the old one changes nothing", async () => {
  const t = setup(); await t.connect(); t.settings({ enabled: true });
  t.notion.pageSize = 1;
  t.notion.seed(ids.peopleSource, [peopleRow({ name: "Test Student A", memberId: "9001", accounts: [{ id: personA, name: "Test Student A" }] }), peopleRow({ name: "Test Student B", memberId: "9002" })]);
  await t.slice();
  const before = t.sync().generation;
  // A second People database, and the Admin verifies it while a slice is still reading the old one.
  t.notion.sources.set(ids.otherSource, peopleSource(ids.otherSource, ids.otherDatabase)); t.notion.rows.set(ids.otherSource, []);
  let verifiedOnce = false;
  t.notion.on(new RegExp(`^POST /data_sources/${ids.peopleSource}/query$`), async () => {
    if (!verifiedOnce) { verifiedOnce = true; t.bind("people", ids.otherDatabase, ids.otherSource); await verifyNotionPeople(t.admin(), {}); }
    return reply({ object: "list", results: [peopleRow({ name: "Old Database", memberId: "9001" })], has_more: false, next_cursor: null });
  });
  await t.slice();
  const sync = t.sync();
  assert.deepEqual([sync.phase, sync.lease_token], ["idle", null], "the stale slice did not move the sync on");
  assert.ok(sync.generation > before, "the generation only grows");
  assert.equal(t.rows("SELECT COUNT(*) AS n FROM notion_people")[0]!.n, 0, "the copy of the old database is emptied at once");
  assert.deepEqual(await listNotionPeopleAccounts(t.db, "primary"), [], "verified, and nothing read from the new database yet");
  assert.equal((await t.runJob(true)).at(-1)!.outcome.done, true);
  assert.equal(t.rows("SELECT COUNT(*) AS n FROM notion_people")[0]!.n, 0, "the new database is empty, and nothing from the old one survives");
  // Verifying the same database again keeps the copy.
  t.run("INSERT INTO notion_people(installation_id,page_id,external_id,name,active,account_count,match_state,scan_generation,seen_ms) VALUES('primary',?,'9001','Test Student A',1,0,'unmatched',?,0)", crypto.randomUUID(), t.sync().generation);
  await verifyNotionPeople(t.admin(), {});
  assert.equal(t.rows("SELECT COUNT(*) AS n FROM notion_people")[0]!.n, 1);
});

test("verifying a different task database restarts a run that was part-way through the old one", async () => {
  const t = setup(); await t.connect(true); t.settings({ enabled: true });
  t.notion.pageSize = 1;
  t.notion.seed(ids.peopleSource, [peopleRow({ name: "Test Student A", memberId: "9001" })]);
  t.notion.seed(ids.taskSource, [taskRow([{ id: personA, name: "Test Student A" }]), taskRow([{ id: personB, name: "Test Student B" }])]);
  let outcome: Record<string, any> = {};
  for (let index = 0; index < 10 && !(t.sync()?.phase === "scan" && t.sync().cursor); index++) outcome = (await t.slice()).outcome;
  assert.deepEqual([outcome.more, t.sync().phase, typeof t.sync().cursor], [true, "scan", "string"]);
  const generation = t.sync().generation;
  // Another task database, with its own person property.
  const other = taskSource(); other.id = ids.otherSource; other.parent.database_id = ids.otherDatabase;
  t.notion.sources.set(ids.otherSource, other); t.notion.rows.set(ids.otherSource, []);
  t.bind("task", ids.otherDatabase, ids.otherSource);
  assert.deepEqual((await t.slice()).outcome, { skipped: "not_verified" });
  await verifyNotionPeople(t.admin(), {});
  const sync = t.sync();
  assert.deepEqual([sync.phase, sync.cursor, sync.data_json, sync.lease_token, sync.next_due_ms, sync.generation], ["idle", null, null, null, 0, generation], "the People database is the same, so its copy and generation stay");
  assert.equal(t.rows("SELECT COUNT(*) AS n FROM notion_people")[0]!.n, 1);
  t.notion.calls.length = 0;
  assert.equal((await t.runJob(true)).at(-1)!.outcome.done, true);
  assert.equal(t.notion.calls.some((call) => call.path.includes(ids.taskSource)), false, "the old task database is not read again");
  assert.equal(t.sync().last_error, null);
  // Verifying again with nothing changed leaves a run alone.
  t.run("UPDATE notion_people_sync SET phase='scan',cursor='kept'");
  await verifyNotionPeople(t.admin(), {});
  assert.deepEqual([t.sync().phase, t.sync().cursor], ["scan", "kept"]);
});

// ---- The Admin functions behind Settings > Integrations > Notion > People matching

test("settings start off and in dry-run, and a save carries the revision the page loaded", async () => {
  const t = setup();
  assert.deepEqual((await t.status()).settings, { enabled: false, dryRun: true, syncHour: 2, revision: 0 });
  assert.equal(t.rows("SELECT 1 FROM notion_people_settings").length, 0, "reading the status writes nothing");
  assert.deepEqual(await saveNotionPeopleSettings(t.admin(), { revision: 0, enabled: true }), ["enabled"]);
  assert.deepEqual((await t.status()).settings, { enabled: true, dryRun: true, syncHour: 2, revision: 1 });
  // A page that loaded before that save cannot undo it, whether it loaded revision 0 or made the first save itself.
  await httpError(saveNotionPeopleSettings(t.admin(), { revision: 0, dryRun: false }), 409, "notion_people_settings_changed");
  assert.deepEqual(await saveNotionPeopleSettings(t.admin(), { revision: 1, dryRun: false, syncHour: 5 }), ["dry_run_off", "sync_hour_changed"]);
  assert.deepEqual((await t.status()).settings, { enabled: true, dryRun: false, syncHour: 5, revision: 2 });
  assert.deepEqual(await saveNotionPeopleSettings(t.admin(), { revision: 2 }), [], "a save that changes nothing still moves the revision");
  for (const body of [{ revision: 3, syncHour: 24 }, { revision: 3, syncHour: 1.5 }, { revision: 3, enabled: "yes" }, { revision: 3, dryRun: 0 }, { revision: -1 }, { enabled: true }, { revision: 3, token: "x" }, [], "x"]) await httpError(saveNotionPeopleSettings(t.admin(), body), 400);
  assert.equal((await t.status()).settings.revision, 3);
  // Moving the hour moves the wait of a sync that is idle and waiting for its daily run, not of one waiting after a failure.
  t.run("INSERT INTO notion_people_sync(installation_id,next_due_ms) VALUES('primary',?)", t.now() + 1);
  await saveNotionPeopleSettings(t.admin(), { revision: 3, syncHour: 9 });
  assert.equal(new Date(t.sync().next_due_ms).toISOString(), "2026-11-27T17:00:00.000Z", "09:00 in Los Angeles");
  t.run("UPDATE notion_people_sync SET last_error='notion_500',next_due_ms=?", t.now() + 7);
  await saveNotionPeopleSettings(t.admin(), { revision: 4, syncHour: 10 });
  assert.equal(t.sync().next_due_ms, t.now() + 7);
});

test("verifying reads at most two databases, names the binding to fix, saves nothing on a failure and never the token", async () => {
  const t = setup();
  await httpError(verifyNotionPeople(t.admin(), {}), 409, "notion_unbound");
  await t.connectNotion(); t.bind("people", ids.peopleDatabase, ids.peopleSource); t.bind("task", ids.taskDatabase, ids.taskSource);
  await httpError(verifyNotionPeople(t.admin(), { database: ids.peopleDatabase }), 400);
  // The People database lacks a property: nothing is saved, and the failure names the binding.
  const broken = peopleSource(); delete broken.properties["LancerLogin member ID"]; t.notion.sources.set(ids.peopleSource, broken);
  await assert.rejects(verifyNotionPeople(t.admin(), {}), (error: unknown) => error instanceof HttpError && error.status === 422 && error.code === "schema_mismatch" && error.extra?.binding === "people" && /LancerLogin member ID/.test(error.message));
  t.notion.sources.set(ids.peopleSource, peopleSource());
  const noPeople = taskSource(); delete noPeople.properties.Owner; t.notion.sources.set(ids.taskSource, noPeople);
  await assert.rejects(verifyNotionPeople(t.admin(), {}), (error: unknown) => error instanceof HttpError && error.code === "schema_mismatch" && error.extra?.binding === "task");
  t.notion.sources.set(ids.taskSource, taskSource());
  t.notion.on(new RegExp(`^GET /data_sources/${ids.taskSource}$`), () => reply({ object: "error", message: "synthetic detail from Notion" }, 404));
  await assert.rejects(verifyNotionPeople(t.admin(), {}), (error: unknown) => error instanceof HttpError && error.status === 422 && error.code === "notion_404" && error.extra?.binding === "task" && !error.message.includes("synthetic detail"));
  assert.equal(t.rows("SELECT 1 FROM notion_people_settings").length, 0, "a failed check saves nothing");
  assert.equal((await t.status()).problem, "not_verified");
  // The same database for both is refused.
  t.bind("task", ids.peopleDatabase, ids.peopleSource);
  await assert.rejects(verifyNotionPeople(t.admin(), {}), (error: unknown) => error instanceof HttpError && error.code === "schema_mismatch" && error.extra?.binding === "task");
  t.run("DELETE FROM notion_bindings WHERE binding_id='task'"); t.notion.calls.length = 0;
  await verifyNotionPeople(t.admin(), {});
  assert.deepEqual(t.notion.calls.map((call) => `${call.method} ${call.path}`), [`GET /data_sources/${ids.peopleSource}`]);
  const status = await t.status();
  assert.deepEqual([status.problem, status.verifiedAt, status.databases], [null, new Date(t.now()).toISOString(), { people: { name: "Test database", link: `https://www.notion.so/${ids.peopleDatabase.replaceAll("-", "")}`, verified: true }, task: null }]);
  const saved = t.rows("SELECT schema_json,enabled,dry_run FROM notion_people_settings")[0]!;
  assert.deepEqual([saved.enabled, saved.dry_run], [0, 1], "verifying turns nothing on");
  assert.equal(JSON.parse(saved.schema_json).people.properties.account.id, "ac%3Act");
  assert.equal(JSON.stringify(t.rows("SELECT * FROM notion_people_settings")).includes(token), false);
});

test("verifying reads People through Core's column check: the IDs it verified before survive a rename, and rematched columns need a new check", async () => {
  const t = setup(); t.settings({ enabled: true, dryRun: false }); await t.connect();
  const matches = () => JSON.parse(t.rows("SELECT columns_json FROM notion_bindings WHERE binding_id='people'")[0]!.columns_json);
  assert.equal(matches().matches.memberId.propertyId, "mb%3Aid", "the first check keeps the exact-name matches by ID");
  // An installation verified before Core matched columns: no matches saved, and since then a column was renamed in Notion.
  t.run("UPDATE notion_bindings SET columns_json=NULL");
  const renamed = peopleSource(); renamed.properties["Student number"] = renamed.properties["LancerLogin member ID"]; delete renamed.properties["LancerLogin member ID"];
  t.notion.sources.set(ids.peopleSource, renamed);
  assert.equal((await t.status()).problem, null, "the verified layout still counts until something is matched differently");
  await verifyNotionPeople(t.admin(), {});
  assert.deepEqual([matches().matches.memberId.propertyId, matches().matches.memberId.name], ["mb%3Aid", "Student number"], "the ID verified before is kept, not lost to the new name");
  // Without that earlier layout, the renamed column can't be guessed and the Admin is asked to choose it.
  t.run("UPDATE notion_bindings SET columns_json=NULL"); t.run("UPDATE notion_people_settings SET schema_json=NULL");
  await assert.rejects(verifyNotionPeople(t.admin(), {}), (error: unknown) => error instanceof HttpError && error.code === "schema_mismatch" && error.extra?.binding === "people" && /Choose a column for LancerLogin member ID\./.test(error.message));

  // The Admin matches the columns in Core's table instead: Student number, and a new column for suggestions.
  const withExtra = peopleSource(); withExtra.properties["Student number"] = withExtra.properties["LancerLogin member ID"]; delete withExtra.properties["LancerLogin member ID"];
  withExtra.properties["Maybe account"] = { id: "mayb", type: "people", people: {} };
  t.notion.sources.set(ids.peopleSource, withExtra);
  t.notion.on(/^GET \/databases\//, () => reply({ object: "database", id: ids.peopleDatabase, data_sources: [{ id: ids.peopleSource, name: "Test People" }] }));
  const choices = { name: { propertyId: "title" }, memberId: { propertyId: "mb%3Aid" }, account: { propertyId: "ac%3Act" }, suggested: { propertyId: "sugg" }, active: { propertyId: "actv" } };
  await setNotionBinding(t.deps, [coreNotionModule], "core", "people", { database: ids.peopleDatabase, columns: choices });
  assert.equal((await t.status()).problem, "not_verified");
  await verifyNotionPeople(t.admin(), {});
  assert.equal((await t.status()).problem, null);
  // Matching Suggested account to another column afterwards stops the sync until the databases are checked again.
  await setNotionBinding(t.deps, [coreNotionModule], "core", "people", { database: ids.peopleDatabase, columns: { ...choices, suggested: { propertyId: "mayb" } } });
  assert.equal((await t.status()).problem, "not_verified");
  t.notion.calls.length = 0;
  assert.deepEqual((await t.slice()).outcome, { skipped: "not_verified" });
  assert.equal(t.notion.calls.length, 0, "nothing is read or written by the old IDs");
  await verifyNotionPeople(t.admin(), {});
  const saved = JSON.parse(t.rows("SELECT schema_json FROM notion_people_settings")[0]!.schema_json);
  assert.deepEqual([saved.people.properties.suggested, saved.people.properties.memberId], [{ id: "mayb", type: "people" }, { id: "mb%3Aid", type: "rich_text" }]);
  assert.equal((await t.status()).problem, null);
});

test("the view link is kept only as an https link on Notion's own hosts", async () => {
  const t = setup();
  assert.equal(await saveNotionPeopleView(t.admin(), { url: " https://www.notion.so/test-workspace/abc?v=def " }), "set");
  assert.equal((await t.status()).needsAccountViewUrl, "https://www.notion.so/test-workspace/abc?v=def");
  for (const url of ["http://www.notion.so/x", "https://notion.so.example.test/x", "https://user:pass@www.notion.so/x", "javascript:alert(1)", "notion", 7, `https://www.notion.so/${"x".repeat(2000)}`]) await httpError(saveNotionPeopleView(t.admin(), { url }), 400, "invalid_link");
  await httpError(saveNotionPeopleView(t.admin(), { url: "https://www.notion.so/x", extra: 1 }), 400);
  assert.equal((await t.status()).needsAccountViewUrl, "https://www.notion.so/test-workspace/abc?v=def");
  assert.equal(await saveNotionPeopleView(t.admin(), { url: null }), "cleared");
  assert.equal((await t.status()).needsAccountViewUrl, null);
  assert.deepEqual((await t.status()).settings, { enabled: false, dryRun: true, syncHour: 2, revision: 0 }, "saving the link leaves the settings and their revision alone");
});

test("Sync people now is refused while nothing would run it, and the panel then shows the sync queued, running with its phase, and finished", async () => {
  const t = setup();
  await httpError(requestNotionPeopleSync(t.admin(), {}), 409, "notion_people_disabled");
  t.settings({ enabled: true, dryRun: false });
  await httpError(requestNotionPeopleSync(t.admin(), {}), 409, "notion_not_configured");
  await t.connectNotion();
  await httpError(requestNotionPeopleSync(t.admin(), {}), 409, "people_unbound");
  t.bind("people", ids.peopleDatabase, ids.peopleSource);
  await httpError(requestNotionPeopleSync(t.admin(), {}), 409, "not_verified");
  await verifyNotionPeople(t.admin(), {});
  await httpError(requestNotionPeopleSync(t.admin(), { force: true }), 400);
  assert.equal((await t.status()).sync.state, "idle");
  // A first run finishes, and waits for its daily hour.
  await t.runJob(true);
  let sync = (await t.status()).sync;
  assert.deepEqual([sync.state, sync.phase, sync.finishedAt, sync.lastError, sync.summary?.created], ["idle", null, new Date(t.now()).toISOString(), null, 2]);
  assert.deepEqual((await t.slice()).outcome, { skipped: "not due" });

  t.advance(60_000);
  assert.equal(await requestNotionPeopleSync(t.admin(), {}), true);
  sync = (await t.status()).sync;
  assert.deepEqual([sync.state, sync.phase, sync.requestedAt], ["queued", null, new Date(t.now()).toISOString()]);
  // The scheduler takes it: one step in, the panel shows it running and where.
  t.advance(2_000);
  assert.deepEqual((await t.slice()).outcome, { more: true, cursor: "write" });
  sync = (await t.status()).sync;
  assert.deepEqual([sync.state, sync.phase, sync.requestedAt, sync.startedAt], ["running", "write", null, new Date(t.now()).toISOString()]);
  // Asking again while it runs queues nothing more.
  assert.equal(await requestNotionPeopleSync(t.admin(), {}), false);
  assert.equal((await t.status()).sync.state, "running");
  t.advance(3_000); await t.runJob(true);
  sync = (await t.status()).sync;
  assert.deepEqual([sync.state, sync.phase, sync.finishedAt, sync.summary?.created], ["idle", null, new Date(t.now()).toISOString(), 0]);
  // Asking after a failure starts a run at once, whatever wait the failure left.
  t.run("UPDATE notion_people_sync SET next_due_ms=?,last_error='notion_500',failures=2", t.now() + retryMs);
  assert.equal(await requestNotionPeopleSync(t.admin(), {}), true);
  assert.equal((await t.runJob(true)).at(-1)!.outcome.done, true);
});

test("the status counts active members by match and carries no member's name, ID or address", async () => {
  const t = setup(); await t.connect(true); t.settings({ enabled: true, dryRun: false });
  for (const [id, external, last] of [["m-c", "9003", "C"], ["m-d", "9004", "D"], ["m-e", "  ", "E"]]) t.run("INSERT INTO members(id,installation_id,external_id,first_name,last_name,created_at) VALUES (?,'primary',?,'Test Student',?,'2026-01-01')", id, external, last);
  t.run("INSERT INTO members(id,installation_id,external_id,first_name,last_name,active,created_at) VALUES ('m-z','primary','9099','Test Former','Z',0,'2026-01-01')");
  t.notion.seed(ids.peopleSource, [
    peopleRow({ name: "Test Student A", memberId: "9001", accounts: [{ id: personA, name: "Test Student A" }] }),
    peopleRow({ name: "Test Student B", memberId: "9002" }),
    peopleRow({ name: "Test Student C", memberId: "9003", accounts: [{ id: personB, name: "Test Student C" }] }), peopleRow({ name: "Test Student C", memberId: "9003" }),
  ]);
  t.notion.seed(ids.taskSource, [taskRow([{ id: "c0000000-0000-4000-8000-0000000000bb", name: "Test Student B" }])]);
  assert.equal((await t.runJob(true)).at(-1)!.outcome.done, true);
  const status = await t.status();
  assert.deepEqual(status.counts, { activeMembers: 5, matched: 1, unmatched: 2, ambiguous: 1, noMemberId: 1, suggested: 1 });
  assert.doesNotMatch(JSON.stringify(status), /Test Student|9001|9002|9003|example\.test|m-a/);
});

// ---- The SDK projection

test("listNotionPeopleAccounts answers from Core's copy: undefined until a People database is verified, then rows with one account", async () => {
  const t = setup();
  assert.equal(await listNotionPeopleAccounts(t.db, "primary"), undefined);
  await t.connectNotion(); t.bind("people", ids.peopleDatabase, ids.peopleSource);
  assert.equal(await listNotionPeopleAccounts(t.db, "primary"), undefined, "a chosen database is not a verified one");
  await verifyNotionPeople(t.admin(), {});
  assert.deepEqual(await listNotionPeopleAccounts(t.db, "primary"), [], "verified, with nothing read yet");
  t.settings({ enabled: true, dryRun: false });
  t.run("INSERT INTO members(id,installation_id,external_id,first_name,last_name,created_at) VALUES ('m-c','primary','9003','Test Student','C','2026-01-01'),('m-d','primary','9004','Test Student','D','2026-01-01')");
  t.notion.seed(ids.peopleSource, [
    peopleRow({ name: "Test Student A", memberId: "9001", accounts: [{ id: personA, name: "Test Student A" }] }),
    // No account, and two accounts: neither is listed.
    peopleRow({ name: "Test Student B", memberId: "9002", accounts: [{ id: personA, name: "x" }, { id: personB, name: "y" }] }),
    // Two rows with one member ID: both listed, neither matched.
    peopleRow({ name: "Test Student C", memberId: "9003", accounts: [{ id: personB, name: "Test Student C" }] }), peopleRow({ name: "Test Student C Again", memberId: "9003", accounts: [{ id: personB, name: "Test Student C" }] }),
    // Active unticked, an ID nobody has, and no ID at all.
    peopleRow({ name: "Test Student D", memberId: "9004", active: false, accounts: [{ id: "c0000000-0000-4000-8000-00000000000d", name: "Test Student D" }] }),
    peopleRow({ name: "Test Visitor", memberId: "7777", accounts: [{ id: "c0000000-0000-4000-8000-00000000000e", name: "Test Visitor" }] }),
    peopleRow({ name: "Test Mentor", memberId: "", accounts: [{ id: "c0000000-0000-4000-8000-00000000000f", name: "Test Mentor" }] }),
  ]);
  t.run("UPDATE notion_people_settings SET dry_run=1");
  assert.equal((await t.runJob(true)).at(-1)!.outcome.done, true);
  const calls = t.notion.calls.length; const reads = t.db.reads;
  const accounts = await listNotionPeopleAccounts(t.db, "primary");
  assert.equal(t.notion.calls.length, calls, "no Notion request");
  assert.deepEqual(accounts, [
    { memberId: null, externalId: "", name: "Test Mentor", notionUserId: "c0000000-0000-4000-8000-00000000000f", matched: false },
    { memberId: "m-a", externalId: "9001", name: "Test Student A", notionUserId: personA, matched: true },
    { memberId: "m-c", externalId: "9003", name: "Test Student C", notionUserId: personB, matched: false },
    { memberId: "m-c", externalId: "9003", name: "Test Student C Again", notionUserId: personB, matched: false },
    { memberId: "m-d", externalId: "9004", name: "Test Student D", notionUserId: "c0000000-0000-4000-8000-00000000000d", matched: false },
    { memberId: null, externalId: "7777", name: "Test Visitor", notionUserId: "c0000000-0000-4000-8000-00000000000e", matched: false },
  ]);
  assert.equal(t.db.reads, reads, "one batch, no further reads");
  // A member who has left the active roster since the sync is no longer matched, and one who is removed leaves the row.
  t.run("UPDATE members SET active=0 WHERE id='m-a'");
  assert.deepEqual((await listNotionPeopleAccounts(t.db, "primary"))!.find((row) => row.externalId === "9001"), { memberId: null, externalId: "9001", name: "Test Student A", notionUserId: personA, matched: false });
  t.run("DELETE FROM members WHERE id='m-a'");
  assert.deepEqual(t.rows("SELECT member_id FROM notion_people WHERE external_id='9001'"), [{ member_id: null }]);
  assert.equal((await listNotionPeopleAccounts(t.db, "primary"))!.find((row) => row.externalId === "9001")!.matched, false);
  // Another installation's ID sees nothing; a People binding moved or cleared since verifying is not verified.
  assert.equal(await listNotionPeopleAccounts(t.db, "other"), undefined);
  t.bind("people", ids.otherDatabase, ids.otherSource);
  assert.equal(await listNotionPeopleAccounts(t.db, "primary"), undefined);
  t.run("DELETE FROM notion_bindings");
  assert.equal(await listNotionPeopleAccounts(t.db, "primary"), undefined);
});

// ---- The routes and the scheduler registration

test("the people matching routes are Admin only, change only from the dashboard origin, audit each change and poke the sync", async (context: TestContext) => {
  const t = setup(); await t.connectNotion(); t.bind("people", ids.peopleDatabase, ids.peopleSource);
  context.mock.method(globalThis, "fetch", t.notion.fetch);
  const origin = "https://dashboard.example.test";
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: origin, SESSION_KEY: secret, INTEGRATION_KEY: secret, DB: t.db } as Env;
  const cookie = async (userId: string, role: "admin" | "operator") => `lancerlogin_session=${await createSessionCodec(secret).issue({ userId, role })}`;
  const call = async (path: string, options: { method?: string; body?: unknown; role?: "admin" | "operator"; origin?: string | null } = {}) => {
    const headers: Record<string, string> = { cookie: await cookie(options.role ?? "admin", options.role ?? "admin") };
    if (options.origin !== null) headers.origin = options.origin ?? origin;
    if (options.body !== undefined) headers["content-type"] = "application/json";
    const response = await worker.fetch(new Request(`https://api.example.test${path}`, { method: options.method ?? "GET", headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) }), env);
    return { status: response.status, body: await response.json() as Record<string, any>, cache: response.headers.get("cache-control") };
  };
  const base = "/admin/integrations/notion/people";
  const first = await call(base);
  assert.equal(first.status, 200); assert.equal(first.cache, "no-store");
  assert.deepEqual([first.body.settings, first.body.problem, first.body.sync.state], [{ enabled: false, dryRun: true, syncHour: 2, revision: 0 }, "not_verified", "idle"]);
  // Operators, a missing session and another origin are refused, and nothing changes.
  assert.equal((await call(base, { role: "operator" })).status, 403);
  assert.equal((await call(`${base}/settings`, { method: "PUT", body: { revision: 0, enabled: true }, role: "operator" })).status, 403);
  assert.equal((await worker.fetch(new Request(`https://api.example.test${base}`), env)).status, 401);
  for (const other of ["https://elsewhere.example.test", null]) assert.equal((await call(`${base}/settings`, { method: "PUT", body: { revision: 0, enabled: true }, origin: other })).status, 403);
  assert.equal(t.rows("SELECT 1 FROM notion_people_settings").length, 0);
  // Unknown paths and methods are not found.
  for (const [path, method] of [[`${base}/settings`, "POST"], [`${base}/sync`, "PUT"], [`${base}/other`, "POST"], [base, "DELETE"]] as const) assert.equal((await call(path, { method, body: {} })).status, 404, `${method} ${path}`);

  const verified = await call(`${base}/verify`, { method: "POST", body: {} });
  assert.equal(verified.status, 200, JSON.stringify(verified.body)); assert.equal(verified.body.problem, null);
  const saved = await call(`${base}/settings`, { method: "PUT", body: { revision: 0, enabled: true, dryRun: false } });
  assert.deepEqual(saved.body.settings, { enabled: true, dryRun: false, syncHour: 2, revision: 1 });
  const stale = await call(`${base}/settings`, { method: "PUT", body: { revision: 0, enabled: false } });
  assert.deepEqual([stale.status, stale.body.code], [409, "notion_people_settings_changed"]);
  assert.equal((await call(`${base}/view`, { method: "PUT", body: { url: "https://www.notion.so/test-view" } })).body.needsAccountViewUrl, "https://www.notion.so/test-view");
  const invalid = await call(`${base}/view`, { method: "PUT", body: { url: "https://example.test/view" } });
  assert.deepEqual([invalid.status, invalid.body.code], [400, "invalid_link"]);
  const queued = await call(`${base}/sync`, { method: "POST", body: {} });
  assert.deepEqual([queued.status, queued.body.sync.state], [200, "queued"]);
  assert.deepEqual(t.rows("SELECT action,target_type,target_id,actor_user_id FROM audit_log WHERE action LIKE 'integration.notion_people%' ORDER BY rowid").map((row) => `${row.action} ${row.target_type} ${row.target_id} ${row.actor_user_id}`), [
    "integration.notion_people_verified integration notion:people admin", "integration.notion_people_enabled integration notion:people admin", "integration.notion_people_dry_run_off integration notion:people admin",
    "integration.notion_people_view_set integration notion:people admin", "integration.notion_people_sync_requested integration notion:people admin",
  ]);
  // The Notion card lists Core's two databases beside any module's, and they are chosen and cleared through the same routes.
  const card = await call("/admin/integrations/notion");
  assert.deepEqual(card.body.bindings.filter((binding: any) => binding.moduleId === "core").map((binding: any) => [binding.id, binding.label, binding.required, binding.bound]), [["people", "People database", true, true], ["task", "Task database", false, false]]);
  const cleared = await call("/admin/integrations/notion/bindings/core/people", { method: "DELETE" });
  assert.equal(cleared.body.integration.bindings.find((binding: any) => binding.moduleId === "core" && binding.id === "people").bound, false);
  assert.equal((await call(base)).body.problem, "people_unbound");

  // The job is one of Core's own, and each change that leaves a sync due pokes it.
  assert.ok(registeredCoreSchedulerJobs.some((job) => job.id === notionPeopleJobId && job.interval === 300_000 && !job.internal), "not internal: it sends provider requests, so an Admin's Stop holds it");
  assert.equal(bundledModuleRegistry.modules.some((module) => module.jobs.some((job) => job.id === notionPeopleJobId)), false);
  for (const path of ["/sync", "/settings", "/verify", "/view"]) assert.deepEqual(schedulerPokesFor(`${base}${path}`), [notionPeopleJobId]);
  assert.deepEqual(schedulerPokesFor("/admin/integrations/notion"), []);
});

// ---- Findings of the independent review of PR #302

test("a run that resumes in a write phase after a gap reads People again, so a row added meanwhile is not created twice", async () => {
  const t = setup(); await t.connect(); t.settings({ enabled: true, dryRun: false });
  // A live run reads People (empty) and creates the first of two rows.
  assert.deepEqual((await t.slice()).outcome, { more: true, cursor: "write" });
  assert.deepEqual((await t.slice()).outcome, { more: true, cursor: "write" });
  assert.equal(t.notion.rows.get(ids.peopleSource)!.length, 1);
  // An Admin's Stop holds the scheduler for days. Meanwhile someone adds the second member's row by hand in Notion.
  t.advance(3 * 24 * 3_600_000);
  t.notion.seed(ids.peopleSource, [peopleRow({ name: "Test Student B", memberId: "9002" })]);
  t.notion.calls.length = 0;
  const resumed = await t.runJob(true);
  assert.equal(resumed.at(-1)!.outcome.done, true, JSON.stringify(resumed.at(-1)!.outcome));
  assert.equal(resumed[0]!.outcome.cursor, "read", "the resumed run reads People before it plans anything");
  assert.equal(writes(t.notion).length, 0, "no second row for the member who now has one");
  assert.equal(t.notion.rows.get(ids.peopleSource)!.length, 2);
  assert.equal(t.rows("SELECT COUNT(*) AS n FROM notion_people WHERE match_state='ambiguous'")[0]!.n, 0);

  // A run that is only moments old carries on where it was.
  t.run("INSERT INTO members(id,installation_id,external_id,first_name,last_name,created_at) VALUES ('m-c','primary','9003','Test Student','C','2026-01-01'),('m-d','primary','9004','Test Student','D','2026-01-01')");
  t.run("UPDATE notion_people_sync SET next_due_ms=0");
  assert.deepEqual((await t.slice()).outcome, { more: true, cursor: "write" });
  t.advance(60_000);
  assert.deepEqual((await t.slice()).outcome, { more: true, cursor: "write" });
  assert.equal(t.notion.rows.get(ids.peopleSource)!.length, 3, "one step later it wrote the next row without reading again");

  // Switched off part-way through its writes: the run does not keep a write phase, however short the gap.
  t.settings({ enabled: false });
  assert.deepEqual((await t.slice()).outcome, { skipped: "disabled" });
  assert.deepEqual([t.sync().phase, t.sync().cursor, t.sync().pending_write], ["read", null, null]);
  // So does one that loses its verified databases.
  t.settings({ enabled: true }); t.run("UPDATE notion_people_sync SET phase='suggest'");
  t.bind("task", ids.taskDatabase, ids.taskSource);
  assert.deepEqual((await t.slice()).outcome, { skipped: "not_verified" });
  assert.equal(t.sync().phase, "read");
  // And one that a paused delivery stops at a write.
  t.run("DELETE FROM notion_bindings WHERE binding_id='task'"); t.run("UPDATE notion_people_sync SET phase='write'");
  t.pauseDelivery(t.now() + 60_000);
  assert.equal((await t.slice()).outcome.failed, "delivery_paused");
  assert.deepEqual([t.sync().phase, t.sync().last_error], ["read", "delivery_paused"]);
  t.pauseDelivery(null); t.advance(5 * 60_000);
  assert.equal((await t.runJob(true)).at(-1)!.outcome.done, true);
  assert.equal(t.notion.rows.get(ids.peopleSource)!.length, 4);
});

test("a suggestion is not written from a stale copy: a row whose Notion account was filled in during a gap gets none", async () => {
  const t = setup(); await t.connect(true); t.settings({ enabled: true, dryRun: false });
  t.run("UPDATE members SET active=0 WHERE id='m-b'");
  const row = peopleRow({ name: "Test Student A", memberId: "9001" });
  t.notion.seed(ids.peopleSource, [row]);
  t.notion.seed(ids.taskSource, [taskRow([{ id: personA, name: "Test Student A" }])]);
  for (let index = 0; index < 10 && t.sync()?.phase !== "suggest"; index++) await t.slice();
  assert.equal(t.sync().phase, "suggest");
  // Hours pass before the next step, and the person fills in their own account meanwhile.
  t.advance(6 * 3_600_000);
  row.properties["Notion account"].people = [user(personA, "Test Student A")];
  assert.equal((await t.runJob(true)).at(-1)!.outcome.done, true);
  assert.deepEqual(row.properties["Suggested account"].people, [], "no suggestion on a row that now has an account");
  assert.equal(writes(t.notion).length, 0);
});

test("a run that changed Notion and then failed leaves an audit row with what it did", async () => {
  const t = setup(); await t.connect(); t.settings({ enabled: true, dryRun: false });
  let creates = 0;
  t.notion.on(/^POST \/pages$/, (call) => {
    creates += 1;
    if (creates === 2) return reply({ object: "error", status: 502 }, 502);
    const page = peopleRow({ name: call.body.properties.title.title[0].text.content, memberId: call.body.properties["mb%3Aid"].rich_text[0].text.content });
    t.notion.seed(ids.peopleSource, [page]); return reply(page);
  });
  assert.equal((await t.runJob(true)).at(-1)!.outcome.failed, "notion_502");
  const audits = () => t.rows("SELECT metadata_json FROM audit_log WHERE action='integration.notion_people_synced' ORDER BY rowid").map((entry) => JSON.parse(entry.metadata_json));
  assert.deepEqual(audits(), [{ outcome: "failed", error: "notion_502", created: 1, updated: 0, unticked: 0, suggested: 0, rejected: 0, skipped: 0, codes: [] }]);
  // The next run does the rest and finishes: each run's own counts, nothing counted twice.
  t.advance(retryAfterFailures(1));
  assert.equal((await t.runJob(true)).at(-1)!.outcome.done, true);
  assert.deepEqual(audits().map((entry) => [entry.outcome, entry.created]), [["failed", 1], ["finished", 1]]);
  // A run that fails before it changes anything leaves none.
  t.run("UPDATE notion_people_sync SET next_due_ms=0");
  t.notion.on(/^POST \/data_sources\/.*\/query$/, () => reply({ object: "error", status: 500 }, 500));
  assert.equal((await t.runJob(true)).at(-1)!.outcome.failed, "notion_500");
  assert.equal(audits().length, 2);
});

test("a write Notion rejects for one row is skipped with a code and the run moves on; many rejections stop the run", async () => {
  const t = setup(); await t.connect(true); t.settings({ enabled: true, dryRun: false });
  const renamed = peopleRow({ name: "Old Name", memberId: "9001" });
  const departed = peopleRow({ name: "Test Student Z", memberId: "9099" });
  t.notion.seed(ids.peopleSource, [renamed, departed]);
  t.notion.seed(ids.taskSource, [taskRow([{ id: personA, name: "Test Student A" }])]);
  // Notion refuses every change to one row, as it does for a value that row cannot hold.
  t.notion.on(new RegExp(`^PATCH /pages/${renamed.id}$`), () => reply({ object: "error", status: 400, message: "synthetic detail" }, 400));
  const slices = await t.runJob(true);
  assert.equal(slices.at(-1)!.outcome.done, true, JSON.stringify(slices.at(-1)!.outcome));
  assert.equal(t.notion.calls.filter((call) => call.method === "PATCH" && call.path.endsWith(renamed.id)).length, 1, "the rejected write is sent once in the run");
  // The writes ordered after it still happened: the new member's row and the departed member's untick.
  assert.equal(t.notion.rows.get(ids.peopleSource)!.length, 3);
  assert.equal(departed.properties.Active.checkbox, false);
  const summary = JSON.parse(t.sync().summary_json);
  assert.deepEqual([summary.created, summary.updated, summary.unticked, summary.rejected, summary.codes], [1, 0, 1, 1, ["write_rejected_notion_400"]]);
  assert.deepEqual([t.sync().phase, t.sync().last_error, t.sync().failures], ["idle", null, 0]);
  const status = await t.status();
  assert.equal(status.sync.summary?.rejected, 1);
  assert.doesNotMatch(JSON.stringify(status), new RegExp(renamed.id), "the status names no row");
  assert.equal(JSON.parse(t.rows("SELECT metadata_json FROM audit_log WHERE action='integration.notion_people_synced'")[0]!.metadata_json).rejected, 1);

  // A rejection that is about the connection, or that may have happened anyway, is never skipped.
  for (const status of [401, 403, 429, 500]) {
    const s = setup(); await s.connect(); s.settings({ enabled: true, dryRun: false });
    s.notion.on(/^POST \/pages$/, () => reply({ object: "error", status }, status));
    const last = (await s.runJob(true)).at(-1)!.outcome;
    assert.equal(last.failed, `notion_${status}`);
    assert.equal(s.notion.calls.filter((call) => call.method === "POST" && call.path === "/pages").length, 1);
  }

  // A wrong layout rejects every write: the run stops at the bound instead of sending hundreds of requests.
  const many = setup(); await many.connect(); many.settings({ enabled: true, dryRun: false });
  for (let index = 3; index <= 30; index++) many.run("INSERT INTO members(id,installation_id,external_id,first_name,last_name,created_at) VALUES (?,'primary',?,'Test Student',?,'2026-01-01')", `m-${index}`, String(9000 + index), `N${index}`);
  many.notion.on(/^POST \/pages$/, () => reply({ object: "error", status: 400 }, 400));
  const stopped = (await many.runJob(true)).at(-1)!.outcome;
  assert.equal(stopped.failed, "notion_400");
  assert.equal(many.notion.calls.filter((call) => call.method === "POST" && call.path === "/pages").length, maximumRejectedWritesPerRun + 1);
  assert.deepEqual([many.sync().phase, many.sync().last_error, many.sync().failures], ["idle", "notion_400", 1]);
});

test("the projection never reports a match assembled from two reads", async () => {
  const t = setup(); await t.connect(); t.settings({ enabled: true });
  const a = peopleRow({ name: "Test Student A", memberId: "9001", accounts: [{ id: personA, name: "Test Student A" }] });
  const b = peopleRow({ name: "Test Student B", memberId: "9002", accounts: [{ id: personB, name: "Test Student B" }] });
  t.notion.seed(ids.peopleSource, [a, b, peopleRow({ name: "Test Mentor", memberId: "" })]);
  assert.equal((await t.runJob(true)).at(-1)!.outcome.done, true);
  const matches = async () => (await listNotionPeopleAccounts(t.db, "primary"))!.map((row) => [row.name, row.externalId, row.memberId, row.matched]);
  assert.deepEqual(await matches(), [["Test Student A", "9001", "m-a", true], ["Test Student B", "9002", "m-b", true]]);

  // Someone changes row A's member ID in Notion to B's. The next sync has read only the first page so far.
  a.properties["LancerLogin member ID"].rich_text = [{ plain_text: "9002", text: { content: "9002" } }];
  t.notion.pageSize = 1; t.run("UPDATE notion_people_sync SET next_due_ms=0");
  assert.deepEqual((await t.slice()).outcome, { more: true, cursor: "read" });
  assert.deepEqual(await matches(), [["Test Student A", "9002", null, false], ["Test Student B", "9002", "m-b", false]], "the changed row is no match, and neither is the row that now shares its member ID");
  // The run fails before the read completes: the rows stay unmatched rather than half-updated.
  t.notion.on(/^POST \/data_sources\/.*\/query$/, () => reply({ object: "error", status: 500 }, 500));
  assert.equal((await t.slice()).outcome.failed, "notion_500");
  assert.deepEqual((await matches()).map((row) => row[3]), [false, false]);

  // The same for the other fields a match rests on: Active unticked, the account changed, the account removed.
  for (const change of [(row: any) => { row.properties.Active.checkbox = false; }, (row: any) => { row.properties["Notion account"].people = [user(personA, "x")]; }, (row: any) => { row.properties["Notion account"].people = []; }]) {
    const s = setup(); await s.connect(); s.settings({ enabled: true });
    const row = peopleRow({ name: "Test Student B", memberId: "9002", accounts: [{ id: personB, name: "Test Student B" }] });
    s.notion.seed(ids.peopleSource, [row, peopleRow({ name: "Test Mentor", memberId: "" })]);
    await s.runJob(true);
    assert.equal((await listNotionPeopleAccounts(s.db, "primary"))![0]!.matched, true);
    change(row); s.notion.pageSize = 1; s.run("UPDATE notion_people_sync SET next_due_ms=0");
    await s.slice();
    assert.deepEqual(s.rows("SELECT member_id,match_state FROM notion_people WHERE external_id='9002'"), [{ member_id: "m-b", match_state: "unmatched" }], change.toString());
    assert.equal((await listNotionPeopleAccounts(s.db, "primary"))!.some((entry) => entry.matched), false);
  }
  // A row read again unchanged keeps its match through the read.
  const same = setup(); await same.connect(); same.settings({ enabled: true });
  same.notion.seed(ids.peopleSource, [peopleRow({ name: "Test Student A", memberId: "9001", accounts: [{ id: personA, name: "Test Student A" }] }), peopleRow({ name: "Test Mentor", memberId: "" })]);
  await same.runJob(true); same.notion.pageSize = 1; same.run("UPDATE notion_people_sync SET next_due_ms=0"); await same.slice();
  assert.equal((await listNotionPeopleAccounts(same.db, "primary"))![0]!.matched, true);
});

test("a scan's cursor and found names belong to one task database and are discarded when another is bound", async () => {
  const t = setup(); await t.connect(true); t.settings({ enabled: true });
  t.notion.pageSize = 1;
  t.notion.seed(ids.peopleSource, [peopleRow({ name: "Test Student A", memberId: "9001" })]);
  t.notion.seed(ids.taskSource, [taskRow([{ id: personA, name: "Test Student A" }]), taskRow([{ id: personB, name: "Test Student B" }])]);
  for (let index = 0; index < 10 && !(t.sync()?.phase === "scan" && t.sync().cursor); index++) await t.slice();
  assert.deepEqual([t.sync().phase, typeof t.sync().cursor], ["scan", "string"]);
  // The task database is swapped and its layout saved while the run is part-way, without the run being restarted
  // (as when the swap lands between two steps of one cron pass).
  const other = taskSource(); other.id = ids.otherSource; other.parent.database_id = ids.otherDatabase;
  t.notion.sources.set(ids.otherSource, other); t.notion.rows.set(ids.otherSource, [taskRow([{ id: personB, name: "Test Student A" }])]);
  t.notion.rows.get(ids.otherSource)![0]!.parent.data_source_id = ids.otherSource;
  t.bind("task", ids.otherDatabase, ids.otherSource);
  t.run("UPDATE notion_people_settings SET schema_json=json_set(schema_json,'$.task.dataSourceId',?,'$.task.databaseId',?)", ids.otherSource, ids.otherDatabase);
  t.notion.calls.length = 0;
  assert.equal((await t.runJob(true)).at(-1)!.outcome.done, true);
  const queries = t.notion.calls.filter((call) => call.path.endsWith("/query"));
  assert.equal(queries.some((call) => call.path.includes(ids.taskSource)), false, "the old task database is not read");
  assert.deepEqual(queries.map((call) => [call.path.includes(ids.otherSource), call.body.start_cursor]), [[true, undefined]], "the new one is read from its start, without the old cursor");
  // The suggestion counted comes from the new database's people only: the old one's names were discarded.
  assert.deepEqual(JSON.parse(t.sync().summary_json).planned, { created: 1, updated: 0, unticked: 0, suggested: 1 });
  assert.equal(t.sync().last_error, null);
});

// ---- LancerLogin labels: the optional multi-select column the sync keeps equal to each member's active labels

test("labels are planned only for rows whose labels changed, commas become middle dots, and nothing when the column is not matched", () => {
  assert.equal(notionLabelName("Build, Mechanical"), "Build · Mechanical");
  assert.equal(notionLabelName("  A ,B,  C  "), "A · B · C");
  assert.equal(notionLabelName("Pit  crew"), "Pit crew");
  assert.deepEqual(notionLabels(["Programming", "Build, Mechanical", "Build , Mechanical", "Build · Mechanical"]), ["Build · Mechanical", "Programming"], "sorted, and one option for names that read the same in Notion");
  const roster = [
    { id: "m-a", externalId: "9001", firstName: "Test Student", lastName: "A", labels: ["Programming", "Build, Mechanical"] },
    { id: "m-b", externalId: "9002", firstName: "Test Student", lastName: "B", labels: ["Programming"] },
    { id: "m-c", externalId: "9003", firstName: "Test Student", lastName: "C", labels: [] },
    { id: "m-d", externalId: "9004", firstName: "Test Student", lastName: "D", labels: ["Programming"] },
    { id: "m-e", externalId: "9005", firstName: "Test Student", lastName: "E", labels: ["Programming"] },
  ];
  const rows = [
    // Edited in Notion: written back.
    { pageId: "p1", externalId: "9001", name: "Test Student A", active: 1, labels: JSON.stringify(["Build · Mechanical"]) },
    // Unchanged: no write.
    { pageId: "p2", externalId: "9002", name: "Test Student B", active: 1, labels: JSON.stringify(["Programming"]) },
    { pageId: "p3", externalId: "9003", name: "Test Student C", active: 1, labels: "[]" },
    // Never read with the column (stored before it was matched): written once.
    { pageId: "p5", externalId: "9005", name: "Test Student E", active: 1, labels: null },
    // A departed member's row is unticked and its labels cleared.
    { pageId: "p9", externalId: "9099", name: "Test Student Z", active: 1, labels: JSON.stringify(["Programming"]) },
  ];
  assert.deepEqual(planPeopleWrites(rows, roster, { labels: true }), [
    { kind: "update", pageId: "p1", labels: ["Build · Mechanical", "Programming"] },
    { kind: "create", memberId: "m-d", externalId: "9004", name: "Test Student D", labels: ["Programming"] },
    { kind: "update", pageId: "p5", labels: ["Programming"] },
    { kind: "untick", pageId: "p9", labels: [] },
  ]);
  // A rename and a label change of one row are one write.
  assert.deepEqual(planPeopleWrites([{ ...rows[0]!, name: "Old Name" }], [roster[0]!], { labels: true }), [{ kind: "update", pageId: "p1", name: "Test Student A", labels: ["Build · Mechanical", "Programming"] }]);
  // Column not matched: labels are never planned, whatever the copy or the roster holds.
  assert.deepEqual(planPeopleWrites(rows, roster), [{ kind: "create", memberId: "m-d", externalId: "9004", name: "Test Student D" }, { kind: "untick", pageId: "p9" }]);
  // And never sent: without a matched column the property is left out, and with one it is on the allow-list.
  const plain: NotionPeopleSchema = { people: mapPeople(columnCheck(peopleSource()), ids.peopleDatabase) };
  assert.deepEqual(peopleProperties(plain, { labels: ["Programming"] }), {});
  const withLabels: NotionPeopleSchema = { people: mapPeople(columnCheck(labelledSource()), ids.peopleDatabase) };
  assert.deepEqual(withLabels.people.properties.labels, { id: "lb%3Als", type: "multi_select" });
  const properties = peopleProperties(withLabels, { labels: ["Build · Mechanical"] });
  assert.deepEqual(properties, { "lb%3Als": { multi_select: [{ name: "Build · Mechanical" }] } });
  assertWritable(withLabels, properties);
  assert.throws(() => assertWritable(plain, { "lb%3Als": { multi_select: [] } }), /may not write/);
});

/** Roster labels for the sync tests: one with a comma, one archived, one starting in the future, one removed. */
function seedLabels(t: ReturnType<typeof setup>) {
  t.run(`INSERT INTO member_labels(id,installation_id,name,active,created_at) VALUES ('l-build','primary','Build, Mechanical',1,'2026-01-01'),('l-prog','primary','Programming',1,'2026-01-01'),
    ('l-old','primary','Old Team',0,'2026-01-01'),('l-next','primary','Next Season',1,'2026-01-01')`);
  const change = (id: string, member: string, label: string, action: string, date: string) => t.run("INSERT INTO member_label_changes(id,installation_id,member_id,label_id,action,effective_date,created_at) VALUES (?,'primary',?,?,?,?,'2026-01-01T00:00:00.000Z')", id, member, label, action, date);
  change("c1", "m-a", "l-build", "add", "2026-09-01"); change("c2", "m-a", "l-prog", "add", "2026-09-01");
  change("c3", "m-a", "l-old", "add", "2026-09-01"); change("c4", "m-a", "l-next", "add", "2026-12-15");
  change("c5", "m-b", "l-prog", "add", "2026-09-01"); change("c6", "m-b", "l-prog", "remove", "2026-10-01");
}

test("the sync keeps LancerLogin labels equal to each member's active labels, writes only changed rows and overwrites Notion edits", async () => {
  const t = setup(); t.notion.sources.set(ids.peopleSource, labelledSource());
  await t.connect(); t.settings({ enabled: true, dryRun: false }); seedLabels(t);
  const a = peopleRow({ name: "Test Student A", memberId: "9001", labels: ["Typed in Notion"] });
  const b = peopleRow({ name: "Test Student B", memberId: "9002", labels: [] });
  t.notion.seed(ids.peopleSource, [a, b]);
  const slices = await t.runJob(true);
  assert.equal(slices.at(-1)!.outcome.done, true, JSON.stringify(slices.at(-1)!.outcome));
  slices.forEach((slice, index) => withinBudget(slice.cost, `slice ${index}`));
  // Archived "Old Team" and the future "Next Season" are left out; the comma became a middle dot.
  assert.deepEqual(labelsOf(a), ["Build · Mechanical", "Programming"]);
  assert.deepEqual(labelsOf(b), [], "a removed label is gone, and the row already matched, so it was not written");
  assert.deepEqual(writes(t.notion).map((call) => [call.path, Object.keys(call.body.properties)]), [[`/pages/${a.id}`, ["lb%3Als"]]], "only labels are sent, and only for the row that changed");
  assert.deepEqual(t.rows("SELECT external_id AS id,labels_json AS labels FROM notion_people ORDER BY external_id"), [{ id: "9001", labels: '["Build · Mechanical","Programming"]' }, { id: "9002", labels: "[]" }]);
  assert.doesNotMatch(JSON.stringify(t.rows("SELECT summary_json,last_error FROM notion_people_sync")), /Programming|Mechanical/);

  // Unchanged: the next run writes nothing.
  t.run("UPDATE notion_people_sync SET next_due_ms=0"); t.notion.calls.length = 0;
  assert.equal((await t.runJob(true)).at(-1)!.outcome.done, true);
  assert.equal(writes(t.notion).length, 0);

  // An edit made in Notion is overwritten, and a new member's row is created with their labels.
  a.properties["LancerLogin labels"].multi_select = [{ id: "x", name: "Programming" }, { id: "y", name: "Typed in Notion" }];
  t.run("INSERT INTO members(id,installation_id,external_id,first_name,last_name,created_at) VALUES ('m-c','primary','9003','Test Student','C','2026-01-01')");
  t.run("INSERT INTO member_label_changes(id,installation_id,member_id,label_id,action,effective_date,created_at) VALUES ('c7','primary','m-c','l-prog','add','2026-11-01','2026-01-01')");
  t.run("UPDATE notion_people_sync SET next_due_ms=0"); t.notion.calls.length = 0;
  assert.equal((await t.runJob(true)).at(-1)!.outcome.done, true);
  assert.deepEqual(labelsOf(a), ["Build · Mechanical", "Programming"]);
  const created = t.notion.rows.get(ids.peopleSource)!.find((row: any) => row.properties["LancerLogin member ID"].rich_text[0]?.plain_text === "9003");
  assert.deepEqual(labelsOf(created), ["Programming"]);
  assert.equal(writes(t.notion).length, 2);
  assert.equal(accountWritten(t.notion), false);
});

test("matching the labels column after verifying needs a new check, and the first full sync updates every row once within Free limits", async () => {
  const t = setup(); await t.connect(); t.settings({ enabled: true, dryRun: false });
  t.run("INSERT INTO member_labels(id,installation_id,name,active,created_at) VALUES ('l-prog','primary','Programming',1,'2026-01-01')");
  const rows: any[] = [];
  for (let index = 1; index <= 40; index++) {
    const id = index === 1 ? "m-a" : index === 2 ? "m-b" : `m-${index}`, external = String(9100 + index);
    if (index > 2) t.run("INSERT INTO members(id,installation_id,external_id,first_name,last_name,created_at) VALUES (?,'primary',?,'Test Student',?,'2026-01-01')", id, external, `N${index}`);
    else t.run("UPDATE members SET external_id=?,first_name='Test Student',last_name=? WHERE id=?", external, `N${index}`, id);
    t.run("INSERT INTO member_label_changes(id,installation_id,member_id,label_id,action,effective_date,created_at) VALUES (?,'primary',?,'l-prog','add','2026-09-01','2026-01-01')", `c-${index}`, id);
    rows.push(peopleRow({ name: `Test Student N${index}`, memberId: external }));
  }
  t.notion.seed(ids.peopleSource, rows);
  // A run without the column writes no labels.
  assert.equal((await t.runJob(true)).at(-1)!.outcome.done, true);
  assert.equal(writes(t.notion).length, 0);
  // Someone adds the column in Notion and the Admin's table matches it: the old check no longer describes the database.
  t.notion.sources.set(ids.peopleSource, labelledSource());
  for (const row of rows) labelled([], row);
  await notionService(t.deps, coreNotionCaller).columns("people");
  t.run("UPDATE notion_people_sync SET next_due_ms=0");
  assert.deepEqual((await t.slice()).outcome, { skipped: "not_verified" });
  assert.equal((await t.status()).problem, "not_verified");
  await verifyNotionPeople(t.admin(), {}); t.notion.calls.length = 0;
  // The first sync with the column: one update per row, one step per slice, each inside the slice budget.
  const slices = await t.runJob(true);
  assert.equal(slices.at(-1)!.outcome.done, true, JSON.stringify(slices.at(-1)!.outcome));
  slices.forEach((slice, index) => withinBudget(slice.cost, `slice ${index}`));
  assert.equal(writes(t.notion).length, 40);
  assert.ok(rows.every((row) => JSON.stringify(labelsOf(row)) === '["Programming"]'));
  assert.equal(JSON.parse(t.sync().summary_json).updated, 40);
  // Under the cron fallback the same first sync stays inside the pass budget and the Notion cap.
  t.run("UPDATE notion_people SET labels_json=NULL"); for (const row of rows) labelled([], row);
  t.run("UPDATE notion_people_sync SET next_due_ms=0"); t.notion.calls.length = 0;
  const passes = await t.runJob(false);
  assert.equal(passes.at(-1)!.outcome.done, true);
  passes.forEach((pass, index) => withinBudget(pass.cost, `cron pass ${index}`, false));
  assert.equal(writes(t.notion).length, 40);
});

test("dry-run counts label updates and writes nothing", async () => {
  const t = setup(); t.notion.sources.set(ids.peopleSource, labelledSource());
  await t.connect(); t.settings({ enabled: true }); seedLabels(t);
  t.notion.seed(ids.peopleSource, [peopleRow({ name: "Test Student A", memberId: "9001", labels: [] }), peopleRow({ name: "Test Student B", memberId: "9002", labels: [] })]);
  assert.equal((await t.runJob(true)).at(-1)!.outcome.dryRun, true);
  assert.equal(writes(t.notion).length, 0);
  assert.deepEqual(JSON.parse(t.sync().summary_json).planned, { created: 0, updated: 1, unticked: 0, suggested: 0 });
});

test("a row whose labels are too long to keep does not stop the sync: it is stored as too long and written again", async () => {
  const t = setup(); t.notion.sources.set(ids.peopleSource, labelledSource());
  await t.connect(); t.settings({ enabled: true, dryRun: false }); seedLabels(t);
  // 100 options of quotes typed in Notion escape to over 20,000 characters of JSON.
  const quotes = Array.from({ length: 100 }, (_, index) => `${'"'.repeat(98)}${String(index).padStart(2, "0")}`);
  const a = peopleRow({ name: "Test Student A", memberId: "9001", labels: quotes });
  t.notion.seed(ids.peopleSource, [a, peopleRow({ name: "Test Student B", memberId: "9002", labels: [] })]);
  const slices = await t.runJob(true);
  assert.equal(slices.at(-1)!.outcome.done, true, JSON.stringify(slices.at(-1)!.outcome));
  assert.equal(t.sync().last_error, null);
  assert.deepEqual(labelsOf(a), ["Build · Mechanical", "Programming"], "the row was written back");
  assert.equal(t.rows("SELECT labels_json FROM notion_people WHERE external_id='9001'")[0]!.labels_json, '["Build · Mechanical","Programming"]');
});

test("a departed member's labels are cleared in the same request that unticks Active", async () => {
  const t = setup(); t.notion.sources.set(ids.peopleSource, labelledSource());
  await t.connect(); t.settings({ enabled: true, dryRun: false }); seedLabels(t);
  t.run("UPDATE members SET active=0 WHERE id='m-b'");
  const a = peopleRow({ name: "Test Student A", memberId: "9001", labels: ["Build · Mechanical", "Programming"] });
  const b = peopleRow({ name: "Test Student B", memberId: "9002", labels: ["Programming"] });
  t.notion.seed(ids.peopleSource, [a, b]);
  assert.equal((await t.runJob(true)).at(-1)!.outcome.done, true);
  assert.deepEqual(writes(t.notion).map((call) => [call.path, Object.keys(call.body.properties).sort()]), [[`/pages/${b.id}`, ["actv", "lb%3Als"]]], "one request for the untick and the labels");
  assert.deepEqual([b.properties.Active.checkbox, labelsOf(b)], [false, []]);
  assert.equal(t.rows("SELECT labels_json FROM notion_people WHERE external_id='9002'")[0]!.labels_json, "[]");
});

// ---- A member ID changed in LancerLogin (N34): the row follows the member, not the text

const memberIdOf = (row: any): string => row.properties["LancerLogin member ID"].rich_text[0]?.plain_text ?? "";
const typeMemberId = (row: any, id: string) => { row.properties["LancerLogin member ID"].rich_text = [{ plain_text: id, text: { content: id } }]; };
const idWrites = (notion: ReturnType<typeof fakeNotion>) => writes(notion).filter((call) => call.method === "PATCH" && Object.keys(call.body?.properties ?? {}).some((key) => decodeURIComponent(key) === "mb:id"));
const creates = (notion: ReturnType<typeof fakeNotion>) => writes(notion).filter((call) => call.method === "POST");
const accountsOf = async (t: ReturnType<typeof setup>) => (await listNotionPeopleAccounts(t.db, "primary"))!.map((row) => [row.memberId, row.notionUserId, row.matched]);

test("a row already held by an active member stays theirs when their member ID changes, and the plan rewrites it in place", () => {
  const roster = [{ id: "m-a", externalId: "9100", firstName: "Test Student", lastName: "A" }, { id: "m-b", externalId: "9002", firstName: "Test Student", lastName: "B" }];
  const rows = [
    { pageId: "p1", externalId: "9001", memberId: "m-a", name: "Test Student A", active: 1, accountCount: 1 },
    { pageId: "p2", externalId: "9002", memberId: "m-b", name: "Test Student B", active: 1, accountCount: 1 },
  ];
  assert.deepEqual(matchRows(rows, roster), [{ pageId: "p1", memberId: "m-a", matchState: "matched" }, { pageId: "p2", memberId: "m-b", matchState: "matched" }]);
  assert.deepEqual(planPeopleWrites(rows, roster), [{ kind: "update", pageId: "p1", memberId: "9100" }]);
  // Capitals alone: the same in-place rewrite.
  const capitals = [{ id: "m-a", externalId: "AB12", firstName: "Test Student", lastName: "A" }];
  const lower = [{ pageId: "p1", externalId: "ab12", memberId: "m-a", name: "Test Student A", active: 1, accountCount: 1 }];
  assert.deepEqual(matchRows(lower, capitals), [{ pageId: "p1", memberId: "m-a", matchState: "matched" }]);
  assert.deepEqual(planPeopleWrites(lower, capitals), [{ kind: "update", pageId: "p1", memberId: "AB12" }]);
  // The old ID given to another member: the row stays its holder's, and the other member gets a row of their own. The
  // rewrite is planned first, so People never shows the old ID on two rows.
  const recycled = [{ id: "m-b", externalId: "9001", firstName: "Test Student", lastName: "B" }, { id: "m-a", externalId: "9100", firstName: "Test Student", lastName: "A" }];
  assert.deepEqual(matchRows([rows[0]!], recycled), [{ pageId: "p1", memberId: "m-a", matchState: "matched" }]);
  assert.deepEqual(planPeopleWrites([rows[0]!], recycled), [{ kind: "update", pageId: "p1", memberId: "9100" }, { kind: "create", memberId: "m-b", externalId: "9001", name: "Test Student B" }]);
  // Two members swapped IDs: each row is rewritten, neither changes hands.
  const swapped = [{ id: "m-a", externalId: "9002", firstName: "Test Student", lastName: "A" }, { id: "m-b", externalId: "9001", firstName: "Test Student", lastName: "B" }];
  assert.deepEqual(matchRows(rows, swapped).map((match) => match.memberId), ["m-a", "m-b"]);
  assert.deepEqual(planPeopleWrites(rows, swapped), [{ kind: "update", pageId: "p1", memberId: "9002" }, { kind: "update", pageId: "p2", memberId: "9001" }]);
  // A row with no held member (never matched, or its ID was edited in Notion) is matched by its text, as before.
  assert.deepEqual(matchRows([{ ...rows[0]!, memberId: null }], recycled), [{ pageId: "p1", memberId: "m-b", matchState: "matched" }]);
  // A row held by a member who has left the active roster is matched by its text too.
  assert.deepEqual(matchRows([{ ...rows[0]!, memberId: "m-gone" }], recycled), [{ pageId: "p1", memberId: "m-b", matchState: "matched" }]);
  // The member's held row and another row with their new ID: a person chooses, the sync changes neither.
  const two = [rows[0]!, { pageId: "p9", externalId: "9100", memberId: null, name: "Test Student A", active: 1, accountCount: 0 }];
  assert.deepEqual(matchRows(two, [roster[0]!]).map((match) => [match.memberId, match.matchState]), [["m-a", "ambiguous"], ["m-a", "ambiguous"]]);
  assert.deepEqual(planPeopleWrites(two, [roster[0]!]), []);
});

test("a sync after a member ID change rewrites the member's row in place: no new row, no untick, the account and labels stay", async () => {
  const t = setup(); t.notion.sources.set(ids.peopleSource, labelledSource()); await t.connect(); t.settings({ enabled: true, dryRun: false });
  const a = peopleRow({ name: "Test Student A", memberId: "9001", accounts: [{ id: personA, name: "Test Student A" }], labels: [] });
  const b = peopleRow({ name: "Test Student B", memberId: "9002", accounts: [{ id: personB, name: "Test Student B" }], labels: [] });
  t.notion.seed(ids.peopleSource, [a, b]);
  assert.equal((await t.runJob(true)).at(-1)!.outcome.done, true);
  assert.deepEqual(await accountsOf(t), [["m-a", personA, true], ["m-b", personB, true]]);

  // An Admin changes A's member ID in LancerLogin. Before the next sync the projection still answers for A.
  t.run("UPDATE members SET external_id='9100' WHERE id='m-a'");
  assert.deepEqual(await accountsOf(t), [["m-a", personA, true], ["m-b", personB, true]]);
  t.run("UPDATE notion_people_sync SET next_due_ms=0"); t.notion.calls.length = 0;
  // After every step of the run, A is still matched to the same member and account.
  for (let index = 0; index < 50; index++) {
    const slice = await t.slice(); withinBudget(slice.cost, `slice ${index}`);
    assert.deepEqual(await accountsOf(t), [["m-a", personA, true], ["m-b", personB, true]], `after step ${index}`);
    if (!slice.outcome.more) { assert.equal(slice.outcome.done, true); break; }
  }
  assert.equal(creates(t.notion).length, 0, "no new row");
  assert.equal(writes(t.notion).length, 1, "one write: the rewrite");
  assert.equal(idWrites(t.notion).length, 1);
  assert.equal(accountWritten(t.notion), false);
  assert.equal(t.notion.rows.get(ids.peopleSource)!.length, 2);
  assert.equal(memberIdOf(a), "9100");
  assert.equal(a.properties.Active.checkbox, true);
  assert.equal(a.properties["Notion account"].people[0].id, personA);
  assert.deepEqual(t.rows("SELECT external_id AS externalId,member_id AS memberId,match_state AS state,notion_user_id AS account,active FROM notion_people ORDER BY name"),
    [{ externalId: "9100", memberId: "m-a", state: "matched", account: personA, active: 1 }, { externalId: "9002", memberId: "m-b", state: "matched", account: personB, active: 1 }]);
  assert.deepEqual((await listNotionPeopleAccounts(t.db, "primary"))![0], { memberId: "m-a", externalId: "9100", name: "Test Student A", notionUserId: personA, matched: true });
  assert.equal(t.sync().summary_json && JSON.parse(t.sync().summary_json).updated, 1);
  // The run after that writes nothing.
  t.run("UPDATE notion_people_sync SET next_due_ms=0"); t.notion.calls.length = 0;
  assert.equal((await t.runJob(true)).at(-1)!.outcome.done, true);
  assert.equal(writes(t.notion).length, 0);
});

test("a change of capitals alone rewrites the member's row in place and keeps the account", async () => {
  const t = setup(); await t.connect(); t.settings({ enabled: true, dryRun: false });
  t.run("UPDATE members SET external_id='ab12' WHERE id='m-a'");
  const a = peopleRow({ name: "Test Student A", memberId: "ab12", accounts: [{ id: personA, name: "Test Student A" }] });
  t.notion.seed(ids.peopleSource, [a, peopleRow({ name: "Test Student B", memberId: "9002" })]);
  await t.runJob(true);
  t.run("UPDATE members SET external_id='AB12' WHERE id='m-a'");
  t.run("UPDATE notion_people_sync SET next_due_ms=0"); t.notion.calls.length = 0;
  assert.equal((await t.runJob(true)).at(-1)!.outcome.done, true);
  assert.equal(creates(t.notion).length, 0);
  assert.equal(writes(t.notion).length, 1);
  assert.equal(memberIdOf(a), "AB12");
  assert.equal(a.properties.Active.checkbox, true);
  assert.deepEqual(await accountsOf(t), [["m-a", personA, true]]);
});

test("an old member ID given to another member never brings the first member's row, account or labels with it", async () => {
  // Before the sync that would rewrite A's row: A moves to 9100 and B takes 9001 in the same day.
  const before = setup(); before.notion.sources.set(ids.peopleSource, labelledSource()); await before.connect(); before.settings({ enabled: true, dryRun: false });
  before.run("INSERT INTO member_labels(id,installation_id,name,created_at) VALUES('l-1','primary','Test Label','2026-01-01')");
  before.run("INSERT INTO member_label_changes(id,installation_id,member_id,label_id,action,effective_date,created_at) VALUES('c-1','primary','m-a','l-1','add','2026-01-01','2026-01-01')");
  before.run("UPDATE members SET external_id='9050' WHERE id='m-b'");
  const a = peopleRow({ name: "Test Student A", memberId: "9001", accounts: [{ id: personA, name: "Test Student A" }], labels: ["Test Label"] });
  before.notion.seed(ids.peopleSource, [a]);
  await before.runJob(true);
  assert.deepEqual(await accountsOf(before), [["m-a", personA, true]]);
  before.run("UPDATE members SET external_id='9100' WHERE id='m-a'"); before.run("UPDATE members SET external_id='9001' WHERE id='m-b'");
  before.run("UPDATE notion_people_sync SET next_due_ms=0"); before.notion.calls.length = 0;
  for (let index = 0; index < 50; index++) {
    const slice = await before.slice();
    assert.deepEqual(await accountsOf(before), [["m-a", personA, true]], `after step ${index}: the account is only ever A's`);
    if (!slice.outcome.more) break;
  }
  const people = before.notion.rows.get(ids.peopleSource)!;
  assert.equal(people.length, 2, "B keeps the row they already had, rewritten to 9001");
  assert.deepEqual([memberIdOf(a), a.properties.Name.title[0].plain_text, a.properties["Notion account"].people[0].id, labelsOf(a)], ["9100", "Test Student A", personA, ["Test Label"]]);
  const fresh = people[1]!;
  assert.deepEqual([memberIdOf(fresh), fresh.properties.Name.title[0].plain_text, fresh.properties["Notion account"], labelsOf(fresh)], ["9001", "Test Student B", undefined, []]);
  assert.deepEqual(before.rows("SELECT external_id AS externalId,member_id AS memberId,notion_user_id AS account FROM notion_people ORDER BY external_id"),
    [{ externalId: "9001", memberId: "m-b", account: null }, { externalId: "9100", memberId: "m-a", account: personA }]);

  // After that sync: A's row already shows 9100, and B, who has no row yet, joins the roster with 9001 later.
  const after = setup(); await after.connect(); after.settings({ enabled: true, dryRun: false });
  after.run("UPDATE members SET active=0 WHERE id='m-b'");
  const row = peopleRow({ name: "Test Student A", memberId: "9001", accounts: [{ id: personA, name: "Test Student A" }] });
  after.notion.seed(ids.peopleSource, [row]);
  await after.runJob(true);
  after.run("UPDATE members SET external_id='9100' WHERE id='m-a'"); after.run("UPDATE notion_people_sync SET next_due_ms=0");
  await after.runJob(true);
  assert.equal(memberIdOf(row), "9100");
  after.run("UPDATE members SET external_id='9001',active=1 WHERE id='m-b'"); after.run("UPDATE notion_people_sync SET next_due_ms=0"); after.notion.calls.length = 0;
  assert.equal((await after.runJob(true)).at(-1)!.outcome.done, true);
  assert.equal(creates(after.notion).length, 1, "B's row is a new one");
  assert.deepEqual(await accountsOf(after), [["m-a", personA, true]]);
  assert.deepEqual(after.rows("SELECT external_id AS externalId,member_id AS memberId,notion_user_id AS account FROM notion_people ORDER BY external_id"),
    [{ externalId: "9001", memberId: "m-b", account: null }, { externalId: "9100", memberId: "m-a", account: personA }]);
});

test("a member ID edited by hand in Notion still decides the row's member: the row moves to that ID's member", async () => {
  const t = setup(); await t.connect(); t.settings({ enabled: true, dryRun: false });
  const a = peopleRow({ name: "Test Student A", memberId: "9001", accounts: [{ id: personA, name: "Test Student A" }] });
  t.notion.seed(ids.peopleSource, [a]);
  t.run("UPDATE members SET active=0 WHERE id='m-b'");
  await t.runJob(true);
  assert.deepEqual(await accountsOf(t), [["m-a", personA, true]]);
  // Someone types B's member ID over A's in Notion. LancerLogin's roster did not change.
  t.run("UPDATE members SET active=1 WHERE id='m-b'");
  typeMemberId(a, "9002");
  t.run("UPDATE notion_people_sync SET next_due_ms=0"); t.notion.calls.length = 0;
  assert.equal((await t.runJob(true)).at(-1)!.outcome.done, true);
  assert.equal(idWrites(t.notion).length, 0, "the typed ID is not written back over");
  assert.equal(memberIdOf(a), "9002");
  assert.deepEqual(await accountsOf(t), [["m-b", personA, true]], "the row is B's now, as before this change");
  const people = t.notion.rows.get(ids.peopleSource)!;
  assert.equal(people.length, 2, "and A gets a new row");
  assert.equal(memberIdOf(people[1]!), "9001");
  // An ID nobody has: the row is unticked and belongs to nobody.
  typeMemberId(a, "7777"); t.run("UPDATE notion_people_sync SET next_due_ms=0");
  assert.equal((await t.runJob(true)).at(-1)!.outcome.done, true);
  assert.equal(a.properties.Active.checkbox, false);
  assert.deepEqual(await accountsOf(t), [[null, personA, false]]);
});

// N34 (d): what PR 438 left. Each fails without the fix that follows it.
const rerun = async (t: ReturnType<typeof setup>) => { t.run("UPDATE notion_people_sync SET next_due_ms=0"); assert.equal((await t.runJob(true)).at(-1)!.outcome.done, true); };

test("an Active or Notion account edit in Notion between a member ID change and the next sync keeps the row with its member", async () => {
  for (const edit of [(row: any) => { row.properties.Active.checkbox = false; }, (row: any) => { row.properties["Notion account"].people = [user(personB, "Test Student B")]; }]) {
    const t = setup(); await t.connect(); t.settings({ enabled: true, dryRun: false });
    const a = peopleRow({ name: "Test Student A", memberId: "9001", accounts: [{ id: personA, name: "Test Student A" }] });
    t.notion.seed(ids.peopleSource, [a]);
    t.run("UPDATE members SET active=0 WHERE id='m-b'");
    await t.runJob(true);
    // No former ID is recorded, so the repair of old orphans cannot be what keeps the row.
    t.run("UPDATE members SET external_id='9100' WHERE id='m-a'");
    edit(a); t.notion.calls.length = 0;
    await rerun(t);
    assert.equal(creates(t.notion).length, 0, `no new row (${edit.toString()})`);
    assert.equal(memberIdOf(a), "9100");
    assert.equal(a.properties.Active.checkbox, true);
    assert.deepEqual(t.rows("SELECT external_id AS externalId,member_id AS memberId FROM notion_people"), [{ externalId: "9100", memberId: "m-a" }]);
    assert.equal((await accountsOf(t))[0]![0], "m-a");
  }
});

test("a row orphaned by an ID change before the fix is bound again to the member whose former ID it carries", async () => {
  const t = setup(); await t.connect(); t.settings({ enabled: true, dryRun: false });
  const a = peopleRow({ name: "Test Student A", memberId: "9001", accounts: [{ id: personA, name: "Test Student A" }] });
  t.notion.seed(ids.peopleSource, [a, peopleRow({ name: "Test Student B", memberId: "9002", accounts: [{ id: personB, name: "Test Student B" }] })]);
  await t.runJob(true);
  // What an older sync left: A's ID changed, the row lost its member and was unticked.
  t.run("UPDATE members SET external_id='9100' WHERE id='m-a'");
  t.run("INSERT INTO member_former_ids(installation_id,external_id,member_id,changed_at) VALUES('primary','9001','m-a','2026-02-01')");
  t.run("UPDATE notion_people SET member_id=NULL,match_state='unmatched',active=0 WHERE external_id='9001'"); a.properties.Active.checkbox = false;
  t.notion.calls.length = 0;
  await rerun(t);
  assert.equal(creates(t.notion).length, 0, "no new row: the orphan is A's again");
  assert.equal(memberIdOf(a), "9100");
  assert.equal(a.properties.Active.checkbox, true);
  assert.deepEqual(await accountsOf(t), [["m-a", personA, true], ["m-b", personB, true]]);
  t.notion.calls.length = 0; await rerun(t);
  assert.equal(writes(t.notion).length, 0, "and the run after writes nothing");
});

test("the orphan repair never takes a working row: an orphan is bound only when its member has no row, or none with an account", () => {
  const roster = [{ id: "m-a", externalId: "9100", firstName: "Test Student", lastName: "A" }];
  const formerIds = new Map([["9001", { memberId: "m-a", externalId: "9100", active: true }]]);
  const orphan = { pageId: "p1", externalId: "9001", memberId: null, name: "Test Student A", active: 0, accountCount: 1 };
  // No other row: bound and rewritten in place.
  assert.deepEqual(matchRows([orphan], roster, { formerIds }), [{ pageId: "p1", memberId: "m-a", matchState: "unmatched" }]);
  assert.deepEqual(planPeopleWrites([orphan], roster, { held: { formerIds } }), [{ kind: "update", pageId: "p1", memberId: "9100", active: true }]);
  // A newer row without an account (as an older sync created it): both are A's, and a person chooses.
  const empty = { pageId: "p2", externalId: "9100", memberId: "m-a", name: "Test Student A", active: 1, accountCount: 0 };
  assert.deepEqual(matchRows([orphan, empty], roster, { formerIds }).map((match) => [match.memberId, match.matchState]), [["m-a", "ambiguous"], ["m-a", "ambiguous"]]);
  assert.deepEqual(planPeopleWrites([orphan, empty], roster, { held: { formerIds } }), []);
  // A newer row that has an account: the orphan stays nobody's.
  const working = { ...empty, accountCount: 1 };
  assert.deepEqual(matchRows([orphan, working], roster, { formerIds }), [{ pageId: "p1", memberId: null, matchState: "unmatched" }, { pageId: "p2", memberId: "m-a", matchState: "matched" }]);
  // Two orphans with A's former IDs: neither is bound.
  const formerTwo = new Map([...formerIds, ["9050", { memberId: "m-a", externalId: "9100", active: true }]]);
  assert.deepEqual(matchRows([orphan, { ...orphan, pageId: "p3", externalId: "9050" }], roster, { formerIds: formerTwo }).map((match) => match.memberId), [null, null]);
  // An ID somebody holds now is never read as a former ID.
  const holder = [...roster, { id: "m-b", externalId: "9001", firstName: "Test Student", lastName: "B" }];
  assert.deepEqual(matchRows([orphan], holder, { formerIds }).map((match) => match.memberId), ["m-b"]);
});

test("a member whose ID changes while inactive gets their own page back on reactivation, and it never goes to the old ID's new holder", async () => {
  for (const recycle of [false, true]) {
    const t = setup(); await t.connect(); t.settings({ enabled: true, dryRun: false });
    const a = peopleRow({ name: "Test Student A", memberId: "9001", accounts: [{ id: personA, name: "Test Student A" }] });
    t.notion.seed(ids.peopleSource, [a]);
    t.run("UPDATE members SET active=0,external_id='9050' WHERE id='m-b'");
    await t.runJob(true);
    t.run("UPDATE members SET active=0 WHERE id='m-a'"); await rerun(t);
    assert.equal(a.properties.Active.checkbox, false);
    // While A is inactive an Admin changes A's ID, as Core does, and maybe gives the old one to B.
    t.run("UPDATE members SET external_id='9100' WHERE id='m-a'");
    t.run("INSERT INTO member_former_ids(installation_id,external_id,member_id,changed_at) VALUES('primary','9001','m-a','2026-02-01')");
    if (recycle) { t.run("DELETE FROM member_former_ids"); t.run("UPDATE members SET external_id='9001',active=1 WHERE id='m-b'"); }
    await rerun(t);
    assert.equal(a.properties["Notion account"].people[0].id, personA);
    assert.equal(a.properties.Active.checkbox, false, `A's row stays unticked (recycle ${recycle})`);
    assert.equal(memberIdOf(a), "9100", "and shows A's new ID");
    if (recycle) assert.deepEqual((await accountsOf(t)).filter((row) => row[1] === personA), [[null, personA, false]], "B never gets A's account");
    t.run("UPDATE members SET active=1 WHERE id='m-a'"); t.notion.calls.length = 0;
    await rerun(t);
    assert.equal(creates(t.notion).length, 0, "A's page is reused");
    assert.equal(a.properties.Active.checkbox, true);
    assert.equal(memberIdOf(a), "9100");
    assert.deepEqual((await accountsOf(t)).filter((row) => row[1] === personA), [["m-a", personA, true]]);
  }
});