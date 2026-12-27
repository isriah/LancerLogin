import { integrationKeyUsable } from "../integration-crypto.ts";
import { type D1Database } from "../d1-usage.ts";
import { SchedulerBudgetError, type PassCost } from "../scheduler-budget.ts";
import { HttpError } from "../http-error.ts";
import { DiscordRateLimitError } from "../discord-rate-limit.ts";
import { bundledModuleRegistry, type ModuleDiscordCommandDefinition } from "../../../../packages/shared/src/module-platform.ts";
import { type Env, IntegrationUnreadableError, type ProviderConfiguration, passAllows, randomToken, requireDatabase, requireRole, response, sha256, sha256Hex, writeAudit } from "./core.ts";
import { deliveryPausedUntil } from "./delivery.ts";
import { discordConfiguration, discordRequest } from "./discord-core.ts";
import { listReactionsCommand } from "./discord-reactions.ts";
import { integrationRecord } from "./integration-support.ts";

type DiscordApplicationCommand = { id?: string; application_id?: string; guild_id?: string; name?: string; type?: number; description?: string; options?: readonly DiscordApplicationOption[]; default_member_permissions?: string | null };
type DiscordApplicationOption = { name?: string; description?: string; type?: number; required?: boolean; autocomplete?: boolean; choices?: readonly { name?: string; value?: string | number }[]; min_value?: number; max_value?: number; min_length?: number; max_length?: number; channel_types?: readonly number[] };
const coreDiscordManagedCommands: DiscordApplicationCommand[] = [
  { name: "pair", type: 1, description: "Link your Discord account to your LancerLogin member ID", options: [{ name: "member-id", description: "Your LancerLogin member ID", type: 3, required: true }] },
  { name: "attendance-report", type: 1, description: "Privately view your current LancerLogin attendance report" },
  { name: "code", type: 1, description: "Get a one-time code to sign in at a kiosk" },
  { name: "checkin", type: 1, description: "Check in to the meeting that is open now", options: [{ name: "code", description: "The meeting's check-in code, if the host shared one", type: 3, required: false }] },
  { name: "checkout", type: 1, description: "Check out of the meeting you checked in to" },
  { name: "label", type: 1, description: "Associate a Discord role with a matching LancerLogin label", options: [{ name: "role", description: "Discord role to associate", type: 8, required: true }] },
  // A right-click command on a message (type 3), which Discord allows no description. 8192 is Manage Messages: Discord
  // itself hides and refuses the command for everyone else, unless the server changes that under Integrations.
  { name: listReactionsCommand, type: 3, default_member_permissions: "8192" },
];
/** A module's command as Discord takes it. `slow` is Core's own setting. */
export function discordCommandPayload({ slow: _slow, ...command }: ModuleDiscordCommandDefinition): DiscordApplicationCommand { return command; }
const discordManagedCommands: DiscordApplicationCommand[] = [...coreDiscordManagedCommands, ...bundledModuleRegistry.modules.flatMap((module) => module.discordCommands.map(discordCommandPayload))];
if (new Set(discordManagedCommands.map((command) => command.name)).size !== discordManagedCommands.length) throw new Error("Discord command registration collision");
export function discordCommandMatches(actual: DiscordApplicationCommand, expected: DiscordApplicationCommand, config: Record<string, string>): boolean {
  // Everything a module can declare: a field left out here would never reach Discord once the command exists. Discord may
  // answer with a default filled in or left out, or channel types in its own order, so those compare as equal.
  const optionShape = (option: DiscordApplicationOption) => ({
    name: option.name, description: option.description, type: option.type, required: Boolean(option.required), autocomplete: Boolean(option.autocomplete),
    choices: (option.choices ?? []).map((choice) => [choice.name, choice.value]), range: [option.min_value ?? null, option.max_value ?? null], length: [option.min_length || null, option.max_length ?? null],
    channels: [...option.channel_types ?? []].sort((left, right) => left - right),
  });
  return actual.application_id === config.applicationId && actual.guild_id === config.guildId && actual.name === expected.name && actual.type === expected.type && (actual.description ?? "") === (expected.description ?? "") && (actual.default_member_permissions ?? null) === (expected.default_member_permissions ?? null) && JSON.stringify((actual.options ?? []).map(optionShape)) === JSON.stringify((expected.options ?? []).map(optionShape));
}
const managedCommandNames = discordManagedCommands.map((command) => String(command.name));
const commandNamesRecord = "INSERT INTO integration_state (installation_id, provider, state_key, external_id, content_hash, updated_at) VALUES ('primary', 'discord', 'managed-command-names', ?, ?, ?) ON CONFLICT(installation_id, provider, state_key) DO UPDATE SET external_id = excluded.external_id, content_hash = excluded.content_hash, updated_at = excluded.updated_at";
const commandNames = (value: unknown): string[] => Array.isArray(value) ? value.filter((name): name is string => typeof name === "string") : [];
const parsed = (text: unknown): unknown => { try { return JSON.parse(String(text)); } catch { return undefined; } };
/**
 * The names of the commands Core has created in this server. Core keeps its own record; an installation older than the
 * record reads them once from the audit entries each command setup left, which name the server and the commands.
 */
async function recordedDiscordCommandNames(db: D1Database, guildId: string): Promise<string[]> {
  const record = await db.prepare("SELECT external_id AS guildId, content_hash AS names FROM integration_state WHERE installation_id = 'primary' AND provider = 'discord' AND state_key = 'managed-command-names'").first<{ guildId?: string; names?: string }>();
  if (record?.guildId === guildId) return commandNames(parsed(record.names));
  const entries = await db.prepare("SELECT metadata_json AS metadata FROM audit_log WHERE installation_id = 'primary' AND action IN ('discord.commands_reconciled', 'discord.commands_auto_reconciled') ORDER BY created_at DESC LIMIT 100").all<{ metadata?: string }>();
  return [...new Set((entries.results ?? []).flatMap((entry) => { const metadata = parsed(entry.metadata) as { guildId?: unknown; commands?: unknown } | undefined; return metadata?.guildId === guildId ? commandNames(metadata.commands) : []; }))];
}
/**
 * Discord refuses command changes after about five in quick succession, so one run makes at most this many and a later
 * run continues. A new server, or one the bot was removed from and added back to, starts with no commands at all.
 */
const commandChangesPerRun = 5;
/** `commands` are the managed commands Discord confirmed. `complete` is false while some are still to be set up or removed. */
type ReconciledCommands = { applicationId: string; commands: string[]; removed: string[]; complete: boolean };
const missingCommands = (existing: readonly DiscordApplicationCommand[], config: Record<string, string>) => discordManagedCommands.filter((expected) => !existing.some((actual) => discordCommandMatches(actual, expected, config)));
async function reconcileDiscordApplicationCommands(db: D1Database, config: Record<string, string>): Promise<ReconciledCommands> {
  const application = await discordRequest<{ id?: string }>(config, "/oauth2/applications/@me", { method: "GET" });
  const applicationId = String(application.body.id ?? "");
  if (!/^\d{10,24}$/.test(applicationId)) throw new HttpError(502, "Discord did not return the bot application's identity. Confirm the saved bot token and try command reconciliation again.");
  if (config.applicationId && applicationId !== config.applicationId) throw new HttpError(400, "The saved Application ID does not belong to this bot token. Copy the Application ID from the same Discord application and replace the saved credentials.");
  const resolvedConfig = { ...config, applicationId };
  const guild = await discordRequest<{ id?: string }>(config, `/guilds/${encodeURIComponent(config.guildId)}`, { method: "GET" });
  if (String(guild.body.id ?? "") !== config.guildId) throw new HttpError(400, "Discord returned a different server than the saved Server ID. Copy the intended server ID and replace the saved credentials.");
  const channel = await discordRequest<{ guild_id?: string; type?: number }>(config, `/channels/${encodeURIComponent(config.channelId)}`, { method: "GET" });
  if (String(channel.body.guild_id ?? "") !== config.guildId || Number(channel.body.type) !== 0) throw new HttpError(400, "The attendance channel must be a text channel in the saved Discord server. Copy the intended channel and server IDs, then replace the saved credentials.");
  const path = `/applications/${encodeURIComponent(applicationId)}/guilds/${encodeURIComponent(config.guildId)}/commands`;
  const existing = await discordRequest<DiscordApplicationCommand[]>(config, path, { method: "GET" });
  if (!Array.isArray(existing.body)) throw new HttpError(502, "Discord did not return the server command list.");
  // A command Core created and no longer manages, such as a removed plugin's, is deleted below. The record is widened
  // before anything is created, so a run that stops half-way still knows every command Core made. Commands Core has no
  // record of creating are never touched, whoever added them to this application.
  const recorded = await recordedDiscordCommandNames(db, config.guildId);
  await db.prepare(commandNamesRecord).bind(config.guildId, JSON.stringify([...new Set([...recorded, ...managedCommandNames])]), new Date().toISOString()).run();
  const missing = missingCommands(existing.body, resolvedConfig);
  const stale = existing.body.filter((actual) => actual.application_id === applicationId && typeof actual.name === "string" && recorded.includes(actual.name) && !managedCommandNames.includes(actual.name) && /^\d{10,24}$/.test(String(actual.id ?? "")));
  let created = 0; const removed: string[] = [];
  try {
    for (const expected of missing.slice(0, commandChangesPerRun)) { await discordRequest(config, path, { method: "POST", body: JSON.stringify(expected) }); created += 1; }
    for (const command of stale.slice(0, commandChangesPerRun - created)) { await discordRequest(config, `${path}/${command.id}`, { method: "DELETE" }); removed.push(String(command.name)); }
  } catch (error) {
    // What went through stays, and a later run continues from there.
    if (!(error instanceof DiscordRateLimitError)) throw error;
  }
  const result = await discordRequest<DiscordApplicationCommand[]>(config, path, { method: "GET" });
  const left = Array.isArray(result.body) ? missingCommands(result.body, resolvedConfig) : discordManagedCommands;
  if (left.length > missing.length - created) throw new HttpError(502, "Discord did not confirm the managed commands. Wait briefly and try command setup again.");
  const complete = !left.length && removed.length === stale.length;
  // Until everything is done, the record keeps the names still to be removed.
  if (complete) await db.prepare(commandNamesRecord).bind(config.guildId, JSON.stringify(managedCommandNames), new Date().toISOString()).run();
  return { applicationId, commands: discordManagedCommands.filter((command) => !left.includes(command)).map((command) => String(command.name)), removed, complete };
}
/** Whether the server still has every managed command. Discord deletes them all when the bot is removed from the server. */
async function discordCommandsPresent(config: Record<string, string>): Promise<boolean> {
  const applicationId = config.applicationId || String((await discordRequest<{ id?: string }>(config, "/oauth2/applications/@me", { method: "GET" })).body.id ?? "");
  const existing = await discordRequest<DiscordApplicationCommand[]>(config, `/applications/${encodeURIComponent(applicationId)}/guilds/${encodeURIComponent(config.guildId)}/commands`, { method: "GET" });
  return !Array.isArray(existing.body) || !missingCommands(existing.body, { ...config, applicationId }).length;
}
async function discordCommandFingerprint(config: Record<string, string>): Promise<string> {
  return sha256Hex(JSON.stringify({ applicationId: config.applicationId, guildId: config.guildId, commands: discordManagedCommands }));
}
export async function discordCommandStatus(env: Env): Promise<{ commandStatus: "unavailable" | "pending" | "ready" | "failed"; commandError?: string; commandsUpdatedAt?: string; commandProgress?: { done: number; total: number } }> {
  const record = await integrationRecord(env, "discord");
  if (!record || !record.enabled || !record.verifiedAt || !integrationKeyUsable(env.INTEGRATION_KEY)) return { commandStatus: "unavailable" };
  // Credentials that cannot be read have no commands to report; the card says so through the integration's own state.
  let config: ProviderConfiguration; try { config = await discordConfiguration(env); } catch (error) { if (error instanceof IntegrationUnreadableError) return { commandStatus: "unavailable" }; throw error; }
  const fingerprint = await discordCommandFingerprint(config);
  const result = await requireDatabase(env).prepare("SELECT state_key AS stateKey, external_id AS externalId, content_hash AS contentHash, updated_at AS updatedAt FROM integration_state WHERE installation_id = 'primary' AND provider = 'discord' AND state_key IN ('managed-commands', 'managed-commands-error', 'managed-commands-progress')").all<{ stateKey: string; externalId?: string; contentHash?: string; updatedAt: string }>();
  const rows = new Map((result.results ?? []).map((row) => [row.stateKey, row]));
  const success = rows.get("managed-commands");
  if (success?.contentHash === fingerprint) return { commandStatus: "ready", commandsUpdatedAt: success.updatedAt };
  const failure = rows.get("managed-commands-error");
  if (failure?.externalId === fingerprint) return { commandStatus: "failed", commandError: failure.contentHash ?? "Command setup failed", commandsUpdatedAt: failure.updatedAt };
  const progress = rows.get("managed-commands-progress");
  return { commandStatus: "pending", ...(progress?.externalId === fingerprint ? { commandProgress: { done: Number(progress.contentHash), total: discordManagedCommands.length } } : {}) };
}
async function saveDiscordCommandSuccess(db: D1Database, config: Record<string, string>): Promise<void> {
  const now = new Date().toISOString();
  await db.batch([db.prepare("INSERT INTO integration_state (installation_id, provider, state_key, external_id, content_hash, updated_at) VALUES ('primary', 'discord', 'managed-commands', ?, ?, ?) ON CONFLICT(installation_id, provider, state_key) DO UPDATE SET external_id = excluded.external_id, content_hash = excluded.content_hash, updated_at = excluded.updated_at").bind(config.guildId, await discordCommandFingerprint(config), now), db.prepare("DELETE FROM integration_state WHERE installation_id = 'primary' AND provider = 'discord' AND state_key IN ('managed-commands-error', 'managed-commands-progress')")]);
}
/** Records a run that stopped part-way. The maintenance pass continues it, so its last attempt no longer holds it back. */
async function saveDiscordCommandProgress(db: D1Database, config: Record<string, string>, reconciled: ReconciledCommands): Promise<void> {
  await db.batch([
    db.prepare("INSERT INTO integration_state (installation_id, provider, state_key, external_id, content_hash, updated_at) VALUES ('primary', 'discord', 'managed-commands-progress', ?, ?, ?) ON CONFLICT(installation_id, provider, state_key) DO UPDATE SET external_id = excluded.external_id, content_hash = excluded.content_hash, updated_at = excluded.updated_at").bind(await discordCommandFingerprint(config), String(reconciled.commands.length), new Date().toISOString()),
    db.prepare("DELETE FROM integration_state WHERE installation_id = 'primary' AND provider = 'discord' AND state_key IN ('managed-commands', 'managed-commands-error', 'managed-commands-attempt')"),
  ]);
}
const saveDiscordCommandResult = (db: D1Database, config: Record<string, string>, reconciled: ReconciledCommands) => reconciled.complete ? saveDiscordCommandSuccess(db, config) : saveDiscordCommandProgress(db, config, reconciled);
const DISCORD_COMMAND_RECONCILE_COST: PassCost = { d1: 8, external: 5 + commandChangesPerRun };
/** The same, after the check that found commands missing. */
const DISCORD_COMMAND_CHECK_COST: PassCost = { d1: 10, external: 7 + commandChangesPerRun };
const commandCheckInterval = 60 * 60_000;
export async function autoReconcileDiscordCommands(env: Env): Promise<void> {
  if (await deliveryPausedUntil(env) !== null) return;
  const db = requireDatabase(env);
  const record = await integrationRecord(env, "discord");
  if (!record || !record.enabled || !record.verifiedAt || !env.INTEGRATION_KEY) return;
  const config = await discordConfiguration(env);
  const fingerprint = await discordCommandFingerprint(config);
  const success = await db.prepare("SELECT content_hash AS fingerprint, MAX(updated_at, COALESCE((SELECT c.updated_at FROM integration_state c WHERE c.installation_id = 'primary' AND c.provider = 'discord' AND c.state_key = 'managed-commands-checked'), '')) AS checkedAt FROM integration_state WHERE installation_id = 'primary' AND provider = 'discord' AND state_key = 'managed-commands'").first<{ fingerprint?: string; checkedAt?: string }>();
  if (success?.fingerprint === fingerprint) {
    // Once an hour, look whether the commands are still there and set them up again if not.
    const checked = new Date(); const due = new Date(checked.getTime() - commandCheckInterval).toISOString();
    if (!success.checkedAt || success.checkedAt > due || !passAllows(env, DISCORD_COMMAND_CHECK_COST)) return;
    await db.prepare("INSERT INTO integration_state (installation_id, provider, state_key, updated_at) VALUES ('primary', 'discord', 'managed-commands-checked', ?) ON CONFLICT(installation_id, provider, state_key) DO UPDATE SET updated_at = excluded.updated_at").bind(checked.toISOString()).run();
    // A check Discord refuses says nothing about the commands. The next one asks again.
    try { if (await discordCommandsPresent(config)) return; } catch (error) { if (error instanceof HttpError) return; throw error; }
  }
  // Reconciling costs up to 10 Discord requests (the application, the server, the channel, the command list before and
  // after, and at most five changes) and 8 D1 queries (the claim, the record of created commands read
  // and written twice, the result, its audit entry). The attempt is
  // claimed only when the pass can cover all of it; otherwise the failed check brings the job back in a fresh slice.
  if (!passAllows(env, DISCORD_COMMAND_RECONCILE_COST)) return;
  const now = new Date(); const cutoff = new Date(now.getTime() - 15 * 60_000).toISOString();
  const claim = await db.prepare("INSERT INTO integration_state (installation_id, provider, state_key, external_id, updated_at) VALUES ('primary', 'discord', 'managed-commands-attempt', ?, ?) ON CONFLICT(installation_id, provider, state_key) DO UPDATE SET external_id = excluded.external_id, updated_at = excluded.updated_at WHERE integration_state.external_id != excluded.external_id OR integration_state.updated_at < ?").bind(fingerprint, now.toISOString(), cutoff).run();
  if (!claim.meta?.changes) return;
  try {
    const reconciled = await reconcileDiscordApplicationCommands(db, config);
    await saveDiscordCommandResult(db, config, reconciled);
    if (!reconciled.complete) return;
    await db.prepare("INSERT INTO audit_log (id, installation_id, actor_user_id, action, target_type, target_id, metadata_json, created_at) VALUES (?, 'primary', NULL, 'discord.commands_auto_reconciled', 'integration', 'discord', ?, ?)").bind(crypto.randomUUID(), JSON.stringify({ guildId: config.guildId, commands: reconciled.commands, removed: reconciled.removed }), new Date().toISOString()).run();
  } catch (error) {
    // The budget's refusal is not Discord's answer: nothing is recorded as a command failure.
    if (error instanceof SchedulerBudgetError) throw error;
    const detail = error instanceof HttpError ? error.message.slice(0, 180) : "Discord command setup could not complete. Retry in Settings or check the saved bot connection.";
    await db.prepare("INSERT INTO integration_state (installation_id, provider, state_key, external_id, content_hash, updated_at) VALUES ('primary', 'discord', 'managed-commands-error', ?, ?, ?) ON CONFLICT(installation_id, provider, state_key) DO UPDATE SET external_id = excluded.external_id, content_hash = excluded.content_hash, updated_at = excluded.updated_at").bind(fingerprint, detail, new Date().toISOString()).run();
  }
}
export async function startDiscordVerification(request: Request, env: Env): Promise<Response> {
  const principal = await requireRole(request, env, ["admin"]); const db = requireDatabase(env); const config = await discordConfiguration(env, true);
  await db.prepare("DELETE FROM integration_verification_challenges WHERE installation_id = 'primary' AND provider = 'discord'").run();
  await discordRequest(config, "/users/@me", { method: "GET" });
  // Commands Discord had no room for yet do not hold verification up: the maintenance pass adds them once it is verified.
  const reconciled = await reconcileDiscordApplicationCommands(db, config);
  if (!reconciled.complete) await saveDiscordCommandProgress(db, config, reconciled);
  const challenge = randomToken(24); const now = new Date(); const expiresAt = new Date(now.getTime() + 10 * 60_000).toISOString();
  const payload = { content: "LancerLogin is ready to verify this server and attendance channel. An Admin should click the button below within 10 minutes.", allowed_mentions: { parse: [] }, components: [{ type: 1, components: [{ type: 2, style: 1, label: "Verify LancerLogin", custom_id: `lancerlogin-verify:${challenge}` }] }] };
  const { body } = await discordRequest(config, `/channels/${encodeURIComponent(config.channelId)}/messages`, { method: "POST", body: JSON.stringify(payload) }); const messageId = String(body.id ?? "");
  if (!messageId) throw new HttpError(502, "Discord did not return a verification message identifier");
  await db.prepare("INSERT INTO integration_verification_challenges (installation_id, provider, challenge_hash, target, external_id, expires_at, created_by, created_at) VALUES ('primary', 'discord', ?, ?, ?, ?, ?, ?) ON CONFLICT(installation_id, provider) DO UPDATE SET challenge_hash = excluded.challenge_hash, target = excluded.target, external_id = excluded.external_id, expires_at = excluded.expires_at, created_by = excluded.created_by, created_at = excluded.created_at").bind(await sha256(challenge), config.guildId, messageId, expiresAt, principal.userId, now.toISOString()).run();
  await writeAudit(db, principal, "integration.verification_started", "integration", "discord", { guildId: config.guildId, channelId: config.channelId, messageId });
  return response({ provider: "discord", verificationPending: true, expiresAt, messageId }, 202);
}
// Opening Settings > Integrations runs the maintenance pass's own guarded reconcile while commands are pending, so the
// status settles in seconds instead of at the next pass. The attempt claim keeps it from overlapping a maintenance run.
export async function checkDiscordCommands(request: Request, env: Env): Promise<Response> {
  await requireRole(request, env, ["admin"]);
  if ((await discordCommandStatus(env)).commandStatus === "pending") await autoReconcileDiscordCommands(env);
  return response(await discordCommandStatus(env));
}
export async function reconcileDiscordCommands(request: Request, env: Env): Promise<Response> {
  const principal = await requireRole(request, env, ["admin"]); const db = requireDatabase(env); const config = await discordConfiguration(env);
  const reconciled = await reconcileDiscordApplicationCommands(db, config);
  await saveDiscordCommandResult(db, config, reconciled);
  await writeAudit(db, principal, "discord.commands_reconciled", "integration", "discord", { applicationId: reconciled.applicationId, guildId: config.guildId, commands: reconciled.commands, removed: reconciled.removed });
  return response({ provider: "discord", reconciled: reconciled.complete, commands: reconciled.commands, removed: reconciled.removed, commandProgress: { done: reconciled.commands.length, total: discordManagedCommands.length } });
}
