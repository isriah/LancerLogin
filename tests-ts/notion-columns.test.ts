// quick-check: covers apps/dashboard/src/notion-columns-control.tsx
// Matching a module's declared Notion columns to the chosen database (SDK 1.12.0): suggestions, checks, the manifest
// declaration, and Core's Admin routes and `services.notion.columns()` against real SQLite with every Core migration.
// Notion is always a fake; no request leaves the test. Every token, ID and name here is synthetic.
import test from "node:test";
import assert from "node:assert/strict";
import { TestD1Database } from "./fixtures/d1-database.ts";
import { encryptIntegration, moduleCredentials } from "../apps/api/src/integration-crypto.ts";
import { HttpError } from "../apps/api/src/http-error.ts";
import { notionIntegrationStatus, notionService, previewNotionColumns, setNotionBinding, type NotionDeps } from "../apps/api/src/module-notion.ts";
import { createModuleRegistry, type ModuleDefinition, type ModuleNotionDefinition } from "../packages/shared/src/module-platform.ts";
import {
  checkNewNotionColumnName, checkNotionColumns, choicesFromSuggestions, exactNotionColumns, looseNotionName, notionColumnProblemText, notionProperties, pendingNotionProblems, suggestNotionColumns, validateNotionColumns,
  type NotionColumnDefinition, type NotionProperty,
} from "../packages/shared/src/notion-columns.ts";

const secret = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const uuid = (digit: string, last: number) => `${digit.repeat(8)}-${digit.repeat(4)}-${digit.repeat(4)}-${digit.repeat(4)}-${String(last).padStart(12, digit)}`;
const logDatabase = uuid("d", 1), logSource = uuid("5", 1), choresDatabase = uuid("d", 2), choresSource = uuid("5", 2), otherSource = uuid("5", 9);

// What a chores-like module declares for its log database.
const logColumns: NotionColumnDefinition[] = [
  { id: "name", label: "Name", types: ["title"], required: true },
  { id: "date", label: "Date", types: ["date"], required: true },
  { id: "chore", label: "Chore", types: ["relation"], required: true, relatesTo: "chores" },
  { id: "person", label: "Person", types: ["people"], required: true, aliases: ["Assignee", "Member"] },
  { id: "status", label: "Status", types: ["select"], required: true, options: [{ id: "assigned", label: "Assigned" }, { id: "replacement", label: "Replacement" }, { id: "reassigned", label: "Reassigned (not checked in)" }] },
  { id: "done", label: "Done", types: ["checkbox"], required: true, aliases: ["Completed"] },
  { id: "assignedBy", label: "Assigned by", types: ["rich_text"], required: true },
  { id: "notes", label: "Notes", types: ["rich_text"], required: false },
];
const notion: ModuleNotionDefinition = {
  bindings: [
    { id: "chores", label: "Chores database", reason: "The list of chores", required: true, kind: "data_source", operations: ["retrieve", "query"] },
    { id: "log", label: "Chore log", reason: "One row per chore", required: true, kind: "data_source", operations: ["retrieve", "query", "pages.create"], columns: logColumns },
  ],
};
const modules = [{ id: "chores", label: "Chores", available: true, notion }];

/** The synthetic "Test Chore log" as Notion describes it: its columns keyed by name, as `GET /data_sources/{id}` does. */
function logSourceJson(overrides: Record<string, unknown> = {}) {
  const properties: Record<string, unknown> = {
    Name: { id: "title", name: "Name", type: "title", title: {} },
    Date: { id: "dAte", name: "Date", type: "date", date: {} },
    Chore: { id: "c%3Ahr", name: "Chore", type: "relation", relation: { data_source_id: choresSource } },
    Assignee: { id: "pEop", name: "Assignee", type: "people", people: {} },
    Mentor: { id: "mEnt", name: "Mentor", type: "people", people: {} },
    Status: { id: "stAt", name: "Status", type: "select", select: { options: [{ id: "opt-a", name: "Assigned", color: "green" }, { id: "opt-r", name: "Replacement", color: "blue" }, { id: "opt-x", name: "Absent", color: "red" }] } },
    Completed: { id: "dOne", name: "Completed", type: "checkbox", checkbox: {} },
    Notes: { id: "nOte", name: "Notes", type: "rich_text", rich_text: {} },
    Week: { id: "wEek", name: "Week", type: "formula", formula: {} },
    ...overrides,
  };
  for (const [name, value] of Object.entries(properties)) if (value === undefined) delete properties[name];
  return { object: "data_source", id: logSource, title: [{ plain_text: "Test Chore log" }], properties };
}
const properties = () => notionProperties(logSourceJson());
/** Problems without their words, for comparing. */
const codes = (problems: readonly { column: string; option?: string; code: string }[]) => problems.map(({ column, option, code }) => ({ column, ...(option ? { option } : {}), code }));
const targets = { chores: choresSource };

test("suggestions use exact names, then loose names, then aliases, each column once, and never a wrong type", () => {
  assert.equal(looseNotionName("Qty."), looseNotionName("qty"));
  assert.equal(looseNotionName("Days"), looseNotionName("day"));
  const suggestions = suggestNotionColumns(logColumns, properties(), targets);
  assert.deepEqual(Object.fromEntries(Object.entries(suggestions).map(([id, item]) => [id, [item.propertyId, item.reason]])), {
    name: ["title", "exact"], date: ["dAte", "exact"], chore: ["c%3Ahr", "exact"], person: ["pEop", "alias"], status: ["stAt", "exact"],
    done: ["dOne", "alias"], assignedBy: [undefined, undefined],
    // "Notes" is the only text column and is named for the optional column, so the required "Assigned by" gets no guess.
    notes: ["nOte", "exact"],
  });
  assert.deepEqual(suggestions.status!.options, { assigned: { optionId: "opt-a", reason: "exact" }, replacement: { optionId: "opt-r", reason: "exact" }, reassigned: {} });
  // A relation to some other database is not offered for a column that must relate to the chosen Chores database.
  const elsewhere = notionProperties(logSourceJson({ Chore: { id: "c%3Ahr", name: "Chore", type: "relation", relation: { data_source_id: otherSource } } }));
  assert.equal(suggestNotionColumns(logColumns, elsewhere, targets).chore!.propertyId, undefined);
  // Two equally good candidates is no guess; a database's only title is taken whatever it is called.
  const twoPeople = notionProperties(logSourceJson({ Assignee: undefined, Member: { id: "mEm", name: "Member", type: "people", people: {} }, "Assignee ": { id: "aSs", name: "assignee", type: "people", people: {} } }));
  assert.equal(suggestNotionColumns(logColumns, twoPeople, targets).person!.propertyId, undefined);
  const renamedTitle = notionProperties(logSourceJson({ Name: { id: "title", name: "Task", type: "title", title: {} } }));
  assert.deepEqual(suggestNotionColumns(logColumns, renamedTitle, targets).name, { propertyId: "title", reason: "only" });
  // Exact-only matching, as plugins required before: the aliases are dropped.
  const exact = exactNotionColumns(logColumns, properties(), targets);
  assert.equal(exact.person!.propertyId, undefined); assert.equal(exact.date!.propertyId, "dAte");
});

test("choices default to the suggestions and create what is missing; problems name one column or option each", () => {
  const props = properties();
  const choices = choicesFromSuggestions(logColumns, suggestNotionColumns(logColumns, props, targets), props);
  assert.deepEqual(choices.assignedBy, { create: "Assigned by" });
  assert.deepEqual(choices.status!.options, { assigned: "opt-a", replacement: "opt-r", reassigned: { create: true } });
  assert.deepEqual(pendingNotionProblems(logColumns, props, choices, targets), []);
  // An option to create counts as matched on a select, but not on a status column, whose options Core cannot add.
  assert.deepEqual(checkNotionColumns(logColumns, props, choices, targets).problems, []);
  const statusTyped = notionProperties(logSourceJson({ Status: { id: "stAt", name: "Status", type: "status", status: { options: [{ id: "opt-a", name: "Assigned" }] } } }));
  const statusColumns = logColumns.map((column) => column.id === "status" ? { ...column, types: ["select", "status"] as const } : column) as NotionColumnDefinition[];
  assert.deepEqual(pendingNotionProblems(statusColumns, statusTyped, { ...choices, status: { propertyId: "stAt", options: { assigned: "opt-a", replacement: { create: true }, reassigned: { create: true } } } }, targets),
    [{ column: "status", option: "replacement", code: "option_unmatched" }, { column: "status", option: "reassigned", code: "option_unmatched" }]);

  const broken = { ...choices, person: {}, done: { propertyId: "pEop" }, date: { propertyId: "gone" }, chore: { propertyId: "nOte" } };
  const problems = pendingNotionProblems(logColumns, props, broken, targets);
  assert.deepEqual(problems, [{ column: "date", code: "missing" }, { column: "chore", code: "type" }, { column: "person", code: "unmatched" }, { column: "done", code: "type" }]);
  assert.equal(notionColumnProblemText(problems[0]!, logColumns), "The column chosen for Date was deleted in Notion. Choose another column or create one.");
  // One Notion column for two module columns, and one option for two module options.
  assert.deepEqual(pendingNotionProblems(logColumns, props, { ...choices, notes: { propertyId: "nOte" }, assignedBy: { propertyId: "nOte" } }, targets), [{ column: "notes", code: "duplicate" }]);
  assert.deepEqual(pendingNotionProblems(logColumns, props, { ...choices, status: { propertyId: "stAt", options: { assigned: "opt-a", replacement: "opt-a", reassigned: "opt-x" } } }, targets), [{ column: "status", option: "replacement", code: "duplicate" }]);
});

test("a binding's columns are validated with the manifest", () => {
  const manifest = (columns: unknown, operations: string[] = ["retrieve"]): ModuleDefinition => ({ id: "example", label: "Example", description: "Example module", contractVersion: 1, available: true, dependencies: [], capabilities: [], navigation: [], settings: [], setup: { version: 1, steps: [] }, jobs: [], discordCommands: [], apiRoutes: [], tablePrefix: "example_", persistence: { tables: [], sharedFields: [], transientAuthority: [] }, backup: { version: 1, tables: [] }, lifecycle: { cleanupTargets: ["example_records"] }, deletedData: [], notion: { bindings: [{ id: "log", label: "Log", reason: "Rows", required: true, kind: "data_source", operations, columns }, { id: "other", label: "Other", reason: "More rows", required: false, kind: "data_source", operations: ["query"] }] } } as unknown as ModuleDefinition);
  assert.doesNotThrow(() => createModuleRegistry([manifest(logColumns.map((column) => column.relatesTo ? { ...column, relatesTo: "other" } : column))]));
  for (const bad of [
    [], [{ id: "a", label: "A", types: ["title"], required: true, extra: 1 }], [{ id: "A b", label: "A", types: ["title"], required: true }],
    [{ id: "a", label: " A", types: ["title"], required: true }], [{ id: "a", label: "A", types: ["spreadsheet"], required: true }],
    [{ id: "a", label: "A", types: ["title"], required: true }, { id: "b", label: "B", types: ["title"], required: true }],
    [{ id: "a", label: "A", types: ["relation"], required: true, relatesTo: "log" }], [{ id: "a", label: "A", types: ["date"], required: true, options: [{ id: "x", label: "X" }] }],
    [{ id: "a", label: "A", types: ["select"], required: true, options: [{ id: "x", label: "X" }, { id: "y", label: "X" }] }],
    [{ id: "a", label: "A", types: ["date"], required: true }, { id: "a", label: "B", types: ["date"], required: true }],
  ]) assert.throws(() => validateNotionColumns(bad, ["other"]), /Invalid module Notion columns/, JSON.stringify(bad));
  assert.throws(() => createModuleRegistry([manifest([{ id: "a", label: "A", types: ["date"], required: true }], ["query"])]), /needs the retrieve operation/);
});

type Call = { method: string; path: string; body: any };
function setup(source: () => Record<string, unknown> = () => logSourceJson()) {
  const db = new TestD1Database();
  db.sqlite.exec("INSERT INTO installations(id,created_at,auth_mode) VALUES('primary','2026-01-01T00:00:00.000Z','local')");
  const calls: Call[] = []; let current = source(); let patched: any; let paused: number | null = null;
  const fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input)); const call: Call = { method: init.method ?? "GET", path: url.pathname.slice(3), body: init.body === undefined ? undefined : JSON.parse(String(init.body)) };
    calls.push(call);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (call.method === "GET" && call.path === `/databases/${logDatabase}`) return json({ object: "database", id: logDatabase, data_sources: [{ id: logSource, name: "Test Chore log" }] });
    if (call.method === "GET" && call.path === `/data_sources/${logSource}`) return json(current);
    if (call.method === "PATCH" && call.path === `/data_sources/${logSource}`) {
      patched = call.body;
      // Notion adds the new columns and options and answers with the whole data source.
      const next = structuredClone(current) as any;
      for (const [key, settings] of Object.entries(call.body.properties as Record<string, any>)) {
        const existing = next.properties[key] ?? Object.values(next.properties as Record<string, any>).find((property: any) => property.id === key);
        const type = Object.keys(settings)[0]!;
        const options = (settings[type].options ?? []).map((option: any, index: number) => option.id ? { ...existing[type].options.find((item: any) => item.id === option.id) } : { id: `new-${index}`, name: option.name, color: "default" });
        if (existing) existing[type] = { ...existing[type], options };
        else next.properties[key] = { id: `n${Object.keys(next.properties).length}`, name: key, type, [type]: options.length ? { options } : settings[type] };
      }
      current = next; return json(current);
    }
    throw new Error(`Unexpected request ${call.method} ${call.path}`);
  }) as typeof globalThis.fetch;
  const deps: NotionDeps = { db, fetch, now: () => Date.parse("2026-11-29T12:00:00.000Z"), credentials: moduleCredentials(secret), deliveryPausedUntil: async () => paused };
  const rows = <T = Record<string, unknown>>(sql: string) => db.sqlite.prepare(sql).all().map((row) => ({ ...row })) as T[];
  return {
    db, deps, calls, rows, patched: () => patched, pause: (until: number | null) => { paused = until; },
    change(next: Record<string, unknown>) { current = next; },
    async connect() {
      const encrypted = await encryptIntegration({ token: "ntn_synthetic_token_0002" }, secret);
      db.sqlite.prepare("INSERT INTO notion_connection(installation_id,ciphertext,iv,enabled,checked_at,updated_at) VALUES('primary',?,?,1,?,?)").run(encrypted.ciphertext, encrypted.iv, "2026-11-29T00:00:00.000Z", "2026-11-29T00:00:00.000Z");
      db.sqlite.prepare("INSERT INTO notion_bindings(installation_id,module_id,binding_id,database_id,data_source_id,name,updated_at) VALUES('primary','chores','chores',?,?,'Test Chores','2026-11-29T00:00:00.000Z')").run(choresDatabase, choresSource);
    },
    bindLog(columnsJson: string | null = null) {
      db.sqlite.prepare("INSERT INTO notion_bindings(installation_id,module_id,binding_id,database_id,data_source_id,name,updated_at,columns_json) VALUES('primary','chores','log',?,?,'Test Chore log','2026-11-29T00:00:00.000Z',?)").run(logDatabase, logSource, columnsJson);
    },
    saved: () => { const row = rows<{ columns_json: string | null }>("SELECT columns_json FROM notion_bindings WHERE binding_id='log'")[0]; return row?.columns_json ? JSON.parse(row.columns_json) : null; },
    service: () => notionService(deps, { moduleId: "chores", definition: { notion } }),
  };
}

test("an Admin previews a database's columns with suggestions, and nothing is written", async () => {
  const fixture = setup(); await fixture.connect();
  const preview = await previewNotionColumns(fixture.deps, modules, "chores", "log", { database: `https://www.notion.so/${logDatabase.replaceAll("-", "")}` });
  assert.equal(preview.bound, true);
  if (!preview.bound) return;
  assert.equal(preview.database.name, "Test Chore log");
  assert.equal(preview.properties.length, 9); assert.equal(preview.matches, null); assert.deepEqual(preview.relationTargets, { chores: choresSource });
  assert.equal(preview.suggestions.person!.propertyId, "pEop");
  assert.equal(fixture.rows("SELECT * FROM notion_bindings WHERE binding_id='log'").length, 0);
  assert.deepEqual(fixture.calls.map((call) => `${call.method} ${call.path}`), [`GET /databases/${logDatabase}`, `GET /data_sources/${logSource}`]);
  await assert.rejects(previewNotionColumns(fixture.deps, modules, "chores", "chores", {}), (error: unknown) => error instanceof HttpError && error.status === 404, "a binding without columns has nothing to match");
  await assert.rejects(previewNotionColumns(fixture.deps, modules, "chores", "log", {}), (error: unknown) => error instanceof HttpError && error.status === 409, "nothing chosen yet");
});

test("saving creates the missing column and option in one request, keeps every existing option, and stores the matches", async () => {
  const fixture = setup(); await fixture.connect();
  const props = properties();
  const choices = choicesFromSuggestions(logColumns, suggestNotionColumns(logColumns, props, targets), props);
  const result = await setNotionBinding(fixture.deps, modules, "chores", "log", { database: logDatabase, columns: choices });
  assert.deepEqual(result, { bound: true, created: { columns: ["Assigned by"], options: 1 } });
  assert.deepEqual(fixture.patched(), { properties: {
    "Assigned by": { rich_text: {} },
    Status: { select: { options: [{ id: "opt-a", name: "Assigned" }, { id: "opt-r", name: "Replacement" }, { id: "opt-x", name: "Absent" }, { name: "Reassigned (not checked in)" }] } },
  } });
  const saved = fixture.saved();
  assert.equal(saved.dataSourceId, logSource);
  assert.deepEqual(Object.fromEntries(Object.entries(saved.matches as Record<string, { propertyId: string }>).map(([id, match]) => [id, match.propertyId])), { name: "title", date: "dAte", chore: "c%3Ahr", person: "pEop", status: "stAt", done: "dOne", assignedBy: "n9", notes: "nOte" });
  assert.deepEqual(saved.matches.status.options.reassigned, { id: "new-3", name: "Reassigned (not checked in)" });
  const listed = (await notionIntegrationStatus(fixture.deps, modules)).bindings.find((binding) => binding.id === "log")!;
  assert.equal(listed.columns!.length, logColumns.length); assert.equal(listed.matches!.person!.name, "Assignee");
  assert.equal((await notionIntegrationStatus(fixture.deps, modules)).bindings.find((binding) => binding.id === "chores")!.columns, null);
});

test("a save with a problem, a taken name or paused delivery creates nothing", async () => {
  const fixture = setup(); await fixture.connect();
  const props = properties();
  const choices = choicesFromSuggestions(logColumns, suggestNotionColumns(logColumns, props, targets), props);
  await assert.rejects(setNotionBinding(fixture.deps, modules, "chores", "log", { database: logDatabase, columns: { ...choices, person: {} } }), (error: unknown) => error instanceof HttpError && error.status === 422 && error.details?.[0] === "Choose a column for Person.");
  await assert.rejects(setNotionBinding(fixture.deps, modules, "chores", "log", { database: logDatabase, columns: { ...choices, assignedBy: { create: "notes" } } }), /already has a column named "notes"/);
  await assert.rejects(setNotionBinding(fixture.deps, modules, "chores", "log", { database: logDatabase, columns: { ...choices, chore: { create: "Chore 2" } } }), /Core can't create a column for Chore/);
  await assert.rejects(setNotionBinding(fixture.deps, modules, "chores", "log", { database: logDatabase, columns: { ...choices, unknown: {} } }), /not valid/);
  await assert.rejects(setNotionBinding(fixture.deps, modules, "chores", "chores", { database: logDatabase, columns: {} }), /no columns to match/);
  fixture.pause(Date.parse("2026-11-29T13:00:00.000Z"));
  await assert.rejects(setNotionBinding(fixture.deps, modules, "chores", "log", { database: logDatabase, columns: choices }), /Outbound delivery is paused/);
  assert.equal(fixture.patched(), undefined, "nothing was created");
  assert.equal(fixture.rows("SELECT * FROM notion_bindings WHERE binding_id='log'").length, 0);
  // Without anything to create, a paused delivery does not stop the save, and no matches given saves none.
  assert.deepEqual(await setNotionBinding(fixture.deps, modules, "chores", "log", { database: logDatabase }), { bound: true });
  assert.equal(fixture.saved(), null);
});

test("the module's check keeps matches across a rename, flags a deleted column, and adopts exact names until an Admin saves", async () => {
  const fixture = setup(); await fixture.connect();
  // Nothing saved and a column named only by an alias: nothing is adopted, and the module is told what to fix.
  fixture.bindLog();
  let check = await fixture.service().columns("log");
  assert.deepEqual(codes(check.problems), [{ column: "person", code: "unmatched" }, { column: "status", option: "reassigned", code: "option_unmatched" }, { column: "done", code: "unmatched" }, { column: "assignedBy", code: "unmatched" }]);
  assert.equal(fixture.saved(), null);
  assert.equal(check.source.id, logSource);
  // Every column under its exact name: the matches are adopted and saved by property ID.
  const exact = logSourceJson({ Assignee: undefined, Completed: undefined, Person: { id: "pEop", name: "Person", type: "people", people: {} }, Done: { id: "dOne", name: "Done", type: "checkbox", checkbox: {} }, "Assigned by": { id: "aBy", name: "Assigned by", type: "rich_text", rich_text: {} } });
  (exact.properties as any).Status.select.options.push({ id: "opt-n", name: "Reassigned (not checked in)" });
  fixture.change(exact);
  check = await fixture.service().columns("log");
  assert.deepEqual(codes(check.problems), []);
  assert.equal(fixture.saved().matches.person.propertyId, "pEop");
  assert.equal((await fixture.service().binding("log"))!.columns!.done!.propertyId, "dOne");
  // Renamed in Notion: still matched by ID, under its new name.
  const renamed = structuredClone(exact) as any; renamed.properties.Who = { ...renamed.properties.Person, name: "Who" }; delete renamed.properties.Person;
  fixture.change(renamed);
  check = await fixture.service().columns("log");
  assert.deepEqual(codes(check.problems), []); assert.equal(check.matches.person!.name, "Who");
  // Deleted, and an option removed: each a problem of its own, and the stored matches are kept for the Admin to fix.
  const deleted = structuredClone(renamed) as any; delete deleted.properties.Who; deleted.properties.Status.select.options = deleted.properties.Status.select.options.filter((option: any) => option.id !== "opt-r");
  fixture.change(deleted);
  check = await fixture.service().columns("log");
  assert.deepEqual(codes(check.problems), [{ column: "person", code: "missing" }, { column: "status", option: "replacement", code: "option_missing" }]);
  assert.equal(check.messages[0], "The column chosen for Person was deleted in Notion. Choose another column or create one.");
  assert.equal(fixture.saved().matches.person.propertyId, "pEop");
  const preview = await previewNotionColumns(fixture.deps, modules, "chores", "log", {});
  assert.ok(preview.bound && preview.problems.length === 2 && preview.matches?.person);
});

test("matches saved for another data source are ignored, and a module without columns cannot ask for them", async () => {
  const fixture = setup(); await fixture.connect();
  fixture.bindLog(JSON.stringify({ dataSourceId: otherSource, matches: { person: { propertyId: "mEnt", name: "Mentor", type: "people" } } }));
  assert.equal((await fixture.service().binding("log"))!.columns, undefined);
  const check = await fixture.service().columns("log");
  assert.ok(check.problems.some((problem) => problem.column === "person" && problem.code === "unmatched"), "the stale match to Mentor is not used");
  await assert.rejects(fixture.service().columns("chores"), (error: unknown) => (error as { code?: string }).code === "notion_not_declared");
});

test("review fixes: undecided columns are filled by exact name, an Admin's Don't use is kept, and leftovers of another database don't block saving", async () => {
  const fixture = setup(); await fixture.connect();
  // All required columns by exact name, but no optional Notes yet: the automatic save decides nothing about Notes.
  const exact = logSourceJson({ Assignee: undefined, Completed: undefined, Notes: undefined, Person: { id: "pEop", name: "Person", type: "people", people: {} }, Done: { id: "dOne", name: "Done", type: "checkbox", checkbox: {} }, "Assigned by": { id: "aBy", name: "Assigned by", type: "rich_text", rich_text: {} } });
  (exact.properties as any).Status.select.options.push({ id: "opt-n", name: "Reassigned (not checked in)" });
  // A row the previous Worker moved here still holds another database's matches: they are ignored, and replaced.
  fixture.bindLog(JSON.stringify({ dataSourceId: otherSource, matches: { person: { propertyId: "mEnt", name: "Mentor", type: "people" } } }));
  fixture.change(exact);
  assert.deepEqual(codes((await fixture.service().columns("log")).problems), []);
  assert.equal(fixture.saved().dataSourceId, logSource); assert.equal(fixture.saved().matches.notes, undefined); assert.deepEqual(fixture.saved().decided, []);
  // Notes is added in Notion later: matched and saved, since no Admin decided it.
  const withNotes = structuredClone(exact) as any; withNotes.properties.Notes = { id: "nOte", name: "Notes", type: "rich_text", rich_text: {} };
  fixture.change(withNotes);
  assert.equal((await fixture.service().columns("log")).matches.notes!.propertyId, "nOte");
  assert.equal(fixture.saved().matches.notes.propertyId, "nOte");
  // An Admin saves Notes as unused: it stays unused although a column of that name exists.
  const choices = Object.fromEntries(logColumns.map((column) => [column.id, column.id === "notes" ? {} : { propertyId: fixture.saved().matches[column.id].propertyId, ...(column.options ? { options: Object.fromEntries(Object.entries(fixture.saved().matches.status.options as Record<string, { id: string }>).map(([id, option]) => [id, option.id])) } : {}) }]));
  await setNotionBinding(fixture.deps, modules, "chores", "log", { database: logDatabase, columns: choices });
  assert.equal((await fixture.service().columns("log")).matches.notes, undefined);
  assert.equal(fixture.saved().decided.length, logColumns.length);
});

test("review fixes: reserved IDs, names equal to a column's ID, and the only title in exact mode", () => {
  assert.throws(() => validateNotionColumns([{ id: "constructor", label: "A", types: ["date"], required: true }], []), /column id/);
  assert.throws(() => validateNotionColumns([{ id: "a", label: "A", types: ["relation"], required: true, relatesTo: "constructor" }], ["constructor"]), /relatesTo/);
  assert.throws(() => checkNewNotionColumnName("title", properties()), /can't be used as a column name/);
  assert.equal(checkNewNotionColumnName(" Assigned by ", properties()), "Assigned by");
  const aliased: NotionColumnDefinition[] = [{ id: "name", label: "Name", types: ["title"], required: true, aliases: ["Task"] }];
  const renamedTitle = notionProperties(logSourceJson({ Name: { id: "title", name: "Task", type: "title", title: {} } }));
  assert.deepEqual(exactNotionColumns(aliased, renamedTitle).name, { propertyId: "title", reason: "only" });
});

test("a module's recorded IDs keep a column renamed before the upgrade matched, and each problem carries its words", async () => {
  const fixture = setup(); await fixture.connect();
  fixture.bindLog();
  // Exact names except Person, renamed "Assignee" since the module last checked, and an option renamed too.
  const renamed = logSourceJson({ Completed: undefined, Done: { id: "dOne", name: "Done", type: "checkbox", checkbox: {} }, "Assigned by": { id: "aBy", name: "Assigned by", type: "rich_text", rich_text: {} } });
  (renamed.properties as any).Status.select.options.push({ id: "opt-n", name: "Moved (no check-in)" });
  fixture.change(renamed);
  let check = await fixture.service().columns("log");
  assert.deepEqual(codes(check.problems), [{ column: "person", code: "unmatched" }, { column: "status", option: "reassigned", code: "option_unmatched" }]);
  assert.equal(check.problems[0]!.message, "Choose a column for Person.");
  check = await fixture.service().columns("log", { known: { person: { propertyId: "pEop" }, status: { propertyId: "stAt", options: { reassigned: "opt-n" } }, date: { propertyId: "gone" } } });
  assert.deepEqual(check.problems, []);
  assert.equal(check.matches.person!.propertyId, "pEop"); assert.equal(check.matches.date!.propertyId, "dAte", "an unknown recorded ID falls back to the exact name");
  assert.equal(fixture.saved().matches.status.options.reassigned.id, "opt-n");
  // Once matches are saved, recorded IDs are not used again.
  check = await fixture.service().columns("log", { known: { person: { propertyId: "mEnt" } } });
  assert.equal(check.matches.person!.propertyId, "pEop");
});
