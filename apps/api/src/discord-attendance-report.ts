// The private attendance report Discord posts to the staff channel after a meeting's attendance closes (formerly the
// anomaly report). Admins choose its sections (Present, Absent, Excused, Anomalies), whether to group members by chosen
// labels (anyone with none of them under Other), and how much each line says. The options live in
// organization_settings.discord_report_options (migration 0116); '{}' means today's report: anomalies only.

export type DiscordReportOptions = {
  present: boolean; absent: boolean; excused: boolean; anomalies: boolean;
  groupByLabels: boolean; groupLabelIds: string[];
  showTimes: boolean; markDiscord: boolean;
};
export const DISCORD_REPORT_GROUP_LABEL_LIMIT = 25;
export const defaultDiscordReportOptions: DiscordReportOptions = { present: false, absent: false, excused: false, anomalies: true, groupByLabels: false, groupLabelIds: [], showTimes: true, markDiscord: true };
const switches = ["present", "absent", "excused", "anomalies", "groupByLabels", "showTimes", "markDiscord"] as const;

/** The stored options with defaults for anything missing or malformed, so an older or damaged value still reads. */
export function parseDiscordReportOptions(stored: unknown): DiscordReportOptions {
  let value: unknown = stored;
  if (typeof stored === "string") { try { value = JSON.parse(stored); } catch { value = {}; } }
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const options = { ...defaultDiscordReportOptions };
  for (const key of switches) if (typeof record[key] === "boolean") options[key] = record[key] as boolean;
  if (Array.isArray(record.groupLabelIds)) options.groupLabelIds = [...new Set(record.groupLabelIds.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 100))].slice(0, DISCORD_REPORT_GROUP_LABEL_LIMIT);
  return options;
}

/** Errors in options an Admin sent, or none. Every key is optional; unknown keys are refused. */
export function discordReportOptionErrors(input: unknown, knownLabelIds: ReadonlySet<string>): string[] {
  if (!input || typeof input !== "object" || Array.isArray(input)) return ["Report options must be an object"];
  const errors: string[] = [];
  for (const [key, value] of Object.entries(input)) {
    if ((switches as readonly string[]).includes(key)) { if (typeof value !== "boolean") errors.push(`${key} must be true or false`); }
    else if (key === "groupLabelIds") {
      if (!Array.isArray(value) || value.some((id) => typeof id !== "string")) errors.push("groupLabelIds must be a list of label IDs");
      else if (new Set(value).size > DISCORD_REPORT_GROUP_LABEL_LIMIT) errors.push(`Choose up to ${DISCORD_REPORT_GROUP_LABEL_LIMIT} labels to group by`);
      else if (value.some((id) => !knownLabelIds.has(id))) errors.push("A label to group by no longer exists");
    } else errors.push(`Unknown report option: ${key}`);
  }
  return errors;
}

export type DiscordReportMember = { id: string; memberId: string; firstName: string; lastName: string; labelIds: string[] };
export type DiscordReportEntry = { member: DiscordReportMember; checkedInAt?: string | null; checkedOutAt?: string | null; discord?: boolean; lateMinutes?: number; earlyMinutes?: number };
export type DiscordReportSections = { present: DiscordReportEntry[]; absent: DiscordReportEntry[]; excused: DiscordReportEntry[]; anomalies: DiscordReportEntry[] };

/** Discord's message limit is 2,000 characters; each part stays under this to leave room. */
export const DISCORD_REPORT_PART_LIMIT = 1_900;
/** A report never takes more than this many messages; what does not fit is counted at the end. */
export const DISCORD_REPORT_MAX_PARTS = 5;

const text = (value: string, limit: number) => value.replace(/[\r\n\t]+/g, " ").replace(/[\\`*_~|<>@#[\]()]/g, "").replace(/\s+/g, " ").trim().slice(0, limit);
const minutes = (value: number) => Number(value.toFixed(1)).toString();
const order = (left: DiscordReportEntry, right: DiscordReportEntry) => left.member.lastName.localeCompare(right.member.lastName) || left.member.firstName.localeCompare(right.member.firstName) || left.member.memberId.localeCompare(right.member.memberId);
const sectionTitles = { present: "Present", absent: "Absent", excused: "Excused", anomalies: "Anomalies" } as const;

/**
 * The report as message parts, or none when every chosen section is empty (nothing is sent). Names are plain text with
 * Discord formatting removed, and the caller sends them with mentions turned off.
 */
export function discordAttendanceReportParts(meeting: { title: string }, when: string, sections: DiscordReportSections, options: DiscordReportOptions, labels: ReadonlyMap<string, string>, time: (iso: string) => string): string[] {
  const chosen = (["present", "absent", "excused", "anomalies"] as const).filter((key) => options[key]);
  if (!chosen.some((key) => sections[key].length)) return [];
  const person = (entry: DiscordReportEntry) => `${text(`${entry.member.firstName} ${entry.member.lastName}`, 120)} (${text(entry.member.memberId, 80)})`;
  const line = (key: typeof chosen[number], entry: DiscordReportEntry) => {
    if (key === "anomalies") return `• ${person(entry)} · ${[entry.lateMinutes !== undefined ? `arrived ${minutes(entry.lateMinutes)} min late` : "", entry.earlyMinutes !== undefined ? `left ${minutes(entry.earlyMinutes)} min early` : ""].filter(Boolean).join("; ")}`;
    const times = options.showTimes && key === "present" && entry.checkedInAt ? ` · ${time(entry.checkedInAt)}${entry.checkedOutAt ? ` – ${time(entry.checkedOutAt)}` : ""}` : "";
    return `• ${person(entry)}${times}${options.markDiscord && entry.discord ? " (Discord)" : ""}`;
  };
  const block = (filter: (entry: DiscordReportEntry) => boolean) => chosen.flatMap((key) => {
    const entries = sections[key].filter(filter).sort(order);
    return entries.length ? [`**${sectionTitles[key]} (${entries.length})**`, ...entries.map((entry) => line(key, entry))] : [`**${sectionTitles[key]}** · none`];
  });
  const groups = options.groupByLabels ? options.groupLabelIds.filter((id) => labels.has(id)) : [];
  const body = groups.length
    ? [...groups.flatMap((id, index) => [...index ? [""] : [], `**__${text(labels.get(id)!, 100)}__**`, ...block((entry) => entry.member.labelIds.includes(id))]),
      "", "**__Other__**", ...block((entry) => !entry.member.labelIds.some((id) => groups.includes(id)))]
    : block(() => true);
  const header = `**Attendance report · ${text(meeting.title, 120)}**\n${when}`;
  const parts: string[] = []; let current = header;
  for (const [index, row] of body.entries()) {
    const next = `${current}\n${row}`;
    if (next.length <= DISCORD_REPORT_PART_LIMIT) { current = next; continue; }
    if (parts.length + 1 >= DISCORD_REPORT_MAX_PARTS) {
      const left = body.slice(index).filter((item) => item.startsWith("• ")).length;
      parts.push(`${current}\n… ${left} more line${left === 1 ? "" : "s"} not shown.`.slice(0, 2_000));
      return parts;
    }
    parts.push(current); current = `**Attendance report · ${text(meeting.title, 120)} (continued)**\n${row}`;
  }
  parts.push(current);
  return parts;
}
