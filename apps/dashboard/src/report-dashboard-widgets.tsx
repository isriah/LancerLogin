import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { DashboardActivity } from "../../../packages/shared/src/report-dashboard-activity.ts";
import { api } from "./dashboard-api";
import { AppLink } from "./router";
import { NoValue } from "./report-result-table";
import { useValueTips } from "./report-dashboard-tips";
import { installationToday } from "./report-view";
import type { ReportCatalog, ReportDefinition, ReportQueryResult, SavedReport } from "./saved-reports";
import { addDays, addMonths, bucketIndex, bucketLabel, changeText, earlierPeriod, hasLastYear, hasPreviousPeriod, linkTarget, monthEnd, shares, widgetSourceDefinition, type DashboardPage, type SummaryBody, type SummaryResult, type SummaryValue, type Widget } from "./report-dashboard-model";

export type DashboardReader = { summary: (body: SummaryBody) => Promise<SummaryResult>; rows: (definition: ReportDefinition) => Promise<ReportQueryResult>; activity: (events: string[], limit: number) => Promise<DashboardActivity> };

/**
 * Reads for one dashboard. Each widget asks for itself, so no single request does all the work, but widgets that need the
 * same answer share one request, and only a few run at a time.
 */
export function createDashboardReader(limit = 4): DashboardReader {
  const answers = new Map<string, Promise<unknown>>(); const waiting: (() => void)[] = []; let running = 0;
  const read = <Result,>(path: string, body?: unknown): Promise<Result> => {
    const text = JSON.stringify(body), key = `${path} ${text ?? ""}`; const known = answers.get(key); if (known) return known as Promise<Result>;
    const answer = (async () => {
      if (running >= limit) await new Promise<void>((resolve) => waiting.push(resolve)); running += 1;
      try { return await (text === undefined ? api<Result>(path) : api<Result>(path, { method: "POST", body: text })); } finally { running -= 1; waiting.shift()?.(); }
    })();
    answers.set(key, answer); answer.catch(() => answers.delete(key)); return answer;
  };
  return { summary: (body) => read("/reports/summary", body), rows: (definition) => read("/reports/query", { definition, page: 1, pageSize: 25 }), activity: (events, limit) => read(`/reports/activity?${new URLSearchParams({ events: events.join(","), limit: String(limit) })}`) };
}

type Loaded<Data> = { key: string; data?: Data; error?: string };
function useRead<Data>(key: string, read: () => Promise<Data>): { data?: Data; error?: string; loading: boolean } {
  const [loaded, setLoaded] = useState<Loaded<Data>>();
  useEffect(() => { let active = true; read().then((data) => { if (active) setLoaded({ key, data }); }, (error: Error) => { if (active) setLoaded({ key, error: error.message }); }); return () => { active = false; }; }, [key]);
  return loaded?.key === key ? { ...loaded, loading: false } : { loading: true };
}

export type WidgetContext = { catalog: ReportCatalog; reports: SavedReport[]; pages: readonly DashboardPage[]; reader: DashboardReader; path: string; navigate: (path: string) => void; onOpenDefinition: (title: string, definition: ReportDefinition) => void };

const Empty = ({ children }: { children: React.ReactNode }) => <p className="dashboard-widget-message">{children}</p>;
/** A chart's numbers as a table for screen readers. */
function ChartTable({ caption, columns, rows }: { caption: string; columns: string[]; rows: string[][] }) {
  return <div className="visually-hidden"><table><caption>{caption}</caption><thead><tr>{columns.map((column) => <th scope="col" key={column}>{column}</th>)}</tr></thead><tbody>{rows.map((row, index) => <tr key={index}>{row.map((cell, position) => position ? <td key={position}>{cell || "No value"}</td> : <th scope="row" key={position}>{cell}</th>)}</tr>)}</tbody></table></div>;
}

/** A widget's content, which scrolls when its card is too short for it. A keyboard can only scroll what it can focus. */
export function WidgetBody({ widget, context }: { widget: Widget; context: WidgetContext }) {
  const body = useRef<HTMLDivElement>(null), content = useRef<HTMLDivElement>(null); const [scrolls, setScrolls] = useState(false);
  useLayoutEffect(() => { const check = () => { const element = body.current; if (element) setScrolls(element.scrollHeight > element.clientHeight + 1); }; const observer = new ResizeObserver(check); observer.observe(body.current!); observer.observe(content.current!); return () => observer.disconnect(); }, []);
  return <div className="dashboard-widget-body" ref={body} {...(scrolls ? { tabIndex: 0, role: "group", "aria-label": `${widget.title} content` } : {})}><div className="dashboard-widget-content" ref={content}><WidgetContent widget={widget} context={context} /></div></div>;
}

/** Text as large as its space allows, on one line. The space is a size container, so CSS does the fitting. */
function BigValue({ value }: { value: SummaryValue }) {
  const text = value.value === null ? "—" : value.text; const wide = [...text].reduce((sum, letter) => sum + (/[.,:' ]/.test(letter) ? .3 : /[%mwMW]/.test(letter) ? .95 : .62), 0);
  return <div className="dashboard-big-value"><strong style={{ "--wide": wide.toFixed(2) } as React.CSSProperties}>{value.value === null ? <NoValue /> : text}</strong></div>;
}

function WidgetContent({ widget, context }: { widget: Widget; context: WidgetContext }) {
  if (widget.type === "note") return <p className="dashboard-note">{widget.text}</p>;
  if (widget.type === "links") return <ul className="dashboard-list">{widget.links.map((link, index) => { const target = linkTarget(link, context.pages, context.reports); return <li key={index}>{target.href ? <AppLink href={target.href} navigate={context.navigate}>{target.label}</AppLink> : <span className="dashboard-widget-note">{link.type === "report" ? target.label : `${target.label} (not available to you)`}</span>}</li>; })}</ul>;
  if (widget.type === "activity") return <ActivityWidget widget={widget} context={context} />;
  const definition = widgetSourceDefinition(widget.source, context.reports);
  if (!definition) return <Empty>This report isn't available. It may have been deleted or made private.</Empty>;
  const dataset = context.catalog.datasets.find((item) => item.id === definition.dataset);
  if (!dataset?.available) return <Empty>{dataset ? `${dataset.label} isn't available to you right now.` : "The module this data comes from isn't installed."}</Empty>;
  if (widget.type === "table") return <TableWidget widget={widget} definition={definition} context={context} />;
  if (widget.type === "heatmap") return <HeatmapWidget widget={widget} definition={definition} context={context} />;
  return <SummaryWidget widget={widget} definition={definition} context={context} />;
}

function ActivityWidget({ widget, context }: { widget: Extract<Widget, { type: "activity" }>; context: WidgetContext }) {
  const { data, error, loading } = useRead(JSON.stringify([widget.events, widget.limit]), () => context.reader.activity(widget.events, widget.limit));
  if (loading) return <Empty>Loading…</Empty>; if (error || !data) return <Empty>This couldn't be loaded. {error}</Empty>;
  const omitted = data.omitted && <p className="dashboard-widget-note">Some of this feed's activity isn't shown to you.</p>;
  if (!data.entries.length) return <><Empty>No recent activity.</Empty>{omitted}</>;
  const when = new Intl.DateTimeFormat(undefined, { timeZone: context.catalog.timeZone, dateStyle: "medium", timeStyle: "short" });
  return <><ul className="dashboard-list">{data.entries.map((entry) => <li key={entry.id}>{entry.href ? <AppLink href={entry.href} navigate={context.navigate}>{entry.text}</AppLink> : <span>{entry.text}</span>}<time dateTime={entry.at}>{when.format(new Date(entry.at))}</time></li>)}</ul>{omitted}</>;
}

type SummaryType = Extract<Widget, { type: "number" | "goal" | "bar" | "line" | "breakdown" | "comparison" }>;
function SummaryWidget({ widget, definition, context }: { widget: SummaryType; definition: ReportDefinition; context: WidgetContext }) {
  const body: SummaryBody = { definition, summary: widget.type === "bar" ? { groupBy: widget.groupBy, measures: [widget.measure], sort: { by: "value", direction: widget.order === "top" ? "desc" : "asc" }, limit: widget.limit }
    : widget.type === "breakdown" ? { groupBy: widget.groupBy, measures: widget.measures, ...(widget.groupBy ? { sort: { by: "value", direction: "desc" }, limit: 6 } : {}) }
    : widget.type === "line" || widget.type === "comparison" ? { groupBy: widget.groupBy, measures: [widget.measure] } : { groupBy: null, measures: [widget.measure] } };
  const against = widget.type === "comparison" ? widget.against : widget.type === "number" && widget.compare ? "previous" : undefined;
  const comparable = against && (against === "previous" ? hasPreviousPeriod(definition.period) : hasLastYear(definition.period));
  const { data, error, loading } = useRead(JSON.stringify([body, comparable && against]), async () => {
    const current = await context.reader.summary(body); const { from, to } = current.resolvedPeriod;
    if (!comparable || !from || !current.summary) return { current };
    const earlier = earlierPeriod(definition.period, from, to, against);
    return { current, from, earlierFrom: earlier.from, earlier: await context.reader.summary({ ...body, definition: { ...definition, period: { type: "fixed", ...earlier } } }) };
  });
  if (loading) return <Empty>Loading…</Empty>;
  if (error || !data) return <Empty>This couldn't be loaded. {error}</Empty>;
  const summary = data.current.summary; if (!summary) return <Empty>{data.current.pausedReasons[0] ?? "This data is unavailable."}</Empty>;
  const measure = summary.measures[0]!; const total = summary.total[0]!;
  if (widget.type === "number") return <div className="dashboard-number"><BigValue value={total} />{widget.compare && <span>{!comparable ? "This period has no earlier one to compare with." : changeText(total.value, data.earlier?.summary?.total[0]?.value ?? null, measure.format)}</span>}</div>;
  if (widget.type === "goal") return <Goal title={widget.title} total={total} goal={widget.target} percent={measure.format === "percent"} />;
  if (widget.type === "breakdown") {
    const shown = widget.groupBy ? summary.groups.map((group) => ({ label: group.label, ...group.values[0]! })) : summary.measures.map((item, index) => ({ label: item.label, ...summary.total[index]! }));
    const positive = shown.map((part) => Math.max(0, part.value ?? 0)); if (!positive.some(Boolean)) return <Empty>Nothing to show for this period.</Empty>;
    const percent = shares(positive);
    return <><Breakdown title={widget.title} parts={shown.map((part, index) => ({ label: part.label, text: part.text || "0", size: positive[index]!, percent: percent[index]! }))} />
      {widget.groupBy && summary.groupCount > shown.length && <p className="dashboard-widget-note">The {shown.length} largest of {summary.groupCount}. Percentages are of these.</p>}</>;
  }
  if (!summary.groups.length) return <Empty>Nothing to show for this period.</Empty>;
  if (widget.type === "bar") return <Bars groups={summary.groups} percent={measure.format === "percent"} target={widget.target} total={summary.groupCount} bottom={widget.order === "bottom"} bucket={widget.groupBy.bucket} title={widget.title} context={context} />;
  const bucket = widget.groupBy.bucket!; const label = widget.title;
  if (widget.type === "line") return <LineChart label={label} percent={measure.format === "percent"} series={[{ name: measure.label, points: summary.groups.map((group, index) => ({ at: index, label: bucketLabel(group.key, bucket), ...group.values[0]! })) }]} />;
  if (!comparable) return <Empty>This period has no earlier one to compare with. Choose a shorter period.</Empty>;
  const points = (result: SummaryResult | undefined, from: string | undefined) => (from ? result?.summary?.groups ?? [] : []).map((group) => ({ at: bucketIndex(from!, group.key, bucket), label: bucketLabel(group.key, bucket), ...group.values[0]! }));
  return <LineChart label={label} percent={measure.format === "percent"} series={[{ name: "This period", points: points(data.current, data.from) }, { name: widget.against === "previous" ? "Previous period" : "Same dates last year", points: points(data.earlier, data.earlierFrom) }]} />;
}

function Goal({ title, total, goal, percent }: { title: string; total: SummaryValue; goal: number; percent: boolean }) {
  const share = Math.max(0, (total.value ?? 0) / goal * 100); const target = `${goal.toLocaleString()}${percent ? "%" : ""}`;
  const { chart, tip } = useValueTips([[{ label: `${total.text || "0"} of ${target}`, value: `${(Math.floor(share * 10) / 10).toLocaleString()}%` }]], title);
  return <div className="dashboard-number"><BigValue value={total} /><div className="dashboard-progress" data-tip={0} {...chart} role="progressbar" aria-label={`Progress toward ${target}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, Math.floor(share))}><span data-tip={0} style={{ width: `${Math.min(100, share)}%` }} /></div><span>{share >= 100 ? `Goal of ${target} reached` : `${Math.floor(share)}% of the ${target} goal`}</span>{tip}</div>;
}

function Breakdown({ title, parts }: { title: string; parts: { label: string; text: string; size: number; percent: number }[] }) {
  const { active, chart, tip } = useValueTips(parts.map((part) => [{ label: part.label, value: `${part.text} (${part.percent}%)` }]), title);
  return <div className="dashboard-breakdown-chart" {...chart} role="group"><div className="dashboard-breakdown" aria-hidden="true">{parts.map((part, index) => part.size ? <span key={index} data-tip={index} data-part={index} data-active={active === index || undefined} style={{ flexGrow: part.size }} /> : null)}</div>
    <ul className="dashboard-breakdown-key">{parts.map((part, index) => <li key={index} data-tip={index} data-active={active === index || undefined}><i data-part={index} aria-hidden="true" /><span>{part.label}</span><strong>{part.text}</strong><span>{part.percent}%</span></li>)}</ul>{tip}</div>;
}

function Bars({ groups, percent, target, total, bottom, bucket, title, context }: { title: string; groups: { key: string; label: string; href?: string; values: SummaryValue[] }[]; percent: boolean; target?: number; total: number; bottom: boolean; bucket?: "day" | "week" | "month"; context: WidgetContext }) {
  const most = percent ? 100 : Math.max(target ?? 0, ...groups.map((group) => group.values[0]!.value ?? 0)) || 1; const width = (value: number) => `${Math.max(0, Math.min(100, value / most * 100))}%`;
  const { active, chart, tip } = useValueTips(groups.map((group) => [{ label: bucketLabel(group.label, bucket), value: group.values[0]!.text || "No value" }]), title);
  return <><ol className="dashboard-bars" {...chart}>{groups.map((group, index) => { const value = group.values[0]!; const name = bucketLabel(group.label, bucket); return <li key={group.key} data-tip={index} data-active={active === index || undefined}><span className="dashboard-bar-name">{group.href ? <AppLink href={group.href} navigate={context.navigate}>{name}</AppLink> : name}</span><span className="dashboard-bar-track" aria-hidden="true"><span style={{ width: width(value.value ?? 0) }} />{target !== undefined && <i style={{ insetInlineStart: width(target) }} />}</span><strong>{value.text || <NoValue />}</strong></li>; })}</ol>{tip}
    {(target !== undefined || total > groups.length) && <p className="dashboard-widget-note">{[total > groups.length ? `The ${bottom ? "lowest" : "highest"} ${groups.length} of ${total}.` : "", target !== undefined ? `The line marks the ${target.toLocaleString()}${percent ? "%" : ""} target.` : ""].filter(Boolean).join(" ")}</p>}</>;
}

type Series = { name: string; points: { at: number; label: string; value: number | null; text: string }[] };
function LineChart({ label, percent, series }: { label: string; percent: boolean; series: Series[] }) {
  const known = series.map((item) => ({ ...item, points: item.points.filter((point): point is Series["points"][number] & { value: number } => point.value !== null) }));
  const values = known.flatMap((item) => item.points.map((point) => point.value)); const rows = [...new Set(known.flatMap((item) => item.points.map((point) => point.at)))].sort((a, b) => a - b);
  const { active, chart, tip } = useValueTips(rows.map((at) => known.flatMap((item) => { const point = item.points.find((entry) => entry.at === at); return point ? [{ label: series.length > 1 ? `${item.name}, ${point.label}` : point.label, value: point.text }] : []; })), label, true);
  if (!values.length) return <Empty>Nothing to show for this period.</Empty>;
  const top = percent ? 100 : niceTop(Math.max(...values)); const last = Math.max(1, ...known.flatMap((item) => item.points.map((point) => point.at)));
  const x = (at: number) => at / last * 100, y = (value: number) => 100 - Math.max(0, Math.min(100, value / top * 100)); const axis = known[0]!.points.length ? known[0]!.points : known[1]!.points;
  const latest = known[0]!.points.at(-1);
  return <figure className="dashboard-line">
    {series.length > 1 && <ul className="dashboard-line-key" aria-hidden="true">{series.map((item, index) => <li key={item.name}><i data-series={index} />{item.name}</li>)}</ul>}
    <div className="dashboard-line-frame"><div className="dashboard-line-scale" aria-hidden="true">{[top, top / 2, 0].map((value) => <span key={value}>{value.toLocaleString()}{percent ? "%" : ""}</span>)}</div>
      <div className="dashboard-line-plot" {...chart} role="group"><svg aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none" focusable="false">{[0, 50, 100].map((at) => <line key={at} x1="0" x2="100" y1={at} y2={at} />)}{[...known].reverse().map((item) => <polyline key={item.name} data-series={known.indexOf(item)} points={item.points.map((point) => `${x(point.at)},${y(point.value)}`).join(" ")} />)}</svg>
        {known.flatMap((item, index) => item.points.map((point) => <i key={`${index}:${point.at}`} data-tip={rows.indexOf(point.at)} data-active={active === rows.indexOf(point.at) || undefined} data-series={index} style={{ insetInlineStart: `${x(point.at)}%`, top: `${y(point.value)}%` }} />))}</div></div>
    <div className="dashboard-line-dates" aria-hidden="true"><span>{axis[0]?.label}</span>{axis.length > 1 && <span>{axis.at(-1)!.label}</span>}</div>
    {latest && <figcaption>Latest: {latest.text} ({latest.label})</figcaption>}
    {tip}<ChartTable caption={label} columns={series.length > 1 ? ["Date", ...series.map((item) => item.name)] : ["Date", series[0]!.name]} rows={rows.map((at) => [known.map((item) => item.points.find((point) => point.at === at)?.label).find(Boolean) ?? "", ...known.map((item) => item.points.find((point) => point.at === at)?.text ?? "")])} />
  </figure>;
}
/** The next round number, so the scale reads 50 instead of 47. */
function niceTop(value: number) { if (value <= 0) return 1; const size = 10 ** Math.floor(Math.log10(value)); return ([1, 2, 4, 5, 10].find((step) => step * size >= value) ?? 10) * size; }

function TableWidget({ widget, definition, context }: { widget: Extract<Widget, { type: "table" }>; definition: ReportDefinition; context: WidgetContext }) {
  const { data, error, loading } = useRead(JSON.stringify(definition), () => context.reader.rows(definition));
  if (loading) return <Empty>Loading…</Empty>;
  if (error || !data) return <Empty>This couldn't be loaded. {error}</Empty>;
  if (data.state === "paused") return <Empty>{data.pausedReasons[0] ?? "This data is unavailable."}</Empty>;
  const report = widget.source.type === "report" ? `/reports/view/${encodeURIComponent(widget.source.reportId)}` : undefined; const rows = data.rows.slice(0, widget.limit), total = data.pagination.totalRows;
  const link = report ? <AppLink href={report} navigate={context.navigate}>Open report</AppLink> : <button className="dashboard-link-button" type="button" onClick={() => context.onOpenDefinition(widget.title, definition)}>Open as a report</button>;
  if (!rows.length) return <><Empty>Nothing matches right now.</Empty><p className="dashboard-widget-note">{link}</p></>;
  return <><div className="dashboard-table" tabIndex={0} role="region" aria-label={widget.title}><table><thead><tr>{data.columns.map((column) => <th scope="col" key={column.id}>{column.label}</th>)}</tr></thead><tbody>{rows.map((row) => <tr key={row.id}>{data.columns.map((column, index) => { const cell = row.cells[column.id]; const text = !cell || cell.empty || !cell.text ? <NoValue /> : cell.text; return index ? <td key={column.id}>{text}</td> : <th scope="row" key={column.id}>{row.href ? <AppLink href={row.href} navigate={context.navigate}>{text}</AppLink> : text}</th>; })}</tr>)}</tbody></table></div>
    <p className="dashboard-widget-note">{total > rows.length ? `${rows.length} of ${total.toLocaleString()} rows. ` : ""}{link}</p></>;
}

const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
function HeatmapWidget({ widget, definition, context }: { widget: Extract<Widget, { type: "heatmap" }>; definition: ReportDefinition; context: WidgetContext }) {
  const today = context.catalog.today ?? installationToday(context.catalog.timeZone); const [month, setMonth] = useState(today.slice(0, 7)); const heading = useId();
  const first = `${month}-01`, last = monthEnd(month); const body: SummaryBody = { definition: { ...definition, period: { type: "fixed", from: first, to: last } }, summary: { groupBy: widget.groupBy, measures: [widget.measure] } };
  const { data, error, loading } = useRead(JSON.stringify(body), () => context.reader.summary(body)); const move = (by: number) => setMonth(addMonths(first, by).slice(0, 7));
  const days = useMemo(() => new Map((data?.summary?.groups ?? []).map((group) => [group.key, group.values[0]!])), [data]); const most = data?.summary?.measures[0]?.format === "percent" ? 100 : Math.max(0, ...[...days.values()].map((day) => day.value ?? 0));
  const offset = new Date(`${first}T12:00:00.000Z`).getUTCDay(); const dates = Array.from({ length: Number(last.slice(8)) }, (_, index) => addDays(first, index));
  const name = new Date(`${first}T12:00:00.000Z`).toLocaleDateString(undefined, { month: "long", year: "numeric", timeZone: "UTC" }); const shown = [...days].filter(([, day]) => day.value).sort(([a], [b]) => a < b ? -1 : 1);
  const { active, chart, tip } = useValueTips(shown.map(([date, day]) => [{ label: bucketLabel(date, "day"), value: day.text }]), `${widget.title}, ${name}`); const order = new Map(shown.map(([date], index) => [date, index]));
  return <div className="dashboard-heatmap"><div className="dashboard-heatmap-heading"><button className="ui-button" type="button" aria-label={`Previous month of ${widget.title}`} onClick={() => move(-1)}>←</button><strong id={heading} aria-live="polite">{name}</strong><button className="ui-button" type="button" aria-label={`Next month of ${widget.title}`} onClick={() => move(1)}>→</button></div>
    <div className="dashboard-heatmap-grid" {...chart} role="group">{weekdays.map((day) => <small key={day} aria-hidden="true">{day}</small>)}{Array.from({ length: offset }, (_, index) => <span key={`blank-${index}`} />)}{dates.map((date) => { const day = days.get(date); const value = day?.value ?? 0; return <span key={date} aria-hidden="true" data-day={value ? "active" : "quiet"} data-tip={value ? order.get(date) : undefined} data-active={value && active === order.get(date) || undefined} style={value ? { "--heat": `${Math.round(18 + 72 * Math.min(1, value / (most || 1)))}%` } as React.CSSProperties : undefined}><small>{Number(date.slice(8))}</small>{value ? <b>{day!.text}</b> : null}</span>; })}</div>
    <p className="dashboard-widget-note" role="status">{loading ? "Loading…" : error ? `This couldn't be loaded. ${error}` : data?.state === "paused" ? data.pausedReasons[0] : shown.length ? `${shown.length} ${shown.length === 1 ? "day" : "days"} with activity` : "Nothing in this month"}</p>
    {tip}{shown.length > 0 && <ChartTable caption={`${widget.title}, ${name}`} columns={["Date", data!.summary!.measures[0]!.label]} rows={shown.map(([date, day]) => [bucketLabel(date, "day"), day.text])} />}</div>;
}
