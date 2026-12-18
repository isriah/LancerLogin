// What a module can show in Discord (SDK 1.17.0), and its translation into Discord's own message format. Pure: no
// database, no network. Plugins name actions; only this file writes and reads the IDs Discord keeps on a button.
import type { ModuleDiscordActionDefinition } from "../../../packages/shared/src/module-platform.ts";

/**
 * A button that runs one of the module's `discordActions` of kind `button`. `state` comes back with the click: up to 40
 * printable ASCII characters without spaces, such as a record ID. It is not a secret and proves nothing about the member.
 */
export type DiscordActionButton = { readonly action: string; readonly state?: string; readonly label: string; readonly style?: "primary" | "secondary" | "success" | "danger"; readonly disabled?: boolean };
/** A button that opens an `https:` address. It sends nothing back to the module. */
export type DiscordLinkButton = { readonly url: string; readonly label: string; readonly disabled?: boolean };
export type DiscordDropdownChoice = { readonly label: string; readonly value: string; readonly description?: string; readonly selected?: boolean };
/** A dropdown that runs an action of kind `dropdown`, listing fixed `choices` (up to 25) or Discord's own `pick` list. */
export type DiscordDropdown = {
  readonly action: string;
  readonly state?: string;
  readonly placeholder?: string;
  /** Fewest and most values a member can choose, 1 and 1 unless set. */
  readonly minimum?: number;
  readonly maximum?: number;
  readonly disabled?: boolean;
} & ({ readonly choices: readonly DiscordDropdownChoice[]; readonly pick?: undefined } | { readonly pick: "members" | "roles" | "channels"; readonly choices?: undefined });
/** Up to 5 buttons, or one dropdown. */
export type DiscordRow = { readonly buttons: readonly (DiscordActionButton | DiscordLinkButton)[]; readonly dropdown?: undefined } | { readonly dropdown: DiscordDropdown; readonly buttons?: undefined };
/** A formatted block under the text. `color` is `#rrggbb`. */
export type DiscordCard = {
  readonly title?: string;
  readonly url?: string;
  readonly description?: string;
  readonly color?: string;
  readonly fields?: readonly { readonly name: string; readonly value: string; readonly inline?: boolean }[];
  readonly footer?: string;
};
type DiscordFormFieldBase = { readonly id: string; readonly label: string; readonly description?: string; /** True unless set to false. */ readonly required?: boolean };
/** A box to type in: one line, or several with `long`. `minimum` and `maximum` are characters, at most 4000. */
export type DiscordFormText = DiscordFormFieldBase & { readonly kind: "text"; readonly long?: boolean; readonly placeholder?: string; readonly value?: string; readonly minimum?: number; readonly maximum?: number };
/** Fixed choices, or members of the server. `minimum` and `maximum` are how many can be chosen. */
export type DiscordFormPick = DiscordFormFieldBase & { readonly placeholder?: string; readonly minimum?: number; readonly maximum?: number } & ({ readonly kind: "dropdown"; readonly choices: readonly DiscordDropdownChoice[] } | { readonly kind: "members" });
/**
 * A form that opens over Discord and runs an action of kind `form` when the member sends it. 1 to 5 fields; a field ID is
 * the name its answer arrives under. A form cannot answer another form.
 */
export type DiscordForm = { readonly action: string; readonly state?: string; readonly title: string; readonly fields: readonly (DiscordFormText | DiscordFormPick)[] };
/** Opens a form instead of replying. */
export type DiscordFormReply = { readonly form: DiscordForm };
/** At least one part is required. Text is Discord Markdown: escape what members typed. */
export type DiscordMessageContent = { readonly content?: string; readonly card?: DiscordCard; readonly rows?: readonly DiscordRow[] };
/**
 * A reply to a command or a click. Only the member who asked sees it unless `visibility` is `channel`. With `update`, it
 * replaces the message that was clicked, which stays as visible as it was; a command has none, so it gets a private reply.
 */
export type DiscordReply = DiscordMessageContent & { readonly visibility?: "private" | "channel"; readonly update?: boolean };
/** A message body for Discord's create and edit message requests. It pings nobody; replace `allowed_mentions` to ping. */
export type DiscordMessageBody = {
  readonly content: string;
  readonly embeds: readonly Readonly<Record<string, unknown>>[];
  readonly components: readonly Readonly<Record<string, unknown>>[];
  readonly allowed_mentions: { readonly parse: readonly string[]; readonly users?: readonly string[]; readonly roles?: readonly string[] };
};

/** A message Discord would refuse. The text names the problem and never quotes the message, so it is safe to log. */
export class DiscordMessageError extends Error {
  constructor(message: string) { super(message); this.name = "DiscordMessageError"; }
}

type ActionOwner = { readonly id: string; readonly discordActions?: readonly ModuleDiscordActionDefinition[] };
const statePattern = /^[\x21-\x7e]{0,40}$/;
const customIdPattern = /^m1:([a-z][a-z0-9-]{0,30}):([a-z][a-z0-9-]{0,23}):([\x21-\x7e]{0,40})$/;
const fieldIdPattern = /^[a-z][a-z0-9-]{0,39}$/;
const buttonStyles = { primary: 1, secondary: 2, success: 3, danger: 4 } as const;
const pickTypes = { members: 5, roles: 6, channels: 8 } as const;

/** True for every ID this file writes, and for a damaged one: no other Core button starts this way. */
export const isModuleActionId = (customId: string) => customId.startsWith("m1:");
export function readModuleActionId(customId: string): { moduleId: string; action: string; state: string } | undefined {
  const match = customIdPattern.exec(customId);
  return match ? { moduleId: match[1]!, action: match[2]!, state: match[3]! } : undefined;
}

function actionId(owner: ActionOwner, kind: ModuleDiscordActionDefinition["kind"], action: string, state = ""): string {
  if (!owner.discordActions?.some((item) => item.id === action && item.kind === kind)) throw new DiscordMessageError(`A ${kind} names an action the manifest does not declare as a ${kind}`);
  if (typeof state !== "string" || !statePattern.test(state)) throw new DiscordMessageError("An action state must be at most 40 printable ASCII characters without spaces");
  return `m1:${owner.id}:${action}:${state}`;
}

/** Text Discord shows, cut with "…" at its limit. Never splits a character that takes two code units. */
function text(value: unknown, limit: number, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new DiscordMessageError(`${name} must not be empty`);
  return cut(value, limit);
}
/** A message for the member, such as why a command refused, cut to what Discord accepts. */
export const discordText = (value: string) => cut(value, 2000);
/** Optional text: blank counts as absent. */
const optional = (value: string | undefined, limit: number) => value?.trim() ? cut(value, limit) : "";
function cut(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 1).replace(/[\ud800-\udbff]$/, "")}…`;
}
function link(value: unknown, name: string): string {
  let url: URL | undefined;
  try { url = new URL(String(value)); } catch { /* refused below */ }
  if (!url || url.protocol !== "https:" || url.href.length > 512) throw new DiscordMessageError(`${name} must be an https address of at most 512 characters`);
  return url.href;
}

function button(owner: ActionOwner, item: DiscordActionButton | DiscordLinkButton) {
  const label = text(item.label, 80, "A button label"); const disabled = item.disabled === true ? { disabled: true } : {};
  if ("url" in item) return { type: 2, style: 5, label, url: link(item.url, "A button link"), ...disabled };
  const style = item.style ?? "secondary";
  if (!Object.hasOwn(buttonStyles, style)) throw new DiscordMessageError("A button style is unknown");
  return { type: 2, style: buttonStyles[style], label, custom_id: actionId(owner, "button", item.action, item.state), ...disabled };
}

function dropdown(owner: ActionOwner, item: DiscordDropdown) {
  const limits = pickLimits(item.minimum ?? 1, item.maximum, item.choices?.length);
  const shared = {
    custom_id: actionId(owner, "dropdown", item.action, item.state), ...limits,
    ...(item.placeholder === undefined ? {} : { placeholder: text(item.placeholder, 150, "A dropdown placeholder") }), ...(item.disabled === true ? { disabled: true } : {}),
  };
  if (!item.choices) {
    if (!item.pick || !Object.hasOwn(pickTypes, item.pick)) throw new DiscordMessageError("A dropdown needs choices or something to pick");
    return { type: pickTypes[item.pick], ...shared };
  }
  return { type: 3, ...shared, options: dropdownOptions(item.choices, limits.max_values) };
}
function pickLimits(minimum: number, most: number | undefined, choices = 25) {
  const maximum = most ?? Math.max(1, minimum);
  if (!Number.isSafeInteger(minimum) || !Number.isSafeInteger(maximum) || minimum < 0 || maximum < 1 || minimum > maximum || maximum > Math.min(25, choices)) throw new DiscordMessageError("A dropdown's minimum and maximum must fit its choices, up to 25");
  return { min_values: minimum, max_values: maximum };
}
function dropdownOptions(choices: readonly DiscordDropdownChoice[], maximum: number) {
  if (choices.length > 25) throw new DiscordMessageError("A dropdown lists at most 25 choices");
  if (new Set(choices.map((choice) => choice.value)).size !== choices.length) throw new DiscordMessageError("A dropdown's choices must have different values");
  if (choices.filter((choice) => choice.selected === true).length > maximum) throw new DiscordMessageError("A dropdown selects more choices than its maximum");
  return choices.map((choice) => {
    // A value is never cut: the module would get back something it did not send.
    if (typeof choice.value !== "string" || !choice.value.trim() || choice.value.length > 100) throw new DiscordMessageError("A dropdown value must be 1 to 100 characters");
    return { label: text(choice.label, 100, "A dropdown label"), value: choice.value, ...(optional(choice.description, 100) ? { description: optional(choice.description, 100) } : {}), ...(choice.selected === true ? { default: true } : {}) };
  });
}

function formField(field: DiscordFormText | DiscordFormPick) {
  if (typeof field.id !== "string" || !fieldIdPattern.test(field.id)) throw new DiscordMessageError("A form field ID must be lowercase letters, digits and dashes, at most 40");
  const required = field.required !== false; const description = optional(field.description, 100);
  const shared = { custom_id: field.id, required, ...(optional(field.placeholder, field.kind === "text" ? 100 : 150) ? { placeholder: optional(field.placeholder, field.kind === "text" ? 100 : 150) } : {}) };
  let component: Record<string, unknown>;
  if (field.kind === "text") {
    const minimum = field.minimum ?? 0; const maximum = field.maximum ?? 4000; const value = field.value ?? "";
    if (!Number.isSafeInteger(minimum) || !Number.isSafeInteger(maximum) || minimum < 0 || maximum < 1 || minimum > maximum || maximum > 4000) throw new DiscordMessageError("A text field's minimum and maximum must be 0 to 4000 characters");
    // Never cut: a member who sends the form unchanged would save the shortened text.
    if (typeof value !== "string" || value.length > maximum) throw new DiscordMessageError("A text field starts with more text than its maximum");
    component = { type: 4, ...shared, style: field.long === true ? 2 : 1, min_length: minimum, max_length: maximum, ...(value ? { value } : {}) };
  } else if (field.kind === "dropdown" || field.kind === "members") {
    if (field.kind === "dropdown" && !Array.isArray(field.choices)) throw new DiscordMessageError("A dropdown needs choices or something to pick");
    const limits = pickLimits(field.minimum ?? (required ? 1 : 0), field.maximum, field.kind === "dropdown" ? field.choices.length : undefined);
    if (required && limits.min_values === 0) throw new DiscordMessageError("A required form field needs a minimum of at least 1");
    component = field.kind === "members" ? { type: pickTypes.members, ...shared, ...limits } : { type: 3, ...shared, ...limits, options: dropdownOptions(field.choices, limits.max_values) };
  } else throw new DiscordMessageError("A form field kind is unknown");
  return { type: 18, label: text(field.label, 45, "A form field label"), ...(description ? { description } : {}), component };
}

/** Turn a module's form into Discord's format, or throw a `DiscordMessageError`. */
export function discordFormBody(owner: ActionOwner, form: DiscordForm): Readonly<Record<string, unknown>> {
  if (!form || !Array.isArray(form.fields) || !form.fields.length || form.fields.length > 5) throw new DiscordMessageError("A form has 1 to 5 fields");
  if (new Set(form.fields.map((field) => field.id)).size !== form.fields.length) throw new DiscordMessageError("A form's fields must have different IDs");
  return { custom_id: actionId(owner, "form", form.action, form.state), title: text(form.title, 45, "A form title"), components: form.fields.map(formField) };
}

/** What a member sent in a form: typed text by field ID, and chosen values or Discord IDs by field ID. */
export type DiscordFormAnswers = { readonly fields: Readonly<Record<string, string>>; readonly picks: Readonly<Record<string, readonly string[]>> };
/**
 * The answers in a form as Discord sends them, or undefined when it is not shaped like a form this file writes. Core does
 * not remember which fields the form had, so a handler treats a missing answer as blank.
 */
export function readFormAnswers(components: unknown): DiscordFormAnswers | undefined {
  if (!Array.isArray(components) || !components.length || components.length > 5) return undefined;
  // No prototype: a field may be called "constructor", and a missing one must read as undefined.
  const fields = Object.create(null) as Record<string, string>; const picks = Object.create(null) as Record<string, readonly string[]>;
  for (const entry of components as { type?: unknown; component?: { type?: unknown; custom_id?: unknown; value?: unknown; values?: unknown } }[]) {
    const item = entry?.type === 18 ? entry.component : undefined; const id = item?.custom_id;
    if (!item || typeof id !== "string" || !fieldIdPattern.test(id) || id in fields || id in picks) return undefined;
    if (item.type === 4) {
      const value = item.value ?? "";
      if (typeof value !== "string" || value.length > 4000) return undefined;
      fields[id] = value;
    } else if (item.type === 3 || item.type === pickTypes.members) {
      const values = chosenValues(item.values ?? [], item.type !== 3);
      if (!values) return undefined;
      picks[id] = values;
    } else return undefined;
  }
  return Object.freeze({ fields: Object.freeze(fields), picks: Object.freeze(picks) });
}
/** A dropdown's values as Discord sends them, or undefined when they are not. `ids` for Discord's own lists. */
export function chosenValues(values: unknown, ids: boolean): readonly string[] | undefined {
  if (!Array.isArray(values) || values.length > 25 || values.some((value) => typeof value !== "string" || !value || value.length > 100 || ids && !/^\d{10,24}$/.test(value))) return undefined;
  return Object.freeze([...values as string[]]);
}

function embed(card: DiscordCard) {
  const fields = (card.fields ?? []).map((field) => ({ name: text(field.name, 256, "A card field name"), value: text(field.value, 1024, "A card field value"), inline: field.inline === true }));
  if (fields.length > 25) throw new DiscordMessageError("A card has at most 25 fields");
  if (card.color !== undefined && !/^#[0-9a-f]{6}$/i.test(card.color)) throw new DiscordMessageError("A card color must look like #1a2b3c");
  const title = optional(card.title, 256); const footer = optional(card.footer, 2048);
  // Discord counts all of a message's card text together. The description gives way; the rest is refused.
  const room = 6000 - title.length - footer.length - fields.reduce((total, field) => total + field.name.length + field.value.length, 0);
  if (room < 0) throw new DiscordMessageError("A card holds at most 6000 characters");
  const description = room > 0 ? optional(card.description, Math.min(4096, room)) : "";
  if (!title && !description && !footer && !fields.length) throw new DiscordMessageError("A card must not be empty");
  return {
    ...(title ? { title } : {}), ...(description ? { description } : {}), ...(card.url === undefined ? {} : { url: link(card.url, "A card link") }),
    ...(card.color === undefined ? {} : { color: Number.parseInt(card.color.slice(1), 16) }), ...(fields.length ? { fields } : {}), ...(footer ? { footer: { text: footer } } : {}),
  };
}

/**
 * Turn a module's message into Discord's format, or throw a `DiscordMessageError`. Every part is always present, so an
 * edit with this body removes the text, card or buttons it leaves out.
 */
export function discordMessageBody(owner: ActionOwner, message: DiscordMessageContent): DiscordMessageBody {
  const rows = message.rows ?? [];
  if (rows.length > 5) throw new DiscordMessageError("A message has at most 5 rows");
  const components = rows.map((row) => {
    if (row.dropdown ? row.buttons : !row.buttons) throw new DiscordMessageError("A row holds buttons or one dropdown");
    if (row.dropdown) return { type: 1, components: [dropdown(owner, row.dropdown)] };
    if (!row.buttons!.length || row.buttons!.length > 5) throw new DiscordMessageError("A row holds 1 to 5 buttons");
    return { type: 1, components: row.buttons!.map((item) => button(owner, item)) };
  });
  const ids = components.flatMap((row) => row.components.flatMap((item) => "custom_id" in item ? [item.custom_id] : []));
  if (new Set(ids).size !== ids.length) throw new DiscordMessageError("Two buttons or dropdowns in a message need a different action or state");
  const content = typeof message.content === "string" && message.content.trim() ? cut(message.content, 2000) : "";
  const embeds = message.card ? [embed(message.card)] : [];
  if (!content && !embeds.length && !components.length) throw new DiscordMessageError("A message must not be empty");
  return { content, embeds, components, allowed_mentions: { parse: [] } };
}

/**
 * The HTTP answer to a command, click or form. `clicked` says whether there is a message to replace, and `formAllowed`
 * whether Discord accepts a form in answer.
 */
export function discordReplyBody(owner: ActionOwner, reply: string | DiscordReply | DiscordFormReply, clicked: boolean, formAllowed = true): { type: 4 | 7 | 9; data: Readonly<Record<string, unknown>> } {
  if (typeof reply === "string") return { type: 4, data: { content: text(reply, 2000, "A reply"), flags: 64, allowed_mentions: { parse: [] } } };
  if (!reply || typeof reply !== "object") throw new DiscordMessageError("A reply must be text or a message");
  if ("form" in reply && reply.form !== undefined) {
    if (!formAllowed) throw new DiscordMessageError("A form cannot answer another form or a slow handler");
    if (["content", "card", "rows"].some((part) => (reply as Record<string, unknown>)[part] !== undefined)) throw new DiscordMessageError("A reply opens a form or shows a message, not both");
    return { type: 9, data: discordFormBody(owner, reply.form) };
  }
  const message = reply as DiscordReply; const body = discordMessageBody(owner, message);
  if (message.update === true && clicked) return { type: 7, data: body };
  // Anything but an explicit "channel" stays private.
  return { type: 4, data: message.visibility === "channel" && message.update !== true ? body : { ...body, flags: 64 } };
}
