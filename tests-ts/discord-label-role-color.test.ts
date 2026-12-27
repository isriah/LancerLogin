// SDK 1.14.0: a label linked to a Discord role carries the role's color. Core copies it from its reads of the server's
// roles, writing only the links whose color changed, and the labels GET, Settings > Labels and `listLabels` return it as
// `#rrggbb`, or null for an unlinked label or a role with Discord's default color (0). Synthetic data only: no request
// leaves the process.
import test from "node:test";
import assert from "node:assert/strict";
import worker, { type Env } from "../apps/api/src/index.ts";
import { listLabels } from "../apps/api/src/core-roster-projection.ts";
import { captureModuleServiceDatabase } from "../apps/api/src/module-database-scope.ts";
import { discordRoleColor, discordRoleColorStatement, hexColor, type DiscordGuildRole, type DiscordRoleAccess } from "../apps/api/src/worker/discord-label-roles.ts";
import { encryptIntegration } from "../apps/api/src/integration-crypto.ts";
import { createSessionCodec } from "../apps/api/src/runtime-security.ts";
import { InstallationSeed, TestD1Database, attendanceWithOutreachDisabled } from "./fixtures/d1-database.ts";
import { sessionSecret } from "./fixtures/worker-fake-database.ts";

const guildId = "123456789012345678", botId = "523456789012345678", botRoleId = "623456789012345678";
const programmingRole = "700000000000000001", buildRole = "700000000000000002", outreachRole = "700000000000000003";

async function installation() {
  const db = new TestD1Database({ seed: new InstallationSeed("2026-09-01T00:00:00Z").users("admin").organization().modules(...attendanceWithOutreachDisabled(true), { id: "carpool", phase: "enabled", setupVersion: 1, setupComplete: true }) });
  const discord = await encryptIntegration({ botToken: "synthetic-bot-token", guildId, applicationId: "323456789012345678", publicKey: "a".repeat(64) }, sessionSecret);
  db.sqlite.prepare("INSERT INTO encrypted_integrations(id,installation_id,provider,ciphertext,iv,verified_at,updated_at) VALUES ('discord-1','primary','discord',?,?,'2026-09-01','2026-09-01')").run(discord.ciphertext, discord.iv);
  db.sqlite.exec(`UPDATE installations SET discord_enabled = 1;
    INSERT INTO member_labels(id,installation_id,name,created_at) VALUES
      ('label-programming','primary','Test Programming','2026-01-01T00:00:00.000Z'),
      ('label-build','primary','Test Build','2026-01-01T00:00:00.000Z'),
      ('label-outreach','primary','Test Outreach','2026-01-01T00:00:00.000Z'),
      ('label-plain','primary','Test Plain','2026-01-01T00:00:00.000Z');
    INSERT INTO discord_label_role_mappings(installation_id,label_id,guild_id,role_id,role_name,created_at) VALUES
      ('primary','label-programming','${guildId}','${programmingRole}','Test Programming','2026-01-01T00:00:00.000Z'),
      ('primary','label-build','${guildId}','${buildRole}','Test Build','2026-01-01T00:00:00.000Z'),
      ('primary','label-outreach','${guildId}','${outreachRole}','Test Outreach','2026-01-01T00:00:00.000Z');`);
  const roles: DiscordGuildRole[] = [
    { id: guildId, name: "@everyone", position: 0, permissions: "0" },
    { id: botRoleId, name: "Test Bot", position: 100, permissions: String(1 << 28) },
    // Navy, which must stay visible on the dark theme; Discord's default color; and a malformed value counted as 0.
    { id: programmingRole, name: "Test Programming", position: 3, permissions: "0", color: 0x206694 },
    { id: buildRole, name: "Test Build", position: 2, permissions: "0", color: 0 },
    { id: outreachRole, name: "Test Outreach", position: 1, permissions: "0", color: -5 },
  ];
  const fetchStub = (async (input: RequestInfo | URL) => {
    const url = String(input).replace("https://discord.com/api/v10", "");
    if (url.endsWith("/roles")) return Response.json(roles);
    if (url.endsWith("/users/@me")) return Response.json({ id: botId });
    if (url.endsWith(`/members/${botId}`)) return Response.json({ user: { id: botId }, roles: [botRoleId] });
    throw new Error(`Unexpected Discord request: ${url}`);
  }) as typeof fetch;
  const env = { APP_MODE: "configured", ALLOWED_ORIGIN: "https://dashboard.example.test", SESSION_KEY: sessionSecret, INTEGRATION_KEY: sessionSecret, DB: db } as unknown as Env;
  return { db, env, roles, fetchStub };
}

async function get(env: Env, path: string, fetchStub: typeof fetch): Promise<Record<string, unknown>> {
  const cookie = "lancerlogin_session=" + await createSessionCodec(sessionSecret).issue({ userId: "admin", role: "admin" });
  const original = globalThis.fetch; globalThis.fetch = fetchStub;
  try {
    const response = await worker.fetch(new Request(`https://api.example.test${path}`, { headers: { cookie, origin: "https://dashboard.example.test" } }), env, { waitUntil() {} } as never);
    assert.ok(response.status < 300, `${path}: ${response.status} ${await response.clone().text()}`);
    return await response.json() as Record<string, unknown>;
  } finally { globalThis.fetch = original; }
}
const storedColors = (db: TestD1Database) => Object.fromEntries((db.sqlite.prepare("SELECT label_id AS labelId, role_color AS color FROM discord_label_role_mappings ORDER BY label_id").all() as { labelId: string; color: number | null }[]).map((row) => [row.labelId, row.color]));

test("a role's color is Discord's 24-bit integer, and anything else counts as no color", () => {
  const role = (color: unknown) => ({ id: "1", name: "Test", position: 1, permissions: "0", color }) as DiscordGuildRole;
  assert.deepEqual([0x206694, 0, 0xffffff, 0x1000000, -1, 1.5, "#206694", undefined].map((color) => discordRoleColor(role(color))), [0x206694, 0, 0xffffff, 0, 0, 0, 0, 0]);
  assert.deepEqual([0x206694, 0x0000ff, 0].map(hexColor), ["#206694", "#0000ff", null]);
});

test("discordRoleColorStatement writes only the links whose color changed", async () => {
  const { db, roles } = await installation();
  const access = { roles } as unknown as DiscordRoleAccess;
  const changes = async () => (await discordRoleColorStatement(db, access, guildId).run()).meta.changes;
  assert.equal(await changes(), 3, "every link starts without a stored color");
  assert.deepEqual(storedColors(db), { "label-build": 0, "label-outreach": 0, "label-programming": 0x206694 });
  assert.equal(await changes(), 0, "unchanged colors are not written again");
  roles[2] = { ...roles[2]!, color: 0x1abc9c };
  assert.equal(await changes(), 1, "only the recolored role's link is written");
  assert.equal(storedColors(db)["label-programming"], 0x1abc9c);
  // A link to another server's role is left alone.
  assert.equal((await discordRoleColorStatement(db, access, "923456789012345678").run()).meta.changes, 0);
  // A role deleted in Discord loses its color.
  const deleted = { roles: roles.filter((role) => role.color !== 0x1abc9c) } as unknown as DiscordRoleAccess;
  assert.equal((await discordRoleColorStatement(db, deleted, guildId).run()).meta.changes, 1);
  assert.equal(storedColors(db)["label-programming"], 0);
  // Nothing is written while an installation update has suspended writes.
  db.sqlite.prepare("INSERT INTO web_update_requests (id, installation_id, release_tag, release_sha, release_notes, previous_version, state, created_at, expires_at, updated_at, maintenance) VALUES ('test-update', 'primary', 'v0.0.0-test', 'test', '', 'v0.0.0', 'running', '2026-11-30T00:00:00Z', '2099-01-01T00:00:00Z', '2026-11-30T00:00:00Z', 1)").run();
  assert.equal(await changes(), 0);
});

test("the labels GET, Settings > Labels and listLabels return #rrggbb or null", async () => {
  const { db, env, fetchStub } = await installation();
  const before = await get(env, "/labels", fetchStub);
  assert.ok((before.labels as { color: unknown }[]).every((label) => label.color === null), "no color until Core reads the server's roles");
  const settings = await get(env, "/admin/integrations/discord/label-roles", fetchStub);
  assert.deepEqual(Object.fromEntries((settings.mappings as { labelId: string; roleColor?: string | null }[]).map((mapping) => [mapping.labelId, mapping.roleColor])), { "label-build": null, "label-outreach": null, "label-programming": "#206694" });
  const expected = { "Test Build": null, "Test Outreach": null, "Test Plain": null, "Test Programming": "#206694" };
  const labels = await get(env, "/labels", fetchStub);
  assert.deepEqual(Object.fromEntries((labels.labels as { name: string; color: string | null }[]).map((label) => [label.name, label.color])), expected);
  const listed = await listLabels(captureModuleServiceDatabase(db, "carpool", 1), "primary");
  assert.deepEqual(Object.fromEntries(listed.map((label) => [label.name, label.color])), expected);
  for (const label of listed) assert.ok(label.color === null || /^#[0-9a-f]{6}$/.test(label.color));
  // SDK 1.20.0: each label also names its linked role, and only a linked label has one.
  const links = db.sqlite.prepare("SELECT label_id AS labelId,role_id AS id,role_name AS name,guild_id AS guildId FROM discord_label_role_mappings").all() as { labelId: string; id: string; name: string; guildId: string }[];
  assert.ok(links.length > 0 && links.length < listed.length);
  for (const label of listed) {
    const link = links.find((item) => item.labelId === label.id);
    assert.deepEqual(label.discordRole, link ? { id: link.id, name: link.name, guildId: link.guildId } : null);
  }
});
