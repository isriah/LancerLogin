import { useEffect, useMemo, useState, type FormEvent } from "react";
import { api } from "./dashboard-api";
import {
  choicesFromMatches, choicesFromSuggestions, exactNotionColumns, fillUndecidedNotionColumns, notionColumnFits, notionColumnProblemText, notionCreateType, notionOptionsCreatable, notionTypeLabel, pendingNotionProblems,
  type NotionColumnChoice, type NotionColumnDefinition, type NotionColumnMatches, type NotionColumnProblem, type NotionColumnSuggestion, type NotionProperty,
} from "../../../packages/shared/src/notion-columns.ts";
import type { NotionBindingStatus, NotionStatus } from "./notion-binding-field.tsx";

// The column-matching table for a Notion database whose module declared the columns it needs (SDK 1.12.0). The Admin
// pastes the database's link; Core reads its columns and suggests one for each; the Admin confirms or changes them, or
// asks Core to create a missing column or option; Save stores the database and the matches together.

type Preview =
  | { bound: false; dataSources: { id: string; name: string }[] }
  | {
    bound: true; database: { databaseId: string; dataSourceId: string; name: string; link: string }; properties: NotionProperty[];
    suggestions: Record<string, NotionColumnSuggestion>; matches: NotionColumnMatches | null; decided: string[] | null; problems: NotionColumnProblem[]; relationTargets: Record<string, string>;
  };
type Loaded = Extract<Preview, { bound: true }>;
type SaveReply = { bound: boolean; dataSources: { id: string; name: string }[]; integration: NotionStatus };
type Notice = { tone: "success" | "error" | "warning" | "neutral"; text: string; details?: string[] };
type Choices = Record<string, NotionColumnChoice>;

const createValue = "+create";
const isCreate = (picked: unknown): picked is { readonly create: true } => Boolean(picked) && typeof picked === "object";
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** The control for one binding with columns: the saved summary, or the link field and the matching table. */
export function NotionColumnsControl({ binding, usable, onChanged }: { binding: NotionBindingStatus & { columns: NotionColumnDefinition[] }; usable: boolean; onChanged: (status: NotionStatus) => void }) {
  const id = `integration-notion-${binding.moduleId}-${binding.id}`;
  const columns = binding.columns;
  const path = `/admin/integrations/notion/bindings/${encodeURIComponent(binding.moduleId)}/${encodeURIComponent(binding.id)}`;
  // "summary" shows the saved state; "link" asks for a database; "table" matches columns.
  const [mode, setMode] = useState<"summary" | "link" | "table">(binding.bound ? "summary" : "link");
  const [link, setLink] = useState("");
  const [sources, setSources] = useState<{ id: string; name: string }[]>([]);
  const [sourceId, setSourceId] = useState("");
  const [preview, setPreview] = useState<Loaded>();
  const [choices, setChoices] = useState<Choices>({});
  const [touched, setTouched] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>();
  const [savedProblems, setSavedProblems] = useState<NotionColumnProblem[]>([]);

  /**
   * Read a database's columns: the one chosen now when `database` is omitted. `open` shows the table; otherwise it opens
   * only when the saved matches need attention, and any notice on screen stays.
   */
  async function read(database?: string, dataSourceId?: string, open = true) {
    setBusy(true); if (open) setNotice(undefined);
    try {
      const reply = await api<Preview>(`${path}/columns`, { method: "POST", body: JSON.stringify(database === undefined ? {} : { database, ...(dataSourceId ? { dataSourceId } : {}) }) });
      if (!reply.bound) { setSources(reply.dataSources); setSourceId(reply.dataSources[0]?.id ?? ""); setNotice({ tone: "neutral", text: "This database has more than one data source. Choose one, then read its columns." }); return; }
      setSources([]); setPreview(reply); setTouched(new Set()); setSavedProblems(reply.problems);
      // Saved matches, with any column the Admin never decided (and any missing option) filled from its exact name, as Core does.
      setChoices(reply.matches ? fillUndecidedNotionColumns(columns, choicesFromMatches(columns, reply.matches), exactNotionColumns(columns, reply.properties, reply.relationTargets), new Set(reply.decided ?? [])) : choicesFromSuggestions(columns, reply.suggestions, reply.properties));
      if (open || reply.problems.length || !reply.matches) setMode("table");
    } catch (error) { setNotice({ tone: "error", text: (error as Error).message }); }
    finally { setBusy(false); }
  }
  // A saved database is checked when the page opens, so a column deleted in Notion shows here before anything fails.
  useEffect(() => { if (binding.bound && usable && !preview) void read(undefined, undefined, false); }, [binding.bound, usable]);
  useEffect(() => { if (!binding.bound) setMode("link"); }, [binding.bound]);

  const targets = preview?.relationTargets ?? {};
  const properties = preview?.properties ?? [];
  const problems = useMemo(() => preview ? pendingNotionProblems(columns, properties, choices, targets) : [], [preview, choices]);
  const problemFor = (column: string, option?: string) => problems.find((problem) => problem.column === column && problem.option === option);
  const creates = Object.values(choices).reduce((count, choice) => count + (choice.create !== undefined ? 1 : 0) + Object.values(choice.options ?? {}).filter(isCreate).length, 0);
  const createNames = Object.values(choices).flatMap((choice) => choice.create !== undefined ? [choice.create.trim().toLowerCase()] : []);
  const nameProblem = (name: string) => !name.trim() ? "Type a name for the new column." : name.trim().length > 100 ? "Use at most 100 characters."
    : properties.some((property) => property.name.toLowerCase() === name.trim().toLowerCase()) ? `The database already has a column named "${name.trim()}". Choose it instead.`
    : createNames.filter((other) => other === name.trim().toLowerCase()).length > 1 ? "Two new columns can't have the same name." : undefined;
  const nameProblems = columns.filter((column) => choices[column.id]?.create !== undefined && nameProblem(choices[column.id]!.create!)).length;
  const blocking = problems.length + nameProblems;

  function choose(column: NotionColumnDefinition, value: string) {
    const property = properties.find((item) => item.id === value);
    const next: NotionColumnChoice = value === createValue ? { create: column.label } : value ? { propertyId: value } : {};
    if (column.options) {
      // Options follow the column: guessed again from the new column's options, or created where Core can.
      const optionsFrom = property?.options ?? [];
      const creatable = value === createValue || Boolean(property && notionOptionsCreatable(property.type));
      const options = Object.fromEntries(column.options.flatMap((option): [string, string | { create: true }][] => {
        const found = optionsFrom.find((item) => item.name === option.label) ?? optionsFrom.find((item) => item.name.toLowerCase() === option.label.toLowerCase());
        return found && value !== createValue ? [[option.id, found.id]] : creatable ? [[option.id, { create: true }]] : [];
      }));
      if (Object.keys(options).length) Object.assign(next, { options });
    }
    setChoices({ ...choices, [column.id]: next }); setTouched(new Set(touched).add(column.id));
  }
  function chooseOption(column: NotionColumnDefinition, optionId: string, value: string) {
    const current = choices[column.id] ?? {};
    const options = { ...(current.options ?? {}) };
    if (value === createValue) options[optionId] = { create: true }; else if (value) options[optionId] = value; else delete options[optionId];
    setChoices({ ...choices, [column.id]: { ...current, options } }); setTouched(new Set(touched).add(`${column.id}:${optionId}`));
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!preview || blocking) return;
    setBusy(true); setNotice(undefined);
    try {
      const reply = await api<SaveReply & { created?: { columns: string[]; options: number } }>(path, { method: "PUT", body: JSON.stringify({ database: preview.database.databaseId, dataSourceId: preview.database.dataSourceId, columns: choices }) });
      onChanged(reply.integration);
      const made = [reply.created?.columns.length ? `created ${reply.created.columns.map((name) => `"${name}"`).join(", ")}` : "", reply.created?.options ? `added ${plural(reply.created.options, "option")}` : ""].filter(Boolean);
      setNotice({ tone: "success", text: `Saved.${made.length ? ` In Notion, Core ${made.join(" and ")}.` : ""}` });
      setSavedProblems([]); setMode("summary");
      // The saved matches, read back, so the summary and the next edit start from what Notion has now.
      await read(undefined, undefined, false);
    } catch (error) {
      const details = (error as { details?: unknown }).details;
      setNotice({ tone: "error", text: (error as Error).message, ...(Array.isArray(details) ? { details: details.map(String) } : {}) });
    } finally { setBusy(false); }
  }
  /** Back to the saved state. A preview of another database is dropped and the chosen one read again, so nothing shown or saved next is the other one. */
  function backToSummary() {
    setMode("summary"); setNotice(undefined);
    if (preview && binding.dataSourceId && preview.database.dataSourceId !== binding.dataSourceId) { setPreview(undefined); void read(undefined, undefined, false); }
  }
  async function clear() {
    if (!window.confirm(`Clear the database for ${binding.label}? ${binding.moduleLabel} stops using it until you choose one again.`)) return;
    setBusy(true); setNotice(undefined);
    try { const reply = await api<SaveReply>(path, { method: "DELETE" }); setPreview(undefined); setLink(""); setMode("link"); onChanged(reply.integration); setNotice({ tone: "success", text: "Database cleared." }); }
    catch (error) { setNotice({ tone: "error", text: (error as Error).message }); }
    finally { setBusy(false); }
  }

  const savedCount = binding.matches ? columns.filter((column) => binding.matches![column.id]).length : 0;
  const needsAttention = binding.bound && (savedProblems.length > 0 || !binding.matches);
  const pill = !binding.bound ? (binding.required ? ["warning", "Not chosen"] : [undefined, "Not chosen"])
    : needsAttention ? (savedProblems.length ? ["error", "Needs attention"] : ["warning", "Check columns"]) : ["success", "Ready"];
  const showTable = mode === "table" && preview;
  const used = new Set(Object.values(choices).map((choice) => choice.propertyId).filter(Boolean));
  const unused = properties.filter((property) => !used.has(property.id));
  const usedBy = new Map(columns.flatMap((column) => choices[column.id]?.propertyId ? [[choices[column.id]!.propertyId!, column.label] as const] : []));

  return <div className="notion-binding notion-columns" aria-labelledby={`${id}-title`}>
    <div className="notion-binding-heading">
      <h4 id={`${id}-title`}>{binding.label}{!binding.required && <span className="notion-binding-optional"> (optional)</span>}</h4>
      <span className="status-pill ui-status" {...(pill[0] ? { "data-tone": pill[0] } : {})}>{pill[1]}</span>
    </div>
    <p className="notion-note" id={`${id}-reason`}>{binding.reason}</p>

    {mode === "summary" && binding.bound && <>
      <p className="notion-binding-current">Database: {binding.link ? <a href={binding.link} target="_blank" rel="noreferrer">{binding.name || "Open in Notion"}<span className="visually-hidden"> (opens in a new tab)</span></a> : binding.name}
        {binding.matches && <> &middot; {savedCount} of {columns.length} columns matched</>}</p>
      {savedProblems.length > 0 && <p className="ui-status" data-tone="error" role="alert">{savedProblems.map((problem) => notionColumnProblemText(problem, columns)).join(" ")} {binding.moduleLabel} can't use this database until you fix it.</p>}
      {!binding.matches && !savedProblems.length && <p className="ui-status" data-tone="warning" role="status">Match this database's columns before {binding.moduleLabel} can use it.</p>}
      <div className="notion-actions">
        <button className={`ui-button${needsAttention ? " ui-button--primary" : ""}`} type="button" disabled={busy || !usable} onClick={() => preview && preview.database.dataSourceId === binding.dataSourceId ? setMode("table") : void read()}>{busy ? "Reading columns…" : needsAttention ? "Match columns" : "Change column matches"}</button>
        <button className="ui-button" type="button" disabled={busy || !usable} onClick={() => { setLink(""); setSources([]); setMode("link"); }}>Change database</button>
        <button className="ui-button" type="button" disabled={busy} onClick={() => void clear()}>Clear</button>
      </div>
    </>}

    {mode === "link" && <form className="ui-form" autoComplete="off" noValidate onSubmit={(event) => { event.preventDefault(); if (!link.trim()) { setNotice({ tone: "error", text: "Paste the database's link from Notion." }); return; } void read(link.trim(), sources.length ? sourceId : undefined); }}>
      <div className="notion-binding-fields">
        <label htmlFor={`${id}-link`}>{binding.bound ? "Another database's link" : "Database link"}<input id={`${id}-link`} name={`${id}-link`} className="ui-control" type="text" inputMode="url" autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={2000} aria-describedby={`${id}-link-help`} disabled={busy || !usable} value={link} onChange={(event) => { setLink(event.target.value); setSources([]); setNotice(undefined); }} /></label>
        {sources.length > 0 && <label htmlFor={`${id}-source`}>Data source<select id={`${id}-source`} name={`${id}-source`} className="ui-control ui-native-select" disabled={busy} value={sourceId} onChange={(event) => setSourceId(event.target.value)}>{sources.map((source) => <option key={source.id} value={source.id}>{source.name || "Untitled data source"}</option>)}</select></label>}
      </div>
      <p className="field-help" id={`${id}-link-help`}>Copy the link from the database's own page in Notion (&hellip; menu &gt; Copy link), not a page that only shows a view of it. Add the LancerLogin connection to the database first.</p>
      <div className="notion-actions">
        <button className="ui-button ui-button--primary" type="submit" disabled={busy || !usable || !link.trim()}>{busy ? "Reading columns…" : "Read columns"}</button>
        {binding.bound && <button className="ui-button" type="button" disabled={busy} onClick={backToSummary}>Cancel</button>}
      </div>
    </form>}

    {showTable && <form className="notion-columns-form" noValidate onSubmit={(event) => void save(event)}>
      <p className="notion-binding-current">Database: <a href={preview.database.link} target="_blank" rel="noreferrer">{preview.database.name || "Open in Notion"}<span className="visually-hidden"> (opens in a new tab)</span></a> &middot; {plural(properties.length, "column")}
        <button className="notion-columns-link-button" type="button" disabled={busy} onClick={() => void read(preview.database.databaseId, preview.database.dataSourceId)}>Read again</button>
        <button className="notion-columns-link-button" type="button" disabled={busy} onClick={() => { setLink(""); setMode("link"); }}>Use a different database</button></p>
      {savedProblems.length > 0 && <p className="ui-status" data-tone="error" role="alert">{savedProblems.map((problem) => notionColumnProblemText(problem, columns)).join(" ")}</p>}
      {!preview.matches && <p className="field-help">Core guessed a column for each one {binding.moduleLabel} needs. Check the guesses, change any that are wrong, or create a column. Nothing changes in Notion until you save.</p>}
      <div className="notion-columns-table-wrap">
        <table className="ui-table notion-columns-table">
          <caption className="visually-hidden">Columns {binding.moduleLabel} needs in {preview.database.name || "this database"}</caption>
          <thead><tr><th scope="col">{binding.moduleLabel} needs</th><th scope="col">Column in your database</th><th scope="col">Match</th></tr></thead>
          <tbody>{columns.map((column) => <ColumnRows key={column.id} column={column} choice={choices[column.id] ?? {}} preview={preview} touched={touched} usedBy={usedBy} problem={problemFor(column.id)} optionProblem={(option) => problemFor(column.id, option)} nameProblem={nameProblem} busy={busy} formId={id} onChoose={(value) => choose(column, value)} onOption={(option, value) => chooseOption(column, option, value)} onName={(name) => setChoices({ ...choices, [column.id]: { ...choices[column.id], create: name } })} />)}</tbody>
        </table>
      </div>
      {unused.length > 0 && <details className="notion-columns-unused">
        <summary>{plural(unused.length, "column")} {binding.moduleLabel} won't use</summary>
        <ul>{unused.map((property) => <li key={property.id}><strong>{property.name}</strong> &middot; {notionTypeLabel(property.type)}</li>)}</ul>
        <p className="field-help">{binding.moduleLabel} never reads or writes these. Add, rename or remove them freely.</p>
      </details>}
      <p className="ui-status" data-tone={blocking ? "error" : "neutral"} role="status">{blocking ? `${plural(blocking, "choice")} still needed before saving.` : creates ? `Saving creates ${plural(creates, "item")} in Notion. Core only adds; it never renames or removes anything.` : "Every column is matched."}</p>
      <div className="notion-actions">
        <button className="ui-button ui-button--primary" type="submit" disabled={busy || !usable || blocking > 0}>{busy ? "Saving…" : creates ? `Save and create ${creates} in Notion` : "Save matches"}</button>
        {binding.bound && binding.matches && <button className="ui-button" type="button" disabled={busy} onClick={backToSummary}>Cancel</button>}
      </div>
    </form>}

    {notice && <div className="ui-status" data-tone={notice.tone} role={notice.tone === "error" ? "alert" : "status"}><p>{notice.text}</p>{notice.details?.length ? <ul>{notice.details.map((detail) => <li key={detail}>{detail}</li>)}</ul> : null}</div>}
  </div>;
}

type RowProps = {
  column: NotionColumnDefinition; choice: NotionColumnChoice; preview: Loaded; touched: Set<string>; problem?: NotionColumnProblem; usedBy: ReadonlyMap<string, string>;
  optionProblem: (option: string) => NotionColumnProblem | undefined; nameProblem: (name: string) => string | undefined; busy: boolean; formId: string;
  onChoose: (value: string) => void; onOption: (option: string, value: string) => void; onName: (name: string) => void;
};

/** One column's row, and a row for each option it writes. */
function ColumnRows({ column, choice, preview, touched, problem, usedBy, optionProblem, nameProblem, busy, formId, onChoose, onOption, onName }: RowProps) {
  const selectId = `${formId}-column-${column.id}`;
  const properties = preview.properties;
  const fits = properties.filter((property) => notionColumnFits(column, property, preview.relationTargets));
  const wrong = properties.filter((property) => !fits.includes(property));
  const createType = notionCreateType(column);
  const value = choice.create !== undefined ? createValue : choice.propertyId ?? "";
  const suggestion = preview.suggestions[column.id];
  const saved = preview.matches?.[column.id];
  const property = properties.find((item) => item.id === choice.propertyId);
  const guessed = !touched.has(column.id) && !saved && choice.propertyId && suggestion?.propertyId === choice.propertyId && (suggestion.reason === "similar" || suggestion.reason === "alias");
  const pill = problem ? ["error", problem.code === "missing" ? "Deleted in Notion" : problem.code === "type" ? "Type changed" : "Choose a column"]
    : choice.create !== undefined ? [undefined, "Will be created"] : !choice.propertyId ? (column.required ? ["error", "Choose a column"] : [undefined, "Not used"])
    : guessed ? ["warning", "Best guess"] : ["success", "Matched"];
  const why = guessed ? suggestion?.reason === "alias" ? `${property?.name} is a usual name for ${column.label}.` : `${property?.name} looks like ${column.label}.` : undefined;
  const name = choice.create ?? "";
  const nameError = choice.create !== undefined ? nameProblem(name) : undefined;
  const optionsProperty = choice.create !== undefined ? undefined : property;
  const optionsCreatable = choice.create !== undefined || Boolean(property && notionOptionsCreatable(property.type));

  return <>
    <tr className={problem && (problem.code === "missing" || problem.code === "type") ? "notion-columns-flagged" : undefined}>
      <th scope="row"><span className="notion-columns-need"><strong>{column.label}</strong><span className="notion-columns-type">{column.types.map(notionTypeLabel).join(" or ")}</span>{!column.required && <span className="notion-columns-type">Optional</span>}</span>{column.help && <span className="field-help notion-columns-help">{column.help}</span>}</th>
      <td className="notion-columns-pick">
        <select id={selectId} className="ui-control ui-native-select" aria-label={`Column for ${column.label}`} aria-invalid={problem ? true : undefined} disabled={busy} value={value} onChange={(event) => onChoose(event.target.value)}>
          <option value="">{column.required ? "Choose a column…" : "Don't use"}</option>
          {choice.propertyId && !property && <option value={choice.propertyId} disabled>{preview.matches?.[column.id]?.name ?? "A column"} (deleted in Notion)</option>}
          <optgroup label={`${column.types.map(notionTypeLabel).join(" or ")} columns`}>
            {fits.map((item) => { const other = usedBy.get(item.id); const taken = other !== undefined && other !== column.label; return <option key={item.id} value={item.id} disabled={taken}>{taken ? `${item.name} (used for ${other})` : item.name}</option>; })}
            {!fits.length && <option value="" disabled>None in this database</option>}
          </optgroup>
          {createType && <option value={createValue}>Create a new {notionTypeLabel(createType).toLowerCase()} column…</option>}
          {wrong.length > 0 && <optgroup label="Wrong type">{wrong.map((item) => <option key={item.id} value={item.id} disabled>{item.name} ({notionTypeLabel(item.type)})</option>)}</optgroup>}
        </select>
        {choice.create !== undefined && <label className="notion-columns-new-name" htmlFor={`${selectId}-name`}>New column name<input id={`${selectId}-name`} className="ui-control" type="text" maxLength={100} autoComplete="off" aria-invalid={nameError ? true : undefined} disabled={busy} value={name} onChange={(event) => onName(event.target.value)} /></label>}
        {nameError && <p className="field-help error">{nameError}</p>}
        {why && <p className="field-help">{why}</p>}
        {!createType && !fits.length && <p className="field-help">Core can't create this type of column. Add it in Notion, then read the columns again.</p>}
        {problem && <p className="field-help error">{notionColumnProblemText(problem, [column])}</p>}
      </td>
      <td><span className="status-pill ui-status" {...(pill[0] ? { "data-tone": pill[0] } : {})}>{pill[1]}</span></td>
    </tr>
    {(choice.propertyId || choice.create !== undefined) && column.options?.map((option) => {
      const picked = choice.options?.[option.id];
      const issue = optionProblem(option.id);
      const optionValue = isCreate(picked) ? createValue : picked ?? "";
      const optionPill = issue ? ["error", issue.code === "option_missing" ? "Deleted in Notion" : "Choose an option"] : isCreate(picked) ? [undefined, "Will be created"] : ["success", "Matched"];
      return <tr key={option.id} className="notion-columns-option">
        <th scope="row"><span className="notion-columns-need"><span aria-hidden="true">&#8627;</span> Option: <strong>{option.label}</strong></span></th>
        <td className="notion-columns-pick">
          <select className="ui-control ui-native-select" aria-label={`${column.label} option for ${option.label}`} aria-invalid={issue ? true : undefined} disabled={busy} value={optionValue} onChange={(event) => onOption(option.id, event.target.value)}>
            <option value="">Choose an option…</option>
            {(optionsProperty?.options ?? []).map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            {optionsCreatable && <option value={createValue}>Create option "{option.label}"</option>}
          </select>
          {!optionsCreatable && !optionValue && <p className="field-help">Add this option to the {property?.name ?? column.label} column in Notion, then read the columns again.</p>}
        </td>
        <td><span className="status-pill ui-status" {...(optionPill[0] ? { "data-tone": optionPill[0] } : {})}>{optionPill[1]}</span></td>
      </tr>;
    })}
  </>;
}
