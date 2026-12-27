// quick-check: covers .github/workflows/**
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { can } from "../packages/shared/src/policy.mjs";
import { createApiHarness } from "../apps/api/src/test-harness.mjs";
import { workerSource, workerSourceFiles } from "./fixtures/worker-source.mjs";

test("foundation documents state standalone constraints", async () => {
  const readme = await readFile("README.md", "utf8");
  assert.match(readme, /standalone/i);
  assert.match(readme, /sensor/i);
  const security = await readFile("docs/SECURITY.md", "utf8");
  assert.match(security, /signed interactions/i);
  assert.match(security, /HMAC-SHA256/);
  assert.match(security, /Erase unlinked fingerprints[\s\S]*erases only reader templates that no member mapping references/);
  assert.match(security, /no remote command that wipes mappings, the queue, pairing or the Pi/);
  const privacy = await readFile("docs/PRIVACY.md", "utf8");
  assert.match(privacy, /reporting/i);
  assert.match(privacy, /raw badge and QR values, local digests, and the transform secret are not sent/i);
  assert.match(privacy, /Cloud storage is separately Admin-controlled and off by default/);
  assert.match(privacy, /Peer enablement, approval, registration and transfer endpoints are retired/);
  assert.match(privacy, /server manages a separate encryption secret and can decrypt/);
  assert.match(privacy, /unknown slots are untouched/);
  assert.match(privacy, /does not enable cloud storage automatically or delete reader templates/);
  const kiosk = await readFile("docs/KIOSK.md", "utf8");
  assert.match(kiosk, /new pairings start with fingerprint/);
  assert.match(kiosk, /keyboard-wedge/);
  assert.match(kiosk, /Validate reader models, key layouts, prefixes, suffixes and USB behavior on the installation's own hardware/);
  assert.match(kiosk, /erase_unlinked_fingerprints/);
  assert.match(kiosk, /rolled back automatically/);
  assert.match(kiosk, /owner-only active-roster cache/);
  assert.match(kiosk, /Authentication maintenance/);
  const license = await readFile("LICENSE", "utf8");
  assert.match(license, /Apache License\s+Version 2\.0/);
  assert.match(license, /You may add Your own copyright statement to Your modifications/);
  assert.match(license, /nothing herein shall supersede or modify/);
  assert.match(license, /APPENDIX: How to apply the Apache License/);
});

test("operator permissions match the approved role boundary", () => {
  assert.equal(can("operator", "manage-meetings"), true);
  assert.equal(can("operator", "manage-attendance"), true);
  assert.equal(can("operator", "manage-branding"), false);
  assert.equal(can("operator", "manage-integrations"), false);
  assert.equal(can("operator", "destructive-configuration"), false);
});

test("API harness rejects protected operations for operators", () => {
  const api = createApiHarness();
  const operator = { userId: "u-1", role: "operator" };
  assert.deepEqual(api.request(operator, "createMeeting"), { ok: true });
  assert.throws(() => api.request(operator, "configureIntegration"), { message: "Forbidden", status: 403 });
  assert.throws(() => api.request(operator, "deleteInstallation"), { message: "Forbidden", status: 403 });
});

test("initial schema preserves the biometric and secret boundary", async () => {
  const schema = await readFile("apps/api/migrations/0001_initial.sql", "utf8");
  assert.match(schema, /encrypted_integrations/);
  assert.doesNotMatch(schema, /fingerprint_template/i);
  assert.doesNotMatch(schema, /raw_fingerprint/i);
  assert.match(schema, /logo_data TEXT/);
  assert.match(schema, /failed_login_count INTEGER NOT NULL DEFAULT 0/);
  assert.match(schema, /locked_until TEXT/);
  assert.doesNotMatch(schema, /logo_url/i);
  assert.match(schema, /UNIQUE INDEX IF NOT EXISTS idx_one_active_kiosk ON kiosks\(installation_id\) WHERE active = 1/);
});

test("follow-up schema adds explicit themed branding and retained kiosk health", async () => {
  const migration = await readFile("apps/api/migrations/0002_branding_and_kiosk_health.sql", "utf8");
  assert.match(migration, /'themed'/);
  assert.match(migration, /reader_online INTEGER/);
  assert.match(migration, /release_version TEXT/);
  assert.doesNotMatch(migration, /fingerprint|template/i);
});

test("kiosk authentication migration is additive and keeps fingerprint as the upgrade default", async () => {
  const migration = await readFile("apps/api/migrations/0050_kiosk_auth_methods.sql", "utf8");
  assert.match(migration, /ALTER TABLE organization_settings ADD COLUMN kiosk_authentication_method/);
  assert.match(migration, /ALTER TABLE kiosks ADD COLUMN authentication_method/);
  assert.equal((migration.match(/DEFAULT 'fingerprint'/g) ?? []).length, 2);
  for (const method of ["fingerprint", "rfid", "nfc", "member_id", "qr"]) assert.match(migration, new RegExp(`'${method}'`));
  assert.doesNotMatch(migration, /credential|token|secret|digest|template/i);
});

test("guided setup schema kept simulator credentials isolated from hardware kiosks until 0092 removed the simulator", async () => {
  const migration = await readFile("apps/api/migrations/0003_guided_setup_simulator.sql", "utf8");
  assert.match(migration, /is_test INTEGER NOT NULL DEFAULT 0/);
  assert.match(migration, /purpose IN \('hardware', 'simulator'\)/);
  assert.match(migration, /simulated_kiosk_sessions/);
  assert.doesNotMatch(migration, /token_hash|fingerprint|template/i);
  const removal = await readFile("apps/api/migrations/0092_remove_simulator.sql", "utf8");
  assert.match(removal, /DROP TABLE IF EXISTS simulated_kiosk_sessions;/);
  assert.match(removal, /DELETE FROM pairing_codes WHERE purpose = 'simulator' AND id NOT IN \(SELECT pairing_code_id FROM kiosks\);/);
  assert.doesNotMatch(removal, /DROP TABLE (?!IF EXISTS simulated_kiosk_sessions)|ALTER TABLE/);
});

test("roster account schema links optional credentials without biometric or password fields", async () => {
  const migration = await readFile("apps/api/migrations/0004_roster_accounts.sql", "utf8");
  assert.match(migration, /member_id TEXT REFERENCES members\(id\) ON DELETE SET NULL/);
  assert.match(migration, /UNIQUE INDEX IF NOT EXISTS idx_one_user_per_member/);
  assert.doesNotMatch(migration, /fingerprint|template|password_hash/i);
});

test("attendance lifecycle migration adds complete sessions and durable Discord delivery", async () => {
  const migration = await readFile("apps/api/migrations/0005_attendance_lifecycle.sql", "utf8");
  assert.match(migration, /late_scan_minutes INTEGER NOT NULL DEFAULT 30/);
  assert.match(migration, /action IN \('check_in', 'check_out'\)/);
  assert.match(migration, /UPDATE meetings[\s\S]*ends_at = datetime\(starts_at, '\+1 hour'\)[\s\S]*ends_at IS NULL/);
  assert.match(migration, /discord_attendance_notifications/);
  assert.match(migration, /discord_attendance_recipients/);
  assert.doesNotMatch(migration, /fingerprint_template|raw_fingerprint|biometric_template/i);
});

// apps/api/src/index.ts is the Worker's entry point and route table. Handlers live under apps/api/src/worker/, one area
// per file, so that a change to one area does not mean reading or editing a single very large file.
test("the Worker's entry point holds the route table, and handlers stay in their own files", async () => {
  const entry = await readFile("apps/api/src/index.ts", "utf8");
  assert.doesNotMatch(entry, /^(?:export )?(?:async )?function /m, "declare handlers under apps/api/src/worker/, not in index.ts");
  const handlerFiles = workerSourceFiles().filter((file) => file !== "apps/api/src/index.ts");
  assert.ok(handlerFiles.length > 20);
  // The entry point imports the handler files, never the other way round, so no file can depend on the whole Worker.
  for (const file of handlerFiles) assert.equal((await readFile(file, "utf8")).includes('from "../index.ts"'), false, file);
});

test("dashboard restore accepts and normalizes earlier backup schemas", async () => {
  const source = workerSource();
  assert.match(source, /const backupSchemaVersion = 59;/);
  assert.match(source, /backupTablesAddedAt: Partial<Record<BackupTable, number>> = { member_pins: 47, first_credentials: 49, module_report_baselines: 50, notion_connection: 53, notion_bindings: 53, notion_comment_names: 54, notion_people_settings: 55, report_dashboards: 59 }/);
  assert.match(source, /simulated_kiosk_sessions: { schema: 48, owner: "attendance" }/);
  assert.match(source, /tables\.simulated_kiosk_sessions = \[\];/);
  assert.match(source, /legacyTableColumns:[\s\S]*organization_settings: tableColumns\.organization_settings\.slice\(0, -20\)/);
  for (const [version, omitted] of [[8, 18], [9, 16], [10, 14], [15, 11], [31, 9], [41, 8], [47, 7], [51, 4]]) assert.match(source, new RegExp(`schemaVersion < ${version} && table === "organization_settings" \\? tableColumns\\.organization_settings\\.slice\\(0, -${omitted}\\)`));
  assert.ok(source.includes('table === "kiosks" && schemaVersion < 52 ? tableColumns.kiosks.slice(0, schemaVersion < 28 ? -8 : schemaVersion < 31 ? -7 : schemaVersion < 40 ? -6 : schemaVersion < 46 ? -5 : schemaVersion < 47 ? -3 : -2)'));
  assert.match(source, /table === "discord_attendance_contests" && schemaVersion < 41 \? tableColumns\.discord_attendance_contests\.slice\(0, schemaVersion === 1 \? -3 : -1\)/);
  assert.match(source, /discord_block_recontests_after_rejection: 0/);
  assert.match(source, /prior_reviews_json: "\[\]"/);
  assert.match(source, /Number\(value\.schemaVersion\) < 1 \|\| Number\(value\.schemaVersion\) > backupSchemaVersion/);
  assert.match(source, /legacy-restore-checkout:/);
  assert.match(source, /late_scan_minutes: 30, logo_backdrop: "auto"/);
  assert.match(source, /attendance_reporting_starts_on: null, anomaly_late_threshold_minutes: DEFAULT_ANOMALY_THRESHOLD_MINUTES, anomaly_early_threshold_minutes: DEFAULT_ANOMALY_THRESHOLD_MINUTES/);
  assert.match(source, /recurrence_frequency: null/);
  assert.match(source, /deleted_at: null/);
  assert.match(source, /weight_category_id: null, weight_category_name: null, attendance_weight: 1/);
  assert.match(source, /google_enabled: providers\.has\("google"\) \? 1 : 0/);
  assert.match(source, /google_calendar_enabled: 0/);
});

test("Google Calendar migration and worker keep delivery scoped and retryable", async () => {
  const migration = await readFile("apps/api/migrations/0026_google_calendar_sync.sql", "utf8");
  const source = workerSource();
  assert.match(migration, /google_calendar_authorizations/);
  assert.match(migration, /google_calendar_event_mappings/);
  assert.match(migration, /google_calendar_operations/);
  const discordCalendarMigration = await readFile("apps/api/migrations/0028_discord_calendar_delivery.sql", "utf8");
  assert.match(discordCalendarMigration, /discord_calendar_event_mappings/);
  assert.match(discordCalendarMigration, /discord_calendar_operations/);
  assert.match(discordCalendarMigration, /CHECK \(action IN \('upsert', 'delete'\)\)/);
  assert.match(discordCalendarMigration, /status IN \('pending', 'processing', 'delivered', 'failed'\)/);
  assert.match(discordCalendarMigration, /lease_token TEXT/);
  assert.match(discordCalendarMigration, /lease_expires_at TEXT/);
  assert.match(discordCalendarMigration, /revision INTEGER NOT NULL DEFAULT 1/);
  assert.match(migration, /action IN \('upsert', 'delete'\)/);
  assert.match(source, /summary: meeting.title, description: calendarAttendanceDetails\(meeting, await meetingAudienceText\(db, operation.meetingId\)\)/);
  assert.match(source, /Google Calendar delivery retries safely on the next scheduled pass/);
  // Meeting routes queue deletes and restores through calendar-queue.ts, in the batch that changes the meeting.
  const queue = await readFile("apps/api/src/calendar-queue.ts", "utf8");
  assert.match(queue, /export function googleCalendarDeleteStatements/);
  assert.match(queue, /export function googleCalendarSyncStatements\(db: D1Database, target: CalendarTarget, now: string\)/);
  assert.match(source, /calendarLifecycleQueue\(db, "delete"/);
  assert.match(source, /calendarLifecycleQueue\(db, "restore"/);
  assert.doesNotMatch(source, /summary: operation\.(title|notes)/);
});

test("Discord absence recipient history preserves every sent notice", async () => {
  const migration = await readFile("apps/api/migrations/0011_discord_notice_history.sql", "utf8");
  assert.match(migration, /PRIMARY KEY \(installation_id, meeting_id, member_id, message_id\)/);
  assert.match(migration, /idx_discord_attendance_recipients_message/);
});

test("Discord contest notices have a bounded organization-wide expiry", async () => {
  const migration = await readFile("apps/api/migrations/0012_discord_contest_window.sql", "utf8");
  const source = workerSource();
  assert.match(migration, /DEFAULT 24 CHECK \(discord_contest_window_hours BETWEEN 1 AND 168\)/);
  assert.match(source, /Date\.parse\(recipient\.deliveredAt\).+discordContestWindowHours/);
});

test("Discord channel manager migration tracks only owned messages and expiry state", async () => {
  const migration = await readFile("apps/api/migrations/0022_discord_channel_manager.sql", "utf8");
  assert.match(migration, /discord_channel_manager_enabled INTEGER NOT NULL DEFAULT 0/);
  assert.match(migration, /ADD COLUMN channel_id TEXT/);
  assert.match(migration, /ADD COLUMN expires_at TEXT/);
  assert.match(migration, /ADD COLUMN deleted_at TEXT/);
  assert.match(migration, /idx_discord_attendance_notifications_expiry/);
  assert.doesNotMatch(migration, /fingerprint|biometric/i);
});

test("Discord attendance thread creation is tracked for retry", async () => {
  const migration = await readFile("apps/api/migrations/0033_discord_attendance_threads.sql", "utf8");
  assert.match(migration, /ADD COLUMN thread_created_at TEXT/);
});

test("attendance anomaly thresholds migrate with safe ten-minute defaults", async () => {
  const migration = await readFile("apps/api/migrations/0023_attendance_anomaly_thresholds.sql", "utf8");
  assert.match(migration, /anomaly_late_threshold_minutes INTEGER NOT NULL DEFAULT 10/);
  assert.match(migration, /anomaly_early_threshold_minutes INTEGER NOT NULL DEFAULT 10/);
  assert.equal((migration.match(/BETWEEN 0 AND 1440/g) ?? []).length, 2);
});

test("Discord anomaly reports migrate with private-channel configuration and retry state", async () => {
  const migration = await readFile("apps/api/migrations/0024_discord_anomaly_reports.sql", "utf8");
  assert.match(migration, /discord_anomaly_reports_enabled INTEGER NOT NULL DEFAULT 0/);
  assert.match(migration, /discord_anomaly_report_channel_id TEXT/);
  assert.match(migration, /discord_anomaly_reports_enabled_at TEXT/);
  assert.match(migration, /CREATE TABLE discord_anomaly_reports/);
  assert.match(migration, /status IN \('pending', 'delivered', 'no_anomalies', 'failed'\)/);
  assert.match(migration, /length\(nonce\) BETWEEN 1 AND 25/);
  assert.doesNotMatch(migration, /fingerprint|biometric/i);
});

test("meeting weights migrate as bounded categories and stable per-meeting snapshots", async () => {
  const migration = await readFile("apps/api/migrations/0025_meeting_weights.sql", "utf8");
  assert.match(migration, /CREATE TABLE meeting_weight_categories/);
  assert.match(migration, /weight BETWEEN 0\.1 AND 100/);
  assert.match(migration, /minimum_duration_minutes BETWEEN 1 AND 10080/);
  assert.match(migration, /ADD COLUMN weight_category_id/);
  assert.match(migration, /ADD COLUMN weight_category_name/);
  assert.match(migration, /attendance_weight REAL NOT NULL DEFAULT 1/);
  assert.doesNotMatch(migration, /fingerprint|biometric/i);
});

test("recurring meeting migration stores series metadata without biometric data", async () => {
  const migration = await readFile("apps/api/migrations/0006_recurring_meetings.sql", "utf8");
  assert.match(migration, /recurrence_frequency/);
  assert.match(migration, /idx_meetings_series/);
  assert.doesNotMatch(migration, /fingerprint|template|biometric/i);
});

test("meeting-template migration stores only reusable scheduling defaults", async () => {
  const migration = await readFile("apps/api/migrations/0017_meeting_templates.sql", "utf8");
  assert.match(migration, /CREATE TABLE meeting_templates/);
  assert.match(migration, /duration_minutes/);
  assert.match(migration, /recurrence_duration_days/);
  assert.match(migration, /installation_id/);
  assert.doesNotMatch(migration, /fingerprint|biometric/i);
});

test("integration verification migration stores only proof state and hashed challenges", async () => {
  const migration = await readFile("apps/api/migrations/0007_integration_verification.sql", "utf8");
  assert.match(migration, /verified_at TEXT/);
  assert.match(migration, /challenge_hash TEXT NOT NULL/);
  assert.match(migration, /idx_integration_verification_expiry/);
  assert.doesNotMatch(migration, /raw_ip|fingerprint|template|biometric/i);
});

test("integration enablement migration preserves configured providers and defaults new providers off", async () => {
  const migration = await readFile("apps/api/migrations/0021_integration_enablement.sql", "utf8");
  assert.match(migration, /google_enabled INTEGER NOT NULL DEFAULT 0 CHECK/);
  assert.match(migration, /resend_enabled INTEGER NOT NULL DEFAULT 0 CHECK/);
  assert.match(migration, /discord_enabled INTEGER NOT NULL DEFAULT 0 CHECK/);
  for (const provider of ["google", "resend", "discord"]) assert.match(migration, new RegExp(`${provider}_enabled = EXISTS \\([\\s\\S]*provider = '${provider}'`));
  assert.doesNotMatch(migration, /ciphertext|iv|credential|secret/i);
});

test("entire-installation restore inserts roster members before linked dashboard users", async () => {
  const source = workerSource();
  const order = source.match(/const installationTables: BackupTable\[\] = \[([\s\S]*?)\];/)?.[1] ?? "";
  assert.ok(order.indexOf('"members"') >= 0);
  assert.ok(order.indexOf('"users"') > order.indexOf('"members"'));
  assert.ok(order.indexOf('"meetings"') > order.indexOf('"users"'));
  assert.ok(order.indexOf('"meeting_weight_categories"') > order.indexOf('"users"'));
  assert.ok(order.indexOf('"meetings"') > order.indexOf('"meeting_weight_categories"'));
  assert.ok(order.indexOf('"attendance_events"') > order.indexOf('"meetings"'));
});

test("provisioning workflow is adopter-gated and account-neutral", async () => {
  const workflow = await readFile(".github/workflows/provision-template.yml", "utf8");
  assert.match(workflow, /workflow_dispatch/);
  assert.match(workflow, /Require a private deployment repository/);
  // Two release choices. latest beta only upgrades an installation already on the Beta track (provision-release-choice.test.mjs).
  assert.match(workflow, /release:\s+[\s\S]*default: latest stable\s+type: choice\s+options:\s+- latest stable\s+- latest beta\s+installation_slug:/);
  assert.match(workflow, /gh api "repos\/isriah\/LancerLogin\/releases\?per_page=100&page=\$page"/);
  assert.doesNotMatch(workflow, /original template release|TEMPLATE_RELEASE/);
  assert.doesNotMatch(workflow, /release_tag:\s/);
  assert.match(workflow, /gh api repos\/isriah\/LancerLogin\/releases\/latest --jq \.tag_name/);
  assert.match(workflow, /ref: \$\{\{ steps\.release\.outputs\.sha \}\}/);
  assert.match(workflow, /REPOSITORY_PRIVATE/);
  assert.match(workflow, /repository: isriah\/LancerLogin/);
  assert.match(workflow, /CLOUDFLARE_API_TOKEN/);
  assert.match(workflow, /secrets\.CLOUDFLARE_ACCOUNT_ID/);
  assert.match(workflow, /secrets\.LANCERLOGIN_SETUP_CODE/);
  assert.match(workflow, /cfat_/);
  assert.match(workflow, /INPUT_OPERATION.*create\|resume\|upgrade/);
  assert.doesNotMatch(workflow, /INPUT_CONFIRMATION|inputs\.confirmation/);
  assert.match(workflow, /RESUME|resume/);
  assert.match(workflow, /UPGRADE|upgrade/);
  assert.match(workflow, /accounts\/\$CLOUDFLARE_ACCOUNT_ID\/pages\/projects/);
  assert.doesNotMatch(workflow, /pages project list --json/);
  assert.match(workflow, /Generate installation secrets\s+if: steps\.resources\.outputs\.worker_secrets == 'missing'/);
  assert.match(workflow, /BOOTSTRAP_CODE_HASH/);
  assert.match(workflow, /wrangler secret list --format json/);
  assert.doesNotMatch(workflow, /wrangler secret list --json/);
  assert.match(workflow, /Deploy existing Worker API without rotating secrets/);
  assert.match(workflow, /workingDirectory: lancerlogin-source/);
  assert.match(workflow, /Upload generated Worker secrets/);
  assert.match(workflow, /wrangler secret bulk --config \.provision\/wrangler\.json/);
  assert.doesNotMatch(workflow, /preCommands:/);
  assert.match(workflow, /if: steps\.resources\.outputs\.worker_secrets == 'exists'/);
  assert.match(workflow, /VITE_API_BASE_URL: \/api/);
  assert.match(workflow, /prepare-pages-proxy\.mjs/);
  // The Pages deployment reads the project's bindings when it is created, so the binding must come first.
  assert.match(workflow, /"API\\":\{\\"service\\":\\"\$INSTALLATION_SLUG-api\\"/);
  assert.ok(workflow.indexOf("Bind the Pages API proxy to the Worker") < workflow.indexOf("Deploy Pages dashboard"));
  assert.ok(workflow.indexOf("Select Worker deployment URL") < workflow.indexOf("Bind the Pages API proxy to the Worker"));
  // Migrations and the Worker are live by then, so a refused binding warns and the run goes on to deploy the dashboard,
  // as the web update controller does. Stopping here would leave a new API behind an old or missing dashboard.
  const bindStep = workflow.slice(workflow.indexOf("- name: Bind the Pages API proxy to the Worker"), workflow.indexOf("- name: Deploy Pages dashboard"));
  assert.doesNotMatch(bindStep, /\bexit\b|::error|continue-on-error/);
  assert.match(bindStep, /::warning title=Pages API binding not added::pages_api_binding_failed_\$status: .*Cloudflare Pages: Edit, then run this workflow again with the operation resume and the same slug\. The next release update also adds the binding\./);
  assert.match(bindStep, /echo "state=refused" >> "\$GITHUB_OUTPUT"/);
  // A curl that cannot connect must not end the step either.
  assert.match(bindStep, /\|\| status="\$\{status:-000\}"/);
  assert.doesNotMatch(workflow.slice(workflow.indexOf("- name: Deploy Pages dashboard"), workflow.indexOf("- name: Publish setup links")), /\n\s+if:/);
  assert.match(workflow, /PAGES_BINDING_STATE: \$\{\{ steps\.pages-binding\.outputs\.state \}\}/);
  assert.match(workflow, /if \[ "\$PAGES_BINDING_STATE" = "refused" \]; then\s+echo ""\s+echo "### Pages API binding not added"/);
  assert.equal((workflow.match(/secrets:\s*\|/g) ?? []).length, 0);
  assert.match(workflow, /accounts\/\$CLOUDFLARE_ACCOUNT_ID\/tokens\/verify/);
  assert.doesNotMatch(workflow, /user\/tokens\/verify/);
  // The deploy actions read the account ID from the secret; the job sets no secret in its env.
  assert.equal((workflow.match(/accountId: \$\{\{ secrets\.CLOUDFLARE_ACCOUNT_ID \}\}/g) ?? []).length, 3);
  assert.doesNotMatch(workflow, /accountId:\s*[a-f0-9]{32}|account_id\s*[:=]\s*[a-f0-9]{32}/i);
  assert.doesNotMatch(workflow, /run:[\s\S]{0,300}\$\{\{ inputs\.(?:operation|confirmation|installation_slug) \}\}/);
});

// Maintainer-only jobs run only in the official repository, never in an adopter repository created from the template.
const maintainerGuard = String.raw`github\.repository == 'isriah\/LancerLogin'`;
test("maintainer-only workflows are named as such and never run in an adopter repository", async () => {
  const { readdir } = await import("node:fs/promises");
  const adopterWorkflows = { "lancerlogin.yml": "LancerLogin", "provision-template.yml": "Install or upgrade LancerLogin", "upgrade-web.yml": "Upgrade LancerLogin web (update channels v2)", "refresh-web-update-credential.yml": "Refresh web update credential" };
  const maintainerRepository = /github\.repository == 'isriah\/LancerLogin'/;
  for (const file of await readdir(".github/workflows")) {
    const workflow = (await readFile(`.github/workflows/${file}`, "utf8")).replace(/\r\n/g, "\n");
    const name = workflow.match(/^name: (.+)$/m)?.[1].replace(/^"|"$/g, "");
    if (adopterWorkflows[file]) { assert.equal(name, adopterWorkflows[file], file); assert.doesNotMatch(name, /^Maintainers: /); continue; }
    assert.match(name, /^Maintainers: /, file);
    const jobs = workflow.split(/^jobs:\n/m)[1].split(/^(?=  [a-z0-9-]+:\n)/m).filter((chunk) => /^  [a-z0-9-]+:\n/.test(chunk));
    assert.ok(jobs.length > 0, file);
    for (const job of jobs) {
      const id = job.match(/^  ([a-z0-9-]+):/)[1];
      const condition = job.match(/^    if: (>-\n(?: {6}.+\n)+|.+)/m)?.[1] ?? "";
      // A job that needs a guarded job is skipped with it, unless its condition overrides that with always().
      const inherits = /^    needs:/m.test(job) && !/always\(\)|!cancelled\(\)/.test(condition);
      assert.ok(inherits || maintainerRepository.test(condition), `${file} ${id}`);
    }
  }
});

test("CI scopes ordinary changes and runs one complete exact-release gate", async () => {
  const packageDocument = JSON.parse(await readFile("package.json", "utf8"));
  assert.equal(packageDocument.scripts["verify:migrations"], "node scripts/verify-migrations.mjs");
  assert.match(packageDocument.scripts["verify:all"], /verify:migrations.*typecheck.*test.*build/);
  assert.match(packageDocument.scripts["verify:release"], /verify:all.*audit:release:local/);
  assert.equal(packageDocument.scripts["test:release-ci"], "npm run test:web && node --test tests/kiosk-runtime.test.mjs");
  assert.equal(packageDocument.scripts["verify:release-ci"], "npm run verify:migrations && npm run typecheck && npm run test:release-ci && npm run build");
  assert.doesNotMatch(packageDocument.scripts["test:release-ci"], /kiosk-artifacts/);
  assert.equal(packageDocument.scripts["audit:release"], "node scripts/audit-dependencies.mjs");
  assert.equal(packageDocument.scripts["audit:release:local"], "node scripts/audit-dependencies.mjs --defer-transient-to-ci");
  const audit = await readFile("scripts/audit-dependencies.mjs", "utf8");
  assert.match(audit, /"audit",[\s\S]*"--package-lock-only",[\s\S]*"--audit-level=high"/);
  assert.match(audit, /--fetch-timeout=30000/);
  assert.match(audit, /--fetch-retries=0/);
  assert.match(audit, /timeoutMs = 120_000/);
  assert.match(audit, /attemptTimeoutMs = 35_000/);
  assert.match(audit, /maxAttempts = 3/);
  assert.match(audit, /transientFailure/);
  assert.match(audit, /retrying/);
  assert.match(audit, /allowTransientDefer/);
  assert.match(audit, /exact commit in GitHub Verify/);
  const verifier = await readFile("scripts/verify-d1-migrations.mjs", "utf8");
  assert.match(verifier, /d1", "migrations", "apply"/);
  assert.match(verifier, /"--local"/);
  assert.match(verifier, /SELECT name FROM d1_migrations/);
  assert.match(verifier, /fingerprint_template\|raw_fingerprint\|biometric_template/);
  assert.doesNotMatch(verifier, /--remote|CLOUDFLARE_API_TOKEN/);
  const ciWorkflow = await readFile(".github/workflows/ci.yml", "utf8");
  assert.match(ciWorkflow, /Select verification scope/);
  assert.match(ciWorkflow, /npm run verify:dev/);
  assert.match(ciWorkflow, /npm run verify:kiosk/);
  assert.match(ciWorkflow, /npm run verify:release-ci/);
  assert.doesNotMatch(ciWorkflow, /npm run verify:all/);
  assert.match(ciWorkflow, /HEAD_COMMIT_MESSAGE.*Release\\ v\*/);
  assert.match(ciWorkflow, /outputs\.full == 'true'[\s\S]*kiosk-artifacts\.test\.mjs/);
  assert.match(ciWorkflow, /outputs\.full != 'true' && steps\.verification-scope\.outputs\.kiosk == 'true'/);
  // verify, the core, plugin and integration browser shard jobs, and the virtual kiosk job install.
  assert.equal((ciWorkflow.match(/npm ci --no-audit/g) ?? []).length, 5);
  assert.match(ciWorkflow, /schedule:[\s\S]*cron:/);
  assert.match(ciWorkflow, /workflow_dispatch:/);
  assert.match(ciWorkflow, /dependency-audit:[\s\S]*npm run audit:release/);
  const dependencyAuditJob = ciWorkflow.match(/  dependency-audit:([\s\S]*?)  core-browser-shard:/)?.[1];
  assert.ok(dependencyAuditJob);
  assert.match(dependencyAuditJob, /node-version: 24/);
  assert.match(dependencyAuditJob, /npm ci --ignore-scripts --no-audit/);
  assert.match(dependencyAuditJob, /npm run audit:release/);
  assert.doesNotMatch(dependencyAuditJob, /audit:release:local/);
  assert.match(dependencyAuditJob, /dependency manifest changed/);
  assert.match(dependencyAuditJob, /HEAD_COMMIT_MESSAGE.*Release\\ v\*/);
  assert.match(ciWorkflow, /timeout-minutes: 20/);
  assert.match(ciWorkflow, /rhysd\/actionlint:1\.7\.12/);
  // The release-gate browser suite runs in three groups (tests-browser/groups.json), each split into balanced file parts.
  const { browserShardCounts } = await import("../scripts/release-publication.mjs");
  const browserJob = (name, next) => ciWorkflow.match(new RegExp(`  ${name}:([\\s\\S]*?)  ${next}:`))?.[1];
  const matrixOf = (count) => `shard: [${Array.from({ length: count }, (_, index) => index + 1).join(", ")}]`;
  const browserShardJob = browserJob("core-browser-shard", "plugin-browser-shard");
  assert.ok(browserShardJob);
  // Only a dispatched run on the exact release commit runs the complete gate; fast-forwarding the trusted branch to that
  // commit afterwards must not repeat it.
  assert.match(browserShardJob, new RegExp(`if: github\\.event_name == 'workflow_dispatch' && ${maintainerGuard}\\n`));
  assert.doesNotMatch(ciWorkflow, /head_commit\.message, 'Release v'|reason="exact release commit"/);
  assert.match(browserShardJob, /fail-fast: false/);
  assert.ok(browserShardJob.includes(`name: Core browser shard \${{ matrix.shard }}/${browserShardCounts.core}\n`));
  assert.ok(browserShardJob.includes(matrixOf(browserShardCounts.core)));
  assert.ok(browserShardJob.includes(`run: npm run test:browser -- --group core --part \${{ matrix.shard }}/${browserShardCounts.core}\n`));
  assert.doesNotMatch(browserShardJob, /--compose-selection|--shard=/);
  assert.match(browserShardJob, /require\('playwright-core\/package\.json'\)\.version[\s\S]*actions\/cache@v4[\s\S]*path: ~\/\.cache\/ms-playwright[\s\S]*key: playwright-\$\{\{ runner\.os \}\}-\$\{\{ steps\.playwright-version\.outputs\.version \}\}/);
  // The default-branch cache warmer stays outside Verify so release gates keep their exact required job list.
  const cacheWorkflow = await readFile(".github/workflows/playwright-cache.yml", "utf8");
  assert.match(cacheWorkflow, /schedule:[\s\S]*workflow_dispatch:/);
  assert.match(cacheWorkflow, /key: playwright-\$\{\{ runner\.os \}\}-\$\{\{ steps\.playwright-version\.outputs\.version \}\}/);
  assert.match(cacheWorkflow, /permissions:\s+contents: read/);
  assert.doesNotMatch(ciWorkflow, /playwright-cache\.yml|name: Keep Playwright browser cached/);
  assert.match(browserShardJob, /cache-hit != 'true'\s+run: npx playwright install --with-deps chromium/);
  assert.match(browserShardJob, /cache-hit == 'true'\s+run: npx playwright install-deps chromium/);
  assert.match(browserShardJob, /name: Run this core browser shard\s+timeout-minutes: 15\s+run: npm run test:browser/);
  // The plugin and integration groups run only in the complete gate and composed, so their plugin specs cannot skip there.
  for (const [group, name, next] of [["plugin", "plugin-browser-shard", "integration-browser-shard"], ["integration", "integration-browser-shard", "virtual-kiosk-browser"]]) {
    const job = browserJob(name, next);
    const count = browserShardCounts[group];
    assert.ok(job, name);
    assert.ok(job.includes(`name: ${group[0].toUpperCase()}${group.slice(1)} browser shard \${{ matrix.shard }}/${count}\n`), name);
    assert.match(job, new RegExp(`if: github\\.event_name == 'workflow_dispatch' && ${maintainerGuard}\\s+runs-on`));
    assert.doesNotMatch(job, /pull_request|schedule/);
    assert.match(job, /fail-fast: false/);
    assert.ok(job.includes(matrixOf(count)), name);
    assert.match(job, /timeout-minutes: 30/);
    assert.match(job, /name: Run this \w+ browser shard\s+timeout-minutes: 15/);
    assert.match(job, /LANCERLOGIN_PLUGIN_TOKEN: \$\{\{ secrets\.LANCERLOGIN_PLUGIN_TOKEN \}\}/);
    assert.ok(job.includes(`run: npm run test:browser -- --group ${group} --compose-selection tests/fixtures/carpool.modules.json --part \${{ matrix.shard }}/${count}\n`), name);
    assert.doesNotMatch(job, /--grep|--project|--shard=|continue-on-error/);
    assert.match(job, /cache-hit != 'true'\s+run: npx playwright install --with-deps chromium/);
  }
  // The virtual kiosk scenarios run once per complete gate, Core only.
  const virtualKioskJob = browserJob("virtual-kiosk-browser", "browser-smoke");
  assert.ok(virtualKioskJob);
  assert.match(virtualKioskJob, /name: Virtual kiosk browser\r?\n/);
  assert.match(virtualKioskJob, new RegExp(`if: github\\.event_name == 'workflow_dispatch' && ${maintainerGuard}\\s+runs-on`));
  assert.match(virtualKioskJob, /run: npm run test:kiosk-virtual\r?\n/);
  assert.doesNotMatch(virtualKioskJob, /pull_request|schedule|continue-on-error|LANCERLOGIN_PLUGIN_TOKEN/);
  assert.doesNotMatch(ciWorkflow, /^  browser-shard:/m);
  const browserGate = ciWorkflow.match(/  browser-smoke:([\s\S]*)$/)?.[1];
  assert.ok(browserGate);
  assert.match(browserGate, /needs: \[core-browser-shard, plugin-browser-shard, integration-browser-shard, virtual-kiosk-browser\]/);
  assert.match(browserGate, new RegExp(`if: >-\\s+!cancelled\\(\\) &&\\s+github\\.event_name == 'workflow_dispatch' &&\\s+${maintainerGuard}\\s+needs:`));
  for (const [variable, job] of [["CORE_SHARD_RESULT", "core-browser-shard"], ["PLUGIN_SHARD_RESULT", "plugin-browser-shard"], ["INTEGRATION_SHARD_RESULT", "integration-browser-shard"], ["VIRTUAL_KIOSK_RESULT", "virtual-kiosk-browser"]]) {
    assert.ok(browserGate.includes(`test "$${variable}" = success`), variable);
    assert.ok(browserGate.includes(`${variable}: \${{ needs.${job}.result }}`), variable);
  }
  assert.equal(packageDocument.scripts["test:browser"], "node scripts/run-browser-tests.mjs");
  const browserRunner = await readFile("scripts/run-browser-tests.mjs", "utf8");
  assert.match(browserRunner, /PWTEST_CACHE_DIR/);
  assert.match(browserRunner, /LANCERLOGIN_BROWSER_PORT_BASE/);
  const playwrightConfig = await readFile("playwright.config.ts", "utf8");
  assert.match(playwrightConfig, /LANCERLOGIN_BROWSER_PORT_BASE/);
  // Test servers bind fixed ports, so every default stays below 32768, where Linux starts handing ports to outgoing
  // connections and to servers that ask for any free port. A virtual kiosk run failed once on a port taken that way.
  const runnerPorts = /const portBase = ([\d_]+) \+ \(seed % ([\d_]+)\) \* 3;/.exec(browserRunner);
  assert.ok(runnerPorts, "the browser runner derives its port base from the checkout");
  const number = (text) => Number(text.replaceAll("_", ""));
  assert.ok(number(runnerPorts[1]) >= 1_024 && number(runnerPorts[1]) + (number(runnerPorts[2]) - 1) * 3 + 2 < 32_768, "browser test ports stay below 32768");
  const virtualKioskConfig = await readFile("playwright.virtual-kiosk.config.ts", "utf8");
  for (const [name, text, span] of [["browser", playwrightConfig, 3], ["virtual kiosk", virtualKioskConfig, 34]]) {
    const fallback = /PORT_BASE \?\? ([\d_]+)\)/.exec(text);
    assert.ok(fallback && number(fallback[1]) >= 1_024 && number(fallback[1]) + span < 32_768, `the ${name} default port base stays below 32768`);
  }
  assert.match(playwrightConfig, /workers: process\.env\.CI \? 1 : undefined/);
  assert.doesNotMatch(playwrightConfig, /reuseExistingServer: true|reuseExistingServer: !process\.env\.CI/);
  const releaseWorkflow = await readFile(".github/workflows/release.yml", "utf8");
  assert.match(releaseWorkflow, /actions: read/);
  assert.match(releaseWorkflow, /contents: read/);
  assert.match(releaseWorkflow, /release-publication\.mjs resolve "\$RELEASE_TAG"/);
  assert.match(releaseWorkflow, /ref: \$\{\{ steps\.source\.outputs\.sha \}\}/);
  assert.match(releaseWorkflow, /--require-unprivileged/);
  assert.match(releaseWorkflow, /actions\/upload-artifact@v4/);
  assert.doesNotMatch(releaseWorkflow, /contents: write|gh release|immutable-releases/);
  assert.doesNotMatch(releaseWorkflow, /npm (?:ci|test|audit)|npm run (?:verify:migrations|typecheck|build)/);
  const publisher = await readFile("scripts/release-publication.mjs", "utf8");
  assert.match(publisher, /actions\/workflows\/ci\.yml\/runs\?head_sha=/);
  assert.match(publisher, /run\.event === "push" && run\.head_branch === branch \|\| run\.event === "workflow_dispatch"/);
  assert.match(publisher, /compare\/\$\{policy\.branch\}\.\.\.\$\{commit\.sha\}/);
  assert.match(publisher, /\["identical", "behind"\]\.includes\(comparison\.status\)/);
  assert.match(publisher, /assertLatestPromotion/);
  assert.match(publisher, /immutable-releases/);
  assert.match(publisher, /--notes-file/);
  assert.doesNotMatch(publisher, /--generate-notes/);
});
test("Cloudflare setup is adopter-guided and does not require a target account", async () => {
  const guide = await readFile("docs/CLOUDFLARE-LINKING.md", "utf8");
  assert.match(guide, /adopter's own Cloudflare account/i);
  assert.match(guide, /CLOUDFLARE_API_TOKEN/);
  assert.match(guide, /CLOUDFLARE_ACCOUNT_ID/);
  assert.match(guide, /Account Settings Read/);
  assert.doesNotMatch(guide, /account_id\s*=|database_id\s*=/i);
});
