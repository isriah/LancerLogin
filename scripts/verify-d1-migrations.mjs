#!/usr/bin/env node
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { spawn } from "node:child_process";

const workspace = resolve(process.cwd());
const migrationsDirectory = join(workspace, "apps", "api", "migrations");
const temporary = await mkdtemp(join(workspace, ".d1-migration-verify-"));
const stateDirectory = join(temporary, "state");
const configPath = join(temporary, "wrangler.json");
const databaseName = "lancerlogin-migration-verification";
const wranglerEntry = join(workspace, "node_modules", "wrangler", "bin", "wrangler.js");

function insideWorkspace(path) {
  const value = relative(workspace, resolve(path));
  return Boolean(value && value !== ".." && !value.startsWith(`..${sep}`) && !isAbsolute(value));
}

function runWrangler(arguments_, { json = false } = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [wranglerEntry, ...arguments_], {
      cwd: workspace,
      shell: false,
      env: { ...process.env, CI: "true", WRANGLER_LOG_PATH: join(temporary, "wrangler-logs"), WRANGLER_SEND_METRICS: "false" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", rejectRun);
    child.once("exit", (code) => {
      if (code !== 0) return rejectRun(new Error(`Wrangler migration verification failed (${code}).\n${stdout}\n${stderr}`));
      if (!json) process.stdout.write(stdout);
      if (stderr && !json) process.stderr.write(stderr);
      resolveRun(stdout);
    });
  });
}

try {
  if (!insideWorkspace(temporary)) throw new Error(`Unsafe migration verification directory: ${temporary}`);
  await mkdir(stateDirectory, { recursive: true });
  await writeFile(configPath, `${JSON.stringify({
    name: "lancerlogin-migration-verifier",
    main: "../apps/api/src/index.ts",
    compatibility_date: "2026-08-01",
    d1_databases: [{
      binding: "DB",
      database_name: databaseName,
      database_id: "00000000-0000-4000-8000-000000000003",
      migrations_dir: "../apps/api/migrations",
    }],
  }, null, 2)}\n`, { mode: 0o600 });

  await runWrangler(["d1", "migrations", "apply", databaseName, "--local", "--config", configPath, "--persist-to", stateDirectory]);
  const output = await runWrangler(["d1", "execute", databaseName, "--local", "--config", configPath, "--persist-to", stateDirectory, "--json", "--command", "SELECT name FROM d1_migrations ORDER BY id; SELECT name, sql FROM sqlite_master WHERE name IN ('installations', 'members', 'organization_settings', 'kiosks', 'idx_kiosks_active_name', 'kiosk_commands', 'installation_update_settings', 'web_update_requests', 'idx_kiosk_commands_pending', 'meetings', 'meeting_templates', 'idx_meeting_templates_installation_name', 'pairing_codes', 'simulated_kiosk_sessions', 'users', 'idx_one_user_per_member', 'idx_meetings_series', 'attendance_events', 'encrypted_integrations', 'integration_verification_challenges', 'idx_integration_verification_expiry', 'discord_attendance_notifications', 'discord_attendance_recipients', 'google_calendar_authorizations', 'google_calendar_event_mappings', 'google_calendar_operations', 'idx_google_calendar_operations_due', 'discord_label_role_mappings', 'discord_label_role_challenges', 'discord_label_role_previews', 'discord_label_role_jobs', 'discord_label_role_job_items', 'idx_discord_label_role_one_active_job', 'discord_check_in_codes', 'discord_check_in_failures','discord_check_in_messages', 'report_dashboards') ORDER BY name;"], { json: true });
  const result = JSON.parse(output);
  const applied = result[0]?.results?.map((row) => row.name) ?? [];
  const expected = (await readdir(migrationsDirectory)).filter((name) => /^\d+_.+\.sql$/.test(name)).sort();
  if (JSON.stringify(applied) !== JSON.stringify(expected)) throw new Error(`Applied migration list differs from source. Expected ${expected.join(", ")}; received ${applied.join(", ")}`);

  const schema = new Map((result[1]?.results ?? []).map((row) => [row.name, row.sql]));
  const brandingSql = schema.get("organization_settings") ?? "";
  const kioskSql = schema.get("kiosks") ?? "";
  const meetingSql = schema.get("meetings") ?? ""; const meetingSeriesIndexSql = schema.get("idx_meetings_series") ?? ""; const pairingSql = schema.get("pairing_codes") ?? "";
  const usersSql = schema.get("users") ?? ""; const memberUserIndexSql = schema.get("idx_one_user_per_member") ?? "";
  if (!brandingSql.includes("'themed'") || !kioskSql.includes("reader_online") || !kioskSql.includes("release_version") || !kioskSql.includes("pending_events") || !kioskSql.includes("last_sync_at") || !kioskSql.includes("pairing_bound") || !kioskSql.includes("configured_authentication_method")) throw new Error("Final D1 schema is missing themed branding, retained kiosk health, or pairing authority fields");
  if (!(schema.get("idx_kiosks_active_name") ?? "").includes("lower(name)") || !(schema.get("idx_kiosks_active_name") ?? "").includes("active = 1")) throw new Error("Final D1 schema is missing unique active kiosk names");
  // 0092 dropped the browser simulator's sessions; pairing_codes keeps its historical purpose CHECK.
  if (!meetingSql.includes("is_test") || !pairingSql.includes("kiosk_kind") || schema.has("simulated_kiosk_sessions")) throw new Error("Final D1 schema still has the browser simulator's sessions, or is missing test meetings or web kiosk pairing");
  if (!meetingSql.includes("recurrence_frequency") || !meetingSql.includes("series_id") || !meetingSeriesIndexSql.includes("series_id")) throw new Error("Final D1 schema is missing recurring-meeting fields or index");
  const templateSql = schema.get("meeting_templates") ?? ""; const templateIndexSql = schema.get("idx_meeting_templates_installation_name") ?? "";
  if (!templateSql.includes("duration_minutes") || !templateSql.includes("recurrence_duration_days") || !templateIndexSql.includes("installation_id")) throw new Error("Final D1 schema is missing meeting-template timing or tenant scope");
  if (!usersSql.includes("member_id") || !memberUserIndexSql.includes("member_id")) throw new Error("Final D1 schema is missing the optional one-to-one roster account link");
  const membersSql = schema.get("members") ?? "";
  if (!membersSql.includes("attendance_required_from")) throw new Error("Final D1 schema is missing member participation start dates");
  const attendanceSql = schema.get("attendance_events") ?? ""; const notificationSql = schema.get("discord_attendance_notifications") ?? ""; const recipientSql = schema.get("discord_attendance_recipients") ?? "";
  if (!brandingSql.includes("late_scan_minutes") || !brandingSql.includes("logo_backdrop") || !brandingSql.includes("discord_channel_manager_enabled") || !attendanceSql.includes("check_out") || !notificationSql.includes("message_id") || !notificationSql.includes("channel_id") || !notificationSql.includes("expires_at") || !notificationSql.includes("deleted_at") || !recipientSql.includes("discord_user_id") || !recipientSql.includes("message_id)")) throw new Error("Final D1 schema is missing attendance lifecycle or durable Discord channel-manager fields");
  if (!brandingSql.includes("early_scan_minutes")) throw new Error("Final D1 schema is missing the early arrival allowance");
  if (!brandingSql.includes("require_check_out") || !(schema.get("meetings") ?? "").includes("require_check_out")) throw new Error("Final D1 schema is missing Require check-out");
  if (!brandingSql.includes("discord_check_in") || !(schema.get("meetings") ?? "").includes("discord_check_in") || !attendanceSql.includes("via") || !schema.get("discord_check_in_codes") || !schema.get("discord_check_in_failures") || !schema.get("discord_check_in_messages")) throw new Error("Final D1 schema is missing Discord check-in");
  if (!schema.get("report_dashboards")) throw new Error("Final D1 schema is missing Reports dashboards");
  if (!brandingSql.includes("discord_report_options")) throw new Error("Final D1 schema is missing the attendance report options");
  const integrationSql = schema.get("encrypted_integrations") ?? ""; const challengeSql = schema.get("integration_verification_challenges") ?? ""; const challengeIndexSql = schema.get("idx_integration_verification_expiry") ?? "";
  if (!notificationSql.includes("delivery_id") || !recipientSql.includes("delivery_id")) throw new Error("Final D1 schema is missing retained Discord delivery batch identifiers");
  if (!integrationSql.includes("verified_at") || !challengeSql.includes("challenge_hash") || !challengeSql.includes("expires_at") || !challengeIndexSql.includes("expires_at")) throw new Error("Final D1 schema is missing integration verification state or expiry index");
  const installationSql = schema.get("installations") ?? "";
  if (!installationSql.includes("google_enabled") || !installationSql.includes("resend_enabled") || !installationSql.includes("discord_enabled") || !installationSql.includes("google_calendar_enabled")) throw new Error("Final D1 schema is missing explicit integration enablement flags");
  const calendarAuthorizationSql = schema.get("google_calendar_authorizations") ?? ""; const calendarMappingSql = schema.get("google_calendar_event_mappings") ?? ""; const calendarOperationSql = schema.get("google_calendar_operations") ?? ""; const calendarDueIndexSql = schema.get("idx_google_calendar_operations_due") ?? "";
  if (!calendarAuthorizationSql.includes("ciphertext") || !calendarAuthorizationSql.includes("verified_at") || !calendarMappingSql.includes("meeting_id") || !calendarMappingSql.includes("generation") || !calendarOperationSql.includes("next_attempt_at") || !calendarOperationSql.includes("'upsert'") || !calendarDueIndexSql.includes("next_attempt_at")) throw new Error("Final D1 schema is missing encrypted Google Calendar authorization or durable event retry state");
  const kioskCommandsSql = schema.get("kiosk_commands") ?? "";
  const updateSettingsSql = schema.get("installation_update_settings") ?? ""; const webRequestsSql = schema.get("web_update_requests") ?? "";
  if (!updateSettingsSql.includes("update_channel") || !updateSettingsSql.includes("revision") || updateSettingsSql.includes("REFERENCES") || !webRequestsSql.includes("update_channel") || !kioskCommandsSql.includes("requested_release_sha") || !kioskCommandsSql.includes("update_channel") || !kioskSql.includes("update_policy_version")) throw new Error("Final D1 schema is missing durable update-channel consent or exact kiosk targets");
  if (!kioskCommandsSql.includes("reset_network_pin") || !kioskCommandsSql.includes("requested_release_version") || !kioskCommandsSql.includes("resolution_status") || !(schema.get("idx_kiosk_commands_pending") ?? "").includes("completed_at")) throw new Error("Final D1 schema is missing the authenticated kiosk command queue or durable update outcomes");
  const roleMappingSql = schema.get("discord_label_role_mappings") ?? ""; const roleJobSql = schema.get("discord_label_role_jobs") ?? ""; const roleJobItemSql = schema.get("discord_label_role_job_items") ?? "";
  if (!roleMappingSql.includes("UNIQUE (installation_id, guild_id, role_id)") || !roleJobSql.includes("source_fingerprint") || !roleJobItemSql.includes("discord_user_id") || !(schema.get("idx_discord_label_role_one_active_job") ?? "").includes("running")) throw new Error("Final D1 schema is missing scoped Discord role mappings or durable manual sync state");
  const migrationText = (await Promise.all(expected.map((name) => readFile(join(migrationsDirectory, name), "utf8")))).join("\n");
  if (/fingerprint_template|raw_fingerprint|biometric_template/i.test(migrationText)) throw new Error("D1 migrations violate the biometric storage boundary");
  console.log(`Verified ${applied.length} D1 migration(s) on a fresh local database: ${applied.join(", ")}`);
} finally {
  if (insideWorkspace(temporary)) await rm(temporary, { recursive: true, force: true });
}
