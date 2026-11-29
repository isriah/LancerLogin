// Matching a module's Notion columns to the columns of the database an Admin chose (SDK 1.12.0).
//
// A module declares, for each Notion database it uses, the columns it needs (`columns` on a binding): a label, the types
// it can use, whether it is required, other names to guess from, and the dropdown options it writes. When an Admin
// chooses the database, Core suggests a column for each, the Admin confirms or changes them (or has Core create a
// missing column or option), and Core stores the matches by Notion's property and option IDs. Renaming a column in
// Notion afterwards changes nothing; deleting it or changing its type is reported as a problem on that column alone.
//
// Pure functions, shared by the API (which checks and stores the matches) and the dashboard (which shows the table).

/** Notion property types a module may name in a column declaration. */
export const notionColumnTypes = [
  "title", "rich_text", "number", "select", "multi_select", "status", "date", "people", "files", "checkbox", "url", "email",
  "phone_number", "relation", "formula", "rollup", "created_time", "created_by", "last_edited_time", "last_edited_by", "unique_id",
] as const;
export type NotionColumnType = (typeof notionColumnTypes)[number];
/**
 * Types Core can add to a database when an Admin asks it to create a missing column. A column is created with the first
 * creatable type its declaration lists. Status (whose groups Notion's API cannot set), relations (which need a target),
 * formulas, rollups and titles are never created.
 */
export const creatableNotionColumnTypes: readonly NotionColumnType[] = ["rich_text", "number", "select", "multi_select", "date", "people", "files", "checkbox", "url", "email", "phone_number", "created_time", "created_by", "last_edited_time", "last_edited_by"];
/** Types whose dropdown options a module may declare. Core can add options to select and multi-select columns only. */
export const notionOptionTypes: readonly NotionColumnType[] = ["select", "multi_select", "status"];
const optionCreatableTypes: readonly NotionColumnType[] = ["select", "multi_select"];

/** One dropdown option a module writes, such as the Status "Assigned". */
export type NotionColumnOption = { readonly id: string; readonly label: string; readonly aliases?: readonly string[] };
/** One column a module needs in a bound database. `id` is the module's own name for it, stable across releases. */
export type NotionColumnDefinition = {
  readonly id: string;
  /** The column's usual name: matched first, and the name a created column gets unless the Admin types another. */
  readonly label: string;
  /** Types the module can read and write, in order of preference. */
  readonly types: readonly NotionColumnType[];
  readonly required: boolean;
  /** One line shown under the label, such as "Who is assigned". */
  readonly help?: string;
  /** Other names to guess from, such as "Assignee" for "Person". */
  readonly aliases?: readonly string[];
  /** For a relation: the ID of another of this module's bindings that it must point to. */
  readonly relatesTo?: string;
  /** For select, multi-select or status: the options the module writes. Every one must be matched or created. */
  readonly options?: readonly NotionColumnOption[];
};

/** A database column as Core reads it from Notion. */
export type NotionProperty = {
  readonly id: string; readonly name: string; readonly type: string;
  readonly options?: readonly { readonly id: string; readonly name: string }[];
  /** For a relation, the data source it points to. */
  readonly relationTo?: string;
};
/** One stored match: Notion's IDs, with the name and type as they were when last checked. */
export type NotionColumnMatch = {
  readonly propertyId: string; readonly name: string; readonly type: string;
  /** The module's option ID to Notion's option, for a column that declared options. */
  readonly options?: Readonly<Record<string, { readonly id: string; readonly name: string }>>;
};
export type NotionColumnMatches = Readonly<Record<string, NotionColumnMatch>>;

/** How a suggestion was found: the declared name, the only possible column (a title), a loose name, or an alias. */
export type NotionSuggestionReason = "exact" | "only" | "similar" | "alias";
export type NotionColumnSuggestion = {
  readonly propertyId?: string; readonly reason?: NotionSuggestionReason;
  readonly options?: Readonly<Record<string, { readonly optionId?: string; readonly reason?: NotionSuggestionReason }>>;
};

export type NotionColumnProblemCode = "unmatched" | "missing" | "type" | "relation" | "option_missing" | "option_unmatched" | "duplicate";
export type NotionColumnProblem = { readonly column: string; readonly option?: string; readonly code: NotionColumnProblemCode };

const maxName = 100;

/** A name compared loosely: case, spaces, punctuation and a plural "s" ignored. "Qty." and "qty" match; "Days" and "day" too. */
export function looseNotionName(value: string): string {
  const plain = value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  return plain.length > 3 && plain.endsWith("s") ? plain.slice(0, -1) : plain;
}

/** Notion reports the same property ID percent-encoded in some places and plain in others. */
export function sameNotionPropertyId(a: unknown, b: unknown): boolean {
  const decoded = (value: unknown) => { try { return decodeURIComponent(String(value)); } catch { return String(value); } };
  return typeof a === "string" && typeof b === "string" && decoded(a) === decoded(b);
}

const sameDataSource = (a: string | undefined, b: string | undefined) => Boolean(a && b) && a!.replaceAll("-", "").toLowerCase() === b!.replaceAll("-", "").toLowerCase();

/** The columns of a data source as Notion returns it (`GET /data_sources/{id}`), in Notion's order. */
export function notionProperties(source: unknown): NotionProperty[] {
  const properties = (source as { properties?: unknown } | null)?.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return [];
  return Object.entries(properties as Record<string, Record<string, any>>).flatMap(([name, property]) => {
    if (!property || typeof property !== "object" || typeof property.id !== "string" || typeof property.type !== "string") return [];
    const settings = property[property.type];
    const options = Array.isArray(settings?.options) ? (settings.options as unknown[]).flatMap((option: any) => typeof option?.id === "string" && typeof option?.name === "string" ? [{ id: option.id, name: option.name }] : []) : undefined;
    const relationTo = property.type === "relation" && typeof settings?.data_source_id === "string" ? settings.data_source_id : undefined;
    return [{ id: property.id, name: typeof property.name === "string" ? property.name : name, type: property.type, ...(options ? { options } : {}), ...(relationTo ? { relationTo } : {}) }];
  });
}

/**
 * Whether a property can be used for a column: one of its types, and for a relation, pointing at the data source of the
 * binding it must relate to (when Notion says where it points and that binding has a database).
 */
export function notionColumnFits(column: NotionColumnDefinition, property: NotionProperty, relationTargets: Readonly<Record<string, string | undefined>> = {}): boolean {
  if (!(column.types as readonly string[]).includes(property.type)) return false;
  if (property.type === "relation" && column.relatesTo) {
    const target = Object.hasOwn(relationTargets, column.relatesTo) ? relationTargets[column.relatesTo] : undefined;
    if (target && property.relationTo && !sameDataSource(target, property.relationTo)) return false;
  }
  return true;
}

/** The type a created column gets, or undefined when none of the column's types can be created. */
export function notionCreateType(column: NotionColumnDefinition): NotionColumnType | undefined {
  return column.types.find((type) => creatableNotionColumnTypes.includes(type));
}
/** Whether Core can add a missing option to this property. */
export const notionOptionsCreatable = (type: string) => (optionCreatableTypes as readonly string[]).includes(type);

type Named = { readonly id: string; readonly name: string };
/** Pick an item for each wanted entry, each item used once: exact name, then loose name, then loose aliases. */
function pick<W extends { readonly id: string; readonly label: string; readonly aliases?: readonly string[] }>(wanted: readonly W[], items: readonly Named[], fits: (want: W, item: Named) => boolean, taken: Set<string>): Map<string, { id: string; reason: NotionSuggestionReason }> {
  const result = new Map<string, { id: string; reason: NotionSuggestionReason }>();
  const passes: [NotionSuggestionReason, (want: W, item: Named) => boolean][] = [
    ["exact", (want, item) => item.name === want.label],
    ["similar", (want, item) => looseNotionName(item.name) === looseNotionName(want.label)],
    ["alias", (want, item) => (want.aliases ?? []).some((alias) => looseNotionName(alias) === looseNotionName(item.name))],
  ];
  for (const [reason, same] of passes) for (const want of wanted) {
    if (result.has(want.id)) continue;
    const found = items.filter((item) => !taken.has(item.id) && fits(want, item) && same(want, item));
    // Two equally good candidates is not a guess worth making.
    if (found.length !== 1) continue;
    taken.add(found[0]!.id); result.set(want.id, { id: found[0]!.id, reason });
  }
  return result;
}

/** Suggest options for one column from a property's options. */
function suggestOptions(column: NotionColumnDefinition, property: NotionProperty | undefined) {
  if (!column.options?.length) return undefined;
  const found = property?.options ? pick(column.options, property.options, () => true, new Set()) : new Map();
  return Object.fromEntries(column.options.map((option) => { const hit = found.get(option.id); return [option.id, hit ? { optionId: hit.id, reason: hit.reason } : {}]; }));
}

/**
 * A best guess for every column. Each Notion column is suggested at most once. A required title column takes the
 * database's only title column. Columns with no good candidate get no suggestion.
 */
export function suggestNotionColumns(columns: readonly NotionColumnDefinition[], properties: readonly NotionProperty[], relationTargets: Readonly<Record<string, string | undefined>> = {}): Record<string, NotionColumnSuggestion> {
  const taken = new Set<string>();
  const byId = new Map(properties.map((property) => [property.id, property]));
  const found = pick(columns, properties, (column, item) => notionColumnFits(column, byId.get(item.id)!, relationTargets), taken);
  for (const column of columns) {
    if (found.has(column.id) || !column.types.includes("title")) continue;
    const titles = properties.filter((property) => property.type === "title" && !taken.has(property.id));
    if (titles.length === 1) { taken.add(titles[0]!.id); found.set(column.id, { id: titles[0]!.id, reason: "only" }); }
  }
  return Object.fromEntries(columns.map((column) => {
    const hit = found.get(column.id);
    const options = suggestOptions(column, hit ? byId.get(hit.id) : undefined);
    return [column.id, { ...(hit ? { propertyId: hit.id, reason: hit.reason } : {}), ...(options ? { options } : {}) }];
  }));
}

/** Suggestions made only from exact names (and a database's only title), as plugins required before SDK 1.12.0. */
export function exactNotionColumns(columns: readonly NotionColumnDefinition[], properties: readonly NotionProperty[], relationTargets: Readonly<Record<string, string | undefined>> = {}): Record<string, NotionColumnSuggestion> {
  const all = suggestNotionColumns(columns, properties, relationTargets);
  const exact: Record<string, NotionColumnSuggestion> = Object.fromEntries(Object.entries(all).map(([id, suggestion]) => {
    const keep = suggestion.reason === "exact" || suggestion.reason === "only";
    const options = suggestion.options && Object.fromEntries(Object.entries(suggestion.options).map(([option, hit]) => [option, hit.reason === "exact" ? hit : {}]));
    return [id, { ...(keep ? { propertyId: suggestion.propertyId, reason: suggestion.reason } : {}), ...(options ? { options } : {}) }];
  }));
  // A loose guess dropped above may have held the only title column; the title rule still applies to it.
  const titles = properties.filter((property) => property.type === "title");
  const used = new Set(Object.values(exact).map((item) => item.propertyId).filter(Boolean));
  for (const column of columns) if (!exact[column.id]!.propertyId && column.types.includes("title") && titles.length === 1 && !used.has(titles[0]!.id)) {
    exact[column.id] = { ...exact[column.id], propertyId: titles[0]!.id, reason: "only" }; used.add(titles[0]!.id);
  }
  return exact;
}

/**
 * Fill, from exact-name suggestions, what an Admin has not decided: a column the Admin never saw (an optional column left
 * out by an automatic save, or one a module update added), and any option missing from a matched column. A column the
 * Admin chose, including one set to "Don't use", is kept as chosen. Each Notion column is used once.
 */
export function fillUndecidedNotionColumns(columns: readonly NotionColumnDefinition[], choices: NotionColumnChoices, exact: Readonly<Record<string, NotionColumnSuggestion>>, decided: ReadonlySet<string>): Record<string, NotionColumnChoice> {
  const used = new Set(Object.values(choices).map((choice) => choice.propertyId).filter(Boolean));
  return Object.fromEntries(columns.map((column) => {
    let choice: NotionColumnChoice = Object.hasOwn(choices, column.id) ? choices[column.id]! : {};
    const hit = Object.hasOwn(exact, column.id) ? exact[column.id] : undefined;
    if (!choice.propertyId && choice.create === undefined && !decided.has(column.id) && hit?.propertyId && !used.has(hit.propertyId)) { choice = { ...choice, propertyId: hit.propertyId }; used.add(hit.propertyId); }
    if (column.options && choice.propertyId && hit?.propertyId === choice.propertyId && hit.options) {
      const options: Record<string, string | { readonly create: true }> = { ...(choice.options ?? {}) };
      for (const [id, option] of Object.entries(hit.options)) if (!Object.hasOwn(options, id) && option.optionId) options[id] = option.optionId;
      choice = { ...choice, options };
    }
    return [column.id, choice];
  }));
}

/** An Admin's choice for one column, as the dashboard sends it. */
export type NotionColumnChoice = {
  /** An existing column, or `create` with a name for a new one, or neither for an optional column left unused. */
  readonly propertyId?: string; readonly create?: string;
  /** For each declared option: an existing option's ID, or `{ create: true }`. */
  readonly options?: Readonly<Record<string, string | { readonly create: true }>>;
};
export type NotionColumnChoices = Readonly<Record<string, NotionColumnChoice>>;

/** Turn suggestions into choices: suggested columns kept, missing ones created where Core can, options likewise. */
export function choicesFromSuggestions(columns: readonly NotionColumnDefinition[], suggestions: Readonly<Record<string, NotionColumnSuggestion>>, properties: readonly NotionProperty[]): Record<string, NotionColumnChoice> {
  return Object.fromEntries(columns.map((column) => {
    const suggestion = suggestions[column.id] ?? {};
    const property = suggestion.propertyId ? properties.find((item) => item.id === suggestion.propertyId) : undefined;
    const create = !suggestion.propertyId && column.required && notionCreateType(column) && !properties.some((item) => item.name === column.label) ? column.label : undefined;
    const optionsCreatable = property ? notionOptionsCreatable(property.type) : create !== undefined;
    const options = column.options && Object.fromEntries(column.options.flatMap((option): [string, string | { readonly create: true }][] => {
      const optionId = suggestion.options?.[option.id]?.optionId;
      return optionId ? [[option.id, optionId]] : optionsCreatable ? [[option.id, { create: true }]] : [];
    }));
    return [column.id, { ...(suggestion.propertyId ? { propertyId: suggestion.propertyId } : create ? { create } : {}), ...(options && Object.keys(options).length ? { options } : {}) }];
  }));
}

/** The choices that keep the stored matches, for showing a saved binding. */
export function choicesFromMatches(columns: readonly NotionColumnDefinition[], matches: NotionColumnMatches): Record<string, NotionColumnChoice> {
  return Object.fromEntries(columns.map((column) => {
    const match = matches[column.id];
    const options = match?.options && Object.fromEntries(Object.entries(match.options).map(([option, value]) => [option, value.id]));
    return [column.id, match ? { propertyId: match.propertyId, ...(options ? { options } : {}) } : {}];
  }));
}

/**
 * Check choices (or stored matches turned into choices) against the database's columns as they are now. Returns the
 * matches with current names and types, and every problem, each on one column or option. A created column or option
 * counts as matched here; the caller creates it before storing.
 */
export function checkNotionColumns(columns: readonly NotionColumnDefinition[], properties: readonly NotionProperty[], choices: NotionColumnChoices, relationTargets: Readonly<Record<string, string | undefined>> = {}): { matches: Record<string, NotionColumnMatch>; problems: NotionColumnProblem[] } {
  const matches: Record<string, NotionColumnMatch> = {}; const problems: NotionColumnProblem[] = [];
  const used = new Map<string, string>();
  for (const column of columns) {
    const choice = choices[column.id] ?? {};
    if (choice.create !== undefined) {
      if (!column.options) continue;
      for (const option of column.options) { const picked = choice.options?.[option.id]; if (!picked || typeof picked !== "object") problems.push({ column: column.id, option: option.id, code: "option_unmatched" }); }
      continue;
    }
    if (!choice.propertyId) { if (column.required) problems.push({ column: column.id, code: "unmatched" }); continue; }
    const property = properties.find((item) => sameNotionPropertyId(item.id, choice.propertyId));
    if (!property) { problems.push({ column: column.id, code: "missing" }); continue; }
    if (!(column.types as readonly string[]).includes(property.type)) { problems.push({ column: column.id, code: "type" }); continue; }
    if (!notionColumnFits(column, property, relationTargets)) { problems.push({ column: column.id, code: "relation" }); continue; }
    const twice = used.get(property.id);
    if (twice) { problems.push({ column: column.id, code: "duplicate" }); continue; }
    used.set(property.id, column.id);
    let options: Record<string, { id: string; name: string }> | undefined;
    if (column.options) {
      options = {}; const usedOptions = new Set<string>();
      for (const option of column.options) {
        const picked = choice.options?.[option.id];
        if (picked && typeof picked === "object") { if (!notionOptionsCreatable(property.type)) problems.push({ column: column.id, option: option.id, code: "option_unmatched" }); continue; }
        if (!picked) { problems.push({ column: column.id, option: option.id, code: "option_unmatched" }); continue; }
        const found = property.options?.find((item) => item.id === picked);
        if (!found) { problems.push({ column: column.id, option: option.id, code: "option_missing" }); continue; }
        if (usedOptions.has(found.id)) { problems.push({ column: column.id, option: option.id, code: "duplicate" }); continue; }
        usedOptions.add(found.id); options[option.id] = { id: found.id, name: found.name };
      }
    }
    matches[column.id] = { propertyId: property.id, name: property.name, type: property.type, ...(options ? { options } : {}) };
  }
  return { matches, problems };
}

/** What a problem means, in words an Admin can act on. */
export function notionColumnProblemText(problem: NotionColumnProblem, columns: readonly NotionColumnDefinition[]): string {
  const column = columns.find((item) => item.id === problem.column);
  const label = column?.label ?? problem.column;
  const option = problem.option ? column?.options?.find((item) => item.id === problem.option)?.label ?? problem.option : "";
  switch (problem.code) {
    case "unmatched": return `Choose a column for ${label}.`;
    case "missing": return `The column chosen for ${label} was deleted in Notion. Choose another column or create one.`;
    case "type": return `The column chosen for ${label} is no longer a ${column?.types.map(notionTypeLabel).join(" or ").toLowerCase()} column. Choose another column or create one.`;
    case "relation": return `The column chosen for ${label} must relate to the database chosen for ${column?.relatesTo ?? "it"}.`;
    case "option_missing": return `The ${label} option chosen for "${option}" was deleted in Notion. Choose another option${notionOptionsCreatable(column?.types[0] ?? "") ? " or create it" : ""}.`;
    case "option_unmatched": return `Choose the ${label} option for "${option}".`;
    case "duplicate": return option ? `Each ${label} option can be used once. Choose another one for "${option}".` : `Each column can be used once. Choose another column for ${label}.`;
  }
}

const typeLabels: Readonly<Record<string, string>> = {
  title: "Title", rich_text: "Text", number: "Number", select: "Select", multi_select: "Multi-select", status: "Status", date: "Date", people: "Person",
  files: "Files", checkbox: "Checkbox", url: "URL", email: "Email", phone_number: "Phone", relation: "Relation", formula: "Formula", rollup: "Rollup",
  created_time: "Created time", created_by: "Created by", last_edited_time: "Last edited time", last_edited_by: "Last edited by", unique_id: "ID",
};
/** Notion's own name for a property type, such as "Multi-select". */
export const notionTypeLabel = (type: string) => typeLabels[type] ?? type.replaceAll("_", " ");

const idPattern = /^[a-z][a-zA-Z0-9]*(?:-[a-z0-9]+)*$/;
/** IDs that are also names of every object's built-in properties, such as "constructor", are refused. */
const reserved = (id: string) => id in Object.prototype;
const plain = (value: unknown, max: number) => typeof value === "string" && value.trim() === value && value.length >= 1 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);

/** Throws when a binding's `columns` declaration is malformed. Called by manifest validation. */
export function validateNotionColumns(value: unknown, bindingIds: readonly string[]): void {
  const fail = (message: string): never => { throw new Error(`Invalid module Notion columns: ${message}`); };
  if (!Array.isArray(value) || !value.length || value.length > 40) fail("declare 1 to 40 columns");
  const columns = value as NotionColumnDefinition[];
  for (const column of columns) {
    if (!column || typeof column !== "object" || Object.keys(column).some((key) => !["id", "label", "types", "required", "help", "aliases", "relatesTo", "options"].includes(key))) fail("unknown field");
    if (typeof column.id !== "string" || column.id.length > 40 || !idPattern.test(column.id) || reserved(column.id)) fail("column id");
    if (!plain(column.label, maxName)) fail(`label of ${column.id}`);
    if (typeof column.required !== "boolean") fail(`required of ${column.id}`);
    if (!Array.isArray(column.types) || !column.types.length || new Set(column.types).size !== column.types.length || column.types.some((type) => !(notionColumnTypes as readonly string[]).includes(type))) fail(`types of ${column.id}`);
    if (column.help !== undefined && !plain(column.help, 120)) fail(`help of ${column.id}`);
    if (column.aliases !== undefined && (!Array.isArray(column.aliases) || column.aliases.length > 10 || column.aliases.some((alias) => !plain(alias, maxName)))) fail(`aliases of ${column.id}`);
    if (column.relatesTo !== undefined && (!column.types.includes("relation") || !bindingIds.includes(column.relatesTo) || reserved(column.relatesTo))) fail(`relatesTo of ${column.id}`);
    if (column.options !== undefined) {
      if (!column.types.every((type) => notionOptionTypes.includes(type)) || !Array.isArray(column.options) || !column.options.length || column.options.length > 50) fail(`options of ${column.id}`);
      for (const option of column.options!) {
        if (!option || typeof option !== "object" || Object.keys(option).some((key) => !["id", "label", "aliases"].includes(key)) || typeof option.id !== "string" || option.id.length > 40 || !idPattern.test(option.id) || reserved(option.id) || !plain(option.label, maxName)) fail(`an option of ${column.id}`);
        if (option.aliases !== undefined && (!Array.isArray(option.aliases) || option.aliases.length > 10 || option.aliases.some((alias: unknown) => !plain(alias, maxName)))) fail(`option aliases of ${column.id}`);
      }
      if (new Set(column.options!.map((option) => option.id)).size !== column.options!.length || new Set(column.options!.map((option) => option.label)).size !== column.options!.length) fail(`duplicate option in ${column.id}`);
    }
  }
  if (new Set(columns.map((column) => column.id)).size !== columns.length) fail("duplicate column id");
  if (new Set(columns.map((column) => column.label)).size !== columns.length) fail("duplicate column label");
  if (columns.filter((column) => column.types.includes("title")).length > 1) fail("at most one column may use the title");
}

/** Throws unless a new column name is usable: one line, 1 to 100 characters, not already a column. */
export function checkNewNotionColumnName(name: unknown, properties: readonly NotionProperty[]): string {
  const value = typeof name === "string" ? name.trim() : "";
  if (!value || value.length > maxName || /[\u0000-\u001f\u007f]/.test(value)) throw new Error("A new column needs a name of 1 to 100 characters on one line.");
  if (properties.some((property) => property.name.toLowerCase() === value.toLowerCase())) throw new Error(`The database already has a column named "${value}". Choose it, or type another name.`);
  // Notion reads a property key as a name or an ID, so a name equal to a column's ID would change that column instead.
  if (properties.some((property) => sameNotionPropertyId(property.id, value))) throw new Error(`"${value}" can't be used as a column name in this database. Type another name.`);
  return value;
}

/**
 * Problems with an Admin's choices before anything is created: a column or option the Admin asked Core to create counts
 * as matched where Core can create it, and is a problem where it cannot (an option of a status column). The dashboard
 * shows these; the API refuses a save that has any.
 */
export function pendingNotionProblems(columns: readonly NotionColumnDefinition[], properties: readonly NotionProperty[], choices: NotionColumnChoices, relationTargets: Readonly<Record<string, string | undefined>> = {}): NotionColumnProblem[] {
  return checkNotionColumns(columns, properties, choices, relationTargets).problems;
}
