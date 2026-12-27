// Discord check-in (migration 0115): paired members use the check-in message's buttons (worker/discord-check-in-message.ts),
// or run /checkin and /checkout, in the team's Discord server while a
// meeting's attendance is open. Each meeting uses its own setting or the organization default: off, on, or on with the
// meeting's current four-digit code, which the meeting page shows to Admins and Operators while attendance is open.
import { type D1Database } from "./d1-usage.ts";
import { HttpError } from "./http-error.ts";

export type DiscordCheckInMode = "off" | "on" | "code";
export const discordCheckInModes: ReadonlySet<string> = new Set<DiscordCheckInMode>(["off", "on", "code"]);
/** Wrong codes one member may try for one meeting before code check-in is refused for them until the host makes a new code. */
export const DISCORD_CHECK_IN_CODE_TRIES = 5;

/** SQL for a meeting's effective Discord check-in mode: its own, or the organization default. `meeting` is the alias. */
export const discordCheckInSql = (meeting: string) => `COALESCE(${meeting}.discord_check_in, (SELECT s.discord_check_in FROM organization_settings s WHERE s.installation_id = ${meeting}.installation_id), 'off')`;

/** The buttons on the check-in message and the check-in reminder. Each names its meeting, so an old message never acts on another one. */
const checkInButtonPrefix = "lancerlogin-checkin:";
export const discordCheckInButtons = (meetingId: string) => [{ type: 1, components: [
  { type: 2, style: 3, label: "Check in", custom_id: `${checkInButtonPrefix}in:${meetingId}` },
  { type: 2, style: 1, label: "Check out", custom_id: `${checkInButtonPrefix}out:${meetingId}` },
] }];
/** What a click on one of those buttons, or the code form it opened, asks for; undefined for anything else. */
export function readDiscordCheckInButton(customId: string): { action: "check_in" | "check_out"; meetingId: string } | undefined {
  const match = /^lancerlogin-checkin:(in|out):([A-Za-z0-9._:-]{1,70})$/.exec(customId);
  return match ? { action: match[1] === "in" ? "check_in" : "check_out", meetingId: match[2]! } : undefined;
}
/** The form Check in opens for a meeting that uses a code. */
export const discordCheckInCodeForm = (meetingId: string) => ({
  custom_id: `${checkInButtonPrefix}in:${meetingId}`, title: "Check in",
  components: [{ type: 18, label: "Meeting code", description: "The four digits the host shared.", component: { type: 4, custom_id: "code", style: 1, min_length: 4, max_length: 10, required: true } }],
});

export const validDiscordCheckInMode = (value: unknown): value is DiscordCheckInMode => typeof value === "string" && discordCheckInModes.has(value);

const randomCode = () => String(crypto.getRandomValues(new Uint32Array(1))[0]! % 10_000).padStart(4, "0");

/**
 * The meeting's current check-in code, made on first request. `rotate` replaces it, which stops the old code working and
 * clears every member's wrong-code count for the meeting.
 */
export async function meetingCheckInCode(db: D1Database, meetingId: string, actorUserId: string, rotate: boolean): Promise<string> {
  const now = new Date().toISOString();
  if (!rotate) {
    const existing = await db.prepare("SELECT code FROM discord_check_in_codes WHERE installation_id = 'primary' AND meeting_id = ?").bind(meetingId).first<{ code: string }>();
    if (existing) return existing.code;
  }
  const code = randomCode();
  await db.batch([
    db.prepare(rotate
      ? "INSERT INTO discord_check_in_codes (installation_id, meeting_id, code, created_at, created_by) VALUES ('primary', ?, ?, ?, ?) ON CONFLICT(installation_id, meeting_id) DO UPDATE SET code = excluded.code, created_at = excluded.created_at, created_by = excluded.created_by"
      : "INSERT OR IGNORE INTO discord_check_in_codes (installation_id, meeting_id, code, created_at, created_by) VALUES ('primary', ?, ?, ?, ?)").bind(meetingId, code, now, actorUserId),
    ...rotate ? [db.prepare("DELETE FROM discord_check_in_failures WHERE installation_id = 'primary' AND meeting_id = ?").bind(meetingId)] : [],
  ]);
  if (rotate) return code;
  // Another request may have made the code first; everyone sees that one.
  const saved = await db.prepare("SELECT code FROM discord_check_in_codes WHERE installation_id = 'primary' AND meeting_id = ?").bind(meetingId).first<{ code: string }>();
  return saved?.code ?? code;
}

/**
 * Refuses a Discord check-in or check-out the meeting does not allow. Check-ins to a meeting on 'code' also need its
 * current code; a wrong one counts against the member, and after DISCORD_CHECK_IN_CODE_TRIES they are refused until the
 * host makes a new code. Check-outs never need the code.
 */
export async function assertDiscordAttendanceAllowed(db: D1Database, meeting: { id: string; title: string }, memberId: string, action: "check_in" | "check_out", code: string | undefined): Promise<void> {
  const row = await db.prepare(`SELECT ${discordCheckInSql("m")} AS mode, (SELECT c.code FROM discord_check_in_codes c WHERE c.installation_id = m.installation_id AND c.meeting_id = m.id) AS code
    FROM meetings m WHERE m.installation_id = 'primary' AND m.id = ?`).bind(meeting.id).first<{ mode: DiscordCheckInMode; code: string | null }>();
  const mode = row?.mode ?? "off";
  if (mode === "off") throw new HttpError(409, `${meeting.title} doesn't allow Discord check-in. Check in at the kiosk.`, undefined, "discord_check_in_off");
  if (mode !== "code" || action === "check_out") return;
  const given = code?.replace(/\s/g, "") ?? "";
  if (!given) throw new HttpError(409, `${meeting.title} needs its check-in code. Run /checkin with the code the host shared.`, undefined, "discord_check_in_code_needed");
  // No code exists until a host opens the meeting's page; a guess before then is not counted against the member.
  if (!row?.code) throw new HttpError(409, `The host hasn't shared a check-in code for ${meeting.title} yet.`, undefined, "discord_check_in_no_code_yet");
  // Every try is counted before the code is compared, in one statement, so tries sent at the same moment cannot get past
  // the limit. A right code clears the member's count.
  const tries = await db.prepare(`INSERT INTO discord_check_in_failures (installation_id, meeting_id, member_id, failures, updated_at) VALUES ('primary', ?, ?, 1, ?)
    ON CONFLICT(installation_id, meeting_id, member_id) DO UPDATE SET failures = failures + 1, updated_at = excluded.updated_at RETURNING failures`).bind(meeting.id, memberId, new Date().toISOString()).first<{ failures: number }>();
  if ((tries?.failures ?? 1) > DISCORD_CHECK_IN_CODE_TRIES) throw new HttpError(409, `Too many wrong codes for ${meeting.title}. Ask the host for a new code.`, undefined, "discord_check_in_locked");
  if (given !== row.code) throw new HttpError(409, `That isn't the check-in code for ${meeting.title}. Check the code the host shared.`, undefined, "discord_check_in_code_wrong");
  await db.prepare("DELETE FROM discord_check_in_failures WHERE installation_id = 'primary' AND meeting_id = ? AND member_id = ?").bind(meeting.id, memberId).run();
}
