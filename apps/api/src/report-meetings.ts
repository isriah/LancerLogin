import { localDate, type PolicyLabel, type PolicyMeeting, type PolicyMemberResult } from "./attendance-policy.ts";
import { reportRow, type ReportProjectionContext } from "./module-reporting.ts";
import type { NormalizedReportDefinition, ReportCell, ReportResultRow } from "./report-builder.ts";
import { csvRate, preciseRate, rateText } from "../../../packages/shared/src/attendance-label-sets.ts";

type Tally = { attended: number; counted: number; present: number; absent: number; excused: number };
const none: ReportCell = { text: "", sortValue: null, empty: true };
const count = (value: number): ReportCell => { const rounded = Math.round(value * 100) / 100; return { text: String(rounded), sortValue: rounded }; };

/**
 * Report rows with one meeting each. The rate is weighted as members' overall rate is, and the present, absent and excused
 * counts follow the same rules as the member report's. A meeting whose attendance is still open has no attendance yet.
 */
export function buildMeetingRows({ definition, context, meetings, labels, members, timeZone, now }: { definition: NormalizedReportDefinition; context: ReportProjectionContext; meetings: readonly PolicyMeeting[]; labels: readonly PolicyLabel[]; members: readonly PolicyMemberResult[]; timeZone: string; now: number }): ReportResultRow[] {
  const tallies = new Map<string, Tally>();
  for (const member of members) for (const row of member.rows) {
    let tally = tallies.get(row.meetingId);
    if (!tally) tallies.set(row.meetingId, tally = { attended: 0, counted: 0, present: 0, absent: 0, excused: 0 });
    if (row.regularEligible) { tally.counted += row.regularWeight; if (row.attended) tally.attended += row.regularWeight; }
    if (row.disposition === "present" && (row.eligibility === "required" || row.eligibility === "weekly" || row.eligibility === "optional")) tally.present += 1;
    else if (row.disposition === "absent" && row.rateEligible) tally.absent += 1;
    else if (row.disposition === "excused" && row.rateEligible) tally.excused += 1;
  }
  const names = new Map(labels.map((label) => [label.id, label.name]));
  const time = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" });
  const upcoming = definition.period.type === "upcoming";
  return meetings.flatMap((meeting) => {
    if (meeting.isTest || definition.meetingType !== "all" && Boolean(meeting.required) !== (definition.meetingType === "required")) return [];
    if (upcoming && Date.parse(meeting.endsAt) <= now) return [];
    const date = localDate(meeting.startsAt, timeZone);
    if (context.from && date < context.from || date > context.to) return [];
    const closed = Date.parse(meeting.attendanceClosesAt) <= now; const started = Date.parse(meeting.startsAt) <= now;
    const tally = closed ? tallies.get(meeting.id) ?? { attended: 0, counted: 0, present: 0, absent: 0, excused: 0 } : undefined;
    const rate = tally ? preciseRate(tally.attended, tally.counted) : null;
    const audience = meeting.audienceMode === "all" ? "Everyone" : meeting.audienceLabelIds.map((id) => names.get(id) ?? "Unavailable label").sort().join("; ") || "No labels";
    const status = closed ? "Completed" : started ? "In progress" : "Upcoming"; const type = meeting.required ? "Required" : "Optional";
    return [reportRow(definition, meeting.id, meeting.title, {
      "attendance.meeting.id": { text: meeting.id, sortValue: meeting.id },
      "attendance.meeting.title": { text: meeting.title, sortValue: meeting.title.toLocaleLowerCase() },
      "attendance.meeting.date": { text: date, sortValue: date },
      "attendance.meeting.start": { text: time.format(new Date(meeting.startsAt)), sortValue: meeting.startsAt },
      "attendance.meeting.end": { text: time.format(new Date(meeting.endsAt)), sortValue: meeting.endsAt },
      "attendance.meeting.type": { text: type, sortValue: type },
      "attendance.meeting.audience": { text: audience, sortValue: audience.toLocaleLowerCase() },
      "attendance.meeting.status": { text: status, sortValue: status },
      "attendance.meeting.rate": rate === null ? none : { text: rateText(rate), sortValue: rate, exportText: csvRate(rate) },
      "attendance.meeting.weighted-present": tally ? count(tally.attended) : none,
      "attendance.meeting.weighted-eligible": tally ? count(tally.counted) : none,
      "attendance.meeting.present": tally ? count(tally.present) : none,
      "attendance.meeting.absent": tally ? count(tally.absent) : none,
      "attendance.meeting.excused": tally ? count(tally.excused) : none,
    }, `/meetings/${encodeURIComponent(meeting.id)}`)];
  });
}
