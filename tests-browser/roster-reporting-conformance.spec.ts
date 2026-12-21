import { expect,test,type Locator, type Page } from "@playwright/test";
import { dashboardConformanceReferences } from "../apps/dashboard/src/design-conformance";
import { attendanceSnapshot } from "./module-fixtures";
import { pairedViews } from "./paired-views";
import { expectResponsiveFit, mockSession, mockSetupStatus } from "./api-fixtures";

type Role="admin"|"operator";

/** Opens the roster member CSV import from the Roster header's Import menu. */
async function openRosterImport(page: Page) {
  await page.getByRole("button",{ name: "Import",exact: true }).click();
  await page.getByRole("menuitem",{ name: "Members from CSV" }).click();
}

/** Opens the label CSV import from the Roster header's Import menu. */
async function openLabelImport(page: Page) {
  await page.getByRole("button",{ name: "Import",exact: true }).click();
  await page.getByRole("menuitem",{ name: "Labels from CSV" }).click();
}

const referenceSettings={
  organizationName: "Reference Arts Collective",
  subtitle: "Shared operations",
  logoData: "",
  primaryColor: dashboardConformanceReferences.brand.primary,
  secondaryColor: dashboardConformanceReferences.brand.secondary,
  appearance: "dark",
  logoBackdrop: "auto",
  lateScanMinutes: 30,
  anomalyLateThresholdMinutes: 10,
  anomalyEarlyThresholdMinutes: 10,
};

const roster=[
  { id: "member-1",memberId: "A-101",firstName: "Avery",lastName: "Stone",email: "avery@example.org",discordUserId: "123456789012",attendanceRequiredFrom: "2026-01-01",active: 1,hasDashboardAccess: true },
  { id: "member-2",memberId: "A-102",firstName: "Morgan",lastName: "Diaz",email: "morgan@example.org",attendanceRequiredFrom: "2026-02-01",active: 0,hasDashboardAccess: false },
];

const reportColumns=[
  { key: "core.member.name",label: "Member",group: "Roster",sortable: true,filterKind: "text" as const },
  { key: "core.member.id",label: "Member ID",group: "Roster",sortable: true,filterKind: "text" as const },
  { key: "core.member.email",label: "Email",group: "Roster",sortable: true,filterKind: "text" as const },
  { key: "core.member.discord-id",label: "Discord ID",group: "Roster",sortable: true,filterKind: "text" as const },
  { key: "core.member.status",label: "Roster status",group: "Roster",sortable: true,filterKind: "text" as const },
  { key: "core.member.labels",label: "Current labels",group: "Roster",sortable: false,filterKind: "text" as const },
  { key: "attendance.member.required-from",label: "Attendance starts",group: "Roster",sortable: true,filterKind: "text" as const },
  { key: "attendance.member.regular-rate",label: "Overall rate",group: "Overall attendance",sortable: true,filterKind: "number" as const },
  { key: "attendance.member.weighted-present",label: "Overall: meetings attended (weighted)",group: "Overall attendance",sortable: true,filterKind: "number" as const },
  { key: "attendance.member.weighted-eligible",label: "Overall: meetings counted (weighted)",group: "Overall attendance",sortable: true,filterKind: "number" as const },
  { key: "attendance.member.regular-period",label: "Overall: period",group: "Overall attendance",sortable: false,filterKind: "text" as const },
  { key: "attendance.member.assigned-policies",label: "Last 30 days: policy results (all labels)",group: "Attendance policies (per label)",sortable: false,filterKind: "text" as const },
  { key: "attendance.policy.history",label: "Policy history",group: "Attendance policies (per label)",sortable: false,filterKind: "text" as const },
  ...["present","absent","excused"].flatMap((status) => { const label=status[0]!.toUpperCase()+status.slice(1); return [{ key: `attendance.detail.${status}-count`,label: `${label} meetings`,group: "Meetings by outcome",sortable: true,filterKind: "number" as const },{ key: `attendance.detail.${status}-dates`,label: `${label} dates`,group: "Meetings by outcome",sortable: false,filterKind: "text" as const }]; }),
  ...Object.entries({ "official-result": "Last 30 days: policy result","official-status": "Last 30 days: policy status","official-target": "Last 30 days: policy target","official-type": "Last 30 days: policy type","official-excused": "Last 30 days: excused-meeting handling","official-period": "Last 30 days: policy period","report-result": "Policy result","report-status": "Policy status","report-target": "Policy target","report-period": "Policy period" }).map(([key,label]) => ({ key: `attendance.policy.${key}`,label,group: "Attendance policies (per label)",sortable: !key.endsWith("period"),filterKind: key.endsWith("result")||key.endsWith("target") ? "number" as const : "text" as const,requiresLabel: true })),
  { key: "attendance.policy.report-summary",label: "Policy results (all labels)",group: "Attendance policies (per label)",sortable: false,filterKind: "text" as const },
].map((column) => ({ ...column,datasets: ["attendance.members"] }));
const attendanceDataset={ id: "attendance.members",label: "Members - Attendance",description: "Member-level Attendance measures with Community roster fields.",available: true,rowIdentity: "core.member.identity",capability: "attendance.manage",fields: reportColumns.map((column) => ({ id: column.key,label: column.label,group: column.group,kind: column.filterKind==="number" ? "measure" as const : "dimension" as const,valueType: column.filterKind,sortable: column.sortable,filterOperators: [column.filterKind==="number" ? "minimum" as const : "contains" as const],requiresLabel: column.requiresLabel })),filters: ["period","roster","meeting-type","labels","membership"] as const,groupBy: ["core.member.identity"],defaultColumns: ["core.member.name","attendance.member.regular-rate","attendance.member.assigned-policies"],defaultSort: { field: "core.member.name",direction: "asc" as const },relationships: [] };
const defaultReportDefinition={ version: 2 as const,dataset: "attendance.members",groupBy: ["core.member.identity"],period: { type: "all" as const },roster: "active" as const,meetingType: "all" as const,labelIds: [] as string[],labelMatch: "any" as const,membership: "current" as const,columns: attendanceDataset.defaultColumns.map((key) => ({ key })),columnFilters: [] as { column: { key: string; labelId?: string }; operator: "contains"|"minimum"; value: string }[],sort: { column: { key: "core.member.name" },direction: "asc" as const } };
const reportColumnId=(column: { key: string; labelId?: string }) => `${column.key}${column.labelId ? `:${column.labelId}` : ""}`;
const reportColumnLabel=(column: { key: string; labelId?: string }) => `${column.labelId ? "Mentor - " : ""}${reportColumns.find((item) => item.key===column.key)?.label ?? column.key}`;

function referenceAttendanceReport(from?: string) {
  const meetings=from&&from>"2026-09-01"? []:[{ id: "meeting-1",title: "Build session",startsAt: "2026-09-01T18:00:00Z",endsAt: "2026-09-01T20:00:00Z",attendanceClosesAt: "2026-09-01T20:30:00Z",required: true,attendanceWeight: 1,audienceMode: "all",audienceLabelIds: [] }];
  const members=meetings.length? roster.map((member,index) => ({ member,currentLabelIds: index ? []:["mentor"],rows: [{ meetingId: "meeting-1",memberId: member.id,disposition: index? "absent":"present",eligibility: "required",policy: "standard",rateEligible: true,regularEligible: true,attended: !index,weight: 1,regularWeight: 1,audience: "All",memberLabelIds: index ? []:["mentor"] }],regularAttendance: { rate: index? 0:100,attended: index? 0:1,required: 1,from: member.attendanceRequiredFrom,to: "2026-09-22" },currentCompliances: [],currentCompliance: { labelId: null,labelName: null,ruleId: null,ruleType: null,excusedHandling: null,status: "no_rule",threshold: null,from: "2026-08-24",to: "2026-09-22",rate: null,unadjustedRate: null,attended: 0,required: 0 },historySummaries: [],policy: "standard",present: index? 0:1,primaryTotal: 1,adjustedTotal: 1,rate: index? 0:100,adjustedRate: index? 0:100,pooledRate: null,weeks: [],belowTargetWeeks: [] })) : [];
  return { meetings,members,labels: [{ id: "mentor",name: "Mentor",active: 1,formulaEnabled: 1 }],baseline: null,timeZone: "UTC" };
}

async function useReferenceContext(page: Page,role: Role="admin",debugMode=false) {
  let pinnedIds=["class-report"];
  let savedReports=[
    { id: "class-report",ownerUserId: "admin-1",scope: "shared",name: "Class attendance",definition: structuredClone(defaultReportDefinition),revision: 1,createdAt: "2026-09-01T00:00:00Z",updatedAt: "2026-09-01T00:00:00Z",warnings: [],errors: [] },
    { id: "dates-report",ownerUserId: "admin-1",scope: "personal",name: "Attendance dates",definition: { ...structuredClone(defaultReportDefinition),columns: [{ key: "core.member.name" },{ key: "attendance.detail.absent-dates" }],sort: { column: { key: "core.member.name" },direction: "asc" as const } },revision: 1,createdAt: "2026-09-02T00:00:00Z",updatedAt: "2026-09-02T00:00:00Z",warnings: [],errors: [] },
  ];
  await mockSetupStatus(page, { settings: referenceSettings });
  await mockSession(page, role);
  if(debugMode) await page.addInitScript(() => localStorage.setItem("lancerlogin-debug-mode","true"));
  await page.route("**/platform/modules",(route) => route.fulfill({ json: attendanceSnapshot() }));
  await page.route("**/integrations/capabilities",(route) => route.fulfill({ status: 200,contentType: "application/json",body: JSON.stringify({ integrations: { google: { enabled: true,configured: true },resend: { enabled: false,configured: false },discord: { enabled: true,configured: true } } }) }));
  await page.route("**/admin/members",(route) => route.fulfill({ status: 200,contentType: "application/json",body: JSON.stringify({ members: roster,discordConfigured: true }) }));
  await page.route("**/labels",(route) => route.fulfill({ json: { labels: [{ id: "mentor",name: "Mentor",active: 1,formulaEnabled: 1 }],history: [],periods: [],today: "2026-09-22" } }));
  await page.route("**/reports/attendance*",(route) => {
    const from=new URL(route.request().url()).searchParams.get("from") ?? undefined;
    return route.fulfill({ json: referenceAttendanceReport(from) });
  });
  await page.route("**/reports/catalog",(route) => route.fulfill({ json: { datasets: [attendanceDataset],columns: reportColumns,labels: [{ id: "mentor",name: "Mentor",active: 1 }],reportFilters: [],baseline: null,timeZone: "UTC",defaultDefinition: defaultReportDefinition,role,attendanceAvailable: true } }));
  await page.route("**/reports/views/*",async (route) => {
    const id=decodeURIComponent(new URL(route.request().url()).pathname.split("/").at(-1)!); const report=savedReports.find((item) => item.id===id);
    if(!report) return route.fulfill({ status: 404,json: { error: "Report not found" } });
    if(route.request().method()==="DELETE") { savedReports=savedReports.filter((item) => item.id!==id); pinnedIds=pinnedIds.filter((item) => item!==id); return route.fulfill({ json: { deleted: true } }); }
    const body=route.request().postDataJSON() as { name: string; scope: "personal"|"shared"; definition: typeof defaultReportDefinition; revision: number };
    if(body.revision!==report.revision) return route.fulfill({ status: 409,json: { error: "This report changed after you opened it." } });
    Object.assign(report,{ name: body.name,scope: body.scope,definition: body.definition,revision: report.revision+1,updatedAt: "2026-09-22T00:00:00Z" });
    return route.fulfill({ json: { report: { ...report,pinnedPosition: pinnedIds.indexOf(report.id) } } });
  });
  await page.route("**/reports/views",async (route) => {
    if(route.request().method()==="GET") return route.fulfill({ json: { reports: savedReports.map((report) => ({ ...report,pinnedPosition: pinnedIds.includes(report.id)?pinnedIds.indexOf(report.id):null })) } });
    const body=route.request().postDataJSON() as { name: string; scope: "personal"|"shared"; definition: typeof defaultReportDefinition }; const report={ id: `report-${savedReports.length+1}`,ownerUserId: "admin-1",scope: body.scope,name: body.name,definition: body.definition,revision: 1,createdAt: "2026-09-22T00:00:00Z",updatedAt: "2026-09-22T00:00:00Z",warnings: [],errors: [] };
    savedReports.push(report); pinnedIds.push(report.id); return route.fulfill({ status: 201,json: { report: { ...report,pinnedPosition: pinnedIds.length-1 } } });
  });
  await page.route("**/reports/tabs",async (route) => { const body=route.request().postDataJSON() as { reportIds: string[] }; pinnedIds=[...body.reportIds]; return route.fulfill({ json: body }); });
  await page.route("**/reports/leaderboard*",(route) => { const url=new URL(route.request().url()); const data=referenceAttendanceReport(url.searchParams.get("from") ?? undefined); return route.fulfill({ json: { ...data,pagination: { page: 1,pageSize: url.searchParams.get("pageSize")==="all"?"all":Number(url.searchParams.get("pageSize")||25),totalRows: data.members.length,totalPages: 1,rangeStart: data.members.length?1:0,rangeEnd: data.members.length },insights: { policyAlerts: [],trend: data.meetings.map((meeting) => ({ meetingId: meeting.id,title: meeting.title,startsAt: meeting.startsAt,rate: 50 })) } } }); });
  await page.route("**/reports/query",async (route) => {
    const body=route.request().postDataJSON() as { definition: typeof defaultReportDefinition; page?: number; pageSize?: number|"all" }; const columns=body.definition.columns.map((column) => ({ id: reportColumnId(column),key: column.key,label: reportColumnLabel(column),labelId: column.labelId })); const absentDates=["2026-09-01","2026-09-08","2026-09-15","2026-09-22"];
    let rows=roster.map((member,index) => ({ id: member.id,label: `${member.firstName} ${member.lastName}`,href: `/roster/${member.memberId}`,cells: Object.fromEntries(columns.map((column) => [column.id,column.key==="core.member.name"?{ text: `${member.firstName} ${member.lastName}`,sortValue: member.lastName }:column.key==="attendance.member.regular-rate"?{ text: index?"0%":"100%",sortValue: index?0:100 }:column.key==="attendance.member.assigned-policies"?{ text: index?"No assigned policy":"Mentor: Not enough meetings yet",sortValue: null }:column.key==="attendance.detail.absent-dates"?{ text: absentDates.join("; "),sortValue: null,dates: absentDates }:{ text: index?"0":"1",sortValue: index?0:1 }] )) }));
    rows=rows.filter((row) => (body.definition.columnFilters??[]).every((filter) => { const value=row.cells[reportColumnId(filter.column)]; return filter.operator==="minimum" ? typeof value?.sortValue==="number"&&value.sortValue>=Number(filter.value) : value?.text.toLowerCase().includes(filter.value.toLowerCase()); }));
    const sortId=reportColumnId(body.definition.sort.column),direction=body.definition.sort.direction==="asc"?1:-1; rows.sort((left,right) => String(left.cells[sortId]?.sortValue??"").localeCompare(String(right.cells[sortId]?.sortValue??""))*direction);
    return route.fulfill({ json: { definition: body.definition,warnings: [],resolvedPeriod: body.definition.period.type === "fixed" ? body.definition.period : { to: "2026-09-22" },columns,rows,pagination: { page: body.page??1,pageSize: body.pageSize??25,totalRows: rows.length,totalPages: 1,rangeStart: 1,rangeEnd: rows.length } } });
  });
  for(const path of ["report.csv","report-detail.csv"]) await page.route(`**/exports/${path}`,async (route) => route.fulfill({ status: 200,headers: { "content-type": "text/csv","content-disposition": `attachment; filename=${path}` },body: "Member,Absent dates\nAvery Stone,2026-09-01\n" }));
}

const responsiveFit = { controls: "main button, main a[href], main input, main select, main textarea, main [role='status']", scrollers: ".report-tabs,.report-table,.report-table-data,.roster-table-scroll,.member-history-scroll,.table-scroll" };

test("roster filters share one desktop row and the Show pill has its filter icon", async ({ page }) => {
  await useReferenceContext(page);
  for (const width of [1280, 960, 390]) {
    await page.setViewportSize({ width, height: 900 }); await page.goto("/roster");
    await expect(page.locator(".roster-summary-card")).toHaveCount(0);
    await expect(page.locator(".roster-filter-icon")).toBeVisible();
    const fields = await Promise.all(["Search roster", "Show", "Label"].map(name => (name === "Search roster" ? page.getByRole("searchbox", { name, exact: true }) : page.getByRole("combobox", { name, exact: true })).boundingBox()));
    if (width >= 960) { expect(fields[0]!.y).toBe(fields[1]!.y); expect(fields[0]!.y).toBe(fields[2]!.y); }
    await expectResponsiveFit(page, responsiveFit);
    await page.screenshot({ path: test.info().outputPath(`roster-filters-${width}.png`), fullPage: false });
  }
});

test("Show Re-enroll suggested lists only members whose fingerprint should be re-enrolled, with a badge", async ({ page }) => {
  await useReferenceContext(page);
  await page.route("**/admin/kiosks/reenroll-suggestions", route => route.fulfill({ json: { threshold: 70, scans: 5, members: [{ rosterId: "member-1", memberId: "A-101", firstName: "Avery", lastName: "Stone", medianScore: 48, lowestScore: 31, lastScanAt: "2026-09-21T18:00:00Z" }] } }));
  await page.goto("/roster");
  const show = page.getByRole("combobox", { name: "Show", exact: true });
  await show.selectOption("all");
  const list = page.getByRole("table", { name: "Roster members" });
  await expect(list.getByRole("row").filter({ hasText: "Morgan Diaz" })).toBeVisible();
  const avery = list.getByRole("row").filter({ hasText: "Avery Stone" });
  await expect(avery.locator(".roster-reenroll-badge")).toHaveText("Re-enroll suggested");
  await expect(avery.locator(".roster-reenroll-badge")).toHaveAttribute("title", /last 5 accepted fingerprint scans is below 70/);
  await expect(show.locator("option")).toHaveText(["Active members", "All members", "Re-enroll suggested (1)"]);
  await show.selectOption("reenroll");
  await expect(show).toHaveValue("reenroll");
  await expect(list.getByRole("row").filter({ hasText: "Morgan Diaz" })).toHaveCount(0);
  await expect(avery).toBeVisible();
  await expect(page.locator(".roster-directory .panel-heading p")).toHaveText("1 shown");
  await show.selectOption("active");
  await expect(show).toHaveValue("active");
  await expectResponsiveFit(page, responsiveFit);
});

test("attendance trend dates and values remain readable in contained scrollers", async ({ page }) => {
  await useReferenceContext(page);
  const data = referenceAttendanceReport();
  const trend = Array.from({ length: 10 }, (_, index) => ({ meetingId: `trend-${index}`, title: `Synthetic meeting ${index}`, startsAt: `2026-09-${String(index + 10).padStart(2, "0")}T15:00:00Z`, rate: 50 + index }));
  await page.route("**/reports/leaderboard*", route => route.fulfill({ json: { ...data, pagination: { page: 1, pageSize: 25, totalRows: data.members.length, totalPages: 1, rangeStart: 1, rangeEnd: data.members.length }, insights: { policyAlerts: [], trend } } }));
  await page.setViewportSize({ width: 1440, height: 900 }); await page.goto("/reports");
  const chart = page.locator(".trend-chart"); await expect(chart.locator(".trend-day")).toHaveCount(10);
  for (const width of [1440, 800, 390]) {
    await page.setViewportSize({ width, height: 900 }); await expect(chart.locator(".trend-value")).toHaveCount(10);
    const positions = await chart.locator(".trend-date").evaluateAll(labels => labels.map(label => {
      const month = label.querySelector(".trend-month")!.getBoundingClientRect(), day = label.querySelector(".trend-day")!.getBoundingClientRect();
      return { month: month.y, day: day.y, visible: label.querySelector(".trend-day")!.clientWidth >= label.querySelector(".trend-day")!.scrollWidth };
    }));
    expect(positions.every(value => value.day >= value.month && Math.abs(value.day - positions[0].day) < 1 && value.visible)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await chart.scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath(`trend-dates-${width}.png`), fullPage: false });
  }
  expect(await chart.evaluate(element => element.scrollHeight <= element.clientHeight)).toBe(true);
});

/** Where a label row's sync-direction picker and its action slot sit, after web fonts settle. */
async function labelRoleGroup(page: Page,label: string) {
  await page.evaluate(() => document.fonts.ready);
  const row=page.locator(".labels-table tbody tr").filter({ has: page.getByRole("rowheader",{ name: label,exact: true }) });
  return row.evaluate((element) => {
    const box=(selector: string) => { const found=element.querySelector(selector); if(!found) return undefined; const rect=found.getBoundingClientRect(); return { left: rect.left,right: rect.right,top: rect.top,width: rect.width,height: rect.height }; };
    const cell=element.querySelector("td[data-label='Discord role']")!; const more=element.querySelector(".row-menu");
    return { picker: box(".label-sync-direction"),slot: box(".label-role-action"),inCell: Boolean(cell.querySelector(".label-role-action")),more: box(".row-menu"),moreIsLast: more?.closest("td")===element.lastElementChild,rowRight: element.getBoundingClientRect().right,cellRight: cell.getBoundingClientRect().right };
  });
}

async function expectLabelButtonTheme(page: Page,name: string,kind: "secondary"|"primary"|"danger") {
  const button=page.locator(".member-labels-panel").getByRole("button",{ name,exact: true });
  await expect(button).toBeVisible();
  const colors=await button.evaluate((element,role) => {
    const app=element.closest(".app")!; const probe=document.createElement("button");
    const tokens=role==="primary"? ["--primary","--on-primary","--primary"]:role==="danger"? ["--ui-error-surface","--ui-error","--ui-error"]:["--ui-surface-subtle","--ui-text","--ui-border"];
    probe.style.backgroundColor=`var(${tokens[0]})`; probe.style.color=`var(${tokens[1]})`; probe.style.borderColor=`var(${tokens[2]})`; probe.style.borderStyle="solid"; probe.style.borderRadius="var(--radius-control)";
    app.append(probe); const actual=getComputedStyle(element); const expected=getComputedStyle(probe);
    const result={ actual: [actual.backgroundColor,actual.color,actual.borderTopColor,actual.borderTopLeftRadius],expected: [expected.backgroundColor,expected.color,expected.borderTopColor,expected.borderTopLeftRadius],height: element.getBoundingClientRect().height };
    probe.remove(); return result;
  },kind);
  expect(colors.actual).toEqual(colors.expected);
  expect(colors.height).toBeGreaterThanOrEqual(44);
}

async function expectReportButtonTheme(page: Page | Locator,name: string,primary=false) {
  const button=page.getByRole("button",{ name,exact: true });
  await expect(button).toBeVisible();
  await expect(button).toBeEnabled();
  const colors=await button.evaluate((element,isPrimary) => {
    const app=element.closest(".app")!; const probe=document.createElement("button");
    probe.style.backgroundColor=`var(${isPrimary?"--primary":"--ui-surface-subtle"})`; probe.style.color=`var(${isPrimary?"--on-primary":"--ui-text"})`; probe.style.borderColor=`var(${isPrimary?"--primary":"--ui-border"})`; probe.style.borderStyle="solid"; probe.style.borderRadius="var(--radius-control)";
    app.append(probe); const actual=getComputedStyle(element),expected=getComputedStyle(probe); const result={ actual: [actual.backgroundColor,actual.color,actual.borderTopColor,actual.borderTopLeftRadius],expected: [expected.backgroundColor,expected.color,expected.borderTopColor,expected.borderTopLeftRadius],height: element.getBoundingClientRect().height }; probe.remove(); return result;
  },primary);
  expect(colors.actual).toEqual(colors.expected);
  expect(colors.height).toBeGreaterThanOrEqual(44);
}

for(const viewport of dashboardConformanceReferences.viewports) {
  for(const theme of dashboardConformanceReferences.themes) {
    test(`Roster actions and attendance retry follow ${theme} theme at ${viewport.width}x${viewport.height}`,async ({ page }) => {
      await page.setViewportSize(viewport);
      await page.addInitScript((savedTheme) => localStorage.setItem("lancerlogin-theme",savedTheme),theme);
      await useReferenceContext(page);
      let failAttendance=true;
      await page.unroute("**/reports/attendance*");
      await page.route("**/reports/attendance*",(route) => failAttendance ? route.fulfill({ status: 503,json: { error: "Unavailable" } }) : route.fulfill({ json: { meetings: [],members: [],labels: [],baseline: null,timeZone: "UTC" } }));
      await page.goto("/roster");
      const add=page.getByRole("button",{ name: "Add member",exact: true });
      const bulk=page.getByRole("button",{ name: "Bulk edit",exact: true });
      // The font swap shifts the whole action row about 5px; the buttons stay level, but boxes read between separate calls would not.
      await add.waitFor(); await page.evaluate(() => document.fonts.ready);
      const addBox=await add.boundingBox(); const bulkBox=await bulk.boundingBox();
      expect(addBox).not.toBeNull(); expect(bulkBox).not.toBeNull();
      const importBox=await page.getByRole("button",{ name: "Import",exact: true }).boundingBox();
      expect(addBox!.x+addBox!.width).toBeLessThanOrEqual(importBox!.x);
      expect(Math.abs(addBox!.y-importBox!.y)).toBeLessThan(2);
      if(viewport.width>760) { expect(importBox!.x+importBox!.width).toBeLessThanOrEqual(bulkBox!.x); expect(Math.abs(addBox!.y+addBox!.height/2-bulkBox!.y-bulkBox!.height/2)).toBeLessThan(2); }
      else { expect(bulkBox!.y).toBeGreaterThan(addBox!.y+addBox!.height); expect(bulkBox!.width).toBeGreaterThan(addBox!.width+importBox!.width); }
      // Roboto's tall ascent leaves a centred line box about 1px high, so compare each label's cap-height middle, and its text box horizontally, with the button's middle.
      for(const action of [add,page.getByRole("button",{ name: "Import",exact: true }),bulk]) {
        const offset=await action.evaluate((element) => {
          const css=getComputedStyle(element); const box=element.getBoundingClientRect(); const range=document.createRange();
          range.selectNodeContents(element); const text=range.getBoundingClientRect(); range.selectNodeContents(element.firstChild!); const label=range.getBoundingClientRect();
          const context=document.createElement("canvas").getContext("2d")!; context.font=`${css.fontWeight} ${css.fontSize} ${css.fontFamily}`; const metrics=context.measureText("H");
          return { x: text.left+text.width/2-(box.left+box.width/2),y: label.top+metrics.fontBoundingBoxAscent-metrics.actualBoundingBoxAscent/2-(box.top+box.height/2) };
        });
        expect(Math.abs(offset.x)).toBeLessThan(.5); expect(Math.abs(offset.y)).toBeLessThan(.5);
      }
      await expect(page.getByText("Attendance rates could not be loaded.")).toBeVisible();
      const retry=page.getByRole("button",{ name: "Retry attendance rates" });
      const style=await retry.evaluate((element) => {
        const app=element.closest(".app")!; const probe=document.createElement("button");
        probe.style.backgroundColor="var(--ui-surface-subtle)"; probe.style.color="var(--ui-text)";
        probe.style.border="1px solid var(--ui-border)"; probe.style.borderRadius="var(--radius-control)";
        app.append(probe); const actual=getComputedStyle(element); const expected=getComputedStyle(probe);
        const result={ actual: [actual.backgroundColor,actual.color,actual.borderTopColor,actual.borderTopLeftRadius],expected: [expected.backgroundColor,expected.color,expected.borderTopColor,expected.borderTopLeftRadius],height: element.getBoundingClientRect().height };
        probe.remove(); return result;
      });
      expect(style.actual).toEqual(style.expected);
      expect(style.height).toBeGreaterThanOrEqual(44);
      await retry.focus();
      expect(await retry.evaluate((element) => getComputedStyle(element).outlineStyle)).not.toBe("none");
      failAttendance=false;
      await retry.click();
      await expect(retry).toHaveCount(0);
      await expectResponsiveFit(page, responsiveFit);
    });
  }
}

for(const viewport of dashboardConformanceReferences.viewports) {
  for(const theme of dashboardConformanceReferences.themes) {
    test(`Reports and Roster conform at ${viewport.width}x${viewport.height} in ${theme} mode with reference branding`,async ({ page },testInfo) => {
      await page.setViewportSize(viewport);
      await page.addInitScript((savedTheme) => localStorage.setItem("lancerlogin-theme",savedTheme),theme);
      await useReferenceContext(page);

      await page.goto("/reports");
      await expect(page.locator(".app")).toHaveAttribute("data-theme",theme);
      await expect(page.locator(".app")).toHaveCSS("--primary",dashboardConformanceReferences.brand.primary);
      await expect(page.locator(".app")).toHaveCSS("--secondary",dashboardConformanceReferences.brand.secondary);
      await expect(page.locator("main h1")).toHaveCount(1);
      await expect(page.getByRole("heading",{ level: 1,name: "Reports" })).toBeVisible();
      await expect(page.getByRole("heading",{ level: 2,name: "Overview controls" })).toBeVisible();
      const tabs=page.getByRole("navigation",{ name: "Report pages" });
      await expect(tabs.getByRole("button",{ name: "Overview",exact: true })).toBeVisible();
      await expect(tabs.getByRole("button",{ name: "Class attendance",exact: true })).toBeVisible();
      await expect(tabs.getByText("Browse reports",{ exact: true })).toBeVisible();
      await expect(tabs.getByRole("button",{ name: "New report" })).toBeVisible();
      const reportInfo=page.locator(".report-filters").getByRole("button",{ name: "More information" });
      // Swapping in the web fonts moves this glyph about 50px; hovering before then leaves the pointer behind and closes the tip.
      await page.evaluate(() => document.fonts.ready);
      await reportInfo.locator(".info-tip-glyph").hover();
      await expect(page.locator(".info-tip-content").filter({ hasText: "Choose the period, meetings, roster" })).toBeVisible();
      const controls=page.locator(".report-filters");
      await expect(controls.locator(".report-control-actions")).toHaveCount(0);
      await expect(page.locator(".report-action-card")).toHaveCount(0);
      await expect(page.getByRole("table",{ name: "Attendance overview" })).toBeVisible();
      await expect(page.getByRole("group",{ name: "Team overall rate trend", exact: true })).toBeVisible();
      const leaderboardHeading=page.locator(".leaderboard-heading .info-heading h2");
      const leaderboardInfo=page.locator(".leaderboard-heading .info-tip-glyph");
      const headingBounds=await leaderboardHeading.boundingBox(); const infoBounds=await leaderboardInfo.boundingBox();
      expect(headingBounds).not.toBeNull(); expect(infoBounds).not.toBeNull();
      expect(infoBounds!.x).toBeGreaterThanOrEqual(headingBounds!.x+headingBounds!.width-1);
      expect(infoBounds!.y).toBeLessThan(headingBounds!.y+headingBounds!.height);
      expect(infoBounds!.y+infoBounds!.height).toBeGreaterThan(headingBounds!.y);
      const sortControl=page.getByLabel("Sort attendance overview");
      await expect(sortControl).toBeVisible();
      await expect(page.getByText("Sort attendance overview",{ exact: true })).toHaveCount(0);
      const sortBounds=await sortControl.boundingBox(); const sortIconBounds=await page.locator(".leaderboard-sort-icon").boundingBox();
      expect(sortBounds).not.toBeNull(); expect(sortIconBounds).not.toBeNull();
      expect(sortIconBounds!.x).toBeGreaterThanOrEqual(sortBounds!.x);
      expect(sortIconBounds!.x+sortIconBounds!.width).toBeLessThanOrEqual(sortBounds!.x+sortBounds!.width);
      expect(await sortControl.evaluate((element) => parseFloat(getComputedStyle(element).paddingLeft))).toBeGreaterThan(sortIconBounds!.x+sortIconBounds!.width-sortBounds!.x);
      const leaderboard=page.getByRole("table",{ name: "Attendance overview" });
      await expect(leaderboard.getByRole("link",{ name: "Avery Stone",exact: true })).toHaveAttribute("href","/roster/A-101");
      await expect(leaderboard).not.toContainText("A-101");
      await expect(leaderboard.getByRole("row").nth(1).getByRole("cell")).toHaveCount(2);
      const overallTip=leaderboard.getByRole("columnheader").getByRole("button",{ name: "About Overall rate",exact: true });
      await overallTip.focus();
      await expect(page.getByRole("tooltip").filter({ hasText: "Excused meetings count as missed." })).toBeVisible();
      // The rate header is right-aligned; its tip must not inherit that.
      await expect(leaderboard.getByRole("columnheader").last()).toHaveCSS("text-align","right");
      await expect(page.getByRole("tooltip").filter({ hasText: "Excused meetings count as missed." })).toHaveCSS("text-align","start");
      await page.keyboard.press("Escape");
      const reportingPeriod=page.getByLabel("Reporting period");
      expect((await reportingPeriod.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await reportingPeriod.focus();
      expect(await reportingPeriod.evaluate((element) => getComputedStyle(element).outlineStyle)).not.toBe("none");
      await expectResponsiveFit(page, responsiveFit);
      {
        await page.screenshot({ path: testInfo.outputPath("reports-dark-mobile.png"),fullPage: true });
        await testInfo.attach("Reports dark mobile",{ path: testInfo.outputPath("reports-dark-mobile.png"),contentType: "image/png" });
      }

      await tabs.getByRole("button",{ name: "Class attendance",exact: true }).click();
      await expect(page.locator(".report-settings-summary")).toBeHidden();
      await expect(page.getByRole("button",{ name: "Edit",exact: true })).toBeVisible();
      await expect(page.getByLabel("Report name")).toHaveCount(0);
      await expect(page.getByRole("button",{ name: "Add column",exact: true })).toBeVisible();
      await expect(page.getByRole("table", { name: /Report results/ })).toContainText("Avery Stone");
      await expectResponsiveFit(page, responsiveFit);
      {
        await page.screenshot({ path: testInfo.outputPath("saved-report-read-only-dark-mobile.png"),fullPage: true });
        await testInfo.attach("Saved report read-only dark mobile",{ path: testInfo.outputPath("saved-report-read-only-dark-mobile.png"),contentType: "image/png" });
      }

      await tabs.getByRole("button",{ name: "New report" }).click();
      await expect(page.getByRole("heading",{ level: 2,name: "New report" })).toBeVisible();
      await expectReportButtonTheme(page,"Save",true);
      await openReportExport(page);
      await expectReportButtonTheme(page,"Download report CSV");
      await page.keyboard.press("Escape");
      await page.getByRole("button",{ name: "Add column",exact: true }).click();
      await expect(page.getByLabel("Search columns")).toBeVisible();
      const columnCheckbox=page.getByRole("checkbox",{ name: "Absent dates",exact: true });
      const checkboxStyle=await columnCheckbox.evaluate((element) => ({ appearance: getComputedStyle(element).appearance,width: element.getBoundingClientRect().width,height: element.getBoundingClientRect().height,border: getComputedStyle(element).borderTopStyle }));
      expect(checkboxStyle.appearance).toBe("none");
      expect(checkboxStyle.width).toBeGreaterThanOrEqual(20);
      expect(checkboxStyle.height).toBeGreaterThanOrEqual(20);
      expect(checkboxStyle.border).toBe("solid");
      await expectResponsiveFit(page, responsiveFit);
      {
        await page.screenshot({ path: testInfo.outputPath("report-builder-dark-mobile.png"),fullPage: true });
        await testInfo.attach("Report builder dark mobile",{ path: testInfo.outputPath("report-builder-dark-mobile.png"),contentType: "image/png" });
      }

      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Overview", exact: true }).click();
      const leaveDialog = page.getByRole("dialog", { name: "Save changes before leaving?" });
      await expectReportButtonTheme(leaveDialog, "Cancel");
      await expectReportButtonTheme(leaveDialog, "Save", true);
      const dialogBounds = await leaveDialog.boundingBox();
      expect(dialogBounds!.x).toBeGreaterThanOrEqual(0);
      expect(dialogBounds!.x + dialogBounds!.width).toBeLessThanOrEqual(viewport.width);
      await page.screenshot({ path: testInfo.outputPath("unsaved-report-dialog.png"), fullPage: false });
      await leaveDialog.getByRole("button", { name: "Discard changes" }).click();
      await page.goto("/roster");
      await expect(page.locator("main h1")).toHaveCount(1);
      await expect(page.getByRole("heading",{ level: 1,name: "Roster" })).toBeVisible();
      await expect(page.getByRole("table",{ name: "Roster members" })).toContainText("Avery Stone");
      await page.getByLabel("Show").selectOption("all");
      await expect(page.getByText("Inactive",{ exact: true })).toBeVisible();
      await expect(page.getByText("Not linked",{ exact: true })).toBeVisible();
      await expect(page.getByRole("button",{ name: "Add member" })).toBeVisible();
      await expectResponsiveFit(page, responsiveFit);
    });
  }
}

for(const viewport of dashboardConformanceReferences.viewports) {
  for(const theme of dashboardConformanceReferences.themes) {
    test("attendance label controls follow the active theme at " + viewport.width + "x" + viewport.height + " in " + theme + " mode",async ({ page },testInfo) => {
      await page.setViewportSize(viewport);
      await page.addInitScript((savedTheme) => localStorage.setItem("lancerlogin-theme",savedTheme),theme);
      await useReferenceContext(page);
      await page.route("**/attendance/policy",(route) => route.fulfill({ json: { labels: [{ id: "mentor",name: "Mentor",active: 1 },{ id: "drive",name: "Drive Team",active: 0 }],rules: [{ id: "fall",labelId: "mentor",startsOn: "2026-09-01",endsOn: "2026-09-30",ruleType: "weekly_count",meetingsPerWeek: 2,thresholdPercent: null }],recentDays: 30 } }));
      await page.route("**/attendance/policy/preview",(route) => route.fulfill({ json: { impact: [],previewToken: "policy-preview" } }));
      await page.route("**/labels/membership/preview",(route) => route.fulfill({ json: { changes: [{ memberId: "A-101",label: "Mentor",action: "add",effectiveDate: "2026-09-01" }],impact: [],previewToken: "label-preview" } }));
      await page.goto("/settings/attendance");
      await page.getByText("Add attendance policy", { exact: true }).click();
      await expect(page.getByLabel("Excused meetings")).toHaveValue("exclude");
      for(const name of ["Preview new policy","Preview window change"]) await expectLabelButtonTheme(page,name,"primary");
      await expectLabelButtonTheme(page,"Preview removal","danger");
      await expect(page.locator(".settings-callout").getByRole("link",{ name: "Labels",exact: true })).toHaveAttribute("href","/settings/labels");
      await page.getByRole("button",{ name: "Preview removal" }).click();
      await expectLabelButtonTheme(page,"Apply attendance policy","primary");
      await expectLabelButtonTheme(page,"Back","secondary");
      await expectResponsiveFit(page, responsiveFit);
      if(viewport.width===390&&theme==="dark") await page.screenshot({ path: testInfo.outputPath("attendance-settings-dark-mobile.png"),fullPage: true });
      await page.goto("/roster");
      await openLabelImport(page);
      await expectLabelButtonTheme(page,"Preview CSV import","primary");
      const chooser=page.getByLabel("Label changes CSV file");
      const fileStyle=await chooser.evaluate((element) => {
        const app=element.closest(".app")!; const probe=document.createElement("button"); probe.style.backgroundColor="var(--ui-surface)"; probe.style.color="var(--ui-text)"; app.append(probe);
        const actual=getComputedStyle(element,"::file-selector-button"); const expected=getComputedStyle(probe);
        const result={ background: actual.backgroundColor,color: actual.color,expectedBackground: expected.backgroundColor,expectedColor: expected.color,minHeight: parseFloat(actual.minHeight) };
        probe.remove(); return result;
      });
      expect(fileStyle.background).toBe(fileStyle.expectedBackground);
      expect(fileStyle.color).toBe(fileStyle.expectedColor);
      expect(fileStyle.minHeight).toBeGreaterThanOrEqual(44);
      await page.getByLabel("CSV contents").fill("memberId,label,action,effectiveDate\nA-101,Mentor,add,2026-09-01");
      await page.getByRole("button",{ name: "Preview CSV import" }).click();
      await expectLabelButtonTheme(page,"Apply label changes","primary");
      await expectLabelButtonTheme(page,"Back","secondary");
      await expectResponsiveFit(page, responsiveFit);
      if(viewport.width===390&&theme==="dark") await page.screenshot({ path: testInfo.outputPath("attendance-label-actions-dark-mobile.png"),fullPage: true });
    });
  }
}

for (const { viewport, theme } of pairedViews) {
    test(`member anomaly metric conforms at ${viewport.width}x${viewport.height} in ${theme} mode`,async ({ page }) => {
      await page.setViewportSize(viewport);
      await page.addInitScript((savedTheme) => localStorage.setItem("lancerlogin-theme",savedTheme),theme);
      await useReferenceContext(page,"operator");
      await page.route("**/admin/members/A-101/history",(route) => route.fulfill({ status: 200,contentType: "application/json",body: JSON.stringify({ member: roster[0],labels: [],labelHistory: [],attendancePolicy: null,meanAnomalyMinutes: 15,history: [{ meetingId: "meeting-1",title: "Build session",startsAt: "2026-09-01T18:00:00Z",endsAt: "2026-09-01T20:00:00Z",checkedInAt: "2026-09-01T18:12:00Z",checkedOutAt: "2026-09-01T19:42:00Z",disposition: "present" }] }) }));
      await page.goto("/roster/A-101");
      await expect(page.getByText("Mean anomalous time",{ exact: true })).toBeVisible();
      await expect(page.getByText("15 minutes",{ exact: true })).toBeVisible();
      await expectResponsiveFit(page, responsiveFit);
    });
  }

for(const viewport of dashboardConformanceReferences.viewports) {
  for(const theme of dashboardConformanceReferences.themes) {
    test(`Browse reports popup keeps its themed surface at ${viewport.width}x${viewport.height} in ${theme} mode`,async ({ page }) => {
      await page.setViewportSize(viewport);
      await page.addInitScript((savedTheme) => localStorage.setItem("lancerlogin-theme",savedTheme),theme);
      await useReferenceContext(page);
      await page.goto("/reports");
      await page.getByText("Browse reports",{ exact: true }).click();
      const popup=page.locator(".report-browser-popover");
      await expect(popup).toBeVisible();
      const popupTheme=await page.evaluate(() => {
        const app=document.querySelector<HTMLElement>(".app")!;
        const trigger=document.querySelector<HTMLElement>(".report-browser > summary")!;
        const menu=document.querySelector<HTMLElement>(".report-browser-popover")!;
        const triggerStyle=getComputedStyle(trigger);
        const menuStyle=getComputedStyle(menu);
        return {
          insideApp: app.contains(menu),
          background: menuStyle.backgroundColor,
          border: menuStyle.borderTopColor,
          color: menuStyle.color,
          expectedBackground: triggerStyle.backgroundColor,
          expectedBorder: triggerStyle.borderTopColor,
          expectedColor: triggerStyle.color,
        };
      });
      expect(popupTheme.insideApp).toBe(true);
      expect(popupTheme.background).toBe(popupTheme.expectedBackground);
      expect(popupTheme.border).toBe(popupTheme.expectedBorder);
      expect(popupTheme.color).toBe(popupTheme.expectedColor);
      expect(popupTheme.background).not.toBe("rgba(0, 0, 0, 0)");
      await expectResponsiveFit(page, responsiveFit);
    });
  }
}

test("Browse reports popup follows its trigger when web fonts finish loading after it opens",async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("lancerlogin-reports-view",JSON.stringify({ meetingType: "optional",roster: "all" })));
  await useReferenceContext(page);
  let releaseFonts!: () => void; const fontsHeld=new Promise<void>((resolve) => { releaseFonts=resolve; });
  await page.route(/\.woff2?(\?.*)?$/,async (route) => { await fontsHeld; await route.continue(); });
  await page.goto("/reports");
  await page.getByText("Browse reports",{ exact: true }).click();
  await expect(page.getByRole("button",{ name: "Attendance dates private",exact: true })).toBeVisible();
  const geometry=() => page.evaluate(() => ({ fonts: document.fonts.status,trigger: document.querySelector(".report-browser > summary")!.getBoundingClientRect().left,popup: document.querySelector(".report-browser-popover")!.getBoundingClientRect().left }));
  expect((await geometry()).fonts).toBe("loading");
  releaseFonts(); await page.evaluate(() => document.fonts.ready);
  await expect.poll(async () => { const { fonts,trigger,popup }=await geometry(); return fonts==="loaded"&&Math.abs(popup-trigger)<=1; }).toBe(true);
});

test("saved report tabs, imported drafts, configurable columns, and exports remain operable",async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("lancerlogin-reports-view",JSON.stringify({ meetingType: "optional",roster: "all" })));
  await useReferenceContext(page);
  await page.goto("/reports");
  // The popup is placed from the trigger when it opens. Let web fonts finish first so a later font swap does not
  // move the trigger beside the report tabs after the popup position was taken.
  await page.evaluate(() => document.fonts.ready);
  await page.getByText("Browse reports",{ exact: true }).click();
  await expect(page.getByRole("button",{ name: /Imported browser view/ })).toBeVisible();
  await expect(page.getByRole("button",{ name: "Attendance dates private",exact: true })).toBeVisible();
  const browseGeometry=await page.evaluate(() => { const trigger=document.querySelector(".report-browser > summary")!.getBoundingClientRect(); const popup=document.querySelector(".report-browser-popover")!.getBoundingClientRect(); return { triggerLeft: trigger.left,triggerBottom: trigger.bottom,popupLeft: popup.left,popupTop: popup.top }; });
  expect(Math.abs(browseGeometry.popupLeft-browseGeometry.triggerLeft)).toBeLessThanOrEqual(1);
  expect(browseGeometry.popupTop-browseGeometry.triggerBottom).toBeGreaterThanOrEqual(7);
  expect(browseGeometry.popupTop-browseGeometry.triggerBottom).toBeLessThanOrEqual(9);
  await page.getByRole("heading",{ level: 1,name: "Reports" }).click();
  await expect(page.getByRole("button",{ name: /Imported browser view/ })).toBeHidden();
  await page.getByText("Browse reports",{ exact: true }).click();
  await page.getByRole("button",{ name: /Imported browser view/ }).click();
  await expect(page).toHaveURL(/\/reports\/new$/);
  await expect(page.getByLabel("Report name")).toHaveValue("Imported attendance view");
  await expect(page.getByRole("combobox", { name: "Meetings", exact: true })).toHaveCount(0);
  await expect(page.getByRole("combobox",{ name: "Roster",exact: true })).toHaveCount(0);
  await page.getByRole("button",{ name: "Add column",exact: true }).click();
  const absentDatesOption=page.getByRole("checkbox",{ name: "Absent dates",exact: true });
  await expect(absentDatesOption).toBeVisible();
  const absentDatesTarget=(await absentDatesOption.locator("..").boundingBox())!;
  expect(absentDatesTarget.height).toBeGreaterThanOrEqual(44);
  expect(absentDatesTarget.height).toBeLessThanOrEqual(52);
  // Single per-label columns sit under "Single policy column", below "Attendance by label".
  await expect(page.getByRole("button",{ name: /Choose labels for Last 30 days: policy result/i })).toHaveCount(0);
  // This catalog predates the label set fields, so the set entry shows but is unavailable.
  await expect(page.getByRole("button",{ name: "Attendance by label unavailable",exact: true })).toBeDisabled();
  await page.getByRole("button",{ name: "Choose a single policy column",exact: true }).click();
  await expect(page.getByRole("button",{ name: /Choose labels for Last 30 days: policy result/i })).toBeVisible();
  await expect(page.getByRole("checkbox",{ name: /Mentor - Last 30 days: policy result/i })).toHaveCount(0);
  await page.getByRole("button",{ name: /Choose labels for Last 30 days: policy result/i }).click();
  const addColumnDialog=page.getByRole("dialog",{ name: "Add report column" });
  await expect(addColumnDialog).toBeVisible();
  const compactOption = addColumnDialog.locator(".report-column-option").first();
  await expect(compactOption).toHaveCSS("margin-top", "0px");
  expect((await compactOption.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect((await compactOption.boundingBox())!.height).toBeLessThanOrEqual(48);
  await expect(addColumnDialog.getByLabel("Search labels")).toBeVisible();
  const mentorPolicyColumn=addColumnDialog.getByRole("checkbox",{ name: "Mentor",exact: true });
  await mentorPolicyColumn.check();
  await expect(page.getByRole("button",{ name: /Mentor - Last 30 days: policy result column options/i })).toBeVisible();
  await mentorPolicyColumn.uncheck();
  await page.keyboard.press("Escape");
  await page.getByRole("button",{ name: "Add column",exact: true }).click();
  await absentDatesOption.check();
  await page.keyboard.press("Escape");
  await expect(page.getByText("+1 more").first()).toBeVisible();
  await page.getByText("+1 more").first().click();
  await expect(page.locator(".date-list").first()).toContainText("2026-09-22");
  const overallTip=page.getByRole("button",{ name: "About Overall rate" });
  await overallTip.focus();
  await expect(page.getByRole("tooltip").filter({ hasText: "Share of all required meetings attended." })).toBeVisible();
  await expect(page.getByRole("tooltip").filter({ hasText: "Share of all required meetings attended." })).toHaveCSS("text-align","start");
  await page.keyboard.press("Escape");
  const regularOptions=page.getByRole("button",{ name: "Overall rate column options" });
  await regularOptions.click();
  const regularDialog=page.getByRole("dialog",{ name: "Overall rate options" });
  await expect(regularDialog.getByText("Sort",{ exact: true })).toHaveCount(0);
  await expect(page.getByLabel("Minimum value")).toHaveCount(0);
  const beforeScroll=await page.evaluate(() => { const trigger=document.querySelector<HTMLButtonElement>('[aria-label="Overall rate column options"]')!.getBoundingClientRect(); const menu=document.querySelector(".report-column-popover")!.getBoundingClientRect(); return { scrollY,offset: menu.top-trigger.bottom }; });
  await page.evaluate((currentY) => window.scrollBy(0,currentY>20?-16:16),beforeScroll.scrollY);
  await expect.poll(async () => page.evaluate(() => { const trigger=document.querySelector<HTMLButtonElement>('[aria-label="Overall rate column options"]')!.getBoundingClientRect(); const menu=document.querySelector(".report-column-popover")!.getBoundingClientRect(); return menu.top-trigger.bottom; })).toBeCloseTo(beforeScroll.offset,0);
  await page.getByRole("button",{ name: "Descending",exact: true }).click();
  await expect(page.locator(".editable-report-table tbody tr").first()).toContainText("Avery Stone");
  await page.locator('th[data-column-id="attendance.detail.absent-dates"]').dragTo(page.locator('th[data-column-id="attendance.member.regular-rate"]'));
  await expect.poll(async () => page.locator(".editable-report-table thead th .report-column-trigger span").allTextContents()).toEqual(["Member","Absent dates","Overall rate","Last 30 days: policy results (all labels)"]);
  const summaryDownload=page.waitForEvent("download");
  await openReportExport(page);
  await page.getByRole("button",{ name: "Download report CSV" }).click();
  expect((await summaryDownload).suggestedFilename()).toMatch(/^lancerlogin-imported-attendance-view-\d{4}-\d{2}-\d{2}\.csv$/);
  const detailDownload=page.waitForEvent("download");
  await openReportExport(page);
  await page.getByRole("button",{ name: "Download detailed attendance CSV" }).click();
  expect((await detailDownload).suggestedFilename()).toMatch(/^lancerlogin-imported-attendance-view-\d{4}-\d{2}-\d{2}-detail\.csv$/);
  await page.getByLabel("Report name").fill("Imported optional attendance");
  await page.getByRole("button",{ name: "Save",exact: true }).click();
  await expect(page).toHaveURL(/\/reports\/view\/report-3$/);
  await expect(page.getByRole("button",{ name: "Imported optional attendance",exact: true })).toBeVisible();
  await expect(page.getByRole("button",{ name: "Edit",exact: true })).toBeVisible();
  await expect(page.getByLabel("Report name")).toHaveCount(0);
  await expect(page.getByRole("button",{ name: "Add column",exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Remove filter: Meetings: Optional", exact: true })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("lancerlogin-reports-view"))).toBeNull();
  expect(await page.evaluate(() => sessionStorage.getItem("lancerlogin-report-draft-v1"))).toBeNull();
  await page.getByText("Report actions",{ exact: true }).click();
  await page.getByRole("button",{ name: "Unpin report",exact: true }).click();
  await expect(page.getByRole("button",{ name: "Close Imported optional attendance" })).toBeVisible();
  await page.goto("/reports/view/dates-report");
  await expect(page.getByRole("heading",{ name: "Attendance dates" })).toBeVisible();
  await expect(page.getByRole("button",{ name: "Close Attendance dates" })).toBeVisible();
  await expect(page.getByRole("button",{ name: /Move Attendance dates (left|right)/ })).toHaveCount(0);
  await expect(page.getByRole("button",{ name: "Absent dates column options" })).toBeVisible();
  await expect(page.getByRole("button",{ name: "Add column",exact: true })).toBeVisible();
  // The table shows the columns; the old read-only Columns, Sort and Visibility summary is gone.
  await expect(page.locator(".report-settings-summary")).toHaveCount(0);
  await expect(page.locator(".editable-report-table thead th .report-column-trigger span")).toHaveText(["Member","Absent dates"]);
  await expectResponsiveFit(page, responsiveFit);
  await page.getByRole("button",{ name: "Edit",exact: true }).click();
  await expect(page.getByLabel("Report name")).toHaveValue("Attendance dates");
  await expect(page.getByRole("button",{ name: "Add column",exact: true })).toBeVisible();
  await page.getByRole("button",{ name: "Absent dates column options" }).click();
  const columnActions=page.locator(".report-column-actions");
  const moveLeft=columnActions.getByRole("button",{ name: "Move left",exact: true });
  const deleteColumn=columnActions.getByRole("button",{ name: "Remove column",exact: true });
  const moveRight=columnActions.getByRole("button",{ name: "Move right",exact: true });
  const actionGeometry=await Promise.all([moveLeft,deleteColumn,moveRight].map(async (button) => { const bounds=await button.boundingBox(); const style=await button.evaluate((element) => ({ background: getComputedStyle(element).backgroundColor,border: getComputedStyle(element).borderTopStyle })); return { ...bounds!,...style }; }));
  expect(actionGeometry[0].x).toBeLessThan(actionGeometry[1].x);
  expect(actionGeometry[1].x).toBeLessThan(actionGeometry[2].x);
  expect(actionGeometry.every((item) => item.height>=44&&item.border==="solid")).toBe(true);
  await page.keyboard.press("Escape");
  await page.getByRole("combobox",{ name: "Rows per page",exact: true }).selectOption("all");
  await expect(page.locator(".report-pagination")).toContainText("1-2 of 2");
  const paginationGeometry=await page.evaluate(() => { const label=document.querySelector(".report-pagination label")!.getBoundingClientRect(); const select=document.querySelector(".report-pagination select")!.getBoundingClientRect(); const previous=document.querySelector<HTMLButtonElement>(".report-pagination button")!; return { labelCenter: label.top+label.height/2,selectCenter: select.top+select.height/2,buttonHeight: previous.getBoundingClientRect().height,buttonBorder: getComputedStyle(previous).borderTopStyle,buttonRadius: getComputedStyle(previous).borderTopLeftRadius }; });
  expect(Math.abs(paginationGeometry.labelCenter-paginationGeometry.selectCenter)).toBeLessThan(1);
  expect(paginationGeometry.buttonHeight).toBeGreaterThanOrEqual(44);
  expect(paginationGeometry.buttonBorder).toBe("solid");
  expect(parseFloat(paginationGeometry.buttonRadius)).toBeGreaterThan(0);
  await page.getByRole("button",{ name: "New report" }).click();
  await page.getByLabel("Report name").fill("Dirty draft");
  await page.getByRole("navigation",{ name: "Primary dashboard navigation" }).getByRole("link",{ name: "Roster",exact: true }).click();
  await expect(page).toHaveURL(/\/reports\/new$/);
  await page.getByRole("dialog", { name: "Save changes before leaving?" }).getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("button",{ name: "Overview",exact: true }).click();
  await expect(page).toHaveURL(/\/reports\/new$/);
  await page.getByRole("dialog", { name: "Save changes before leaving?" }).getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("button",{ name: "Overview",exact: true }).click();
  await page.getByRole("dialog", { name: "Save changes before leaving?" }).getByRole("button", { name: "Discard changes" }).click();
  await expect(page).toHaveURL(/\/reports$/);
});

for (const viewport of dashboardConformanceReferences.viewports) for (const theme of dashboardConformanceReferences.themes) {
test(`attendance requirement alerts use readable warning pills at ${viewport.width}px in ${theme} mode`,async ({ page }, testInfo) => {
  await page.setViewportSize(viewport);
  await page.addInitScript(savedTheme => localStorage.setItem("lancerlogin-theme", savedTheme), theme);
  await useReferenceContext(page);
  await page.route("**/meetings",(route) => route.fulfill({ json: { meetings: [] } }));
  await page.route("**/discord/contests",(route) => route.fulfill({ json: { contests: [] } }));
  let reportRequests=0;
  const below={ labelId: "class",labelName: "Class",ruleId: "class-rule",ruleType: "weighted_percentage" as const,excusedHandling: "exclude" as const,status: "below" as const,threshold: 80,from: "2026-08-24",to: "2026-09-22",rate: 70,unadjustedRate: 70,attended: 7,required: 10 };
  await page.route("**/reports/leaderboard*",(route) => { reportRequests+=1; return route.fulfill({ json: { meetings: [],members: [{ member: roster[0],currentLabelIds: ["class"],rows: [],regularAttendance: { rate: 70,attended: 7,required: 10,from: "2026-01-01",to: "2026-09-22" },currentCompliances: [below],currentCompliance: below,historySummaries: [],policy: "standard",present: 7,primaryTotal: 10,adjustedTotal: 10,rate: 70,adjustedRate: 70,pooledRate: null,weeks: [],belowTargetWeeks: [] }],labels: [{ id: "class",name: "Class",active: 1,formulaEnabled: 0 }],baseline: null,timeZone: "UTC",pagination: { page: 1,pageSize: 25,totalRows: 1,totalPages: 1,rangeStart: 1,rangeEnd: 1 },insights: { policyAlerts: [{ key: "member-1:class",memberId: "A-101",name: "Avery Stone",policy: below }],trend: [] } } }); });

  await page.goto("/dashboard");
  await expect(page.getByRole("heading",{ name: "Dashboard" })).toBeVisible();
  await expect(page.getByRole("heading",{ name: "Below target" })).toHaveCount(0);
  expect(reportRequests).toBe(0);

  await page.goto("/reports");
  const alerts=page.locator(".policy-alerts-card");
  await expect(alerts.getByRole("heading",{ name: "Below target" })).toBeVisible();
  await expect(alerts).toContainText("Avery Stone");
  await expect(alerts).toContainText("Class: 70% of 80% · Below target");
  const pills = alerts.locator(".status-pill");
  await expect(pills).toHaveCount(2);
  for (const pill of await pills.all()) {
    const style = await pill.evaluate(element => {
      const css = getComputedStyle(element), rect = element.getBoundingClientRect();
      const context = document.createElement("canvas").getContext("2d")!;
      const normalize = (color: string) => { context.fillStyle = color; return context.fillStyle; };
      const luminance = (color: string) => {
        const channels = color.match(/[\d.]+/g)!.slice(0, 3).map(Number).map(value => value / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
        return channels[0] * .2126 + channels[1] * .7152 + channels[2] * .0722;
      };
      const foreground = luminance(css.color), background = luminance(css.backgroundColor);
      return { radius: parseFloat(css.borderRadius), height: rect.height, padding: parseFloat(css.paddingInlineStart),
        color: normalize(css.color), warning: normalize(css.getPropertyValue("--ui-warning")),
        background: normalize(css.backgroundColor), warningSurface: normalize(css.getPropertyValue("--ui-warning-surface")),
        contrast: (Math.max(foreground, background) + .05) / (Math.min(foreground, background) + .05),
        fits: rect.width <= element.parentElement!.getBoundingClientRect().width };
    });
    expect(style.radius).toBeGreaterThanOrEqual(style.height / 2);
    expect(style.padding).toBeGreaterThan(0);
    expect(style.color).toBe(style.warning);
    expect(style.background).toBe(style.warningSurface);
    expect(style.contrast).toBeGreaterThanOrEqual(4.5);
    expect(style.fits).toBe(true);
  }
  const member = alerts.getByRole("link", { name: "Avery Stone" });
  await member.focus();
  await expect(member).toBeFocused();
  expect(await member.evaluate(element => getComputedStyle(element).outlineStyle)).not.toBe("none");
  await expectResponsiveFit(page, responsiveFit);
  await alerts.screenshot({ path: testInfo.outputPath(`requirement-pill-${viewport.width}-${theme}.png`) });
  expect(reportRequests).toBeGreaterThan(0);
});
}

test("Admin member and import dialogs contain focus, report errors, and return focus with reduced motion",async ({ page }) => {
  await page.setViewportSize({ width: 390,height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce",colorScheme: "dark" });
  await page.addInitScript(() => localStorage.setItem("lancerlogin-theme","dark"));
  await useReferenceContext(page);
  await page.goto("/roster");

  const addMember=page.getByRole("button",{ name: "Add member" });
  await addMember.click();
  const addDialog=page.getByRole("dialog",{ name: /^(Add roster member|Import roster)$/ });
  await expect(addDialog.getByRole("button",{ name: "Close add member dialog" })).toBeFocused();
  await expect(addDialog.getByRole("button",{ name: "Import CSV instead" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(addMember).toBeFocused();
  await openRosterImport(page);
  await addDialog.getByLabel("Roster CSV").fill("firstName,lastName\nAvery,Stone");
  await addDialog.getByRole("button",{ name: "Preview roster" }).click();
  await expect(addDialog.getByRole("alert")).toContainText("Missing column: Member ID");
  await expect(addDialog.getByRole("alert")).toBeFocused();
  await addDialog.getByLabel("Roster CSV").fill("memberId,firstName,lastName,email,discordUserId\nA-103,Jordan,Lee,jordan@example.org,not-a-discord-id");
  await addDialog.getByRole("button",{ name: "Preview roster" }).click();
  await expect(addDialog.getByRole("table",{ name: "Processed roster import" })).toContainText("A-103");
  await page.keyboard.press("Escape");
  await expect(addDialog).toHaveCount(0);
  await expect(page.getByRole("button",{ name: "Import",exact: true })).toBeFocused();
  await expectResponsiveFit(page, responsiveFit);

  await page.getByRole("button",{ name: "Edit Avery Stone",exact: true }).first().click();
  const editDialog=page.getByRole("dialog",{ name: "Edit roster member" });
  await expect(editDialog.getByRole("button",{ name: "Close member editor" })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(editDialog.getByRole("button",{ name: "Delete member" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(editDialog).toHaveCount(0);
  await expect(page.getByRole("button",{ name: "Edit Avery Stone",exact: true }).first()).toBeFocused();
});

test("an empty roster offers Add member and Import CSV, while filtered results keep their own empty message",async ({ page }) => {
  await useReferenceContext(page);
  await page.route("**/admin/members",(route) => route.fulfill({ json: { members: [],discordConfigured: true } }));
  await page.goto("/roster");
  const empty=page.locator(".roster-empty-state");
  await expect(empty.getByRole("heading",{ name: "No members yet" })).toBeVisible();
  await expect(page.getByText("No roster members match these filters.")).toHaveCount(0);
  await empty.getByRole("button",{ name: "Import CSV",exact: true }).click();
  const dialog=page.getByRole("dialog",{ name: /^(Add roster member|Import roster)$/ });
  await expect(dialog.getByRole("heading",{ name: "Import roster" })).toBeVisible();
  await page.keyboard.press("Escape");
  await empty.getByRole("button",{ name: "Add member",exact: true }).click();
  for (const name of ["Member ID","First name","Last name","Email (optional)","Discord user ID (optional)"]) await expect(dialog.getByRole("textbox",{ name,exact: true })).toBeVisible();
  await page.keyboard.press("Escape");

  await page.unroute("**/admin/members");
  await useReferenceContext(page);
  await page.reload();
  await page.getByLabel("Search roster").fill("nobody matches this");
  await expect(page.getByText("No roster members match these filters.")).toBeVisible();
  await expect(page.getByRole("heading",{ name: "No members yet" })).toHaveCount(0);
});

test("roster import loads CSV files and previews tab-separated spreadsheet rows",async ({ page }) => {
  await page.setViewportSize({ width: 390,height: 844 });
  await page.addInitScript(() => localStorage.setItem("lancerlogin-theme","dark"));
  await useReferenceContext(page);
  let submitted: unknown;
  await page.route("**/admin/members",async (route) => {
    if(route.request().method()!=="POST") { await route.fallback(); return; }
    submitted=route.request().postDataJSON();
    await route.fulfill({ status: 201,contentType: "application/json",body: JSON.stringify({ warnings: [] }) });
  });
  await page.goto("/roster");
  await openRosterImport(page);
  const dialog=page.getByRole("dialog",{ name: /^(Add roster member|Import roster)$/ });
  const rosterText=dialog.getByLabel("Roster CSV or spreadsheet rows");
  const fileInput=dialog.locator(".roster-import-file input[type='file']");
  const chooseFile=dialog.getByRole("button",{ name: "Choose CSV file" });
  await expect(fileInput).toBeHidden();
  await fileInput.evaluate((element) => {
    const input=element as HTMLInputElement;
    input.dataset.pickerClicks="0";
    input.addEventListener("click",() => { input.dataset.pickerClicks=String(Number(input.dataset.pickerClicks)+1); });
  });
  await dialog.getByText("CSV file",{ exact: true }).click();
  await dialog.getByText("No file chosen").click();
  await expect(fileInput).toHaveAttribute("data-picker-clicks","0");
  expect((await chooseFile.boundingBox())!.height).toBeGreaterThanOrEqual(44);

  const invalidChooser=page.waitForEvent("filechooser");
  await chooseFile.click();
  await (await invalidChooser).setFiles({ name: "not-a-roster.txt",mimeType: "text/plain",buffer: Buffer.from("ignored") });
  await expect(dialog.getByRole("alert")).toContainText("Choose a nonempty .csv file");
  await expect(rosterText).toBeEmpty();
  const csv='\uFEFFmemberId,firstName,lastName,email,discordUserId\r\nA-103,"Jordan, Jr.",Lee,jordan@example.org,\r\n';
  await chooseFile.focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(chooseFile).toBeFocused();
  expect(await chooseFile.evaluate((element) => getComputedStyle(element).outlineStyle)).not.toBe("none");
  const validChooser=page.waitForEvent("filechooser");
  await page.keyboard.press("Enter");
  await (await validChooser).setFiles({ name: "sample-roster.csv",mimeType: "text/csv",buffer: Buffer.from(csv) });
  await expect(fileInput).toHaveAttribute("data-picker-clicks","2");
  await expect(rosterText).toHaveValue(csv.replace(/^\uFEFF/,"").replaceAll("\r\n","\n"));
  await expect(dialog.getByText("sample-roster.csv",{ exact: true })).toBeVisible();
  await expect(dialog.getByRole("status")).toContainText("Loaded sample-roster.csv");
  await dialog.getByRole("button",{ name: "Preview roster" }).click();
  await expect(dialog.getByRole("table",{ name: "Processed roster import" })).toContainText("Jordan, Jr. Lee");

  await dialog.getByRole("button",{ name: "Back",exact: true }).click();
  await rosterText.fill('memberId\tfirstName\tlastName\temail\tdiscordUserId\nA-104\t"Grace, ""Amazing"""\tHopper\tgrace@example.org\t');
  await expect(dialog.getByRole("status")).toHaveCount(0);
  await dialog.getByRole("button",{ name: "Preview roster" }).click();
  await expect(dialog.getByRole("table",{ name: "Processed roster import" })).toContainText('Grace, "Amazing" Hopper');
  await expect(dialog.getByRole("button",{ name: "Back to one member" })).toHaveCount(0);
  await expectResponsiveFit(page, responsiveFit);
  await dialog.getByRole("button",{ name: "Close roster import" }).click();
  await openRosterImport(page);
  const paste=dialog.getByLabel("Roster CSV or spreadsheet rows");
  await expect(paste).toBeEmpty();
  await paste.fill('firstName\tlastName\nCase\tPerson');
  await dialog.getByRole("button",{ name: "Preview roster" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Missing column: Member ID");
  await paste.fill('30001\tAvery\tTest\tavery@example.test\n30002\tBlair\tSample\tblair@example.test');
  await dialog.getByRole("button",{ name: "Preview roster" }).click();
  await expect(dialog.getByRole("table",{ name: "Processed roster import" })).toContainText("Blair Sample");
  await dialog.getByRole("button",{ name: "Confirm import" }).click();
  await expect(dialog).toHaveCount(0);
  expect(submitted).toMatchObject({ mode: "merge",members: [
    { memberId: "30001",firstName: "Avery",lastName: "Test",email: "avery@example.test" },
    { memberId: "30002",firstName: "Blair",lastName: "Sample",email: "blair@example.test" },
  ] });
});

test("roster import explains the CSV format, downloads a template, and maps friendly headers",async ({ page }) => {
  await page.setViewportSize({ width: 1280,height: 900 });
  await useReferenceContext(page);
  await page.goto("/roster");
  await page.getByRole("button",{ name: "Add member" }).click();
  const dialog=page.getByRole("dialog",{ name: /^(Add roster member|Import roster)$/ });
  await expect(dialog.getByRole("heading",{ level: 2 })).toHaveText(["Add roster member"]);
  await expect(dialog.getByRole("button",{ name: "Import CSV instead" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await openRosterImport(page);
  await expect(page.getByRole("dialog",{ name: "Import roster" })).toBeVisible();
  await expect(dialog.getByRole("heading",{ level: 2 })).toHaveText(["Import roster"]);
  await expect(dialog.getByText("Upload a CSV file or paste spreadsheet rows, preview every change, then confirm.")).toHaveCount(1);
  await expect(dialog.getByText("Upload a CSV file or paste spreadsheet rows, then preview every change.")).toHaveCount(0);
  const format=dialog.getByRole("group",{ name: "CSV format" });
  await expect(format).toBeVisible();
  const columns=format.getByRole("table",{ name: "Roster CSV columns" });
  for (const [column,required,example] of [["Member ID","Required","9001"],["First name","Required","Test"],["Last name","Required","Student"],["Email","Optional","test.student@example.test"],["Discord user ID","Optional","17 to 20 digit Discord ID"]]) await expect(columns.getByRole("row",{ name: new RegExp(`^${column} ${required} ${example}`) })).toBeVisible();
  await expect(format).toContainText("Spreadsheet rows pasted without a header must use this column order.");

  const download=page.waitForEvent("download");
  await format.getByRole("button",{ name: "Download template" }).click();
  const template=await download;
  expect(template.suggestedFilename()).toBe("roster-template.csv");
  const chunks: Buffer[]=[]; for await (const chunk of await template.createReadStream()) chunks.push(chunk as Buffer);
  expect(Buffer.concat(chunks).toString("utf8")).toBe("Member ID,First name,Last name,Email,Discord user ID\n9001,Test,Student,test.student@example.test,\n");

  const rosterText=dialog.getByLabel("Roster CSV or spreadsheet rows");
  await rosterText.fill("Member ID,First Name\nA-201,Test");
  await dialog.getByRole("button",{ name: "Preview roster" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Missing column: Last name");
  await expect(dialog.getByRole("alert")).not.toContainText("Row 2");

  await rosterText.fill("Member ID,First Name,Surname,Grade\nA-201,Test,Student A,11\nA-202,Test,Student B,12");
  await dialog.getByRole("button",{ name: "Preview roster" }).click();
  const preview=dialog.getByRole("table",{ name: "Processed roster import" });
  await expect(preview).toContainText("Test Student A");
  await expect(preview).toContainText("Test Student B");
  await expect(dialog.getByText("Recognised columns: Member ID, First name, Last name",{ exact: true })).toBeVisible();
  await expect(dialog.getByRole("status")).toContainText("Ignored columns: Grade");
  await expectResponsiveFit(page, responsiveFit);
});

test("roster import back action follows the secondary theme at desktop and mobile sizes",async ({ page },testInfo) => {
  await useReferenceContext(page);
  for(const { width,height,theme } of [
    { width: 1280,height: 900,theme: "light" },
    { width: 390,height: 844,theme: "dark" },
  ] as const) {
    await page.setViewportSize({ width,height });
    await page.goto("/roster");
    await page.evaluate((value) => localStorage.setItem("lancerlogin-theme",value),theme);
    await page.reload();
    await expect(page.locator(".app")).toHaveAttribute("data-theme",theme);
    await openRosterImport(page);
    const dialog=page.getByRole("dialog",{ name: /^(Add roster member|Import roster)$/ });
    const chooseFile=dialog.getByRole("button",{ name: "Choose CSV file" });
    expect((await chooseFile.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: testInfo.outputPath(`roster-import-${width}-${theme}.png`),fullPage: true });
    await expectResponsiveFit(page, responsiveFit);
    await dialog.getByRole("button",{ name: "Close roster import" }).click();
  }
});

test("Operator and member-detail states preserve identity policy, history, and unavailable recovery",async ({ page }) => {
  await useReferenceContext(page,"operator");
  await page.route("**/admin/members/A-101/history",(route) => route.fulfill({ status: 200,contentType: "application/json",body: JSON.stringify({ member: roster[0],labels: [],labelHistory: [],attendancePolicy: null,meanAnomalyMinutes: null,history: [{ meetingId: "meeting-1",title: "Build session with a deliberately long name",startsAt: "2026-09-01T18:00:00Z",endsAt: "2026-09-01T20:00:00Z",checkedInAt: "2026-09-01T18:05:00Z",checkedOutAt: "2026-09-01T19:58:00Z",disposition: "present" }] }) }));
  await page.route("**/admin/members/missing/history",(route) => route.fulfill({ status: 404,contentType: "application/json",body: JSON.stringify({ error: "Member not found" }) }));

  await page.goto("/roster");
  await expect(page.getByRole("button",{ name: "Add member" })).toHaveCount(0);
  await expect(page.getByRole("button",{ name: "Edit" })).toHaveCount(0);
  await page.goto("/roster/A-101");
  await expect(page.getByRole("heading",{ level: 1,name: "Avery Stone" })).toBeVisible();
  await expect(page.getByText("Active roster member",{ exact: true })).toBeVisible();
  await expect(page.getByText("123456789012",{ exact: true })).toBeVisible();
  await expect(page.getByRole("table",{ name: "Complete attendance history" })).toContainText("Build session with a deliberately long name");
  await expect(page.getByText("No anomalous scans",{ exact: true })).toBeVisible();
  await expect(page.getByRole("button",{ name: "Edit" })).toHaveCount(0);

  await page.goto("/roster/missing");
  await expect(page.locator("main h1")).toHaveCount(1);
  await expect(page.getByRole("heading",{ level: 1,name: "Member detail" })).toBeVisible();
  await expect(page.getByRole("heading",{ level: 2,name: "Member unavailable" })).toBeVisible();
  await expect(page.getByRole("link",{ name: "Return to roster" })).toBeVisible();
});

// Policy responses are calculated by the Worker. The browser must display the same rates in each view.
test("regular and Class policy attendance agree across Reports, Roster, and member profile",async ({ page }) => {
  await useReferenceContext(page);
  const meeting={ id: "required",title: "Required build",startsAt: "2026-09-01T18:00:00Z",endsAt: "2026-09-01T20:00:00Z",attendanceClosesAt: "2026-09-01T20:30:00Z",required: true,attendanceWeight: 1,audienceMode: "all",audienceLabelIds: [] };
  const attendancePolicy={ member: roster[0],currentLabelIds: ["class"],rows: [],regularAttendance: { rate: 60,attended: 3,required: 5,from: "2026-01-01",to: "2026-09-22" },currentCompliance: { labelId: "class",labelName: "Class",ruleId: "class-rule",ruleType: "weighted_percentage" as const,excusedHandling: "exclude" as const,status: "met" as const,threshold: 75,from: "2026-08-24",to: "2026-09-22",rate: 75,unadjustedRate: 60,attended: 3,required: 4 },historySummaries: [{ ruleId: "class-rule",labelId: "class",labelName: "Class",ruleType: "weighted_percentage" as const,excusedHandling: "exclude" as const,startsOn: null,endsOn: null,rate: 75,unadjustedRate: 60,weeksMet: 0,weeksDue: 0,status: "evaluated" }],policy: "standard" as const,present: 3,primaryTotal: 5,adjustedTotal: 4,rate: 60,adjustedRate: 75,pooledRate: null,weeks: [],belowTargetWeeks: [] };
  await page.route("**/reports/attendance*",(route) => route.fulfill({ json: { meetings: [meeting,{ ...meeting,id: "optional",title: "Open practice",required: false }],members: [attendancePolicy],labels: [{ id: "class",name: "Class",active: 1,formulaEnabled: 0 }],baseline: null,timeZone: "UTC" } }));
  await page.route("**/reports/leaderboard*",(route) => route.fulfill({ json: { meetings: [meeting],members: [{ ...attendancePolicy,currentCompliances: [attendancePolicy.currentCompliance] }],labels: [{ id: "class",name: "Class",active: 1,formulaEnabled: 0 }],baseline: null,timeZone: "UTC",pagination: { page: 1,pageSize: 25,totalRows: 1,totalPages: 1,rangeStart: 1,rangeEnd: 1 },insights: { policyAlerts: [],trend: [] } } }));
  await page.route("**/admin/members/A-101/history",(route) => route.fulfill({ json: { member: roster[0],labels: [{ id: "class",name: "Class",active: 1,formulaEnabled: 0 }],labelHistory: [],attendancePolicy,meanAnomalyMinutes: null,history: [] } }));
  await page.goto("/reports");
  const reportRow=page.locator(".report-row:not(.header)").filter({ hasText: "Avery Stone" });
  await expect(reportRow.getByRole("cell").nth(1)).toContainText("60%");
  await expect(reportRow.getByRole("cell")).toHaveCount(2);
  await expect(reportRow.getByRole("link",{ name: "Avery Stone" })).toHaveAttribute("href","/roster/A-101");
  await page.goto("/roster");
  await expect(page.getByRole("row").filter({ hasText: "Avery Stone" }).locator(".roster-attendance-rate")).toHaveText("Overall: 60% · Class: 75% of 75% · Met");
  await page.goto("/roster/A-101");
  await expect(page.getByText("60% · 2026-01-01 to 2026-09-22",{ exact: true })).toBeVisible();
  await expect(page.getByText("Class: 75% of 75% · Met · 2026-08-24 to 2026-09-22",{ exact: true })).toBeVisible();
  // Each tile's definition tip is a named button that opens on keyboard focus.
  await page.getByRole("button",{ name: "About attendance policies" }).focus();
  await page.keyboard.press("Shift+Tab");
  await expect(page.getByRole("button",{ name: "About Overall rate" })).toBeFocused();
  await expect(page.getByRole("tooltip").filter({ hasText: "Excused meetings count as missed." })).toBeVisible();
});

test("weekly assigned policies display meeting counts and pending status",async ({ page }) => {
  await useReferenceContext(page);
  const weeklyPolicy={ member: roster[0],currentLabelIds: ["mentor"],rows: [],regularAttendance: { rate: 100,attended: 2,required: 2,from: "2026-01-01",to: "2026-09-22" },currentCompliance: { labelId: "mentor",labelName: "Mentor",ruleId: "mentor-rule",ruleType: "weekly_count",excusedHandling: null,status: "pending",threshold: 3,from: "2026-09-21",to: "2026-09-27",rate: 67,unadjustedRate: 67,attended: 2,required: 3 },historySummaries: [],policy: "weekly",present: 2,primaryTotal: 3,adjustedTotal: 3,rate: null,adjustedRate: null,pooledRate: null,weeks: [],belowTargetWeeks: [] };
  await page.route("**/reports/attendance*",(route) => route.fulfill({ json: { meetings: [],members: [weeklyPolicy],labels: [{ id: "mentor",name: "Mentor",active: 1,formulaEnabled: 0 }],baseline: null,timeZone: "UTC" } }));
  await page.route("**/reports/leaderboard*",(route) => route.fulfill({ json: { meetings: [],members: [{ ...weeklyPolicy,currentCompliances: [weeklyPolicy.currentCompliance] }],labels: [{ id: "mentor",name: "Mentor",active: 1,formulaEnabled: 0 }],baseline: null,timeZone: "UTC",pagination: { page: 1,pageSize: 25,totalRows: 1,totalPages: 1,rangeStart: 1,rangeEnd: 1 },insights: { policyAlerts: [],trend: [] } } }));
  await page.goto("/reports");
  await expect(page.locator(".report-row:not(.header)").filter({ hasText: "Avery Stone" }).getByRole("cell").nth(1)).toHaveText("100%");
  await page.goto("/roster");
  await expect(page.getByRole("row").filter({ hasText: "Avery Stone" }).locator(".roster-attendance-rate")).toHaveText("Overall: 100% · Mentor: 2 of 3 meetings · In progress");
});

test("Admin previews and applies a separate dated label CSV; Operator sees labels without mutation controls",async ({ page }) => {
  await useReferenceContext(page);
  let applied=false;
  await page.route("**/labels/membership/preview",async (route) => {
    const body=route.request().postDataJSON() as { changes: Array<{ memberId: string; label: string; action: string; effectiveDate: string }> };
    expect(body.changes).toEqual([{ memberId: "A-101",label: "Mentor",action: "add",effectiveDate: "2026-09-01" }]);
    await route.fulfill({ json: { changes: body.changes,impact: [{ memberId: "A-101",beforeRate: 50,afterRate: 100,beforePolicies: [],afterPolicies: [{ labelId: "mentor",labelName: "Mentor",ruleId: "mentor-rule",ruleType: "weekly_count",excusedHandling: null,status: "met",threshold: 1,from: "2026-09-21",to: "2026-09-27",rate: 100,unadjustedRate: 100,attended: 1,required: 1 }],affectedCompletedMeetings: 2 }],previewToken: "preview" } });
  });
  await page.route("**/labels/membership/apply",async (route) => { expect(route.request().postDataJSON()).toMatchObject({ previewToken: "preview" }); applied=true; await route.fulfill({ json: { applied: 1 } }); });
  await page.goto("/roster");
  await openLabelImport(page);
  await page.getByLabel("CSV contents").fill("memberId,label,action,effectiveDate\nA-101,Mentor,add,2026-09-01");
  await page.getByRole("button",{ name: "Preview CSV import" }).click();
  await expect(page.getByRole("heading",{ name: "Review dated label changes" })).toBeVisible();
  await expect(page.getByText(/Overall rate 50% to 100%; policies No assigned policy to Mentor: 1 of 1 meetings/)).toBeVisible();
  await page.getByRole("button",{ name: "Apply label changes" }).click();
  // A click returns before its request is sent: wait for the apply route to receive it before reloading as Operator.
  await expect.poll(() => applied).toBe(true);
  await useReferenceContext(page,"operator");
  await page.reload();
  await expect(page.getByRole("heading",{ name: "Bulk label changes" })).toHaveCount(0);
  await expect(page.getByRole("button",{ name: "Preview CSV import" })).toHaveCount(0);
});

test("Roster bulk edit opens as a right-hand sidebar that stays in view on desktop",async ({ page }) => {
  await page.setViewportSize({ width: 1280,height: 600 });
  await useReferenceContext(page);
  await page.goto("/roster");
  await page.getByRole("button",{ name: "Bulk edit",exact: true }).click();
  const sidebar=page.getByRole("complementary",{ name: "Bulk edit" });
  await expect(sidebar).toContainText("Tick members in the list to edit them together.");
  const [tableBounds,sidebarBounds]=await Promise.all([page.locator(".roster-table-scroll").boundingBox(),sidebar.boundingBox()]);
  expect(sidebarBounds!.x).toBeGreaterThanOrEqual(tableBounds!.x+tableBounds!.width);
  expect(Math.abs(sidebarBounds!.y-tableBounds!.y)).toBeLessThan(2);
  await expect(sidebar).toHaveCSS("position","sticky");
  await page.getByRole("checkbox",{ name: "Select all shown members" }).check();
  await expect(sidebar.getByRole("button",{ name: "Edit",exact: true })).toBeHidden();
  await expect(sidebar.getByLabel("Action")).toBeVisible();
  await expect(sidebar.getByText("Starts today")).toBeVisible();
  await expect(sidebar.getByLabel("Effective date",{ exact: true })).toHaveCount(0);
  await sidebar.getByRole("button",{ name: "Change effective date" }).click();
  await expect(sidebar.getByLabel("Effective date",{ exact: true })).toBeVisible();
  await expectResponsiveFit(page, responsiveFit);
});

test("Roster quick labels, CSV defaults, and bulk selection preview changes before applying",async ({ page }) => {
  await page.setViewportSize({ width: 390,height: 844 });
  await page.addInitScript(() => localStorage.setItem("lancerlogin-theme","dark"));
  await useReferenceContext(page);
  const labelRequests: unknown[]=[]; let statusApplied=false;
  await page.route("**/labels/membership/preview",async (route) => {
    const body=route.request().postDataJSON() as { changes: Array<{ memberId: string; label: string; action: string; effectiveDate: string }> };
    labelRequests.push(body.changes);
    await route.fulfill({ json: { changes: body.changes.map((change) => ({ ...change,action: change.action || "add",effectiveDate: change.effectiveDate || "2026-09-23" })),impact: [],previewToken: "label-preview" } });
  });
  await page.route("**/labels/membership/apply",(route) => route.fulfill({ json: { applied: 1 } }));
  await page.route("**/admin/members/bulk/preview",(route) => route.fulfill({ json: { members: [{ memberId: "A-101",name: "Avery Stone",active: true,willChange: true },{ memberId: "A-102",name: "Morgan Diaz",active: false,willChange: false }],changed: 1,previewToken: "status-preview" } }));
  await page.route("**/admin/members/bulk/apply",(route) => { expect(route.request().postDataJSON()).toMatchObject({ memberIds: ["member-1","member-2"],active: false,previewToken: "status-preview" }); statusApplied=true; return route.fulfill({ json: { applied: 1 } }); });
  await page.goto("/roster");
  await page.getByRole("button",{ name: "Edit Avery Stone",exact: true }).first().click();
  const dialog=page.getByRole("dialog",{ name: "Edit roster member" });
  await expect(dialog.getByText("Current labels: None")).toBeVisible();
  const labelToggle=dialog.getByRole("button",{ name: "Change labels" });
  const sharedButton=page.getByRole("button",{ name: "Bulk edit" });
  expect((await labelToggle.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  // The pointer is still where Edit was clicked, which can be over this button once the dialog opens: compare it unhovered.
  await page.mouse.move(0,0);
  const labelToggleTheme=await labelToggle.evaluate((element) => {
    const style=getComputedStyle(element);
    const reference=getComputedStyle(document.querySelector<HTMLElement>('[data-walkthrough="roster-bulk"]')!);
    return { actual: [style.color,style.backgroundColor,style.borderColor,style.borderRadius],reference: [reference.color,reference.backgroundColor,reference.borderColor,reference.borderRadius] };
  });
  expect(labelToggleTheme.actual).toEqual(labelToggleTheme.reference);
  await labelToggle.click();
  const done=dialog.getByRole("button",{ name: "Done" });
  await expect(done).toHaveClass(/ui-button/);
  expect((await done.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await expect(sharedButton).toHaveClass(/ui-button/);
  await dialog.getByRole("checkbox",{ name: "Mentor" }).check();
  await dialog.getByRole("button",{ name: "Preview label changes" }).click();
  await expect(dialog.getByText("2026-09-23",{ exact: true })).toBeVisible();
  await dialog.getByRole("button",{ name: "Apply label changes" }).click();
  await dialog.getByRole("button",{ name: "Close member editor" }).click();
  await page.getByRole("button",{ name: "Bulk edit" }).click();
  const bulkBar=page.getByRole("complementary",{ name: "Bulk edit" });
  const rosterTable=page.locator(".roster-table-scroll");
  await expect(bulkBar).toContainText("Tick members in the list to edit them together.");
  await expect(page.getByRole("button",{ name: "Preview",exact: true })).toHaveCount(0);
  const barBounds=await bulkBar.boundingBox();
  expect(barBounds!.x).toBe(0);
  expect(Math.round(barBounds!.y+barBounds!.height)).toBe(844);
  await expect(rosterTable).toBeVisible();
  const selectAll=page.getByRole("checkbox",{ name: "Select all shown members" });
  const selectAllLabel=selectAll.locator("xpath=ancestor::label[1]");
  const uncheckedTheme=await selectAll.evaluate((element) => {
    const style=getComputedStyle(element);
    const reference=getComputedStyle(document.querySelector<HTMLElement>('input[aria-label^="Select Avery Stone"]')!);
    return { appearance: style.appearance,background: style.backgroundColor,border: style.borderTopColor,radius: style.borderRadius,expectedBackground: reference.backgroundColor,expectedBorder: reference.borderTopColor };
  });
  expect(uncheckedTheme).toMatchObject({ appearance: "none",background: uncheckedTheme.expectedBackground,border: uncheckedTheme.expectedBorder });
  expect(uncheckedTheme.radius).not.toBe("0px");
  expect((await selectAllLabel.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await openLabelImport(page);
  await page.getByLabel("CSV contents").fill("memberId,label\nA-101,Mentor");
  await page.getByRole("button",{ name: "Preview CSV import" }).click();
  await expect(page.getByRole("heading",{ name: "Review dated label changes" })).toBeVisible();
  // The member editor already sent this same change, so only the latest request shows the CSV preview's defaults.
  expect(labelRequests.at(-1)).toEqual([{ memberId: "A-101",label: "Mentor",action: "add",effectiveDate: "" }]);
  await page.getByRole("button",{ name: "Back" }).click();
  await page.getByRole("button",{ name: "Close label import" }).click();
  await page.locator(".roster-filters label").filter({ hasText: /^Show/ }).locator("select").selectOption("all");
  await selectAll.check();
  const checkedTheme=await selectAll.evaluate((element) => {
    const probe=document.createElement("span");
    probe.style.cssText="position:absolute;background:var(--primary)";
    document.querySelector<HTMLElement>(".app")!.append(probe);
    const expected=getComputedStyle(probe).backgroundColor;
    probe.remove();
    return { background: getComputedStyle(element).backgroundColor,expected };
  });
  expect(checkedTheme.background).toBe(checkedTheme.expected);
  await expect(bulkBar).toContainText("2 selected");
  await expect(bulkBar.getByLabel("Action")).toBeHidden();
  await bulkBar.getByRole("button",{ name: "Edit",exact: true }).click();
  await page.getByLabel("Action").selectOption("deactivate");
  await bulkBar.getByRole("button",{ name: "Preview",exact: true }).click();
  const review=page.getByRole("dialog",{ name: "Review bulk change" });
  await expect(review.getByRole("button",{ name: "Close bulk change review" })).toBeFocused();
  const statusPreview=review.getByRole("region",{ name: "Bulk change preview" });
  await expect(statusPreview).toContainText("Deactivate 1 member.");
  await expect(statusPreview).toContainText("Morgan Diaz");
  await expect(statusPreview).toContainText("No change, already inactive");
  await page.getByRole("button",{ name: "Apply to 1 member" }).click();
  // Read what the routes received only after the page shows their answers: a click returns before its request is sent.
  await expect(page.getByRole("status").filter({ hasText: "1 member deactivated." })).toBeVisible();
  expect(statusApplied).toBe(true);
  await expect(bulkBar).toContainText("Tick members in the list to edit them together.");
  await page.getByRole("checkbox",{ name: "Select all shown members" }).check();
  await bulkBar.getByRole("button",{ name: "Edit",exact: true }).click();
  await page.getByLabel("Action").selectOption("add");
  await expect(bulkBar).toContainText("Choose a label to preview.");
  await expect(bulkBar.getByRole("button",{ name: "Preview",exact: true })).toBeDisabled();
  await bulkBar.getByRole("combobox",{ name: "Label" }).selectOption("mentor");
  await bulkBar.getByRole("button",{ name: "Preview",exact: true }).click();
  await expect(page.getByRole("region",{ name: "Bulk change preview" })).toContainText("Add Mentor to 2 members, effective");
  expect(labelRequests.at(-1)).toEqual([{ memberId: "A-101",label: "Mentor",action: "add",effectiveDate: "" },{ memberId: "A-102",label: "Mentor",action: "add",effectiveDate: "" }]);
  await expectResponsiveFit(page, responsiveFit);
});

test("member labels are edited inside the member editor and Debug mode controls history",async ({ page }) => {
  await useReferenceContext(page);
  await page.route("**/admin/members/A-101/history",(route) => route.fulfill({ json: { member: roster[0],labels: [{ id: "mentor",name: "Mentor",active: 1 }],labelHistory: [],attendancePolicy: null,meanAnomalyMinutes: null,history: [] } }));
  await page.route("**/labels/membership/preview",(route) => route.fulfill({ json: { changes: [{ memberId: "A-101",label: "Mentor",action: "add",effectiveDate: "2026-09-22" }],impact: [],previewToken: "one-member" } }));
  await page.goto("/roster/A-101");
  await expect(page.getByRole("heading",{ name: "Assign member labels" })).toHaveCount(0);
  await page.getByRole("button",{ name: "Edit Avery Stone",exact: true }).click();
  const editor=page.getByRole("dialog",{ name: "Edit roster member" });
  await editor.getByRole("button",{ name: "Change labels" }).click();
  await editor.getByRole("checkbox",{ name: "Mentor" }).check();
  await editor.getByRole("button",{ name: "Preview label changes" }).click();
  await expect(editor.getByRole("button",{ name: "Apply label changes" })).toBeVisible();
  await useReferenceContext(page,"operator");
  await page.reload();
  await expect(page.getByRole("heading",{ name: "Label history" })).toHaveCount(0);
  // Debug mode is Admin-only: an Operator on a device with Debug turned on still sees no history.
  await useReferenceContext(page,"operator",true);
  await page.reload();
  await expect(page.locator("main h1")).toBeVisible();
  await expect(page.getByRole("heading",{ name: "Label history" })).toHaveCount(0);
  await useReferenceContext(page,"admin",true);
  await page.reload();
  await expect(page.getByRole("heading",{ name: "Label history" })).toBeVisible();
});

test("Roster omits recent imports and their request in normal and Debug mode",async ({ page }) => {
  let historyRequests=0;
  page.on("request",(request) => { if(new URL(request.url()).pathname.endsWith("/admin/roster/history")) historyRequests++; });
  for(const debugMode of [false,true]) {
    await useReferenceContext(page,"admin",debugMode);
    await page.goto("/roster");
    await expect(page.getByRole("table",{ name: "Roster members" })).toContainText("Avery Stone");
    await expect(page.getByRole("heading",{ name: "Recent roster imports" })).toHaveCount(0);
  }
  expect(historyRequests).toBe(0);
});

test("saved reports apply multi-label matching and membership filters to CSV exports",async ({ page }) => {
  await useReferenceContext(page);
  let exported: { definition?: { labelIds?: string[]; labelMatch?: string; membership?: string } }={};
  await page.route("**/exports/report.csv",async (route) => { exported=route.request().postDataJSON(); return route.fulfill({ status: 200,headers: { "content-type": "text/csv","content-disposition": "attachment; filename=report.csv" },body: "Member\nAvery Stone\n" }); });
  await page.goto("/reports/view/class-report");
  // Membership sits with the period in the period chip; labels and their matching are a list filter in + Filter.
  await page.getByRole("button",{ name: /^Report period: / }).click();
  const periodDialog=page.getByRole("dialog",{ name: "Report period" });
  await expect(periodDialog.getByRole("combobox",{ name: "Membership",exact: true })).toBeEnabled();
  await expect(periodDialog.getByText("Current membership applies today’s labels",{ exact: false })).toBeVisible();
  await periodDialog.getByRole("combobox",{ name: "Membership",exact: true }).selectOption("historical");
  await expect(periodDialog.getByText("Historical membership uses labels held on each meeting date.",{ exact: false })).toBeVisible();
  await periodDialog.getByRole("button",{ name: "Apply",exact: true }).click();
  await expect(periodDialog).toBeHidden();
  await page.getByRole("button",{ name: "Add filter",exact: true }).click();
  await page.getByRole("dialog",{ name: "Add a filter" }).getByRole("button",{ name: "Labels (choose from a list)",exact: true }).click();
  const labelDialog=page.getByRole("dialog",{ name: "Filter Labels" });
  await labelDialog.getByRole("checkbox",{ name: "Mentor",exact: true }).check();
  await labelDialog.getByRole("radio",{ name: "All selected",exact: true }).check();
  await labelDialog.getByRole("button",{ name: "Apply",exact: true }).click();
  await expect(labelDialog).toBeHidden();
  await expect(page.getByRole("button",{ name: "Edit filter: Labels: Mentor",exact: true })).toContainText("Not shown");
  const download=page.waitForEvent("download");
  await openReportExport(page);
  await page.getByRole("button",{ name: "Download report CSV" }).click();
  await download;
  expect(exported.definition?.labelIds).toEqual(["mentor"]);
  expect(exported.definition?.labelMatch).toBe("all");
  expect(exported.definition?.membership).toBe("historical");
});

for(const view of [{ width: 1280,height: 800,theme: "light" },{ width: 390,height: 844,theme: "dark" }]) {
  test(`Discord label role sync preview and status work at ${view.width}px in ${view.theme} mode`,async ({ page }) => {
    await page.setViewportSize({ width: view.width,height: view.height });
    await page.addInitScript((theme) => localStorage.setItem("lancerlogin-theme",theme),view.theme);
    await useReferenceContext(page);
    // The reference "**/labels" API route would also catch the page itself.
    const labelsPayload={ labels: [{ id: "frc-321",name: "FRC 321",active: 1,formulaEnabled: 0 },{ id: "drive",name: "Drive Team",active: 1,formulaEnabled: 0 },{ id: "old",name: "Old Club",active: 0,formulaEnabled: 0 }],history: [{ id: "h1",memberId: "member-1",externalMemberId: "A-101",labelId: "frc-321",action: "add",effectiveDate: "2026-09-01",createdAt: "2026-09-01T00:00:00Z" }],periods: [],rules: [],meetingCounts: { "frc-321": 2 },today: "2026-09-22" };
    const routeLabels=async () => { await page.route("**/settings/labels",(route) => route.continue()); await page.route((url) => url.pathname==="/labels",(route) => route.fulfill({ json: labelsPayload })); };
    await routeLabels();
    await page.route("**/admin/integrations/discord/label-roles",(route) => route.request().method()==="POST" ? route.fulfill({ status: 201,json: { mapping: { labelId: "drive",labelName: "Drive Team",roleId: "523456789012345678",roleName: "Drive Team" },roleAssignmentsUnchanged: true } }) : route.fulfill({ json: { integrationAvailable: true,mappings: [{ labelId: "frc-321",labelName: "FRC 321",roleId: "423456789012345678",roleName: "FRC 321",health: "ready",syncState: "label_changes",createdAt: "2026-09-23T00:00:00Z",latestJob: { id: "job-1",status: "completed",updatedAt: "2026-09-24T00:00:00Z" } }] } }));
    await page.route("**/admin/integrations/discord/roles",(route) => route.fulfill({ json: { canManageRoles: true,roles: [{ id: "623456789012345678",name: "Bot",manageable: false,problem: "Has Administrator or Manage Roles permission" },{ id: "523456789012345678",name: "Drive Team",manageable: true },{ id: "423456789012345678",name: "FRC 321",manageable: true,labelId: "frc-321",labelName: "FRC 321" }] } }));
    await page.route("**/admin/integrations/discord/label-roles/preview",(route) => route.fulfill({ json: { previewId: "preview-1",expiresAt: new Date(Date.now()+60000).toISOString(),labelId: "frc-321",labelName: "FRC 321",roleName: "FRC 321",memberCount: 4,additions: [{ discordUserId: "111111111111111111",displayName: "Avery",memberId: "A-101" }],removals: [{ discordUserId: "222222222222222222",displayName: "Unpaired" }],unpaired: [{ memberId: "A-102",name: "Morgan Diaz" }],absent: [],inactive: [] } }));
    let applied: unknown;
    await page.route("**/admin/integrations/discord/label-roles/apply-all",(route) => { applied=route.request().postDataJSON(); return route.fulfill({ status: 202,json: { jobs: [{ jobId: "job-1",labelId: "frc-321",status: "pending",additions: 1,removals: 1 }],failed: [] } }); });
    await page.route("**/admin/integrations/discord/label-role-jobs/job-1",(route) => route.fulfill({ json: { id: "job-1",status: "completed",updatedAt: new Date().toISOString(),items: [{ discordUserId: "111111111111111111",action: "add",status: "completed",attempts: 1 },{ discordUserId: "222222222222222222",action: "remove",status: "completed",attempts: 1 }] } }));
    await page.goto("/settings/labels");
    await expect(page.getByRole("heading",{ name: "Labels",level: 1 })).toBeVisible();
    const table=page.locator(".labels-table");
    await expect(table.getByRole("link",{ name: "1 member" })).toHaveAttribute("href","/roster?label=frc-321&scope=all");
    const statusIcon=page.getByRole("button",{ name: "Sync status for FRC 321: Label changes since last sync" });
    await expect(statusIcon).toBeVisible();
    // Every label row is the same height, whatever its Discord state.
    if(view.width>=800) { const heights=await table.locator("tbody tr").evaluateAll((rows) => rows.map((row) => Math.round(row.getBoundingClientRect().height))); expect(heights).toEqual(heights.map(() => heights[0])); }
    else await expect(table.locator(".label-sync-text").first()).toHaveText("Label changes since last sync");
    await expect(page.getByRole("button",{ name: "Restore" })).toBeHidden();
    // Sync to Discord sits right after the sync-direction picker in the Discord role cell; More stays at the row's far right.
    const group=await labelRoleGroup(page,"FRC 321");
    expect(group.inCell).toBe(true);
    await expect(table.locator(".label-role-action").getByRole("button",{ name: "Sync to Discord" })).toBeVisible();
    if(view.width>=800) { expect(group.slot!.left-group.picker!.right).toBeGreaterThanOrEqual(6); expect(group.slot!.left-group.picker!.right).toBeLessThanOrEqual(10); expect(Math.abs(group.slot!.top+group.slot!.height/2-(group.picker!.top+group.picker!.height/2))).toBeLessThanOrEqual(2); }
    expect(group.moreIsLast).toBe(true);
    // Nothing in the group spills out of its cell, on phones too.
    expect(group.picker!.right).toBeLessThanOrEqual(group.cellRight+1); expect(group.slot!.right).toBeLessThanOrEqual(group.cellRight+1);
    expect(group.rowRight-group.more!.right).toBeLessThanOrEqual(view.width>=800 ? 16 : 24);
    // Roles the bot cannot manage are listed but disabled, with the reason; linked roles are left out.
    const picker=page.getByRole("combobox",{ name: "Discord role for Drive Team" });
    await expect(picker.locator("option",{ hasText: "Bot (Has Administrator or Manage Roles permission)" })).toHaveJSProperty("disabled",true);
    await expect(picker.locator("option",{ hasText: "FRC 321" })).toHaveCount(0);
    await expectLabelButtonTheme(page,"Create label","primary");
    await expectLabelButtonTheme(page,"Sync all linked roles","primary");
    const linkRequest=page.waitForRequest((request) => request.url().endsWith("/admin/integrations/discord/label-roles") && request.method()==="POST");
    await picker.selectOption("523456789012345678");
    expect((await linkRequest).postDataJSON()).toEqual({ labelId: "drive",roleId: "523456789012345678" });
    await expect(page.getByText("Linked Drive Team to Drive Team. Nobody's roles change until you sync.")).toBeVisible();
    await page.getByRole("button",{ name: "Sync to Discord" }).click();
    await expect(page.getByRole("heading",{ name: "Review Discord role changes" })).toBeVisible();
    await expect(page.getByText("Unpaired · 222222222222222222")).toBeVisible();
    await expectLabelButtonTheme(page,"Confirm full-server sync","primary");
    await expectResponsiveFit(page, responsiveFit);
    await page.getByRole("button",{ name: "Confirm full-server sync" }).click();
    // A click returns before its request is sent: wait for the apply route to receive it.
    await expect.poll(() => applied).toEqual({ previewIds: ["preview-1"] });
    if(view.width<800) expect(await table.evaluate((element) => getComputedStyle(element.querySelector("thead")!).position)).toBe("absolute");
    // Rename, the last sync, Unlink and Retire live in the row's More menu.
    const syncedRow=table.getByRole("row").filter({ has: page.getByRole("rowheader",{ name: "FRC 321" }) });
    const menu=page.getByRole("menu",{ name: "Actions for FRC 321" });
    // The review panel's smooth scrollIntoView can still be running under load, and any scroll closes the row menu; reopen until it stays open.
    await expect(async () => {
      const more=syncedRow.getByRole("button",{ name: "More actions for FRC 321" });
      if(await more.getAttribute("aria-expanded")!=="true") await more.click();
      await expect(menu.getByRole("menuitem")).toHaveText(["Rename","View last sync","Unlink role","Retire label"],{ timeout: 1000 });
    }).toPass();
    await expect(menu.getByRole("menuitem",{ name: "Rename" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(syncedRow.getByRole("button",{ name: "More actions for FRC 321" })).toBeFocused();
    await syncedRow.getByRole("button",{ name: "More actions for FRC 321" }).click();
    await menu.getByRole("menuitem",{ name: "View last sync" }).click();
    const lastSync=page.getByRole("dialog",{ name: "Last sync: FRC 321" });
    await expect(lastSync).toContainText("Sync completed · 2 completed, 0 pending, 0 failed");
    await lastSync.getByRole("button",{ name: "Close",exact: true }).click();
    await expect(lastSync).toHaveCount(0);
    await useReferenceContext(page,"operator"); await routeLabels(); await page.reload();
    const operatorRoles=page.getByRole("region",{ name: "Discord roles",exact: true });
    await expect(operatorRoles.getByRole("heading",{ name: "Discord roles",exact: true })).toBeVisible();
    await expect(operatorRoles).toContainText("1 label is linked to Discord roles.");
    await expect(page.getByRole("button",{ name: "Sync status for FRC 321: Label changes since last sync" })).toBeVisible();
    await expect(page.getByRole("button",{ name: "Create label" })).toHaveCount(0);
    await page.getByRole("button",{ name: "More actions for FRC 321" }).click();
    await expect(page.getByRole("menu",{ name: "Actions for FRC 321" }).getByRole("menuitem")).toHaveText(["View last sync"]);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button",{ name: "Sync to Discord" })).toHaveCount(0);
    await expect(page.getByRole("button",{ name: "Unlink" })).toHaveCount(0);
    await expectResponsiveFit(page, responsiveFit);
  });

  test(`two-way Discord sync starts only after every mismatch is decided and the attendance warning is acknowledged at ${view.width}px in ${view.theme} mode`,async ({ page }) => {
    await page.setViewportSize({ width: view.width,height: view.height });
    await page.addInitScript((theme) => localStorage.setItem("lancerlogin-theme",theme),view.theme);
    await useReferenceContext(page);
    const labelsPayload={ labels: [{ id: "frc-321",name: "FRC 321",active: 1,formulaEnabled: 0 }],history: [],periods: [],rules: [{ labelId: "frc-321" }],meetingCounts: {},today: "2026-10-30" };
    await page.route("**/settings/labels",(route) => route.continue()); await page.route((url) => url.pathname==="/labels",(route) => route.fulfill({ json: labelsPayload }));
    let direction="to_discord";
    await page.route("**/admin/integrations/discord/label-roles",(route) => route.fulfill({ json: { integrationAvailable: true,mappings: [{ labelId: "frc-321",labelName: "FRC 321",roleId: "423456789012345678",roleName: "FRC 321",health: "ready",syncState: "no_label_changes",syncDirection: direction,twoWayCheckedAt: direction==="two_way" ? "2026-10-30T12:00:00Z" : null,createdAt: "2026-09-23T00:00:00Z" }] } }));
    await page.route("**/admin/integrations/discord/roles",(route) => route.fulfill({ json: { canManageRoles: true,roles: [{ id: "423456789012345678",name: "FRC 321",manageable: true,labelId: "frc-321",labelName: "FRC 321" }] } }));
    const mismatches=[{ memberId: "TEST-A",name: "Test Student A",discordUserId: "111111111111111111",displayName: "test-a",hasLabel: true,hasRole: false },{ memberId: "TEST-B",name: "Test Student B",discordUserId: "222222222222222222",displayName: "test-b",hasLabel: false,hasRole: true }];
    let previews=0;
    await page.route("**/admin/integrations/discord/label-roles/two-way/preview",(route) => { previews+=1; return route.fulfill({ json: { previewId: `two-way-${previews}`,expiresAt: new Date(Date.now()+600000).toISOString(),labelId: "frc-321",labelName: "FRC 321",roleId: "423456789012345678",roleName: "FRC 321",pairedCount: 5,mismatches: previews===1 ? [] : mismatches,unmatchedCount: 2,attendance: { affectsAttendance: true,attendanceRules: 1,weeklyTargets: 2,meetingAudiences: 0 } } }); });
    let confirmed: unknown;
    await page.route("**/admin/integrations/discord/label-roles/two-way/confirm",(route) => { confirmed=route.request().postDataJSON(); direction="two_way"; return route.fulfill({ json: { enabled: true,labelId: "frc-321",syncDirection: "two_way",labelsAdded: 0,labelsRemoved: 1,rolesAdded: 1,rolesRemoved: 0 } }); });
    await page.goto("/settings/labels");
    const directionPicker=page.getByRole("combobox",{ name: "Sync direction for FRC 321" });
    await expect(directionPicker).toHaveValue("to_discord");
    await expect(page.locator(".label-role-action").getByRole("button",{ name: "Sync to Discord" })).toBeVisible();
    const before=await labelRoleGroup(page,"FRC 321");

    // Everyone already matches: only the warning and Confirm remain. Cancel keeps Dashboard to Discord.
    await directionPicker.selectOption("two_way");
    const card=page.getByRole("region",{ name: "Turn on two-way sync" });
    await expect(card).toContainText("Label FRC 321 and Discord role @FRC 321");
    await expect(card.locator(".status-pill").first()).toHaveText("Not turned on yet");
    await expect(card).toContainText("Everyone already matches.");
    await expect(card.getByRole("table")).toHaveCount(0);
    await card.getByRole("button",{ name: "Cancel" }).click();
    await expect(card).toHaveCount(0); await expect(directionPicker).toHaveValue("to_discord");
    expect(confirmed).toBeUndefined();

    await directionPicker.selectOption("two_way");
    await expect(card.getByRole("note")).toContainText("FRC 321 is used by 1 attendance policy and 2 weekly targets. With two-way sync on, adding or removing @FRC 321 in Discord changes these members' attendance requirements.");
    await expect(card).toContainText("2 people don't match · 0 of 2 decided");
    await expect(card).toContainText("2 Discord users with @FRC 321 aren't linked to anyone on the roster. They won't be changed. With two-way sync on, they're listed under Discord users not on the roster in the Discord roles card on this page.");
    await expect(card).toContainText("No changes chosen yet.");
    const confirm=card.getByRole("button",{ name: "Confirm and turn on two-way sync" });
    await expect(confirm).toBeDisabled(); await expect(confirm).toHaveAttribute("title","Choose the correct side for 2 more people");
    const rowA=card.getByRole("row").filter({ has: page.getByRole("rowheader",{ name: /Test Student A/ }) });
    await expect(rowA).toContainText("Choose a side");
    await expect(card.getByRole("group",{ name: "Correct side for Test Student A" }).getByRole("button",{ pressed: true })).toHaveCount(0);
    // For everyone sets each row; a row can still be changed afterwards.
    await card.getByRole("group",{ name: "Correct side for everyone" }).getByRole("button",{ name: "Use Discord" }).click();
    await expect(rowA).toContainText("Remove FRC 321 label");
    await card.getByRole("group",{ name: "Correct side for Test Student A" }).getByRole("button",{ name: "Dashboard" }).click();
    await expect(rowA).toContainText("Add @FRC 321 in Discord");
    await expect(card).toContainText("2 people don't match · 2 of 2 decided");
    await expect(card).toContainText("This will add 1 label, add 1 role.");
    await expect(confirm).toBeDisabled(); await expect(confirm).toHaveAttribute("title","Confirm that you understand the attendance warning");
    await card.getByRole("checkbox",{ name: "I understand" }).check();
    await expect(confirm).toBeEnabled();
    const [background,primary]=await confirm.evaluate((element) => { const probe=document.createElement("span"); probe.style.background="var(--primary)"; element.closest(".app")!.append(probe); const expected=getComputedStyle(probe).backgroundColor; probe.remove(); return [getComputedStyle(element).backgroundColor,expected]; });
    expect(background).toBe(primary);
    await expectResponsiveFit(page, responsiveFit);
    if(view.width<800) await expect(card.locator("thead")).toBeHidden();
    await confirm.click();
    await expect(card.getByRole("status")).toHaveText("Two-way sync is on. Changes are applied, and Discord is checked every 5 minutes.");
    expect(confirmed).toEqual({ previewId: "two-way-2",choices: { "TEST-A": "dashboard","TEST-B": "discord" },acknowledgeAttendance: true });
    await expect(directionPicker).toHaveValue("two_way");
    await expect(page.getByRole("button",{ name: "Sync status for FRC 321: Two-way sync" })).toBeVisible();
    await expect(page.getByRole("button",{ name: "Sync to Discord" })).toHaveCount(0);
    // Two-way's quiet "Every 5 min" note takes Sync to Discord's slot, so the row keeps its shape.
    const note=page.locator(".label-role-action").getByRole("note");
    await expect(note).toHaveText("Every 5 min");
    await expect(note).toHaveAccessibleDescription("Two-way labels sync automatically every 5 minutes");
    await expect(note).toHaveAttribute("title","Two-way labels sync automatically every 5 minutes");
    await expect(note.locator(".sync-icon")).toBeVisible();
    const after=await labelRoleGroup(page,"FRC 321");
    expect(Math.abs(after.slot!.width-before.slot!.width)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(after.slot!.height-before.slot!.height)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(after.slot!.left-before.slot!.left)).toBeLessThanOrEqual(0.5);
    if(view.width>=800) { expect(after.slot!.left-after.picker!.right).toBeGreaterThanOrEqual(6); expect(after.slot!.left-after.picker!.right).toBeLessThanOrEqual(10); }
    expect(after.moreIsLast).toBe(true);
    expect(after.picker!.right).toBeLessThanOrEqual(after.cellRight+1); expect(after.slot!.right).toBeLessThanOrEqual(after.cellRight+1);
    await expectResponsiveFit(page, responsiveFit);
  });

  test(`a two-way label paused after a restore resumes only through review, or switches to Dashboard to Discord, at ${view.width}px in ${view.theme} mode`,async ({ page }) => {
    await page.setViewportSize({ width: view.width,height: view.height });
    await page.addInitScript((theme) => localStorage.setItem("lancerlogin-theme",theme),view.theme);
    await useReferenceContext(page);
    const labelsPayload={ labels: [{ id: "frc-321",name: "FRC 321",active: 1,formulaEnabled: 0 }],history: [],periods: [],rules: [],meetingCounts: {},today: "2026-10-30" };
    await page.route("**/settings/labels",(route) => route.continue()); await page.route((url) => url.pathname==="/labels",(route) => route.fulfill({ json: labelsPayload }));
    let state: "paused" | "two_way" | "to_discord"="paused";
    await page.route("**/admin/integrations/discord/label-roles",(route) => route.fulfill({ json: { integrationAvailable: true,mappings: [{ labelId: "frc-321",labelName: "FRC 321",roleId: "423456789012345678",roleName: "FRC 321",health: "ready",syncState: "no_label_changes",syncDirection: state==="two_way" ? "two_way" : "to_discord",...(state==="paused" ? { twoWayPaused: true } : {}),twoWayError: null,twoWayCheckedAt: null,createdAt: "2026-09-23T00:00:00Z" }] } }));
    await page.route("**/admin/integrations/discord/roles",(route) => route.fulfill({ json: { canManageRoles: true,roles: [{ id: "423456789012345678",name: "FRC 321",manageable: true,labelId: "frc-321",labelName: "FRC 321" }] } }));
    let rolePreviews=0; await page.route("**/admin/integrations/discord/label-roles/preview*",(route) => { rolePreviews+=1; return route.fulfill({ status: 409,json: { error: "paused" } }); });
    await page.route("**/admin/integrations/discord/label-roles/two-way/preview",(route) => route.fulfill({ json: { previewId: "two-way-restored",expiresAt: new Date(Date.now()+600000).toISOString(),labelId: "frc-321",labelName: "FRC 321",roleId: "423456789012345678",roleName: "FRC 321",pairedCount: 2,mismatches: [],unmatchedCount: 0,attendance: { affectsAttendance: false,attendanceRules: 0,weeklyTargets: 0,meetingAudiences: 0 } } }));
    let confirmed: unknown; await page.route("**/admin/integrations/discord/label-roles/two-way/confirm",(route) => { confirmed=route.request().postDataJSON(); state="two_way"; return route.fulfill({ json: { enabled: true,labelId: "frc-321",syncDirection: "two_way",labelsAdded: 0,labelsRemoved: 0,rolesAdded: 0,rolesRemoved: 0 } }); });
    let switched: unknown; await page.route("**/admin/integrations/discord/label-roles/frc-321/direction",(route) => { switched=route.request().postDataJSON(); state="to_discord"; return route.fulfill({ json: { syncDirection: "to_discord" } }); });
    await page.goto("/settings/labels");

    // The row and the Discord roles card both say why, and nothing can sync the role while it is paused.
    const directionPicker=page.getByRole("combobox",{ name: "Sync direction for FRC 321" });
    await expect(directionPicker).toHaveValue("paused");
    await expect(page.getByRole("button",{ name: "Sync status for FRC 321: Two-way, needs reconciliation" })).toBeVisible();
    await expect(page.locator(".label-sync-text")).toHaveText("Two-way, needs reconciliation");
    const banner=page.locator(".label-two-way-paused");
    await expect(banner).toContainText("FRC 321: Two-way sync paused after a restore. Review differences to turn it back on.");
    await expect(page.getByRole("button",{ name: "Sync to Discord",exact: true })).toHaveCount(0);
    await expect(page.getByRole("button",{ name: "Sync all linked roles" })).toBeDisabled();
    await expectResponsiveFit(page, responsiveFit);

    // Review differences opens the reconciliation card; confirming turns two-way sync back on.
    await page.getByRole("button",{ name: "Review differences",exact: true }).click();
    const card=page.getByRole("region",{ name: "Turn on two-way sync" });
    await expect(card).toContainText("Everyone already matches.");
    await card.getByRole("button",{ name: "Confirm and turn on two-way sync" }).click();
    // Read what the confirm route received only after the page shows its answer: a click returns before its request is sent.
    await expect(directionPicker).toHaveValue("two_way");
    expect(confirmed).toEqual({ previewId: "two-way-restored",choices: {},acknowledgeAttendance: false });
    await expect(banner).toHaveCount(0);
    expect(rolePreviews).toBe(0);

    // A label paused again can be switched to Dashboard to Discord from the card instead.
    state="paused"; await page.reload();
    await expect(directionPicker).toHaveValue("paused");
    page.once("dialog",(dialog) => dialog.accept());
    await banner.getByRole("button",{ name: "Switch to Dashboard to Discord" }).click();
    await expect(directionPicker).toHaveValue("to_discord");
    expect(switched).toEqual({ direction: "to_discord" });
    await expect(banner).toHaveCount(0);
    await expect(page.getByRole("button",{ name: "Sync to Discord",exact: true })).toBeEnabled();
  });
}

async function openReportExport(page: Page) {
  const menu = page.locator(".report-menu").filter({ has: page.locator("summary").filter({ hasText: /^Export$/ }) });
  if (await menu.getAttribute("open") === null) await menu.locator("summary").click();
}

test("saved reports allow temporary search and sorting, then save explicitly with one pending write", async ({ page }) => {
  await useReferenceContext(page);
  const writes: string[] = [];
  page.on("request", request => { if (request.method() !== "GET" && /\/reports\/(views|tabs)/.test(request.url())) writes.push(request.url()); });
  await page.goto("/reports/view/class-report");
  const table = page.getByRole("table", { name: /Report results/ });
  await expect(table).toContainText("Morgan Diaz");
  await expect(page.getByLabel("Report name")).toHaveCount(0);
  await expect(page.locator(".report-settings-details")).toHaveCount(0);
  await page.getByRole("searchbox", { name: "Search report results" }).fill("Avery");
  await expect(table).toContainText("Avery Stone");
  await expect(table).not.toContainText("Morgan Diaz");
  await expect(page.getByText("UNSAVED CHANGES", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Remove filter: Member contains “Avery”", exact: true })).toBeVisible();
  expect(writes).toEqual([]);
  await page.getByRole("button", { name: "Reset view", exact: true }).click();
  await expect(table).toContainText("Morgan Diaz");
  await page.getByRole("button", { name: "Member column options", exact: true }).click();
  await page.getByRole("button", { name: "Descending", exact: true }).click();
  await expect(table.locator("tbody tr").first()).toContainText("Avery Stone");
  expect(writes).toEqual([]);
  let releaseSave!: () => void;
  const saveGate = new Promise<void>(resolve => { releaseSave = resolve; });
  await page.route("**/reports/views/class-report", async route => { await saveGate; await route.fallback(); });
  await page.getByRole("button", { name: "Save view", exact: true }).click();
  const saving = page.getByRole("button", { name: "Saving…", exact: true });
  await expect(saving).toBeDisabled();
  await saving.dispatchEvent("click");
  expect(writes).toHaveLength(1);
  releaseSave();
  await expect(page.getByText("UNSAVED CHANGES", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Save view", exact: true })).toHaveCount(0);
  await page.getByRole("searchbox", { name: "Search report results" }).fill("Morgan");
  await expect(table).toContainText("Morgan Diaz");
  await page.getByRole("button", { name: "Overview", exact: true }).click();
  await page.getByRole("dialog", { name: "Save changes before leaving?" }).getByRole("button", { name: "Discard changes" }).click();
  await expect(page).toHaveURL(/\/reports$/);
  expect(writes).toHaveLength(1);
});

test("new report filters appear after creation and result dates omit all-time and timezone details", async ({ page }) => {
  await useReferenceContext(page);
  await page.goto("/reports/new");
  await expect(page.getByText("DRAFT", { exact: true })).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Visibility", exact: true }).locator("option:checked")).toHaveText("Private");
  await expect(page.getByRole("region", { name: "New report" }).getByText("private", { exact: true })).toBeVisible();
  await expect(page.getByText("Only you can access this private report.", { exact: true })).toHaveCount(1);
  await expect(page.getByRole("group", { name: "Filter records", exact: true })).toHaveCount(0);
  await expect(page.getByRole("searchbox", { name: "Search report results" })).toHaveCount(0);
  // Adding filters waits for the first save, but what already limits the draft's rows is shown and can be changed.
  await expect(page.getByRole("group", { name: "Applied report filters" }).getByRole("button", { name: "Edit filter: Roster: Active members", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Remove filter: Roster: Active members", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Filter Overall rate" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add filter" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Report period:/ })).toHaveCount(1);
  await page.getByRole("button", { name: "Overall rate column options" }).click();
  await expect(page.getByLabel("Minimum", { exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.getByLabel("Report name").fill("New filtered report");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(/\/reports\/view\/report-3$/);
  await expect(page.getByText("DRAFT", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Saved report", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("searchbox", { name: "Search report results" })).toBeVisible();
  await expect(page.locator(".report-resolved-period")).toHaveCount(0);
  await page.getByRole("button", { name: "Report period: All history", exact: true }).click();
  const periodDialog = page.getByRole("dialog", { name: "Report period" });
  await periodDialog.getByRole("combobox", { name: "Period", exact: true }).selectOption("fixed");
  await periodDialog.getByLabel("From", { exact: true }).fill("2026-09-01");
  await periodDialog.getByLabel("To", { exact: true }).fill("2026-09-22");
  await periodDialog.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page.locator(".report-resolved-period")).toHaveText("2026-09-01 – 2026-09-22");
  await expect(page.getByRole("button", { name: "Report period: 2026-09-01 to 2026-09-22", exact: true })).toBeFocused();
  await expect(page.getByText("UNSAVED CHANGES", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: /^Report period:/ }).click();
  await periodDialog.getByRole("combobox", { name: "Period", exact: true }).selectOption("all");
  await periodDialog.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page.locator(".report-resolved-period")).toHaveCount(0);
});

test("a custom report range starts on the installation's today in the evening, not the UTC date", async ({ page }) => {
  // 8:30 PM in New York on November 3 is November 4 in UTC; the range used to start tomorrow and match nothing.
  await page.clock.setFixedTime(new Date("2026-11-04T01:30:00Z"));
  await useReferenceContext(page);
  await page.route("**/reports/catalog", (route) => route.fulfill({ json: { datasets: [attendanceDataset], columns: reportColumns, labels: [], reportFilters: [], baseline: null, timeZone: "America/New_York", defaultDefinition: defaultReportDefinition, role: "admin", attendanceAvailable: true } }));
  await page.goto("/reports/view/class-report");
  await page.getByRole("button", { name: /^Report period:/ }).click();
  await page.getByRole("combobox", { name: "Period", exact: true }).selectOption("fixed");
  await expect(page.getByLabel("From", { exact: true })).toHaveValue("2026-11-03");
  await expect(page.getByLabel("To", { exact: true })).toHaveValue("2026-11-03");
});

test("Last month follows Current month and shows the whole previous month in the installation's time zone", async ({ page }) => {
  // 10:30 PM in New York on November 30 is December 1 in UTC; the installation's last month is still October.
  await page.clock.setFixedTime(new Date("2026-12-01T03:30:00Z"));
  await useReferenceContext(page);
  await page.route("**/reports/catalog", (route) => route.fulfill({ json: { datasets: [attendanceDataset], columns: reportColumns, labels: [], reportFilters: [], baseline: null, timeZone: "America/New_York", defaultDefinition: defaultReportDefinition, role: "admin", attendanceAvailable: true } }));
  const periods: unknown[] = [];
  await page.route("**/reports/query", async (route) => {
    const body = route.request().postDataJSON() as { definition: { period: { type: string } } }; periods.push(body.definition.period);
    const response = await route.fetch(); const json = await response.json();
    // The API resolves Last month from its own today (covered by report-builder.test.ts); this mock answers as it would.
    if (body.definition.period.type === "last_month") json.resolvedPeriod = { from: "2026-10-01", to: "2026-10-31" };
    await route.fulfill({ response, json });
  });
  await page.goto("/reports/view/class-report");
  await page.getByRole("button", { name: /^Report period:/ }).click();
  const period = page.getByRole("combobox", { name: "Period", exact: true });
  await expect(period.locator("option")).toHaveText(["All history", /baseline/, "Last 7 days", "Last 30 days", "Last 60 days", "Last 90 days", "Current month", "Last month", "Current year", "Custom fixed range"]);
  await period.selectOption("last_month");
  await expect(period.locator("option:checked")).toHaveText("Last month");
  await page.getByRole("dialog", { name: "Report period" }).getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page.locator(".report-period-chip")).toContainText("Last month (2026-10-01 to 2026-10-31)");
  await expect(page.getByRole("button", { name: /Last month \(2026-10-01 to 2026-10-31\)/ })).toBeVisible();
  await expect(page.locator(".report-resolved-period")).toHaveText("2026-10-01 – 2026-10-31");
  expect(periods).toContainEqual({ type: "last_month" });
  await page.getByRole("button", { name: "Save view", exact: true }).click();
  await expect(page.getByText("UNSAVED CHANGES", { exact: true })).toHaveCount(0);
  await page.reload();
  await page.getByRole("button", { name: /^Report period:/ }).click();
  await expect(page.getByRole("combobox", { name: "Period", exact: true }).locator("option:checked")).toHaveText("Last month");
});

test("the Overview offers Last month and fills the previous month's dates", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-12-01T03:30:00Z"));
  await useReferenceContext(page);
  const queries: URLSearchParams[] = [];
  await page.route("**/reports/leaderboard?*", async (route) => {
    queries.push(new URL(route.request().url()).searchParams);
    const response = await route.fetch(); const json = await response.json();
    await route.fulfill({ response, json: { ...json, today: "2026-11-30", timeZone: "America/New_York" } });
  });
  await page.goto("/reports");
  const period = page.getByRole("combobox", { name: "Reporting period", exact: true });
  await expect(period.locator("option")).toHaveText([/baseline/, "Last month", "All history / fixed dates"]);
  await period.selectOption("last_month");
  await expect(page.getByLabel("From", { exact: true })).toHaveValue("2026-10-01");
  await expect(page.getByLabel("To", { exact: true })).toHaveValue("2026-10-31");
  await expect(period.locator("option:checked")).toHaveText("Last month");
  await expect.poll(() => queries.some((query) => query.get("from") === "2026-10-01" && query.get("to") === "2026-10-31")).toBe(true);
  await period.selectOption("custom");
  await expect(page.getByLabel("From", { exact: true })).toHaveValue("");
  await expect(page.getByLabel("To", { exact: true })).toHaveValue("");
});

test("closing a draft offers cancel, preserves failures and saves once before leaving", async ({ page }) => {
  await useReferenceContext(page);
  await page.goto("/reports/new");
  await page.getByRole("button", { name: "Overview", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Save changes before leaving?" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.getByRole("button", { name: "Save", exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Overview", exact: true })).toBeFocused();
  await page.getByLabel("Report name").fill("Draft to preserve");
  let writes = 0;
  let releaseSave!: () => void;
  const gate = new Promise<void>(resolve => { releaseSave = resolve; });
  await page.route("**/reports/views", async route => {
    if (route.request().method() !== "POST") return route.fallback();
    writes++;
    if (writes === 1) return route.fulfill({ status: 503, json: { error: "Saving is temporarily unavailable" } });
    await gate; return route.fallback();
  });
  await page.getByRole("button", { name: "Overview", exact: true }).click();
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("Saving is temporarily unavailable");
  await expect(page).toHaveURL(/\/reports\/new$/);
  await expect(page.getByLabel("Report name")).toHaveValue("Draft to preserve");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("button", { name: "Overview", exact: true }).click();
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeDisabled();
  await dialog.getByRole("button", { name: "Saving…", exact: true }).dispatchEvent("click");
  expect(writes).toBe(2);
  releaseSave();
  await expect(page).toHaveURL(/\/reports$/);
  expect(await page.evaluate(() => sessionStorage.getItem("lancerlogin-report-draft-v1"))).toBeNull();
  await page.getByRole("button", { name: "Draft to preserve", exact: true }).click();
  await expect(page.getByRole("heading", { level: 2, name: "Draft to preserve" })).toBeVisible();
  await expect(page.getByText("UNSAVED CHANGES", { exact: true })).toHaveCount(0);
});

test("closing a modified report can save or discard and row navigation preserves cancellation", async ({ page }) => {
  await useReferenceContext(page);
  const writes: string[] = [];
  page.on("request", request => { if (request.method() === "PATCH" && request.url().includes("/reports/views/")) writes.push(request.url()); });
  await page.goto("/reports/view/dates-report");
  await page.getByRole("searchbox", { name: "Search report results" }).fill("Avery");
  await page.getByRole("link", { name: "Avery Stone", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Save changes before leaving?" });
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page).toHaveURL(/\/reports\/view\/dates-report$/);
  await expect(page.getByRole("searchbox", { name: "Search report results" })).toHaveValue("Avery");
  await page.getByRole("button", { name: "Close Attendance dates" }).click();
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(/\/reports$/);
  expect(writes).toHaveLength(1);
  await page.getByText("Browse reports", { exact: true }).click();
  await page.getByRole("button", { name: "Attendance dates private", exact: true }).click();
  await expect(page.getByRole("searchbox", { name: "Search report results" })).toHaveValue("Avery");
  await page.getByRole("searchbox", { name: "Search report results" }).fill("Morgan");
  await page.getByRole("button", { name: "Close Attendance dates" }).click();
  await dialog.getByRole("button", { name: "Discard changes" }).click();
  await expect(page).toHaveURL(/\/reports$/);
  expect(writes).toHaveLength(1);
});

for (const report of [
  { id: "dates-report", name: "Attendance dates", edit: true, message: "Delete Attendance dates? This removes your private report. Your unsaved changes will be discarded." },
  { id: "class-report", name: "Class attendance", edit: true, message: "Delete Class attendance? This removes it for everyone who can access it. Your unsaved changes will be discarded." },
  { id: "class-report", name: "Class attendance", edit: false, message: "Delete Class attendance? This removes it for everyone who can access it." },
]) test(`deleting ${report.edit ? "an edited" : "an unedited"} ${report.id} confirms first and leaves without asking to save`, async ({ page }) => {
  await useReferenceContext(page);
  const deletes: string[] = [];
  page.on("request", request => { if (request.method() === "DELETE" && request.url().includes("/reports/views/")) deletes.push(request.url()); });
  await page.goto(`/reports/view/${report.id}`);
  if (report.edit) {
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await page.getByLabel("Report name").fill(report.name + " renamed");
    await expect(page.getByText("UNSAVED CHANGES", { exact: true })).toBeVisible();
  }
  const messages: string[] = [];
  page.once("dialog", dialog => { messages.push(dialog.message()); return dialog.dismiss(); });
  await page.getByText("Report actions", { exact: true }).click();
  await page.getByRole("button", { name: "Delete report", exact: true }).click();
  await expect.poll(() => messages).toEqual([report.message]);
  expect(deletes).toEqual([]);
  await expect(page).toHaveURL(new RegExp(`/reports/view/${report.id}$`));
  if (report.edit) {
    await expect(page.getByLabel("Report name")).toHaveValue(report.name + " renamed");
    await expect(page.getByText("UNSAVED CHANGES", { exact: true })).toBeVisible();
  }
  page.once("dialog", dialog => { messages.push(dialog.message()); return dialog.accept(); });
  await page.getByText("Report actions", { exact: true }).click();
  await page.getByRole("button", { name: "Delete report", exact: true }).click();
  await expect(page).toHaveURL(/\/reports$/);
  await expect(page.getByRole("dialog", { name: "Save changes before leaving?" })).toHaveCount(0);
  expect(messages).toEqual([report.message, report.message]);
  expect(deletes).toHaveLength(1);
  await expect(page.getByRole("navigation", { name: "Report pages" }).getByRole("button", { name: report.name, exact: true })).toHaveCount(0);
  await page.getByText("Browse reports", { exact: true }).click();
  await expect(page.locator(".report-browser-popover").getByRole("button", { name: new RegExp(`^${report.name}`) })).toHaveCount(0);
  await page.locator(".report-browser-popover").getByRole("button").first().click();
  await expect(page.getByRole("dialog", { name: "Save changes before leaving?" })).toHaveCount(0);
});

test("a confirmed delete still leaves the deleted report when the library refresh fails", async ({ page }) => {
  await useReferenceContext(page);
  let deleted = false;
  page.on("request", request => { if (request.method() === "DELETE") deleted = true; });
  await page.route("**/reports/catalog", async route => { if (deleted) return route.fulfill({ status: 503, json: { error: "Temporarily unavailable" } }); await route.fallback(); });
  await page.goto("/reports/view/dates-report");
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByLabel("Report name").fill("Attendance dates renamed");
  page.once("dialog", dialog => dialog.accept());
  await page.getByText("Report actions", { exact: true }).click();
  await page.getByRole("button", { name: "Delete report", exact: true }).click();
  await expect(page).toHaveURL(/\/reports$/);
  await expect(page.getByText("Report deleted. Reload the page to refresh the report library.", { exact: true })).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Save changes before leaving?" })).toHaveCount(0);
  await page.getByText("Browse reports", { exact: true }).click();
  await expect(page.locator(".report-browser-popover").getByRole("button", { name: /^Attendance dates/ })).toHaveCount(0);
  await page.locator(".report-browser-popover").getByRole("button", { name: /^Class attendance/ }).click();
  await expect(page).toHaveURL(/\/reports\/view\/class-report$/);
  await expect(page.getByRole("dialog", { name: "Save changes before leaving?" })).toHaveCount(0);
});

test("report library searches pinned reports and opening an unpinned report does not pin it", async ({ page }) => {
  await useReferenceContext(page);
  let pinWrites = 0;
  page.on("request", request => { if (request.url().endsWith("/reports/tabs") && request.method() === "PUT") pinWrites++; });
  await page.goto("/reports");
  await page.getByText("Browse reports", { exact: true }).click();
  const library = page.locator(".report-browser-popover");
  await library.getByRole("searchbox").fill("Class");
  await expect(library).toContainText("Class attendance");
  await expect(library).toContainText("Pinned");
  await library.getByRole("searchbox").fill("Attendance dates");
  await library.getByRole("button", { name: "Attendance dates private", exact: true }).click();
  await expect(page).toHaveURL(/\/reports\/view\/dates-report$/);
  await expect(library).toBeHidden();
  await expect(page.getByRole("button", { name: "Close Attendance dates", exact: true })).toBeVisible();
  expect(pinWrites).toBe(0);
  await page.getByText("Report actions", { exact: true }).click();
  await page.getByRole("button", { name: "Pin report", exact: true }).click();
  await expect(page.getByRole("button", { name: "Unpin Attendance dates", exact: true })).toBeVisible();
  expect(pinWrites).toBe(1);
});

test("changed report filters hide previous rows during refresh and failure, and retry the same view", async ({ page }) => {
  await useReferenceContext(page);
  await page.goto("/reports/view/class-report");
  const table = page.getByRole("table", { name: /Report results/ });
  await expect(table).toContainText("Avery Stone");
  let releaseQuery!: () => void;
  const queryGate = new Promise<void>(resolve => { releaseQuery = resolve; });
  await page.route("**/reports/query", async route => { await queryGate; await route.fulfill({ status: 503, json: { error: "Report service unavailable" } }); }, { times: 1 });
  await page.getByRole("searchbox", { name: "Search report results" }).fill("Morgan");
  await expect(page.locator(".report-pagination")).toContainText("Refreshing…");
  await expect(table.locator("tbody tr")).toHaveCount(0);
  await openReportExport(page);
  await expect(page.getByRole("button", { name: "Download report CSV", exact: true })).toBeDisabled();
  releaseQuery();
  await expect(page.getByRole("alert")).toContainText("Previous results are hidden");
  await expect(page.locator(".report-pagination")).toContainText("Rows unavailable");
  await expect(table.locator("tbody tr")).toHaveCount(0);
  await page.getByRole("button", { name: "Retry report", exact: true }).click();
  await expect(table).toContainText("Morgan Diaz");
  await expect(table).not.toContainText("Avery Stone");
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("Last 10 chart shows the newest meetings chronologically with focusable exact values", async ({ page }) => {
  await useReferenceContext(page);
  const data = referenceAttendanceReport();
  const trend = Array.from({ length: 15 }, (_, index) => ({ meetingId: "trend-" + (15 - index), title: "Synthetic meeting " + (15 - index), startsAt: "2026-09-" + String(15 - index).padStart(2, "0") + "T15:00:00Z", rate: 50 + index }));
  await page.route("**/reports/leaderboard*", route => route.fulfill({ json: { ...data, pagination: { page: 1, pageSize: 25, totalRows: 2, totalPages: 1, rangeStart: 1, rangeEnd: 2 }, insights: { policyAlerts: [], trend } } }));
  await page.goto("/reports");
  const chart = page.getByRole("group", { name: "Team overall rate trend", exact: true });
  await expect(chart.locator("time")).toHaveCount(10);
  await expect(chart.locator("time").first()).toHaveAttribute("datetime", "2026-09-06T15:00:00Z");
  await expect(chart.locator("time").last()).toHaveAttribute("datetime", "2026-09-15T15:00:00Z");
  await chart.getByRole("button").first().focus();
  await expect(page.locator(".trend-detail")).toContainText("Synthetic meeting 6: 59%");
  await expect(page.locator(".trend-axis")).toContainText("100%");
});


test("member lifecycle actions stay inside Edit and preserve confirmation and error handling", async ({ page }) => {
  await useReferenceContext(page);
  let active = true, deleted = false, deletionAttempts = 0;
  await page.route("**/admin/members", route => route.fulfill({ json: { members: deleted ? [] : [{ ...roster[0], active: active ? 1 : 0 }], discordConfigured: true } }));
  await page.route("**/admin/members/member-1", route => {
    const body = route.request().postDataJSON();
    if (route.request().method() === "PATCH") { expect(body).toEqual({ active: false }); active = false; return route.fulfill({ json: {} }); }
    expect(body).toEqual({ confirmation: "DELETE MEMBER A-101" });
    deletionAttempts++;
    if (deletionAttempts === 1) return route.fulfill({ status: 409, json: { error: "Member has attendance history" } });
    deleted = true; return route.fulfill({ json: {} });
  });
  await page.goto("/roster");
  await expect(page.getByRole("button", { name: "Deactivate member", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Edit Avery Stone", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Edit roster member" });
  await editor.getByRole("button", { name: "Deactivate member", exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Edit Avery Stone", exact: true })).toHaveCount(0);
  await page.getByRole("combobox", { name: "Show", exact: true }).selectOption("all");
  await page.getByRole("button", { name: "Edit Avery Stone", exact: true }).click();
  await expect(editor.getByRole("button", { name: "Activate member", exact: true })).toBeVisible();
  page.once("dialog", dialog => dialog.dismiss());
  await editor.getByRole("button", { name: "Delete member", exact: true }).click();
  expect(deletionAttempts).toBe(0);
  page.once("dialog", dialog => { expect(dialog.message()).toContain("no attendance history"); return dialog.accept(); });
  await editor.getByRole("button", { name: "Delete member", exact: true }).click();
  await expect(editor.getByRole("alert")).toHaveText("Member has attendance history");
  await expect(editor.getByRole("alert")).toBeFocused();
  page.once("dialog", dialog => dialog.accept());
  await editor.getByRole("button", { name: "Delete member", exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Edit Avery Stone", exact: true })).toHaveCount(0);
  expect(deletionAttempts).toBe(2);
});

test("compact custom reports put pagination below results and keep wide columns in a contained scroller", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await useReferenceContext(page);
  await page.goto("/reports/new");
  const table = page.getByRole("table", { name: /Report results/ });
  await expect(table).toContainText("Avery Stone");
  const scroller = page.getByRole("region", { name: "Scrollable report results" });
  const pagination = page.locator(".report-pagination");
  expect((await pagination.boundingBox())!.y).toBeGreaterThanOrEqual((await scroller.boundingBox())!.y + (await scroller.boundingBox())!.height);
  await expect(table.locator('tbody td[data-value-kind="number"]').first()).toHaveCSS("text-align", "right");
  await page.getByRole("button", { name: "Add column", exact: true }).click();
  for (const name of ["Member ID", "Email", "Absent dates"]) await page.getByRole("checkbox", { name, exact: true }).check();
  await page.keyboard.press("Escape");
  await expect(table.locator("thead th")).toHaveCount(6);
  expect(await scroller.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

for (const { theme, width } of pairedViews) {
  test(`long roster identities and compact Overview cells remain separate at ${width} in ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.addInitScript(value => localStorage.setItem("lancerlogin-theme", value), theme);
    await useReferenceContext(page);
    const member = { ...roster[0], firstName: "Alexandria-Catherine", lastName: "Ellingsworth", memberId: "SYNTHETIC-OFFLINE-ACCEPTANCE-" + "9".repeat(51), email: "alexandria-catherine.ellingsworth@example.org" };
    await page.route("**/admin/members", route => route.fulfill({ json: { members: [member], discordConfigured: true } }));
    await page.goto("/roster");
    const row = page.getByRole("row").filter({ hasText: member.memberId });
    const identity = row.locator(".roster-identity"), externalId = row.locator(".roster-member-id");
    const [nameBounds, idBounds, editBounds] = await Promise.all([identity.boundingBox(), externalId.boundingBox(), row.getByRole("button", { name: "Edit Alexandria-Catherine Ellingsworth", exact: true }).boundingBox()]);
    expect(nameBounds!.width).toBeGreaterThanOrEqual(100);
    expect(nameBounds!.x + nameBounds!.width).toBeLessThanOrEqual(idBounds!.x);
    await expect(externalId).toHaveText(member.memberId);
    for (const text of [identity.locator("strong"), identity.locator("small").first(), externalId]) {
      expect(await text.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    }
    expect(editBounds!.width).toBeGreaterThanOrEqual(44);
    expect(editBounds!.height).toBeGreaterThanOrEqual(44);
    await expectResponsiveFit(page, responsiveFit);
    await page.screenshot({ path: test.info().outputPath("roster-long-identity.png"), fullPage: true });
    await page.goto("/reports");
    const leaderboard = page.getByRole("table", { name: "Attendance overview", exact: true });
    const memberRow = leaderboard.getByRole("row").filter({ has: page.getByRole("link", { name: "Avery Stone", exact: true }) });
    const cells = memberRow.getByRole("cell");
    await expect(cells).toHaveCount(2);
    await expect(cells.nth(1)).toHaveText("100%");
    const [name, percentage] = await Promise.all([cells.nth(0).boundingBox(), cells.nth(1).boundingBox()]);
    expect(name!.x + name!.width).toBeLessThanOrEqual(percentage!.x);
    expect(Math.abs(name!.y + name!.height / 2 - percentage!.y - percentage!.height / 2)).toBeLessThanOrEqual(1);
    expect(await cells.nth(1).evaluate(element => getComputedStyle(element, "::before").content)).toMatch(/^(none|normal|"")$/);
    await expect(leaderboard).not.toContainText("A-101");
    await expect(leaderboard.getByRole("link", { name: "Avery Stone", exact: true })).toHaveAttribute("href", "/roster/A-101");
    await expectResponsiveFit(page, responsiveFit);
    await page.screenshot({ path: test.info().outputPath("leaderboard-compact.png"), fullPage: true });
  });
}

test("saved report filters live in the results table: column funnels, + Filter, chips, the period chip, edit settings and the phone layout", async ({ page }) => {
  await useReferenceContext(page);
  await page.route("**/reports/catalog", (route) => route.fulfill({ json: { datasets: [attendanceDataset], columns: reportColumns, labels: [{ id: "test-label-a", name: "Test Label A", active: 1 }, { id: "test-label-b", name: "Test Label B", active: 0 }], reportFilters: [], baseline: null, timeZone: "UTC", defaultDefinition: defaultReportDefinition, role: "admin", attendanceAvailable: true } }));
  type Definition = typeof defaultReportDefinition & { period: { type: string; days?: number }; roster: string; labelIds: string[]; columnFilters: { column: { key: string }; operator: string; value: string }[] };
  const queries: Definition[] = []; const saves: Definition[] = [];
  const students = [{ id: "test-a", memberId: "T-001", name: "Test Student A", rate: 100, absent: 0 }, { id: "test-b", memberId: "T-002", name: "Test Student B", rate: 40, absent: 3 }];
  const cell = (student: typeof students[number], key: string) => key === "core.member.name" ? { text: student.name, sortValue: student.name } : key === "attendance.member.regular-rate" ? { text: `${student.rate}%`, sortValue: student.rate } : key === "attendance.detail.absent-count" ? { text: String(student.absent), sortValue: student.absent } : { text: "No assigned policy", sortValue: null };
  await page.route("**/reports/query", async (route) => {
    const definition = (route.request().postDataJSON() as { definition: Definition }).definition; queries.push(definition);
    // Like the API, filters may name fields that aren't columns, and the response carries only the displayed cells.
    const rows = students.filter((student) => definition.columnFilters.every((filter) => { const value = cell(student, filter.column.key); return filter.operator === "minimum" ? Number(value.sortValue) >= Number(filter.value) : value.text.toLowerCase().includes(filter.value.toLowerCase()); }))
      .map((student) => ({ id: student.id, label: student.name, href: `/roster/${student.memberId}`, cells: Object.fromEntries(definition.columns.map((column) => [reportColumnId(column), cell(student, column.key)])) }));
    const columns = definition.columns.map((column) => ({ id: reportColumnId(column), key: column.key, label: reportColumnLabel(column), available: true, sourceDataset: "attendance.members" }));
    await route.fulfill({ json: { state: "ready", pausedReasons: [], definition, warnings: [], resolvedPeriod: definition.period.type === "last_days" ? { from: "2026-08-24", to: "2026-09-22" } : { to: "2026-09-22" }, columns, rows, pagination: { page: 1, pageSize: 25, totalRows: rows.length, totalPages: 1, rangeStart: rows.length ? 1 : 0, rangeEnd: rows.length } } });
  });
  page.on("request", (request) => { if (request.method() === "PATCH" && request.url().includes("/reports/views/")) saves.push((request.postDataJSON() as { definition: Definition }).definition); });
  const last = () => queries.at(-1)!;
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/reports/view/class-report");
  const card = page.locator('[data-walkthrough="report-builder"]');
  const table = page.getByRole("table", { name: /Report results/ });
  await expect(table).toContainText("Test Student B");

  // One card: name, scope and period chip, row count and chips, then Search, + Filter, Export, Add column and the table.
  await expect(page.getByText("Filters and report settings", { exact: true })).toHaveCount(0);
  await expect(page.locator(".report-settings-summary")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Results", exact: true })).toHaveCount(0);
  await expect(card.getByRole("heading", { level: 2, name: "Class attendance" })).toBeVisible();
  await expect(card.locator('[data-walkthrough="reports-results"]')).toContainText("Test Student A");
  await expect(card.locator(".report-results-meta")).toHaveText("2 matching rows");
  expect(await card.locator(".report-results-toolbar").evaluate((toolbar) => Array.from(toolbar.children).map((element) => element.matches(".report-results-search") ? "Search" : element.matches(".report-add-filter-button") ? "Filter" : element.matches(".report-menu") ? element.querySelector("summary")!.textContent : element.textContent))).toEqual(["Search", "Filter", "Export", "Add column"]);
  await expect(page.getByRole("button", { name: "Edit filter: Roster: Active members", exact: true })).not.toContainText("Not shown");
  await expect(page.getByRole("button", { name: "Filter Member", exact: true })).toBeVisible();

  // A column's funnel opens its filter. Nothing changes until Apply; Escape closes it and returns focus.
  const funnel = page.getByRole("button", { name: "Filter Overall rate", exact: true });
  await expect(funnel).toHaveAttribute("aria-expanded", "false");
  await funnel.click();
  const rateDialog = page.getByRole("dialog", { name: "Filter Overall rate" });
  await expect(rateDialog).toBeVisible();
  await expect(funnel).toHaveAttribute("aria-expanded", "true");
  await expect(rateDialog.getByRole("combobox", { name: "Filter condition", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(rateDialog).toHaveCount(0);
  await expect(funnel).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(rateDialog).toBeVisible();
  await rateDialog.getByLabel("Minimum", { exact: true }).fill("50");
  await expect(page.getByText("UNSAVED CHANGES", { exact: true })).toHaveCount(0);
  await rateDialog.getByLabel("Minimum", { exact: true }).press("Enter");
  await expect(rateDialog).toHaveCount(0);
  await expect.poll(() => last().columnFilters).toEqual([{ column: { key: "attendance.member.regular-rate" }, operator: "minimum", value: "50" }]);
  await expect(table).not.toContainText("Test Student B");
  await expect(card.locator(".report-results-meta")).toHaveText("1 matching row");
  await expect(funnel).toHaveClass(/is-active/);
  await expect(funnel).toBeFocused();
  await expect(page.getByRole("button", { name: "Edit filter: Overall rate ≥ 50", exact: true })).not.toContainText("Not shown");
  await expect(page.getByText("UNSAVED CHANGES", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Save view", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Overall rate column options", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Overall rate options" })).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Filter condition", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // + Filter lists the table's fields, then fields and list filters that aren't shown; picking one swaps in its filter.
  const addFilter = page.getByRole("button", { name: "Add filter", exact: true });
  await addFilter.click();
  const picker = page.getByRole("dialog", { name: "Add a filter" });
  await expect(picker.getByRole("heading")).toHaveText(["In this report", "Not in the table"]);
  await expect(picker.getByRole("button", { name: "Overall rate (number), filtered", exact: true })).toBeVisible();
  await expect(picker.getByRole("button", { name: "Roster (active or all members), filtered", exact: true })).toBeVisible();
  await expect(picker.getByRole("button", { name: "Meetings (all, required or optional)", exact: true })).toBeVisible();
  await picker.getByRole("searchbox", { name: "Search fields" }).fill("absent");
  await expect(picker.getByRole("button", { name: "Labels (choose from a list)", exact: true })).toHaveCount(0);
  await picker.getByRole("button", { name: "Absent meetings (number)", exact: true }).click();
  const absentDialog = page.getByRole("dialog", { name: "Filter Absent meetings" });
  await expect(absentDialog.locator(".report-column-popover-heading")).toContainText("Not shown");
  await expect(absentDialog.getByRole("combobox", { name: "Filter condition", exact: true })).toBeFocused();
  await absentDialog.getByRole("button", { name: "Back", exact: true }).click();
  await picker.getByRole("button", { name: "Absent meetings (number)", exact: true }).click();
  await absentDialog.getByLabel("Minimum", { exact: true }).fill("1");
  await absentDialog.getByRole("button", { name: "Apply", exact: true }).click();
  await expect.poll(() => last().columnFilters.map((filter) => filter.column.key)).toEqual(["attendance.member.regular-rate", "attendance.detail.absent-count"]);
  expect(last().columns.map((column) => column.key)).not.toContain("attendance.detail.absent-count");
  await expect(card.locator(".report-results-meta")).toHaveText("0 matching rows");
  await expect(page.getByRole("button", { name: "Edit filter: Absent meetings ≥ 1", exact: true })).toContainText("Not shown");
  await expect(addFilter).toBeFocused();

  // A chip reopens its filter with the current value; the x removes it.
  await page.getByRole("button", { name: "Edit filter: Overall rate ≥ 50", exact: true }).click();
  await expect(rateDialog.getByLabel("Minimum", { exact: true })).toHaveValue("50");
  await rateDialog.getByLabel("Minimum", { exact: true }).fill("30");
  await rateDialog.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page.getByRole("button", { name: "Edit filter: Overall rate ≥ 30", exact: true })).toBeVisible();
  await expect(table).toContainText("Test Student B");
  await expect(table).not.toContainText("Test Student A");
  await page.getByRole("button", { name: "Remove filter: Absent meetings ≥ 1", exact: true }).click();
  await expect(page.getByRole("button", { name: "Edit filter: Absent meetings ≥ 1", exact: true })).toHaveCount(0);
  await expect.poll(() => last().columnFilters.map((filter) => filter.column.key)).toEqual(["attendance.member.regular-rate"]);
  await expect(addFilter).toBeFocused();

  // Labels are a list filter with Any or All matching inside; retired labels are marked.
  await addFilter.click();
  await picker.getByRole("button", { name: "Labels (choose from a list)", exact: true }).click();
  const labelsDialog = page.getByRole("dialog", { name: "Filter Labels" });
  await expect(labelsDialog.locator(".report-column-option").filter({ hasText: "Test Label B" })).toContainText("Retired");
  await labelsDialog.getByRole("checkbox", { name: "Test Label A", exact: true }).check();
  await labelsDialog.getByRole("button", { name: "Apply", exact: true }).click();
  await expect.poll(() => last().labelIds).toEqual(["test-label-a"]);
  await expect(page.getByRole("button", { name: "Edit filter: Labels: Test Label A", exact: true })).toContainText("Not shown");

  // Removing a column keeps its filter, now marked "Not shown".
  await page.getByRole("button", { name: "Overall rate column options", exact: true }).click();
  await page.getByRole("button", { name: "Remove column", exact: true }).click();
  await expect.poll(() => last().columns.map((column) => column.key)).not.toContain("attendance.member.regular-rate");
  expect(last().columnFilters).toEqual([{ column: { key: "attendance.member.regular-rate" }, operator: "minimum", value: "30" }]);
  await expect(page.getByRole("button", { name: "Edit filter: Overall rate ≥ 30", exact: true })).toContainText("Not shown");
  await expect(page.getByRole("button", { name: "Filter Overall rate", exact: true })).toHaveCount(0);

  await page.getByRole("button", { name: "Clear filters", exact: true }).click();
  await expect(page.getByRole("group", { name: "Applied report filters" })).toHaveCount(0);
  await expect.poll(() => ({ roster: last().roster, labelIds: last().labelIds, columnFilters: last().columnFilters })).toEqual({ roster: "all", labelIds: [], columnFilters: [] });
  await expect(table).toContainText("Test Student A");

  // The period is a chip beside the report type, not a removable filter.
  const periodChip = page.getByRole("button", { name: "Report period: All history", exact: true });
  await expect(card.locator(".report-scope-line")).toContainText("Members ·");
  await periodChip.click();
  const periodDialog = page.getByRole("dialog", { name: "Report period" });
  await expect(periodChip).toHaveAttribute("aria-expanded", "true");
  await expect(periodDialog.getByRole("combobox", { name: "Period", exact: true }).locator("option")).toContainText(["Last month"]);
  await periodDialog.getByRole("combobox", { name: "Period", exact: true }).selectOption("last_30");
  await periodDialog.getByRole("button", { name: "Apply", exact: true }).click();
  await expect.poll(() => last().period).toEqual({ type: "last_days", days: 30 });
  await expect(page.getByRole("button", { name: "Report period: Last 30 days", exact: true })).toBeFocused();
  await expect(card.locator(".report-results-meta")).toHaveText("2 matching rows · 2026-08-24 – 2026-09-22");

  // Filters and the period are part of the saved definition.
  await page.getByRole("button", { name: "Save view", exact: true }).click();
  await expect(page.getByText("UNSAVED CHANGES", { exact: true })).toHaveCount(0);
  expect(saves.at(-1)).toMatchObject({ period: { type: "last_days", days: 30 }, roster: "all", labelIds: [], columnFilters: [] });

  // Edit opens Report settings inside the same card, above the toolbar, without any filter fields.
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  const settings = card.locator(".report-edit-settings");
  await expect(settings.getByLabel("Report name")).toHaveValue("Class attendance");
  await expect(settings.getByRole("combobox", { name: "Report type", exact: true })).toBeVisible();
  await expect(settings.getByRole("combobox", { name: "Visibility", exact: true })).toBeVisible();
  for (const name of ["Period", "Roster", "Meetings", "Membership", "Label matching"]) await expect(page.getByRole("combobox", { name, exact: true })).toHaveCount(0);
  await expect(page.getByRole("group", { name: "Filter records", exact: true })).toHaveCount(0);
  expect(await card.evaluate((element) => Boolean(element.querySelector(".report-edit-settings")!.compareDocumentPosition(element.querySelector(".report-results-toolbar")!) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
  await expect(card.locator(".report-control-actions").getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await expect(card.locator(".report-control-actions").getByText("Report actions", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(settings).toHaveCount(0);

  // Phone: funnels are hidden and + Filter covers every field. + Filter and Export share a row; Add column takes the next.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("button", { name: "Filter Member", exact: true })).toBeHidden();
  const row = await Promise.all([addFilter, card.locator(".report-results-toolbar > .report-menu > summary"), page.getByRole("button", { name: "Add column", exact: true })].map(async (locator) => (await locator.boundingBox())!));
  expect(Math.abs(row[0].y - row[1].y)).toBeLessThanOrEqual(2); expect(row[0].x).toBeLessThan(row[1].x);
  expect(row[2].y).toBeGreaterThanOrEqual(row[0].y + row[0].height); expect(row[2].width).toBeGreaterThan(300);
  await expectResponsiveFit(page, responsiveFit);
  await addFilter.click();
  await picker.getByRole("button", { name: "Member (text)", exact: true }).click();
  const memberDialog = page.getByRole("dialog", { name: "Filter Member" });
  const bounds = (await memberDialog.boundingBox())!;
  expect(bounds.x).toBeGreaterThanOrEqual(0); expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
  await memberDialog.getByLabel("Contains", { exact: true }).fill("Student B");
  await memberDialog.getByRole("button", { name: "Apply", exact: true }).click();
  const chip = page.locator(".report-filter-chip-group").filter({ hasText: "Member contains" });
  await expect(chip).toBeVisible();
  expect((await chip.boundingBox())!.width).toBeGreaterThan(300);
  await expect(table).not.toContainText("Test Student A");
  await expectResponsiveFit(page, responsiveFit);
});

test("an Admin unlinks the Discord role a retired label still holds, so the role can be linked again", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await useReferenceContext(page);
  const labelsPayload = { labels: [{ id: "frc-321", name: "FRC 321", active: 1, formulaEnabled: 0 }, { id: "old", name: "Old Club", active: 0, formulaEnabled: 0 }], history: [], periods: [], rules: [], meetingCounts: {}, today: "2026-09-22" };
  await page.route("**/settings/labels", (route) => route.continue()); await page.route((url) => url.pathname === "/labels", (route) => route.fulfill({ json: labelsPayload }));
  let linked = true; const unlinkRequests: string[] = [];
  await page.route("**/admin/integrations/discord/label-roles", (route) => route.fulfill({ json: { integrationAvailable: true, mappings: linked ? [{ labelId: "old", labelName: "Old Club", roleId: "723456789012345678", roleName: "Old Club Role", health: "retired" }] : [] } }));
  await page.route("**/admin/integrations/discord/label-roles/old", (route) => { unlinkRequests.push(route.request().method()); linked = false; return route.fulfill({ json: { unlinked: true } }); });
  await page.route("**/admin/integrations/discord/roles", (route) => route.fulfill({ json: { canManageRoles: true, roles: [{ id: "723456789012345678", name: "Old Club Role", manageable: true, ...(linked ? { labelId: "old", labelName: "Old Club" } : {}) }] } }));
  await page.goto("/settings/labels");
  // While the retired label holds the role, no active label can take it.
  await expect(page.locator(".labels-table").getByText("No roles left to link")).toBeVisible();
  await page.getByText("Retired labels (1)").click();
  const row = page.locator(".label-period-list li").filter({ hasText: "Old Club" });
  await expect(row).toContainText("Linked to Discord role Old Club Role");
  const unlink = row.getByRole("button", { name: "Unlink Old Club Role from Old Club" });
  await expect(unlink).toHaveText("Unlink role");
  expect((await unlink.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await expect(row.getByRole("button", { name: "Restore" })).toBeVisible();
  page.once("dialog", (dialog) => { expect(dialog.message()).toBe("Unlink Old Club from Old Club Role? Existing Discord role assignments will stay in place."); void dialog.accept(); });
  await unlink.click();
  await expect(page.getByRole("status").filter({ hasText: "Role unlinked. Existing Discord assignments were not changed." })).toBeVisible();
  expect(unlinkRequests).toEqual(["DELETE"]);
  await expect(row).not.toContainText("Linked to Discord role");
  await expect(row.getByRole("button", { name: /Unlink/ })).toHaveCount(0);
  await expect(row.getByRole("button", { name: "Restore" })).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Discord role for FRC 321" }).getByRole("option", { name: "Old Club Role" })).toBeAttached();
});

test("a two-way label's role sync queued by the scheduler shows as syncing or stuck, and View sync follows it",async ({ page }) => {
  await page.setViewportSize({ width: 1280,height: 800 });
  await useReferenceContext(page);
  const labelsPayload={ labels: [{ id: "label-a",name: "Test Label A",active: 1,formulaEnabled: 0 },{ id: "label-b",name: "Test Label B",active: 1,formulaEnabled: 0 }],history: [],periods: [],rules: [],meetingCounts: {},today: "2026-10-30" };
  await page.route("**/settings/labels",(route) => route.continue()); await page.route((url) => url.pathname==="/labels",(route) => route.fulfill({ json: labelsPayload }));
  const minutesAgo=(minutes: number) => new Date(Date.now()-minutes*60_000).toISOString();
  // Label A's job was queued by a two-way check a minute ago and is moving; label B's has done nothing for an hour.
  const mapping=(id: string,name: string,roleId: string,latestJob: Record<string,unknown>) => ({ labelId: id,labelName: name,roleId,roleName: `${name} Role`,health: "ready",syncState: "no_label_changes",syncDirection: "two_way",twoWayCheckedAt: minutesAgo(1),createdAt: "2026-09-23T00:00:00Z",latestJob });
  await page.route("**/admin/integrations/discord/label-roles",(route) => route.fulfill({ json: { integrationAvailable: true,mappings: [
    mapping("label-a","Test Label A","423456789012345678",{ id: "job-a",status: "pending",createdAt: minutesAgo(1),updatedAt: minutesAgo(0),total: 10,completed: 4,failed: 0 }),
    mapping("label-b","Test Label B","523456789012345678",{ id: "job-b",status: "pending",createdAt: minutesAgo(60),updatedAt: minutesAgo(0),total: 10,completed: 0,failed: 0 }),
  ] } }));
  await page.route("**/admin/integrations/discord/roles",(route) => route.fulfill({ json: { canManageRoles: true,roles: [] } }));
  const items=(completed: number) => Array.from({ length: 10 },(_,index) => ({ discordUserId: String(800000000000000000n+BigInt(index)),action: "add",status: index<completed ? "completed" : "pending",attempts: index<completed ? 1 : 0 }));
  let checks=0;
  await page.route("**/admin/integrations/discord/label-role-jobs/job-a",(route) => { checks+=1; const completed=Math.min(10,4+checks*3); return route.fulfill({ json: { id: "job-a",labelId: "label-a",status: completed===10 ? "completed" : "pending",updatedAt: minutesAgo(0),items: items(completed) } }); });
  await page.goto("/settings/labels");
  const rowA=page.getByRole("row").filter({ has: page.getByRole("rowheader",{ name: "Test Label A" }) });
  const rowB=page.getByRole("row").filter({ has: page.getByRole("rowheader",{ name: "Test Label B" }) });
  await expect(rowA.locator(".label-sync-text")).toHaveText("Syncing");
  await expect(rowA.getByRole("button",{ name: "Syncing…" })).toBeDisabled();
  await expect(rowA.getByRole("combobox",{ name: "Sync direction for Test Label A" })).toBeDisabled();
  await expect(rowA.getByRole("button",{ name: "Sync status for Test Label A: Syncing" })).toBeVisible();
  await expect(rowB.locator(".label-sync-text")).toHaveText("Sync stuck");
  await expect(rowB.getByRole("button",{ name: "Sync status for Test Label B: Sync stuck" })).toBeVisible();
  await expect(rowB.getByRole("note")).toHaveCount(0);
  await expect(rowB.getByRole("button",{ name: "View sync" })).toBeEnabled();
  // The open dialog refreshes until the job finishes.
  // Bring More into view first: the table scrolls sideways here, and a scroll closes an open menu.
  const moreA=rowA.getByRole("button",{ name: "More actions for Test Label A" });
  await moreA.scrollIntoViewIfNeeded(); await page.waitForTimeout(100); await moreA.click();
  await page.getByRole("menuitem",{ name: "View sync" }).click();
  const dialog=page.getByRole("dialog",{ name: "Sync: Test Label A" });
  await expect(dialog).toContainText("completed, ");
  await expect(dialog).toContainText("10 completed, 0 pending, 0 failed",{ timeout: 20_000 });
  await expect(dialog).toContainText("Sync completed");
  const finished=checks; await page.waitForTimeout(5_000); expect(checks).toBe(finished);
});

for(const view of [{ width: 1280,height: 900,theme: "dark" },{ width: 375,height: 812,theme: "light" }]) {
  test(`Discord users not on the roster is a collapsed Admin section of the Discord roles card at ${view.width}px in ${view.theme} mode`,async ({ page }) => {
    await page.setViewportSize({ width: view.width,height: view.height });
    await page.addInitScript((theme) => localStorage.setItem("lancerlogin-theme",theme),view.theme);
    // Debug mode stays off: the section does not depend on it.
    await useReferenceContext(page);
    const labelsPayload={ labels: ["a","b","c"].map((key) => ({ id: `label-${key}`,name: `Test Label ${key.toUpperCase()}`,active: 1,formulaEnabled: 0 })),history: [],periods: [],rules: [],meetingCounts: {},today: "2026-11-19" };
    const routeLabels=async () => { await page.route("**/settings/labels",(route) => route.continue()); await page.route((url) => url.pathname==="/labels",(route) => route.fulfill({ json: labelsPayload })); };
    await routeLabels();
    let integrationAvailable=true; let directions: Record<string,string>={ a: "two_way",b: "two_way",c: "to_discord" };
    await page.route("**/admin/integrations/discord/label-roles",(route) => route.fulfill({ json: { integrationAvailable,mappings: ["a","b","c"].map((key,index) => ({ labelId: `label-${key}`,labelName: `Test Label ${key.toUpperCase()}`,roleId: `10000000000000001${index}`,roleName: `test-role-${key}`,health: "ready",syncState: "no_label_changes",syncDirection: directions[key],twoWayCheckedAt: directions[key]==="two_way" ? "2026-11-19T15:40:00Z" : null,createdAt: "2026-11-01T00:00:00Z" })) } }));
    await page.route("**/admin/integrations/discord/roles",(route) => route.fulfill({ json: { canManageRoles: true,roles: ["a","b","c"].map((key,index) => ({ id: `10000000000000001${index}`,name: `test-role-${key}`,manageable: true,labelId: `label-${key}`,labelName: `Test Label ${key.toUpperCase()}` })) } }));
    const longName="test-user-with-a-very-long-discord-display-name-that-must-wrap-c";
    let users: Record<string,string[]>={ a: ["test-user-a","test-user-b"],b: [longName] }; let unmatchedRequests=0;
    await page.route("**/admin/integrations/discord/label-roles/unmatched",(route) => { unmatchedRequests+=1; return route.fulfill({ json: { labels: ["a","b"].map((key) => ({ labelId: `label-${key}`,labelName: `Test Label ${key.toUpperCase()}`,roleId: `role-${key}`,roleName: `test-role-${key}`,checkedAt: "2026-11-19T15:40:00Z",users: (users[key] ?? []).map((displayName,index) => ({ discordUserId: `10000000000000000${key==="a" ? index+1 : 3}`,displayName,seenAt: "2026-11-19T15:40:00Z" })) })) } }); });
    await page.goto("/settings/labels");

    // Collapsed even with users waiting; the count shows without opening it.
    const card=page.getByRole("region",{ name: "Discord roles",exact: true });
    const section=card.locator("details.settings-disclosure").filter({ hasText: "Discord users not on the roster" });
    const summary=section.locator("summary");
    await expect(summary).toHaveText("Discord users not on the roster 3");
    await expect(section).toHaveJSProperty("open",false);
    await expect(summary.locator(".status-pill")).toHaveAttribute("data-tone","warning");
    await expect(section.getByText("test-user-a")).toBeHidden();
    expect((await summary.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await expectResponsiveFit(page, responsiveFit);

    // Opened: each two-way label's users under a heading one level below the card's.
    await summary.click();
    await expect(section).toHaveJSProperty("open",true);
    await expect(section).toContainText("These people hold a two-way label's Discord role but aren't linked to anyone on the roster, so two-way sync leaves them alone. Pair them in Roster to sync their label.");
    await expect(section.getByRole("link",{ name: "Roster",exact: true })).toHaveAttribute("href","/roster");
    await expect(section.getByRole("heading",{ level: 3 })).toHaveText(["Test Label A · @test-role-a","Test Label B · @test-role-b"]);
    await expect(section.getByRole("listitem")).toHaveText(["test-user-a 100000000000000001","test-user-b 100000000000000002",`${longName} 100000000000000003`]);
    await expect(section.locator(".discord-unmatched-checked")).toHaveCount(2);
    const heading=await section.getByRole("heading",{ level: 3 }).first().evaluate((element) => { const style=getComputedStyle(element); const probe=document.createElement("span"); probe.style.cssText="font-family:var(--font-display);font-size:var(--text-body)"; element.closest(".app")!.append(probe); const expected=getComputedStyle(probe); const result={ margin: style.margin,size: style.fontSize,family: style.fontFamily,expectedSize: expected.fontSize,expectedFamily: expected.fontFamily }; probe.remove(); return result; });
    expect(heading.margin).toBe("0px"); expect(heading.size).toBe(heading.expectedSize); expect(heading.family).toBe(heading.expectedFamily);
    expect(await page.evaluate(() => document.documentElement.scrollWidth-document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    await expectResponsiveFit(page, responsiveFit);

    // Nobody unmatched: a quiet 0, still collapsed, with a line per label inside.
    users={}; await page.reload();
    await expect(summary).toHaveText("Discord users not on the roster 0");
    await expect(summary.locator(".status-pill")).toHaveAttribute("data-tone","neutral");
    await expect(section).toHaveJSProperty("open",false);
    await summary.click();
    await expect(section.locator(".discord-unmatched-label p")).toHaveText(["Everyone with @test-role-a is on the roster.","Everyone with @test-role-b is on the roster."]);
    await expect(section.getByRole("listitem")).toHaveCount(0);
    await expectResponsiveFit(page, responsiveFit);

    // Only a two-way label records unmatched users, so without one the section is gone and nothing is requested.
    const requested=unmatchedRequests; expect(requested).toBeGreaterThan(0);
    directions={ a: "to_discord",b: "to_discord",c: "to_discord" }; await page.reload();
    await expect(card).toContainText("3 labels are linked to Discord roles.");
    await expect(page.getByText("Discord users not on the roster")).toHaveCount(0);
    // Nor when Discord isn't enabled and verified.
    directions={ a: "two_way",b: "two_way",c: "to_discord" }; integrationAvailable=false; await page.reload();
    await expect(card).toContainText("Enable and verify Discord in Settings → Integrations");
    await expect(page.getByText("Discord users not on the roster")).toHaveCount(0);
    // An Operator never sees it, and their page never asks for the list.
    integrationAvailable=true; users={ a: ["test-user-a"] };
    await useReferenceContext(page,"operator"); await routeLabels(); await page.reload();
    await expect(page.getByRole("region",{ name: "Discord roles",exact: true })).toContainText("3 labels are linked to Discord roles.");
    await expect(page.getByText("Discord users not on the roster")).toHaveCount(0);
    expect(unmatchedRequests).toBe(requested);
  });
}

/** A Leaderboard whose attendance baseline is `baseline`. Like the API, it rejects From after To. Returns each request's query. */
async function useLeaderboardBaseline(page: Page, role: Role, baseline: string, today = "2026-09-22") {
  await useReferenceContext(page, role);
  await page.route("**/reports/catalog", (route) => route.fulfill({ json: { datasets: [attendanceDataset], columns: reportColumns, labels: [{ id: "mentor", name: "Mentor", active: 1 }], reportFilters: [], baseline, today, timeZone: "UTC", defaultDefinition: defaultReportDefinition, role, attendanceAvailable: true } }));
  const queries: URLSearchParams[] = [];
  await page.route("**/reports/leaderboard?*", (route) => {
    const query = new URL(route.request().url()).searchParams; queries.push(query);
    const from = query.get("from"), to = query.get("to");
    if (from && to && from > to) return route.fulfill({ status: 400, json: { error: "Report dates must be valid and in order" } });
    const data = referenceAttendanceReport(from ?? undefined);
    return route.fulfill({ json: { ...data, baseline, today, pagination: { page: 1, pageSize: 25, totalRows: data.members.length, totalPages: 1, rangeStart: data.members.length ? 1 : 0, rangeEnd: data.members.length }, insights: { policyAlerts: [], trend: data.meetings.map((meeting) => ({ meetingId: meeting.id, title: meeting.title, startsAt: meeting.startsAt, rate: 50 })) } } });
  });
  return queries;
}
/** Lets React finish the effects of the last change, so a request it would send has been sent. */
const settle = (page: Page) => page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
/** Saves the page at 1280 and 375 px wide, checks nothing is cut off on the phone, then returns to 1280. */
async function captureLeaderboardState(page: Page, name: string) {
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 900 });
    if (width === 375) await expectResponsiveFit(page, { controls: ".report-filters input, .report-filters select, .report-filters .inline-messages, .report-filters .report-field-help", scrollers: ".report-tabs" });
    await page.screenshot({ path: test.info().outputPath(`${name}-${width}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 1280, height: 900 });
}
const rawDatesError = "Report dates must be valid and in order";

for (const role of ["admin", "operator"] as const) {
  test(`an Overview To date typed before the attendance baseline is explained to an ${role === "admin" ? "Admin" : "Operator"} without a request`, async ({ page }) => {
    const baseline = "2026-08-24";
    const queries = await useLeaderboardBaseline(page, role, baseline);
    const requests: string[] = [];
    page.on("request", (request) => { if (/\/reports\/leaderboard|\/discord\/contests/.test(request.url())) requests.push(request.url()); });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/reports");
    const board = page.getByRole("table", { name: "Attendance overview" });
    const controls = page.locator(".report-filters");
    const to = page.getByLabel("To", { exact: true });
    await expect(board).toContainText("Avery Stone");
    await expect(page.getByRole("combobox", { name: "Reporting period", exact: true }).locator("option:checked")).toHaveText(`Attendance baseline (${baseline})`);
    await expect(page.getByLabel("From", { exact: true })).toHaveValue(baseline);
    await expect(page.getByLabel("From", { exact: true })).toBeDisabled();

    // Prevent: the picker's earliest day is the baseline, and a help line under the controls says why.
    await expect(to).toHaveAttribute("min", baseline);
    const help = controls.locator("#leaderboard-to-help");
    await expect(help).toHaveText(`The Overview counts attendance from ${baseline}, the attendance baseline, so To can't be earlier than that.`);
    await expect(help).toHaveClass("report-field-help");
    await expect(to).toHaveAttribute("aria-describedby", "leaderboard-to-help");
    await expect(to).not.toHaveAttribute("aria-invalid", /.*/);
    await captureLeaderboardState(page, `leaderboard-baseline-help-${role}`);

    // Explain: a date typed past the picker's limit sends nothing, empties the results and says what to do.
    await settle(page);
    const sentBefore = requests.length;
    if (role === "admin") await to.pressSequentially("08012026"); else await to.fill("2026-08-01");
    await expect(to).toHaveValue("2026-08-01");
    const note = controls.locator("#leaderboard-period-note");
    await expect(note).toHaveText(role === "admin"
      ? `No attendance to show: the To date, 2026-08-01, is before the attendance baseline, ${baseline}. Choose a later To date, or change the Attendance reporting start date (operational baseline) in Settings > Modules > Attendance > Meeting configuration.`
      : `No attendance to show: the To date, 2026-08-01, is before the attendance baseline, ${baseline}. Choose a later To date, or ask an Admin to change the Attendance reporting start date (operational baseline).`);
    await expect(note).toHaveClass("inline-messages warning");
    await expect(note).toHaveAttribute("role", "status");
    if (role === "admin") await expect(note.getByRole("link", { name: "Settings > Modules > Attendance > Meeting configuration", exact: true })).toHaveAttribute("href", "/settings/configuration");
    else await expect(note.getByRole("link")).toHaveCount(0);
    await expect(to).toHaveAttribute("aria-invalid", "true");
    await expect(to).toHaveAttribute("aria-describedby", "leaderboard-period-note");
    await expect(to).toHaveAttribute("min", baseline);
    if (role === "admin") await expect(to).toBeFocused();
    await expect(help).toHaveCount(0);
    await expect(board).not.toContainText("Avery Stone");
    await expect(board.locator(".empty-state")).toHaveText("No attendance records match these filters.");
    await expect(page.locator(".trend-card .empty-state")).toHaveText("No completed meetings match these filters.");
    await expect(page.locator(".trend-chart")).toHaveCount(0);
    await expect(controls.locator(".report-filter-heading .ui-status")).toHaveText("0 members");
    await expect(page.locator(".leaderboard-card .report-pagination > span")).toHaveText("0 rows");
    await expect(page.getByText(rawDatesError)).toHaveCount(0);
    await expect(page.getByText("Loading overview…", { exact: true })).toHaveCount(0);
    await settle(page);
    expect(requests.slice(sentBefore)).toEqual([]);
    expect(queries.filter((query) => (query.get("to") ?? "9999") < baseline)).toEqual([]);
    const style = await note.evaluate((element) => { const value = getComputedStyle(element); return { color: value.color, border: value.borderTopColor, background: value.backgroundColor }; });
    expect(style.color).toBe(style.border);
    expect(style.background).not.toBe("rgba(0, 0, 0, 0)");
    await captureLeaderboardState(page, `leaderboard-to-before-baseline-${role}`);

    // A To date on or after the baseline asks again and brings the results and the help line back.
    await to.fill(baseline);
    await expect(board).toContainText("Avery Stone");
    await expect(note).toHaveCount(0);
    await expect(help).toBeVisible();
    await expect(to).not.toHaveAttribute("aria-invalid", /.*/);
    await expect.poll(() => queries.some((query) => query.get("from") === baseline && query.get("to") === baseline)).toBe(true);
    expect(queries.filter((query) => (query.get("to") ?? "9999") < baseline)).toEqual([]);
  });
}

test("Overview fixed dates with From after To are explained without a request, and a rejection that still arrives is reworded", async ({ page }) => {
  const queries = await useLeaderboardBaseline(page, "admin", "2026-08-24");
  await page.route("**/reports/leaderboard?*", (route) => new URL(route.request().url()).searchParams.get("to") === "2026-12-31" ? route.fulfill({ status: 400, json: { error: rawDatesError } }) : route.fallback());
  const requests: string[] = [];
  page.on("request", (request) => { if (/\/reports\/leaderboard|\/discord\/contests/.test(request.url())) requests.push(request.url()); });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/reports");
  const board = page.getByRole("table", { name: "Attendance overview" });
  const from = page.getByLabel("From", { exact: true }), to = page.getByLabel("To", { exact: true });
  const note = page.locator(".report-filters #leaderboard-period-note");
  await expect(board).toContainText("Avery Stone");
  await page.getByRole("combobox", { name: "Reporting period", exact: true }).selectOption("custom");
  await expect(from).toBeEnabled();
  await expect(page.locator("#leaderboard-to-help")).toHaveCount(0);
  await expect(to).not.toHaveAttribute("min", /.*/);
  await expect(from).not.toHaveAttribute("max", /.*/);
  await from.fill("2026-08-10");
  await expect(to).toHaveAttribute("min", "2026-08-10");
  await expect.poll(() => queries.some((query) => query.get("from") === "2026-08-10" && !query.get("to"))).toBe(true);
  await expect(board).toContainText("Avery Stone");
  await settle(page);
  const sentBefore = requests.length;

  await to.fill("2026-08-01");
  await expect(note).toHaveText("Choose an end date on or after the start date.");
  await expect(note).toHaveClass("inline-messages error");
  await expect(note).toHaveAttribute("role", "alert");
  for (const field of [from, to]) { await expect(field).toHaveAttribute("aria-invalid", "true"); await expect(field).toHaveAttribute("aria-describedby", "leaderboard-period-note"); }
  await expect(to).toHaveAttribute("min", "2026-08-10");
  await expect(from).toHaveAttribute("max", "2026-08-01");
  await expect(board).not.toContainText("Avery Stone");
  await expect(board.locator(".empty-state")).toHaveText("No attendance records match these filters.");
  await expect(page.locator(".trend-card .empty-state")).toHaveText("No completed meetings match these filters.");
  await expect(page.locator(".report-filters .report-filter-heading .ui-status")).toHaveText("0 members");
  await expect(page.getByText(rawDatesError)).toHaveCount(0);
  await settle(page);
  expect(requests.slice(sentBefore)).toEqual([]);
  await captureLeaderboardState(page, "leaderboard-from-after-to");

  // Dates in order ask again; equal dates are in order.
  await to.fill("2026-08-10");
  await expect(note).toHaveCount(0);
  await expect(board).toContainText("Avery Stone");
  await expect.poll(() => queries.some((query) => query.get("from") === "2026-08-10" && query.get("to") === "2026-08-10")).toBe(true);
  expect(queries.filter((query) => query.get("from") && query.get("to") && query.get("from")! > query.get("to")!)).toEqual([]);

  // The API still validates. If it rejects dates the page let through, the page says so in its own words.
  await to.fill("2026-12-31");
  await expect(page.locator("main p.setup-status")).toHaveText("These dates can't be used. Check that From is on or before To, then try again.");
  await expect(page.getByText(rawDatesError)).toHaveCount(0);
});

test("Last month under a started baseline fills both Overview dates in order and requests them", async ({ page }) => {
  const queries = await useLeaderboardBaseline(page, "admin", "2026-08-24", "2026-11-30");
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/reports");
  const board = page.getByRole("table", { name: "Attendance overview" });
  const period = page.getByRole("combobox", { name: "Reporting period", exact: true });
  const from = page.getByLabel("From", { exact: true }), to = page.getByLabel("To", { exact: true });
  await expect(board).toContainText("Avery Stone");
  await period.selectOption("last_month");
  await expect(from).toHaveValue("2026-10-01");
  await expect(to).toHaveValue("2026-10-31");
  await expect.poll(() => queries.some((query) => query.get("from") === "2026-10-01" && query.get("to") === "2026-10-31")).toBe(true);
  await expect(page.locator("#leaderboard-period-note")).toHaveCount(0);
  await expect(page.locator("#leaderboard-to-help")).toHaveCount(0);
  await expect(period.locator("option:checked")).toHaveText("Last month");
  // Back on the baseline, leaving Last month clears its dates as before, and the help line returns.
  await period.selectOption("baseline");
  await expect(from).toHaveValue("2026-08-24");
  await expect(to).toHaveValue("");
  await expect(page.locator("#leaderboard-period-note")).toHaveCount(0);
  await expect(page.locator("#leaderboard-to-help")).toBeVisible();
  await expect(board).toContainText("Avery Stone");
  expect(queries.filter((query) => query.get("from") && query.get("to") && query.get("from")! > query.get("to")!)).toEqual([]);
});

test("a baseline after today stays a disabled Overview choice, so any To date is requested with no From", async ({ page }) => {
  const queries = await useLeaderboardBaseline(page, "admin", "2027-01-04");
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/reports");
  const board = page.getByRole("table", { name: "Attendance overview" });
  const period = page.getByRole("combobox", { name: "Reporting period", exact: true });
  const from = page.getByLabel("From", { exact: true }), to = page.getByLabel("To", { exact: true });
  await expect(board).toContainText("Avery Stone");
  await expect(period.locator("option:checked")).toHaveText("All history / fixed dates");
  await expect(period.locator("option").first()).toHaveText("Attendance baseline (2027-01-04, not started)");
  await expect(period.locator("option").first()).toHaveJSProperty("disabled", true);
  await expect(from).toBeEnabled();
  await expect(from).toHaveValue("");
  await expect(to).not.toHaveAttribute("min", /.*/);
  await expect(page.locator("#leaderboard-to-help")).toHaveCount(0);
  await to.fill("2026-08-01");
  await expect.poll(() => queries.some((query) => !query.get("from") && query.get("to") === "2026-08-01")).toBe(true);
  await expect(board).toContainText("Avery Stone");
  await expect(page.locator("#leaderboard-period-note")).toHaveCount(0);
  await expect(to).not.toHaveAttribute("aria-invalid", /.*/);
  await expect(page.getByText(rawDatesError)).toHaveCount(0);
  await captureLeaderboardState(page, "leaderboard-baseline-not-started");
});

test("a saved report's period chip is a standard-height button at 1280 and 375 px", async ({ page }) => {
  await useReferenceContext(page);
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/reports/view/class-report");
    await expect(page.getByRole("table", { name: /Report results/ })).toContainText("Avery Stone");
    const chip = page.getByRole("button", { name: /^Report period:/ });
    const sizes = await chip.evaluate((element) => {
      const edit = element.closest(".report-builder-heading")!.querySelector<HTMLElement>(".report-builder-heading-actions button.report-icon-button")!;
      return { chip: element.getBoundingClientRect().height, edit: edit.getBoundingClientRect().height, control: 2.75 * parseFloat(getComputedStyle(document.documentElement).fontSize), minHeight: parseFloat(getComputedStyle(element).minHeight) };
    });
    test.info().annotations.push({ type: `period chip at ${width}px`, description: JSON.stringify(sizes) });
    expect(sizes.chip, `period chip height at ${width}px`).toBeGreaterThanOrEqual(44);
    expect(sizes.minHeight).toBeCloseTo(sizes.control, 1);
    expect(sizes.chip).toBeCloseTo(sizes.edit, 1);
    await expectResponsiveFit(page, { controls: ".report-builder-heading button, .report-builder-heading summary", scrollers: ".report-tabs" });
    await page.screenshot({ path: test.info().outputPath(`saved-report-tap-targets-${width}.png`), fullPage: true });
    // The chip still opens the period.
    await chip.click();
    await expect(page.getByRole("combobox", { name: "Period", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
  }
});

test("a column's funnel keeps its size with a 44 px tap area that leaves the column name button and the header layout alone", async ({ page }) => {
  await useReferenceContext(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/reports/view/class-report");
  const table = page.getByRole("table", { name: /Report results/ });
  await expect(table).toContainText("Avery Stone");
  const measure = () => page.locator(".editable-report-table").evaluate((element) => {
    const rect = (node: Element) => { const box = node.getBoundingClientRect(); return { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height }; };
    const root = parseFloat(getComputedStyle(document.documentElement).fontSize);
    const hit = (x: number, y: number) => document.elementFromPoint(x, y);
    const headers = Array.from(element.querySelectorAll("thead th"));
    return {
      root, rowHeight: rect(element.querySelector("thead tr")!).height, tableWidth: rect(element).width, widths: headers.map((th) => rect(th).width),
      funnels: headers.flatMap((th) => {
        const funnel = th.querySelector<HTMLElement>(".report-column-filter-button"); if (!funnel) return [];
        const trigger = th.querySelector<HTMLElement>(".report-column-trigger")!; const tip = th.querySelector<HTMLElement>(".info-tip-button");
        const box = rect(funnel), name = rect(trigger), after = getComputedStyle(funnel, "::after"), style = getComputedStyle(funnel);
        const left = box.left + parseFloat(style.borderLeftWidth) + parseFloat(after.left), top = box.top + parseFloat(style.borderTopWidth) + parseFloat(after.top);
        const area = { left, top, right: left + parseFloat(after.width), bottom: top + parseFloat(after.height), width: parseFloat(after.width), height: parseFloat(after.height) };
        const middleX = (area.left + area.right) / 2, middleY = (area.top + area.bottom) / 2;
        const edges = [[area.left + 1, area.top + 1], [area.right - 1, area.top + 1], [area.left + 1, area.bottom - 1], [area.right - 1, area.bottom - 1], [area.left + 1, middleY], [area.right - 1, middleY], [middleX, area.top + 1], [middleX, area.bottom - 1], [middleX, middleY]];
        return [{
          label: funnel.getAttribute("aria-label")!, column: trigger.getAttribute("aria-label")!, box, name, area, lastInHeader: funnel.matches(":last-child"), cell: rect(th),
          edgesHitFunnel: edges.every(([x, y]) => hit(x!, y!) === funnel || funnel.contains(hit(x!, y!))),
          // The column name button's corners are rounded, so its right edge is probed between them.
          nameKeepsItsEdge: [0.25, 0.5, 0.75].every((part) => trigger.contains(hit(name.right - 1, name.top + name.height * part))),
          tip: tip ? { box: rect(tip), keepsItsEdge: tip.contains(hit(rect(tip).left + 1, (rect(tip).top + rect(tip).bottom) / 2)) } : null,
        }];
      }),
    };
  });
  const built = await measure();
  expect(built.funnels.length).toBeGreaterThanOrEqual(3);
  const control = 2.75 * built.root;
  for (const funnel of built.funnels) {
    // The look: a 2rem square. The tap area: the standard control size, with or without an info tip after the funnel.
    expect(funnel.box.width, funnel.label).toBeCloseTo(2 * built.root, 1); expect(funnel.box.height, funnel.label).toBeCloseTo(2 * built.root, 1);
    expect(funnel.area.height, funnel.label).toBeGreaterThanOrEqual(44); expect(funnel.area.height, funnel.label).toBeCloseTo(control, 1);
    expect(funnel.area.width, funnel.label).toBeGreaterThanOrEqual(44); expect(funnel.area.width, funnel.label).toBeCloseTo(control, 1);
    expect(funnel.area.left, funnel.label).toBeGreaterThanOrEqual(funnel.name.right - 0.05);
    expect(funnel.area.right, funnel.label).toBeLessThanOrEqual(funnel.cell.right + 0.05);
    expect(funnel.area.top, funnel.label).toBeGreaterThanOrEqual(funnel.cell.top - 0.05); expect(funnel.area.bottom, funnel.label).toBeLessThanOrEqual(funnel.cell.bottom + 0.05);
    if (funnel.tip) { expect(funnel.area.right, funnel.label).toBeLessThanOrEqual(funnel.tip.box.left + 0.05); expect(funnel.tip.keepsItsEdge, funnel.label).toBe(true); expect(funnel.tip.box.width, funnel.label).toBeCloseTo(control, 1); expect(funnel.tip.box.right, funnel.label).toBeLessThanOrEqual(funnel.cell.right + 0.05); }
    expect(funnel.edgesHitFunnel, funnel.label).toBe(true);
    expect(funnel.nameKeepsItsEdge, funnel.label).toBe(true);
  }
  expect(built.funnels.some((funnel) => funnel.tip)).toBe(true);
  expect(built.funnels.some((funnel) => funnel.lastInHeader)).toBe(true);
  test.info().annotations.push({ type: "funnel sizes", description: JSON.stringify(built.funnels.map((funnel) => ({ label: funnel.label, button: [funnel.box.width, funnel.box.height], area: [funnel.area.width, funnel.area.height], gapToName: funnel.area.left - funnel.name.right }))) });

  // Real clicks: each corner of the area opens that column's filter, and the column name's last pixel still opens its menu.
  for (const funnel of built.funnels) {
    const filter = page.getByRole("dialog", { name: funnel.label, exact: true });
    for (const [x, y] of [[funnel.area.left + 1, funnel.area.top + 1], [funnel.area.right - 1, funnel.area.bottom - 1], [funnel.area.left + 1, funnel.area.bottom - 1], [funnel.area.right - 1, funnel.area.top + 1]]) {
      await page.mouse.click(x!, y!);
      await expect(filter, `${funnel.label} at ${x},${y}`).toBeVisible();
      await expect(page.getByRole("button", { name: funnel.label, exact: true })).toHaveAttribute("aria-expanded", "true");
      await page.keyboard.press("Escape");
      await expect(filter).toHaveCount(0);
    }
    const options = page.getByRole("dialog", { name: `${funnel.label.replace(/^Filter /, "")} options`, exact: true });
    await page.mouse.click(funnel.name.right - 1, (funnel.name.top + funnel.name.bottom) / 2);
    await expect(options, funnel.column).toBeVisible();
    await expect(filter).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(options).toHaveCount(0);
  }
  // The column menu still sorts.
  await page.getByRole("button", { name: "Overall rate column options", exact: true }).click();
  await page.getByRole("dialog", { name: "Overall rate options", exact: true }).getByRole("button", { name: "Descending", exact: true }).click();
  await expect(table.locator('th[aria-sort="descending"]')).toContainText("Overall rate");
  await expect(table.locator("tbody tr").first()).toContainText("Avery Stone");
  const sorted = await measure();

  // Without the tap area, and without the space before an info tip and the padding it comes out of, the header measures
  // the same: the tap area adds no height or width.
  await page.addStyleTag({ content: ".app button.report-column-filter-button { position: static !important; margin-inline-end: 0 !important; } .app button.report-column-filter-button::after { content: none !important; } .report-results .editable-report-table th { padding-inline-end: var(--space-2) !important; }" });
  const plain = await measure();
  expect(sorted.rowHeight).toBe(plain.rowHeight);
  expect(sorted.widths).toEqual(plain.widths);
  expect(sorted.tableWidth).toBe(plain.tableWidth);
  test.info().annotations.push({ type: "header layout", description: JSON.stringify({ rowHeight: sorted.rowHeight, widths: sorted.widths, withoutTapArea: { rowHeight: plain.rowHeight, widths: plain.widths } }) });

  // On a phone the funnel stays hidden, as before.
  await page.setViewportSize({ width: 375, height: 900 });
  await expect(page.locator(".report-column-filter-button").first()).toBeHidden();
});

test("a report tab's × asks before unpinning, Cancel and Escape keep it, and nothing is deleted", async ({ page }) => {
  await useReferenceContext(page);
  const writes: string[] = [];
  page.on("request", request => { if (/\/reports\/(tabs|views\/)/.test(request.url()) && ["PUT", "DELETE"].includes(request.method())) writes.push(`${request.method()} ${new URL(request.url()).pathname}`); });
  await page.goto("/reports");
  const tabs = page.getByRole("navigation", { name: "Report pages" });
  const close = tabs.getByRole("button", { name: "Unpin Class attendance", exact: true });
  await close.click();
  const dialog = page.getByRole("alertdialog", { name: "Unpin Class attendance?" });
  await expect(dialog).toContainText("The report stays saved for everyone who can access it, and you can open or pin it again from Browse reports.");
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(close).toBeFocused();
  // Keyboard: Enter opens, Escape cancels back to the ×, then Tab and Enter confirm.
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(close).toBeFocused();
  expect(writes).toEqual([]);
  await page.keyboard.press("Enter");
  // Tab moves on from Cancel only once the dialog has opened and taken focus.
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: "Unpin report" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(close).toHaveCount(0);
  await expect(page.locator(".report-browser > summary")).toBeFocused();
  expect(writes).toEqual(["PUT /reports/tabs"]);
  await page.keyboard.press("Enter");
  await expect(page.locator(".report-browser-popover").getByRole("button", { name: "Class attendance shared", exact: true })).toBeVisible();
});
