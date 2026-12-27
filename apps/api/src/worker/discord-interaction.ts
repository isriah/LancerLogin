import { issueDiscordKioskCode } from "../discord-kiosk-codes.ts";
import { discordCheckInCodeForm, readDiscordCheckInButton } from "../discord-check-in.ts";
import { requireCheckOutSql } from "../attendance-lifecycle.ts";
import { discordAttendance } from "./attendance.ts";
import { submitContest } from "../contest-review.ts";
import { HttpError } from "../http-error.ts";
import { bundledModuleRegistry, type ModuleDefinition } from "../../../../packages/shared/src/module-platform.ts";
import { discordModuleOff, type DiscordServicesFactory, dispatchModuleDiscordCommand, prepareModuleDiscordAction, suggestModuleDiscordOptions } from "../module-discord.ts";
import { type DiscordFormReply, DiscordMessageError, type DiscordReply, discordReplyBody, discordText, isModuleActionId, readFormAnswers } from "../module-discord-message.ts";
import { isModuleAuthorityDenied } from "../module-database-scope.ts";
import { type Env, type WorkerContext, moduleScopedEnvironment, publicSetupRefusal, requireDatabase, response, sha256, writeAudit } from "./core.ts";
import { attendanceDiscordDatabase, discordAttendanceReport, discordEphemeral, verifyDiscordInteraction } from "./discord-contests.ts";
import { discordInteractionConfiguration } from "./discord-core.ts";
import { discordLabelAdmin, discordManageableRole, discordRoleColor, discordSnowflake } from "./discord-label-roles.ts";
import { linkedAbsentMembers } from "./discord-notifications.ts";
import { listReactionsCommand, reactionMessages, readReactions } from "./discord-reactions.ts";
import { markIntegrationVerified } from "./integration-support.ts";
import { coreModuleServices } from "./module-runtime.ts";
import { finishSlowReply, slowReplyAddress, slowReplyStart, type SlowReply } from "./discord-slow-reply.ts";

/** Why a module's command or click failed, in words for the member. Anything unexpected is logged without its message, which could hold member data. */
function moduleDiscordFailure(error: unknown, moduleId: string | undefined, label: string | undefined): string {
  if (isModuleAuthorityDenied(error) && label) return discordModuleOff(label);
  if (error instanceof HttpError) return discordText(error.message);
  console.error(JSON.stringify({ event: "module_discord_failed", module: moduleId ?? null, reason: error instanceof DiscordMessageError ? error.message : error instanceof Error ? error.name : "unknown" }));
  return "This could not be completed. Try again or ask an Operator for help.";
}

export async function discordInteraction(request: Request, env: Env, context?: WorkerContext): Promise<Response> {
  // Anyone can call this endpoint, so a setup problem gets the generic text (N16); Settings > Integrations says why.
  const { config, record } = await discordInteractionConfiguration(env).catch(publicSetupRefusal("LancerLogin can't answer Discord requests right now.")); const raw = await request.text();
  if (!await verifyDiscordInteraction(request, config, raw)) throw new HttpError(401, "Discord interaction signature is invalid");
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return discordEphemeral("This Discord request is malformed. Try the command again, or ask an Operator for help."); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return discordEphemeral("This Discord request is malformed. Try the command again, or ask an Operator for help.");
  const interaction = parsed as { id?: string; type?: number; guild_id?: string; channel_id?: string; data?: { custom_id?: string; component_type?: number; values?: string[]; components?: unknown; name?: string; type?: number; target_id?: string; options?: { name?: string; value?: string }[] }; member?: { user?: { id?: string } }; user?: { id?: string }; message?: { id?: string }; application_id?: string; token?: string };
  if (interaction.type === 1) return response({ type: 1 });
  // Discord asks for suggestions as a member types (type 4) and accepts only suggestions (type 8) back, so every refusal
  // and failure is an empty list. The command itself explains the problem when it runs.
  if (interaction.type === 4) {
    const suggestions = record.enabled === 0 || !record.verifiedAt || interaction.guild_id !== config.guildId ? [] : await suggestModuleDiscordOptions(requireDatabase(env), interaction).catch(() => []);
    return response({ type: 8, data: { choices: suggestions } });
  }
  const customId = interaction.data?.custom_id ?? ""; const rawDiscordUserId = interaction.member?.user?.id ?? interaction.user?.id; const discordUserId = typeof rawDiscordUserId === "string" && /^\d{10,24}$/.test(rawDiscordUserId) ? rawDiscordUserId : undefined; const messageId = interaction.message?.id; const db = requireDatabase(env);
  if (record.enabled === 0) return discordEphemeral("LancerLogin's Discord integration is disabled. Ask an Admin to enable and verify it before trying again.");
  if (interaction.type === 3 && customId.startsWith("lancerlogin-verify:") && discordUserId && messageId) {
    const token = customId.slice("lancerlogin-verify:".length);
    const challenge = await db.prepare("SELECT challenge_hash AS challengeHash, target, external_id AS externalId, expires_at AS expiresAt FROM integration_verification_challenges WHERE installation_id = 'primary' AND provider = 'discord'").first<{ challengeHash: string; target: string; externalId: string; expiresAt: string }>();
    if (!challenge || challenge.expiresAt <= new Date().toISOString() || challenge.challengeHash !== await sha256(token) || challenge.externalId !== messageId || challenge.target !== interaction.guild_id) return discordEphemeral("This LancerLogin verification request is invalid or expired. Start verification again from the dashboard.");
    await markIntegrationVerified(db, "discord", null, { discordUserId, guildId: interaction.guild_id, messageId });
    return discordEphemeral("LancerLogin is verified. You can return to the dashboard.");
  }
  if (!record?.verifiedAt) return discordEphemeral("This LancerLogin Discord integration has not been verified by an Admin.");
  const moduleServices: DiscordServicesFactory = (moduleId, scoped, asking) => coreModuleServices(moduleScopedEnvironment(env, scoped), moduleId, { discordUserId: asking });
  /** Answers at once, or when the manifest calls the handler slow, starts Discord's wait and fills the reply in afterwards. */
  const answer = async (module: ModuleDefinition, work: () => Promise<string | DiscordReply | DiscordFormReply | null>, slow: SlowReply["mode"] | undefined, clicked: boolean, formAllowed: boolean): Promise<Response> => {
    const failure = (error: unknown) => moduleDiscordFailure(error, module.id, module.label); const address = slow && context ? slowReplyAddress(interaction) : undefined;
    if (slow && context && address) {
      const mode = slow === "update" && !clicked ? "private" : slow;
      context.waitUntil(finishSlowReply({ owner: module, mode, ...address, work, failure }));
      return slowReplyStart(mode);
    }
    try { return response(discordReplyBody(module, await work() ?? "", clicked, formAllowed)); }
    catch (error) { return discordEphemeral(failure(error)); }
  };
  const commandOwner = interaction.type === 2 && interaction.data?.name ? bundledModuleRegistry.discordCommandOwner(interaction.data.name) : undefined;
  if (commandOwner) {
    if (interaction.guild_id !== config.guildId) return discordEphemeral("Use this command in the Discord server configured for this LancerLogin installation.");
    const command = commandOwner.discordCommands.find((item) => item.name === interaction.data?.name);
    return answer(commandOwner, () => dispatchModuleDiscordCommand(db, interaction, Date.now(), moduleServices), command?.slow, false, true);
  }
  if ((interaction.type === 3 || interaction.type === 5) && isModuleActionId(customId)) {
    if (interaction.guild_id !== config.guildId) return discordEphemeral("Use this in the Discord server configured for this LancerLogin installation.");
    let prepared: ReturnType<typeof prepareModuleDiscordAction>;
    try { prepared = prepareModuleDiscordAction(interaction); }
    catch (error) { return discordEphemeral(moduleDiscordFailure(error, undefined, undefined)); }
    // Discord names the message when a button on it opened the form; a form a command opened has none to replace.
    return answer(prepared.module, () => prepared.run(db, Date.now(), moduleServices), prepared.declared.slow, interaction.type === 3 || Boolean(messageId), interaction.type === 3);
  }
  if (interaction.type === 2 && interaction.data?.type === 3 && interaction.data.name === listReactionsCommand) {
    // Discord decides who may run this, and shows it only on a message the member can see.
    if (interaction.guild_id !== config.guildId) return discordEphemeral("Use this in the Discord server configured for this LancerLogin installation.");
    const address = slowReplyAddress(interaction); const { channel_id: channelId, data: { target_id: targetId } } = interaction;
    if (!context || !address) return discordEphemeral("This request is malformed. Try List reactions again, or ask an Operator for help.");
    context.waitUntil(finishSlowReply({ owner: { id: "core" }, mode: "private", ...address, work: async () => reactionMessages(await readReactions(config, channelId, targetId)), failure: (error) => moduleDiscordFailure(error, undefined, undefined) }));
    return slowReplyStart("private");
  }
  if (interaction.type === 2 && interaction.data?.name === "label") {
    if (interaction.guild_id !== config.guildId || !discordUserId) return discordEphemeral("Use /label in the configured Discord server with a paired Admin account.");
    try {
      const admin = await discordLabelAdmin(db, discordUserId);
      const roleId = interaction.data.options?.find((option) => option.name === "role")?.value;
      if (!discordSnowflake(roleId)) return discordEphemeral("Choose a Discord role with /label @ROLE.");
      const role = await discordManageableRole(config, roleId);
      const label = await db.prepare("SELECT id, name FROM member_labels WHERE installation_id = 'primary' AND active = 1 AND name = ? COLLATE NOCASE").bind(role.name).first<{ id: string; name: string }>();
      if (!label) return discordEphemeral(`No active LancerLogin label exactly matches the role ${role.name}. No association was made.`);
      const conflict = await db.prepare("SELECT label_id AS labelId, role_id AS roleId FROM discord_label_role_mappings WHERE installation_id = 'primary' AND (label_id = ? OR (guild_id = ? AND role_id = ?))").bind(label.id, config.guildId, roleId).first<{ labelId: string; roleId: string }>();
      if (conflict) return discordEphemeral(conflict.labelId === label.id && conflict.roleId === roleId ? "That label and Discord role are already associated." : "That label or Discord role is already associated with a different counterpart. Unlink it in Settings first.");
      const token = crypto.randomUUID(); const now = new Date(); const expiresAt = new Date(now.getTime() + 5 * 60_000).toISOString();
      await db.prepare("INSERT INTO discord_label_role_challenges (id_hash, installation_id, label_id, guild_id, role_id, discord_user_id, expires_at, created_at) VALUES (?, 'primary', ?, ?, ?, ?, ?, ?)").bind(await sha256(token), label.id, config.guildId, roleId, discordUserId, expiresAt, now.toISOString()).run();
      await writeAudit(db, admin, "discord.label_role_association_offered", "member_label", label.id, { roleId, guildId: config.guildId });
      return response({ type: 4, data: { content: `Associate Discord role **${role.name}** with LancerLogin label **${label.name}**? This saves the mapping. Role assignments change only when an Admin runs Sync to Discord in the dashboard.`, flags: 64, allowed_mentions: { parse: [] }, components: [{ type: 1, components: [{ type: 2, style: 1, label: "Confirm association", custom_id: `lancerlogin-label:${token}` }] }] } });
    } catch (error) { return discordEphemeral(error instanceof HttpError ? error.message : "The label association could not be prepared. Try again or ask an Admin to check the integration."); }
  }
  if (interaction.type === 3 && customId.startsWith("lancerlogin-label:")) {
    if (interaction.guild_id !== config.guildId || !discordUserId) return discordEphemeral("This label confirmation is invalid for this server.");
    try {
      const admin = await discordLabelAdmin(db, discordUserId);
      const token = customId.slice("lancerlogin-label:".length);
      if (!/^[0-9a-f-]{36}$/.test(token)) return discordEphemeral("This label confirmation is invalid or expired. Run /label again.");
      const hash = await sha256(token); const challenge = await db.prepare("SELECT label_id AS labelId, guild_id AS guildId, role_id AS roleId, discord_user_id AS discordUserId, expires_at AS expiresAt, used_at AS usedAt FROM discord_label_role_challenges WHERE installation_id = 'primary' AND id_hash = ?").bind(hash).first<{ labelId: string; guildId: string; roleId: string; discordUserId: string; expiresAt: string; usedAt?: string }>();
      if (!challenge || challenge.discordUserId !== discordUserId || challenge.guildId !== config.guildId || challenge.usedAt || challenge.expiresAt <= new Date().toISOString()) return discordEphemeral("This label confirmation is invalid or expired. Run /label again.");
      const role = await discordManageableRole(config, challenge.roleId);
      const label = await db.prepare("SELECT id, name FROM member_labels WHERE installation_id = 'primary' AND id = ? AND active = 1").bind(challenge.labelId).first<{ id: string; name: string }>();
      if (!label || label.name.toLocaleLowerCase() !== role.name.toLocaleLowerCase()) return discordEphemeral("The label or Discord role changed. Run /label again.");
      const conflict = await db.prepare("SELECT label_id FROM discord_label_role_mappings WHERE installation_id = 'primary' AND (label_id = ? OR (guild_id = ? AND role_id = ?))").bind(label.id, config.guildId, role.id).first();
      if (conflict) return discordEphemeral("That label or role is already associated. Review it in Settings.");
      const now = new Date().toISOString(); const claimed = await db.prepare("UPDATE discord_label_role_challenges SET used_at = ? WHERE installation_id = 'primary' AND id_hash = ? AND used_at IS NULL AND expires_at > ?").bind(now, hash, now).run();
      if ((claimed.meta?.changes ?? 0) !== 1) return discordEphemeral("This confirmation was already used. Run /label again.");
      try { await db.prepare("INSERT INTO discord_label_role_mappings (installation_id, label_id, guild_id, role_id, role_name, role_color, created_by, created_at) VALUES ('primary', ?, ?, ?, ?, ?, ?, ?)").bind(label.id, config.guildId, role.id, role.name, discordRoleColor(role), admin.userId, now).run(); }
      catch (error) { if (/unique|constraint/i.test(String(error))) return discordEphemeral("That label or role was associated by another Admin. Review it in Settings."); throw error; }
      await writeAudit(db, admin, "discord.label_role_associated", "member_label", label.id, { guildId: config.guildId, roleId: role.id });
      return discordEphemeral(`Associated **${label.name}** with **${role.name}**. Review and run Sync to Discord in Settings when ready.`);
    } catch (error) { return discordEphemeral(error instanceof HttpError ? error.message : "The label association could not be saved. Try again or ask an Admin to check the integration."); }
  }
  if (interaction.type === 2 && interaction.data?.name === "attendance-report") {
    if (interaction.guild_id !== config.guildId) return discordEphemeral("Use this command in the Discord server configured for this LancerLogin installation.");
    if (!discordUserId || interaction.data.options !== undefined && (!Array.isArray(interaction.data.options) || interaction.data.options.length > 0)) return discordEphemeral("This attendance-report request is malformed. Try /attendance-report again, or ask an Operator for help.");
    try { return discordEphemeral(await discordAttendanceReport(await attendanceDiscordDatabase(db), discordUserId)); }
    catch (error) { return discordEphemeral(error instanceof HttpError ? error.message : "Attendance is unavailable. Ask an Admin to review the module."); }
  }
  if (interaction.type === 2 && interaction.data?.name === "code") {
    if (interaction.guild_id !== config.guildId) return discordEphemeral("Use this command in the Discord server configured for this LancerLogin installation.");
    if (!discordUserId || interaction.data.options !== undefined && (!Array.isArray(interaction.data.options) || interaction.data.options.length > 0)) return discordEphemeral("This code request is malformed. Try /code again, or ask an Operator for help.");
    try { return discordEphemeral(await issueDiscordKioskCode(await attendanceDiscordDatabase(db), discordUserId)); }
    catch (error) { return discordEphemeral(error instanceof HttpError ? error.message : "Attendance is unavailable. Ask an Admin to review the module."); }
  }
  if (interaction.type === 2 && (interaction.data?.name === "checkin" || interaction.data?.name === "checkout")) {
    const action = interaction.data.name === "checkin" ? "check_in" : "check_out";
    if (interaction.guild_id !== config.guildId) return discordEphemeral("Use this command in the Discord server configured for this LancerLogin installation.");
    const options = interaction.data.options;
    const codeOption = Array.isArray(options) ? options.find((option) => option.name === "code") : undefined;
    const malformed = options !== undefined && (!Array.isArray(options) || options.length > (action === "check_in" ? 1 : 0) || options.length === 1 && (!codeOption || typeof codeOption.value !== "string" || codeOption.value.length > 20));
    if (!discordUserId || !interaction.id || malformed) return discordEphemeral(`This request is malformed. Try /${interaction.data.name} again, or ask an Operator for help.`);
    try { return discordEphemeral(await discordCheckInReply(await attendanceDiscordDatabase(db), discordUserId, action, String(interaction.id), codeOption?.value as string | undefined)); }
    catch (error) { return discordEphemeral(error instanceof HttpError ? error.message : "Attendance is unavailable. Ask an Admin to review the module."); }
  }
  const checkInButton = interaction.type === 3 || interaction.type === 5 ? readDiscordCheckInButton(customId) : undefined;
  if (checkInButton) {
    if (interaction.guild_id !== config.guildId) return discordEphemeral("Use this button in the Discord server configured for this LancerLogin installation.");
    const { action, meetingId } = checkInButton; const code = interaction.type === 5 ? readFormAnswers(interaction.data?.components)?.fields.code : undefined;
    if (!discordUserId || !interaction.id || interaction.type === 5 && (action !== "check_in" || !code || code.length > 20)) return discordEphemeral("This request is malformed. Choose Check in again, or ask an Operator for help.");
    try { return discordEphemeral(await discordCheckInReply(await attendanceDiscordDatabase(db), discordUserId, action, String(interaction.id), code, meetingId)); }
    catch (error) {
      if (interaction.type === 3 && error instanceof HttpError && error.code === "discord_check_in_code_needed") return response({ type: 9, data: discordCheckInCodeForm(meetingId) });
      return discordEphemeral(error instanceof HttpError ? error.message : "Attendance is unavailable. Ask an Admin to review the module.");
    }
  }
  if (interaction.type === 3 && customId === "lancerlogin-attendance-report") {
    if (interaction.guild_id !== config.guildId) return discordEphemeral("Use this button in the Discord server configured for this LancerLogin installation.");
    if (!discordUserId || !messageId || interaction.channel_id !== config.channelId) return discordEphemeral("This attendance-report button is invalid or expired. Ask an Operator for help.");
    try {
      const attendanceDb = await attendanceDiscordDatabase(db);
      const manager = await attendanceDb.prepare("SELECT discord_channel_manager_enabled AS enabled FROM organization_settings WHERE installation_id = 'primary'").first<{ enabled?: number }>();
      const tracked = await attendanceDb.prepare("SELECT external_id AS externalId FROM integration_state WHERE installation_id = 'primary' AND provider = 'discord' AND state_key = 'channel-manager-howto'").first<{ externalId?: string }>();
      if (!manager?.enabled || !tracked?.externalId || tracked.externalId !== messageId) return discordEphemeral("This attendance-report button is invalid or expired. Ask an Operator for help.");
      return discordEphemeral(await discordAttendanceReport(attendanceDb, discordUserId));
    } catch (error) { return discordEphemeral(error instanceof HttpError ? error.message : "Attendance is unavailable. Ask an Admin to review the module."); }
  }
  if (interaction.type === 2 && interaction.data?.name === "pair" && discordUserId && interaction.guild_id === config.guildId) {
    const memberId = interaction.data.options?.find((option) => option.name === "member-id")?.value?.trim();
    if (!memberId || memberId.length > 80) return discordEphemeral("Provide your LancerLogin member ID with /pair. Ask an Operator for help if you need it.");
    // Member IDs ignore case: the exact ID wins, and an ID that matches two members only in case matches neither.
    const member = await db.prepare("SELECT id, discord_user_id AS discordUserId, active FROM members WHERE installation_id = 'primary' AND (external_id = ?1 OR (active = 1 AND external_id = ?1 COLLATE NOCASE AND (SELECT COUNT(*) FROM members d WHERE d.installation_id = 'primary' AND d.active = 1 AND d.external_id = ?1 COLLATE NOCASE) = 1) OR id = (SELECT f.member_id FROM member_former_ids f WHERE f.installation_id = 'primary' AND f.external_id = ?1)) ORDER BY external_id = ?1 DESC, external_id = ?1 COLLATE NOCASE DESC LIMIT 1").bind(memberId).first<{ id: string; discordUserId?: string; active: number }>();
    if (!member || !member.active || member.discordUserId) return discordEphemeral("That member ID cannot be paired. Ask an Operator for help.");
    const existing = await db.prepare("SELECT id FROM members WHERE installation_id = 'primary' AND discord_user_id = ?").bind(discordUserId).first<{ id: string }>();
    if (existing) return discordEphemeral("This Discord account is already paired. Ask an Operator for help.");
    await db.batch([
      db.prepare("UPDATE members SET discord_user_id = ? WHERE installation_id = 'primary' AND id = ? AND active = 1 AND discord_user_id IS NULL").bind(discordUserId, member.id),
      db.prepare("INSERT INTO audit_log (id, installation_id, actor_user_id, action, target_type, target_id, metadata_json, created_at) VALUES (?, 'primary', NULL, 'discord.member_self_paired', 'member', ?, ?, ?)").bind(crypto.randomUUID(), member.id, JSON.stringify({ discordUserId }), new Date().toISOString()),
    ]);
    return discordEphemeral("Your Discord account is now paired with your LancerLogin roster entry.");
  }
  if (interaction.type === 2 && interaction.data?.name === "pair") return discordEphemeral("Use this command in the Discord server configured for this LancerLogin installation.");
  // A removed plugin's command, or a button from an older release.
  if (!customId.startsWith("lancerlogin-attendance:")) return discordEphemeral("This command or button no longer works. Ask an Operator for help.");
  const meetingId = customId.startsWith("lancerlogin-attendance:") ? customId.slice("lancerlogin-attendance:".length) : "";
  if (interaction.type !== 3 || !meetingId || !discordUserId || !messageId) return discordEphemeral("This attendance contest button is invalid or expired. Ask an Operator for help.");
  try {
    const attendanceDb = await attendanceDiscordDatabase(db);
    const recipient = await attendanceDb.prepare("SELECT r.member_id AS memberId, r.delivered_at AS deliveredAt FROM discord_attendance_recipients r JOIN members m ON m.installation_id = r.installation_id AND m.id = r.member_id WHERE r.installation_id = 'primary' AND r.meeting_id = ? AND r.message_id = ? AND r.discord_user_id = ? AND m.discord_user_id = ? AND m.active = 1").bind(meetingId, messageId, discordUserId, discordUserId).first<{ memberId: string; deliveredAt: string }>();
    if (!recipient) return discordEphemeral("This notice does not match your current linked roster account. Use a notice sent after your Discord link was saved, or ask an Operator for help.");
    const contestWindow = await attendanceDb.prepare("SELECT discord_contest_window_hours AS discordContestWindowHours FROM organization_settings WHERE installation_id = 'primary'").first<{ discordContestWindowHours?: number }>();
    if (!Number.isFinite(Date.parse(recipient.deliveredAt)) || Date.now() > Date.parse(recipient.deliveredAt) + (contestWindow?.discordContestWindowHours ?? 24) * 3_600_000) return discordEphemeral("This absence notice has expired. Ask an Operator to review your attendance.");
    if (!(await linkedAbsentMembers(attendanceDb, meetingId)).some((member) => member.id === recipient.memberId)) return discordEphemeral("Attendance no longer shows you as absent, so no contest was created.");
    await submitContest(attendanceDb, { meetingId, memberId: recipient.memberId, messageId, discordUserId, now: new Date().toISOString() });
    const contest = await attendanceDb.prepare("SELECT status FROM discord_attendance_contests WHERE installation_id = 'primary' AND meeting_id = ? AND member_id = ?").bind(meetingId, recipient.memberId).first<{ status: string }>();
    return contest?.status === "open" ? discordEphemeral("Your attendance contest was recorded for review. Your attendance has not been changed.") : discordEphemeral(`Your attendance contest was already reviewed with status ${contest?.status ?? "unknown"}.`);
  } catch (error) { return discordEphemeral(error instanceof HttpError ? error.message : "Attendance is unavailable. Ask an Admin to review the module."); }
}

/** The private reply to /checkin or /checkout, or to a button for one meeting: what was recorded, or why not, in the member's own words. */
async function discordCheckInReply(db: Awaited<ReturnType<typeof attendanceDiscordDatabase>>, discordUserId: string, action: "check_in" | "check_out", interactionId: string, code: string | undefined, meetingId?: string): Promise<string> {
  const linked = (await db.prepare("SELECT id, active FROM members WHERE installation_id = 'primary' AND discord_user_id = ?").bind(discordUserId).all<{ id: string; active: number }>()).results ?? [];
  if (linked.length === 0) return "Link your Discord account first: run /pair with your member ID.";
  if (linked.length !== 1 || !linked[0]!.active) return "Your Discord account isn't linked to one active member. Ask an Operator for help.";
  const settings = await db.prepare("SELECT time_zone AS timeZone, require_check_out AS requireCheckOut FROM organization_settings WHERE installation_id = 'primary'").first<{ timeZone?: string; requireCheckOut?: number }>();
  const time = (value: string) => { try { return new Intl.DateTimeFormat("en-US", { timeZone: settings?.timeZone || "UTC", hour: "numeric", minute: "2-digit" }).format(new Date(value)); } catch { return new Date(value).toISOString().slice(11, 16) + " UTC"; } };
  let result: Awaited<ReturnType<typeof discordAttendance>>;
  try { result = await discordAttendance(db, linked[0]!.id, action, interactionId, code, meetingId); }
  catch (error) {
    if (!(error instanceof HttpError)) throw error;
    if (meetingId && (error.code === "no_eligible_meeting" || error.code === "scan_window_closed")) return "Attendance isn't open for this meeting.";
    if (error.code === "no_eligible_meeting" || error.code === "scan_window_closed") return action === "check_in" ? "No meeting is open for check-in right now." : "No meeting is open for check-out right now.";
    if (error.code === "attendance_complete") return action === "check_out" ? meetingId ? "You haven't checked in to this meeting. Choose Check in first." : "You haven't checked in to the meeting that is open now. Run /checkin first." : "Your attendance for this meeting is already complete.";
    if (error.code === "roster_inactive") return "Your Discord account isn't linked to one active member. Ask an Operator for help.";
    throw error;
  }
  if (result.duplicate) return action === "check_in" ? `You're already checked in to ${meetingId ? "this meeting" : "the meeting that is open now"}.` : "You've already checked out of this meeting.";
  const title = result.meeting?.title ?? "the meeting";
  if (action === "check_out") return `Checked out of **${title}** at ${time(result.occurredAt)}.`;
  const own = result.meeting ? await db.prepare(`SELECT ${requireCheckOutSql("m")} AS required FROM meetings m WHERE m.installation_id = 'primary' AND m.id = ?`).bind(result.meeting.id).first<{ required: number }>() : null;
  return `Checked in to **${title}** at ${time(result.occurredAt)}.${Number(own?.required ?? settings?.requireCheckOut ?? 1) ? meetingId ? " Choose Check out when you leave." : " Run /checkout when you leave." : ""}`;
}
