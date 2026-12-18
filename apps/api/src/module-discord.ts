import type { ModuleDefinition, ModuleDiscordActionDefinition, ModuleDiscordCommandDefinition } from "../../../packages/shared/src/module-platform.ts";
import { bundledModuleRegistry } from "../../../packages/shared/src/module-platform.ts";
import type { D1Database } from "./d1-usage.ts";
import { captureModuleServiceDatabase } from "./module-database-scope.ts";
import { requireModuleService } from "./module-platform.ts";
import { activeRosterIdentityForDiscord } from "./core-roster-projection.ts";
import { HttpError } from "./http-error.ts";
import type { CoreModuleServices } from "./module-contributions.ts";
import { chosenValues, type DiscordFormAnswers, type DiscordFormReply, type DiscordReply, readFormAnswers, readModuleActionId } from "./module-discord-message.ts";
import { installedApiModules } from "./installed-api-modules.ts";

export type DiscordModuleInteraction = {
  id?: string;
  type?: number;
  data?: { name?: string; options?: Array<{ name?: string; value?: string; focused?: boolean }> };
  member?: { user?: { id?: string } };
  user?: { id?: string };
};
/** The roster member a Discord account is linked to. `externalId` is the member ID people use. */
export type DiscordLinkedMember = { readonly id: string; readonly externalId: string; readonly firstName: string; readonly lastName: string };
/** What a command or action handler receives besides its database (SDK 1.17.0). */
export type DiscordModuleContext = {
  /** Core's services, as a job gets them: no one is signed in, so a call to another module needs an Admin's grant. */
  readonly services: CoreModuleServices;
  /** The active member linked to the Discord account that asked, or undefined. One database read. */
  linkedMember(): Promise<DiscordLinkedMember | undefined>;
  /** The same for another account. An undefined ID, such as an empty dropdown's first value, is no member, never the one asking. */
  linkedMember(discordUserId: string | undefined): Promise<DiscordLinkedMember | undefined>;
};
/**
 * A command's options by name. Each method reads options of one declared type, and returns undefined when the member left
 * the option out. It throws an `HttpError` for the member when the value does not fit the declaration, which happens while
 * Discord still has an older version of the command.
 */
export type DiscordCommandOptions = {
  text(name: string): string | undefined;
  integer(name: string): number | undefined;
  number(name: string): number | undefined;
  boolean(name: string): boolean | undefined;
  /** A Discord user ID. `context.linkedMember(id)` finds the roster member. */
  user(name: string): string | undefined;
  /** A Discord role ID. */
  role(name: string): string | undefined;
  /** A Discord channel ID. */
  channel(name: string): string | undefined;
};
export type DiscordCommandContext = DiscordModuleContext & { readonly options: DiscordCommandOptions };
/** Text is a private reply. Handlers written before SDK 1.17.0 take three arguments and return text. */
export type DiscordModuleInteractionHandler = (db: D1Database, interaction: DiscordModuleInteraction, now: number, context: DiscordCommandContext) => Promise<string | DiscordReply | DiscordFormReply>;
/** One click on a button, choice from a dropdown or form sent (SDK 1.17.0). */
export type DiscordModuleAction = {
  readonly id: string;
  /** What the module put on the button. Check the record again: the message may be old, and anyone who sees it can click. */
  readonly state: string;
  /** A dropdown's chosen values, or the Discord IDs picked; empty for a button or form. */
  readonly values: readonly string[];
  /** What was typed in a form, by field ID. A field left blank is empty, and one the form did not have is undefined. */
  readonly fields: Readonly<Partial<Record<string, string>>>;
  /** What was chosen in a form's dropdown and member fields, by field ID. */
  readonly picks: Readonly<Partial<Record<string, readonly string[]>>>;
  readonly discordUserId: string;
  /** Different for every click, so a double click has two. */
  readonly interactionId: string;
};
export type DiscordModuleActionHandler = (db: D1Database, action: DiscordModuleAction, now: number, context: DiscordModuleContext) => Promise<string | DiscordReply | DiscordFormReply>;
/** Builds a module's services over its scoped database. */
export type DiscordServicesFactory = (moduleId: string, db: D1Database, discordUserId: string | undefined) => CoreModuleServices;
/** One suggestion: `name` is what the member sees, `value` what the command receives when they pick it. Each is at most 100 characters. */
export type DiscordModuleSuggestion = { readonly name: string; readonly value: string };
/** What a member is typing in an option the manifest declares with `autocomplete`. */
export type DiscordModuleAutocompleteRequest = {
  readonly option: string;
  /** The text typed so far; empty when the member has just opened the option. */
  readonly value: string;
  readonly discordUserId: string;
};
export type DiscordModuleAutocompleteHandler = (db: D1Database, request: DiscordModuleAutocompleteRequest, now: number) => Promise<readonly DiscordModuleSuggestion[]>;
export type DiscordModuleContribution = { moduleId: string; handlers: Readonly<Record<string, DiscordModuleInteractionHandler>> };
const discordIdPattern = /^\d{10,24}$/;
const interactionUserId = (interaction: Pick<DiscordModuleInteraction, "member" | "user">) => { const id: unknown = interaction.member?.user?.id ?? interaction.user?.id; return typeof id === "string" && discordIdPattern.test(id) ? id : undefined; };

function moduleContext(moduleId: string, db: D1Database, discordUserId: string | undefined, services: DiscordServicesFactory | undefined): DiscordModuleContext {
  let built: CoreModuleServices | undefined;
  return Object.freeze({
    get services() { if (!services) throw new Error("Core services are unavailable here"); return built ??= services(moduleId, db, discordUserId); },
    async linkedMember(...asked: [discordUserId?: string]) {
      const id = asked.length ? asked[0] : discordUserId;
      return id === undefined ? undefined : await activeRosterIdentityForDiscord(db, "primary", id) ?? undefined;
    },
  });
}

function commandOptions(command: ModuleDiscordCommandDefinition, sent: unknown): DiscordCommandOptions {
  const read = (name: string, type: number): unknown => {
    const declared = command.options?.find((option) => option.name === name);
    if (declared?.type !== type) throw new Error("A Discord option is read as a type its manifest does not declare");
    const value: unknown = Array.isArray(sent) ? sent.find((option) => option?.name === name)?.value : undefined;
    if (value === undefined || value === null) return undefined;
    const within = (amount: number, low = -Infinity, high = Infinity) => amount >= low && amount <= high;
    const valid = declared.type === 3 ? typeof value === "string" && within(value.length, declared.min_length, declared.max_length ?? 6000)
      : declared.type === 4 || declared.type === 10 ? typeof value === "number" && Number.isFinite(value) && (declared.type === 10 || Number.isSafeInteger(value)) && within(value, declared.min_value, declared.max_value)
      : declared.type === 5 ? typeof value === "boolean" : typeof value === "string" && discordIdPattern.test(value);
    const choices: readonly { readonly value: unknown }[] | undefined = "choices" in declared ? declared.choices : undefined;
    if (!valid || choices && !choices.some((choice) => choice.value === value)) throw new HttpError(400, `The ${name} option isn't valid. Pick it again, or ask an Operator for help.`);
    return value;
  };
  return Object.freeze({
    text: (name: string) => read(name, 3) as string | undefined, integer: (name: string) => read(name, 4) as number | undefined, number: (name: string) => read(name, 10) as number | undefined,
    boolean: (name: string) => read(name, 5) as boolean | undefined, user: (name: string) => read(name, 6) as string | undefined, channel: (name: string) => read(name, 7) as string | undefined, role: (name: string) => read(name, 8) as string | undefined,
  });
}

type DiscordCommandRegistry = { modules: readonly ModuleDefinition[]; get(id: string): ModuleDefinition | undefined; discordCommandOwner(name: string): ModuleDefinition | undefined };

export function createModuleDiscordDispatcher(registry: DiscordCommandRegistry, contributions: readonly DiscordModuleContribution[]) {
  const handlers = new Map<string, DiscordModuleInteractionHandler>(); const contributedModules = new Set<string>();
  for (const contribution of contributions) {
    const module = registry.get(contribution.moduleId);
    if (!module || contributedModules.has(module.id)) throw new Error("Invalid module Discord contribution");
    contributedModules.add(module.id);
    const expected = new Set(module.discordCommands.map((command) => command.name)); const actual = Object.keys(contribution.handlers);
    if (actual.length !== expected.size || actual.some((name) => !expected.has(name))) throw new Error("Module Discord handlers do not match declared commands");
    for (const [name, handler] of Object.entries(contribution.handlers)) {
      if (handlers.has(name) || registry.discordCommandOwner(name)?.id !== module.id) throw new Error("Discord command handler collision");
      handlers.set(name, handler);
    }
  }
  for (const module of registry.modules) if (module.discordCommands.length && !contributedModules.has(module.id)) throw new Error("Module Discord command handlers are missing");
  return async (db: D1Database, interaction: DiscordModuleInteraction, now = Date.now(), services?: DiscordServicesFactory): Promise<string | DiscordReply | DiscordFormReply | null> => {
    const name = interaction.data?.name; if (!name) return null;
    const owner = registry.discordCommandOwner(name); if (!owner) return null;
    const handler = handlers.get(name); if (!handler) return null;
    const generation = await requireModuleService(db, owner.id);
    const scoped = captureModuleServiceDatabase(db, owner.id, generation);
    const command = owner.discordCommands.find((item) => item.name === name)!;
    // Defined on the context itself, so its `services` is still built only when used.
    const context = Object.freeze(Object.defineProperties({}, { ...Object.getOwnPropertyDescriptors(moduleContext(owner.id, scoped, interactionUserId(interaction), services)), options: { value: commandOptions(command, interaction.data?.options), enumerable: true } })) as DiscordCommandContext;
    return handler(scoped, interaction, now, context);
  };
}

/** A module's message that its owner can no longer answer, in words for the member who clicked. */
export const discordActionGone = "This button or menu no longer works. Run the command again, or ask an Operator for help.";
export const discordModuleOff = (label: string) => `${label} is turned off. Ask an Admin for help.`;
/** The component types Discord reports for each kind of action: a button, or one of its dropdowns. */
const actionComponents = { button: [2], dropdown: [3, 5, 6, 8] } as const;
const noAnswers: DiscordFormAnswers = Object.freeze({ fields: Object.freeze(Object.create(null)), picks: Object.freeze(Object.create(null)) });

/**
 * Finds the handler for a click on a module's button or dropdown, or a form it opened, and checks the request against the
 * manifest without touching the database; a click no installed module answers for is refused with `discordActionGone`.
 * `run` then checks that the module is enabled and set up, and calls the handler.
 */
export function createModuleDiscordActions(registry: DiscordCommandRegistry, contributions: readonly { moduleId: string; handlers: Readonly<Record<string, DiscordModuleActionHandler>> }[]) {
  const handlers = new Map(contributions.map((contribution) => [contribution.moduleId, contribution.handlers]));
  return (interaction: DiscordModuleClick): DiscordPreparedAction => {
    const named = typeof interaction.data?.custom_id === "string" ? readModuleActionId(interaction.data.custom_id) : undefined;
    const module = named && registry.get(named.moduleId); const declared = module?.discordActions?.find((action) => action.id === named?.action);
    const available = module && handlers.get(module.id); const handler = declared && available && Object.hasOwn(available, declared.id) ? available[declared.id] : undefined;
    const discordUserId = interactionUserId(interaction); const type = interaction.data?.component_type;
    if (!named || !module || !declared || !handler || !discordUserId || typeof interaction.id !== "string" || !discordIdPattern.test(interaction.id) || (declared.kind === "form" ? interaction.type !== 5 : interaction.type !== 3 || !(actionComponents[declared.kind] as readonly unknown[]).includes(type))) throw new HttpError(404, discordActionGone);
    const values = declared.kind === "dropdown" ? chosenValues(interaction.data?.values, type !== 3) : [];
    const answers = declared.kind === "form" ? readFormAnswers(interaction.data?.components) : noAnswers;
    if (!values || !answers) throw new HttpError(400, discordActionGone);
    const action = Object.freeze({ id: declared.id, state: named.state, values: Object.freeze(values), ...answers, discordUserId, interactionId: interaction.id });
    return { module, declared, async run(db, now = Date.now(), services) {
      let generation: number;
      try { generation = await requireModuleService(db, module.id); }
      catch (error) { throw error instanceof HttpError && error.status === 409 ? new HttpError(409, discordModuleOff(module.label)) : error; }
      const scoped = captureModuleServiceDatabase(db, module.id, generation);
      return handler(scoped, action, now, moduleContext(module.id, scoped, discordUserId, services));
    } };
  };
}
export type DiscordPreparedAction = { readonly module: ModuleDefinition; readonly declared: ModuleDiscordActionDefinition; run(db: D1Database, now?: number, services?: DiscordServicesFactory): Promise<string | DiscordReply | DiscordFormReply> };
/** A click or form as Discord sends it: the ID Core wrote, the kind of component, and what was chosen or typed. */
export type DiscordModuleClick = Omit<DiscordModuleInteraction, "data"> & { data?: { custom_id?: string; component_type?: number; values?: string[]; components?: unknown } };

/** Discord shows at most 25 suggestions and refuses the whole reply when a name or value is empty or over 100 characters. */
export const discordSuggestionLimit = 25;
const suggestionLength = 100;

/**
 * Suggestions for the option a member is typing in, or none when the command, option or member's account is not one a
 * module answers for. The module must be enabled and set up, as for its commands.
 */
export function createModuleDiscordAutocomplete(registry: DiscordCommandRegistry, contributions: readonly { moduleId: string; handlers: Readonly<Record<string, DiscordModuleAutocompleteHandler>> }[]) {
  const handlers = new Map(contributions.map((contribution) => [contribution.moduleId, contribution.handlers]));
  return async (db: D1Database, interaction: DiscordModuleInteraction, now = Date.now()): Promise<DiscordModuleSuggestion[]> => {
    const name = interaction.data?.name; const owner = typeof name === "string" ? registry.discordCommandOwner(name) : undefined;
    const focused = Array.isArray(interaction.data?.options) ? interaction.data.options.find((option) => option?.focused === true) : undefined;
    const declared = owner?.discordCommands.find((command) => command.name === name)?.options?.find((option) => option.name === focused?.name);
    const available = owner ? handlers.get(owner.id) : undefined;
    const handler = name && available && Object.hasOwn(available, name) ? available[name] : undefined;
    const discordUserId = interaction.member?.user?.id ?? interaction.user?.id;
    if (!owner || declared?.type !== 3 || !declared.autocomplete || !handler || typeof focused?.value !== "string" || typeof discordUserId !== "string" || !/^\d{10,24}$/.test(discordUserId)) return [];
    const generation = await requireModuleService(db, owner.id);
    const suggestions = await handler(captureModuleServiceDatabase(db, owner.id, generation), { option: declared.name, value: focused.value.slice(0, suggestionLength), discordUserId }, now);
    // Discord refuses a whole reply for one bad suggestion. A long name is cut; a value is never cut, since the command would receive it.
    return suggestions.filter((item) => item.name.trim() && item.value && item.value.length <= suggestionLength).slice(0, discordSuggestionLimit)
      .map((item) => ({ name: item.name.length > suggestionLength ? `${item.name.slice(0, suggestionLength - 1)}…` : item.name, value: item.value }));
  };
}

export const suggestModuleDiscordOptions = createModuleDiscordAutocomplete(bundledModuleRegistry, installedApiModules
  .flatMap((module) => module.discordAutocomplete ? [{ moduleId: module.moduleId, handlers: module.discordAutocomplete }] : []));

export const prepareModuleDiscordAction = createModuleDiscordActions(bundledModuleRegistry, installedApiModules
  .flatMap((module) => module.discordActions ? [{ moduleId: module.moduleId, handlers: module.discordActions }] : []));

export const dispatchModuleDiscordCommand = createModuleDiscordDispatcher(bundledModuleRegistry, installedApiModules
  .flatMap((module) => module.discord ? [{ moduleId: module.moduleId, handlers: module.discord }] : []));
