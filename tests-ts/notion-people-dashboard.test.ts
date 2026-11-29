// Settings > Integrations > Notion > People matching, without a browser: the words for each state of the sync (queued,
// running with its phase, waiting, finished, failed), the counts, and the rule that everything Notion or the server
// supplies is rendered as text, never as HTML, and that only a Notion https link becomes a link. Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  isNotionPeopleStatus, notionBindingKey, NotionPeopleOverview, notionPeopleNeedsAdoption, notionPeopleReady, notionPeopleBusy, notionPeopleCountRows, notionPeopleErrorLine, notionPeopleErrorText, notionPeoplePath, notionPeoplePill, notionPeopleProblemText,
  notionPeopleSummaryText, notionPeopleSyncLine, type NotionPeopleStatus,
} from "../apps/dashboard/src/notion-people-model.ts";

const time = (value: string | null) => value ? `<${value}>` : "";
const base: NotionPeopleStatus = {
  settings: { enabled: true, dryRun: false, syncHour: 2, revision: 3 }, problem: null, rejectedAt: null, verifiedAt: "2026-11-27T10:00:00.000Z",
  databases: { people: { name: "Test People", link: "https://www.notion.so/33333333333343338333333333333333", verified: true }, task: null },
  needsAccountViewUrl: "https://www.notion.so/test-workspace/view?v=1",
  counts: { activeMembers: 42, matched: 30, unmatched: 9, ambiguous: 1, noMemberId: 2, suggested: 4 },
  sync: { state: "idle", phase: null, requestedAt: null, startedAt: "2026-11-27T10:00:00.000Z", finishedAt: "2026-11-27T10:02:00.000Z", nextDueAt: "2026-11-28T10:00:00.000Z", lastError: null, failedAt: null, failures: 0,
    summary: { created: 2, updated: 1, unticked: 0, suggested: 1, dryRun: false, planned: null, writes: 4 } },
};
const withSync = (sync: Partial<NotionPeopleStatus["sync"]>): NotionPeopleStatus => ({ ...base, sync: { ...base.sync, ...sync } });
const render = (status: NotionPeopleStatus) => renderToStaticMarkup(createElement(NotionPeopleOverview, { status, time }));

test("the panel says where the sync is: queued, running with what it is doing, waiting, finished, or never run", () => {
  assert.equal(notionPeoplePath, "/admin/integrations/notion/people");
  assert.deepEqual(notionPeopleSyncLine(withSync({ state: "queued", requestedAt: "2026-11-27T11:00:00.000Z" }).sync, time), { tone: "neutral", text: "Sync queued. It usually starts within a few seconds, and within five minutes at most." });
  const running = (phase: NotionPeopleStatus["sync"]["phase"]) => notionPeopleSyncLine(withSync({ state: "running", phase }).sync, time).text;
  assert.equal(running("read"), "Syncing now: reading the People database. A large roster takes a few minutes.");
  assert.equal(running("write"), "Syncing now: updating People rows. A large roster takes a few minutes.");
  assert.equal(running("scan"), "Syncing now: reading the task database. A large roster takes a few minutes.");
  assert.equal(running("suggest"), "Syncing now: writing suggested accounts. A large roster takes a few minutes.");
  assert.deepEqual(notionPeopleSyncLine(withSync({ state: "waiting", phase: "write", nextDueAt: "2026-11-27T11:05:00.000Z" }).sync, time), { tone: "warning", text: "The sync is part-way (updating People rows) and waiting until <2026-11-27T11:05:00.000Z>." });
  assert.equal(notionPeopleSyncLine(base.sync, time).text, "Last sync finished <2026-11-27T10:02:00.000Z>. It added 2 rows, updated 1, unticked 0 and suggested 1 account.");
  assert.equal(notionPeopleSyncLine(withSync({ finishedAt: null, summary: null }).sync, time).text, "No sync has finished yet.");
  // A queued or running sync is what the section keeps looking at; a waiting or idle one is not.
  assert.deepEqual((["queued", "running", "waiting", "idle"] as const).map((state) => notionPeopleBusy(withSync({ state }))), [true, true, false, false]);
  assert.equal(notionPeopleBusy(undefined), false);
  // The section polls while busy, and the Sync button is held meanwhile.
  const source = readFileSync(new URL("../apps/dashboard/src/notion-people-settings.tsx", import.meta.url), "utf8");
  assert.match(source, /window\.setInterval\(\(\) => \{ void load\(false\); \}, pollMs\)/);
  assert.match(source, /disabled=\{working \|\| !canSync \|\| notionPeopleBusy\(status\)\}/);
});

test("a finished run reads as what it did, or in dry-run as what it would do, with why anything was left undone", () => {
  assert.equal(notionPeopleSummaryText(null), "");
  assert.equal(notionPeopleSummaryText({ created: 1, updated: 0, unticked: 2, suggested: 3, dryRun: false, planned: null, writes: 6 }), "It added 1 row, updated 0, unticked 2 and suggested 3 accounts.");
  assert.equal(notionPeopleSummaryText({ created: 0, updated: 0, unticked: 0, suggested: 0, dryRun: true, planned: { created: 5, updated: 1, unticked: 0, suggested: 1 }, writes: 0 }),
    "Dry-run: it would add 5 rows, update 1, untick 0 and suggest 1 account. Nothing was written to Notion.");
  assert.equal(notionPeopleSummaryText({ created: 1, updated: 0, unticked: 0, suggested: 0, dryRun: false, planned: null, writes: 3, rejected: 2, codes: ["write_rejected_notion_400"] }),
    "It added 1 row, updated 0, unticked 0 and suggested 0 accounts. Notion rejected 2 writes for single rows, which were skipped; the next sync tries them again.");
  assert.equal(notionPeopleSummaryText({ created: 0, updated: 0, unticked: 0, suggested: 0, dryRun: false, planned: null, writes: 0, skipped: 1, codes: ["member_id_too_long", "roster_truncated"] }),
    "It added 0 rows, updated 0, unticked 0 and suggested 0 accounts. 1 member with a member ID longer than 200 characters got no row. The roster has 500 or more active members, so no row was unticked.");
});

test("the last failure stays on the panel in words until a run finishes, with when it tries again", () => {
  assert.equal(notionPeopleErrorLine(base.sync, time), undefined);
  assert.deepEqual(notionPeopleErrorLine(withSync({ lastError: "notion_403", failedAt: "2026-11-27T11:00:00.000Z", nextDueAt: "2026-11-27T11:05:00.000Z", failures: 1 }).sync, time),
    { tone: "warning", text: "The sync stopped on <2026-11-27T11:00:00.000Z>: Notion refused the request: the integration lacks access or a capability. It tries again <2026-11-27T11:05:00.000Z>, or when you select Sync people now." });
  // While a run is part-way the retry time belongs to the progress line, not to the error.
  assert.equal(notionPeopleErrorLine(withSync({ state: "waiting", phase: "write", lastError: "notion_429", nextDueAt: "2026-11-27T11:05:00.000Z" }).sync, time)!.text, "The sync stopped: Notion asked LancerLogin to slow down.");
  for (const [code, words] of [["internal_error", /could not save its progress/], ["core_400", /refused one of the sync's own requests/], ["interrupted", /interrupted before it finished/], ["scheduler_budget", /background scheduler/],
    ["notion_503", /problem of its own/], ["notion_401", /rejected the saved token/], ["delivery_paused", /delivery is stopped/]] as const) assert.match(notionPeopleErrorText(code), words);
  assert.equal(notionPeopleErrorText("something_new"), "an unexpected problem (something_new)");
});

test("the state pill, the problem to fix first and the counts", () => {
  assert.deepEqual(notionPeoplePill({ settings: { ...base.settings, enabled: false } }), { tone: "neutral", text: "Off" });
  assert.deepEqual(notionPeoplePill({ settings: { ...base.settings, dryRun: true } }), { tone: "warning", text: "On, dry-run" });
  assert.deepEqual(notionPeoplePill(base), { tone: "success", text: "On" });
  assert.equal(notionPeopleProblemText(base, time), undefined);
  for (const [problem, words] of [["notion_not_configured", /Save the Notion integration token/], ["notion_unreadable", /can't be read/], ["notion_disabled", /turned off/], ["people_unbound", /Choose the People database/],
    ["not_verified", /checked as soon as every People column is matched, or select Verify databases/], ["something_else", /can't use Notion yet/]] as const) assert.match(notionPeopleProblemText({ problem, rejectedAt: null }, time)!, words);
  assert.equal(notionPeopleProblemText({ problem: "notion_token_rejected", rejectedAt: "2026-11-27T11:00:00.000Z" }, time), "Notion rejected the saved token on <2026-11-27T11:00:00.000Z>. Save a new token above.");
  assert.match(notionPeopleProblemText({ problem: "notion_access_lost", rejectedAt: null }, time)!, /^Notion refused access to the People database\. In Notion, add the integration/);
  assert.deepEqual(notionPeopleCountRows(base.counts).map((row) => [row.label, row.value]), [["Active members", 42], ["Matched to a Notion account", 30], ["No Notion account yet", 9], ["Two People rows for one member ID", 1], ["No member ID in the roster", 2], ["Suggested accounts to confirm", 4]]);
  assert.equal(isNotionPeopleStatus(base), true);
  // The Notion card's own status, an error body and nothing at all are not a people matching status.
  for (const other of [{ saved: true, bindings: [] }, { error: "Not found" }, null, "text", { settings: {}, counts: {}, sync: {}, databases: {} }]) assert.equal(isNotionPeopleStatus(other), false);
});

test("the databases verify by themselves once People's columns are matched, and an upgraded installation adopts the columns it uses first", () => {
  const people = { id: "people", bound: true, dataSourceId: "a3333333-3333-4333-8333-333333333333", columns: [{}], matches: { name: { propertyId: "title" }, memberId: { propertyId: "mb%3Aid" } } };
  const task = { id: "task", bound: false, dataSourceId: null, columns: null, matches: null };
  assert.equal(notionPeopleReady([people, task]), true, "the optional task database need not be chosen");
  assert.equal(notionPeopleReady([{ ...people, matches: null }, task]), false, "People's columns not matched yet");
  assert.equal(notionPeopleReady([{ ...people, bound: false, matches: null }, task]), false);
  assert.equal(notionPeopleReady([{ ...people, columns: null, matches: null }]), true, "a People binding without columns is ready once chosen");
  // A new match or another database changes the key, so the status is read again and the check runs once more.
  assert.equal(notionBindingKey(people), "people:a3333333-3333-4333-8333-333333333333:memberId=mb%3Aid,name=title");
  assert.notEqual(notionBindingKey({ ...people, matches: { ...people.matches, memberId: { propertyId: "new" } } }), notionBindingKey(people));
  assert.equal(notionBindingKey(task), "task::");
  // Verified before Core kept matches: adopt once; never for a database that was never verified or already has matches.
  assert.equal(notionPeopleNeedsAdoption([{ ...people, matches: null }], "2026-11-27T10:00:00.000Z"), true);
  assert.equal(notionPeopleNeedsAdoption([{ ...people, matches: null }], null), false);
  assert.equal(notionPeopleNeedsAdoption([people], "2026-11-27T10:00:00.000Z"), false);
  // The section wires them up: the check runs once per change, and the People table waits for the adoption.
  const source = readFileSync(new URL("../apps/dashboard/src/notion-people-settings.tsx", import.meta.url), "utf8");
  assert.match(source, /if \(!usable \|\| !ready \|\| status\?\.problem !== "not_verified" \|\| busy \|\| verifiedFor\.current === chosen\) return;/);
  assert.match(source, /holding && binding\.id === "people" \?/);
  assert.equal(source.includes("The People database needs these properties"), false, "the fixed list of names is gone");
});

test("hostile text from Notion or the server is rendered as text, and only a Notion https link becomes a link", () => {
  const markup = "<img src=x onerror=alert(1)><script>alert(2)</script>";
  const hostile: NotionPeopleStatus = {
    ...base,
    databases: { people: { name: markup, link: "javascript:alert(3)", verified: true }, task: { name: `"><svg onload=alert(4)>`, link: "https://evil.example.test/", verified: true } },
    needsAccountViewUrl: "javascript:alert(5)",
    counts: { activeMembers: markup as unknown as number, matched: "7<b>" as unknown as number, unmatched: -3, ambiguous: Number.NaN, noMemberId: 1.9, suggested: 2 },
    sync: { ...base.sync, state: "waiting", phase: markup as unknown as "read", lastError: markup, failedAt: markup, nextDueAt: markup, finishedAt: markup,
      summary: { created: markup as unknown as number, updated: 1, unticked: 0, suggested: 0, dryRun: false, planned: null, writes: 0, skipped: "<i>" as unknown as number, codes: [markup] } },
  };
  // Dates that are not dates are dropped by the real formatter; with a formatter that echoes them they must still be text.
  for (const html of [render(hostile), renderToStaticMarkup(createElement(NotionPeopleOverview, { status: hostile }))]) {
    assert.doesNotMatch(html, /<img|<script|<svg|<b>|<i>|onerror=alert\(1\)>/i, html);
    assert.doesNotMatch(html, /href="(?!https:\/\/(?:www\.)?notion\.so\/)/, "no link leaves Notion's hosts");
    assert.equal(html.includes("javascript:"), false);
    assert.equal(/<a /.test(html), false, "a link that is not a Notion https link is not rendered at all");
  }
  // The error code is shown escaped, cut to 60 characters, and unknown phases fall back to a fixed word.
  const html = render(hostile);
  assert.ok(html.includes("an unexpected problem (&lt;img src=x onerror=alert(1)&gt;&lt;script&gt;alert(2)&lt;/script&gt;)"), html);
  assert.ok(html.includes("The sync is part-way (working) and waiting until &lt;&lt;img src=x"), html);
  // Counts are numbers or zero: text in their place is never shown.
  assert.deepEqual(notionPeopleCountRows(hostile.counts).map((row) => row.value), [0, 0, 0, 0, 1, 2]);
  assert.equal(notionPeopleSummaryText(hostile.sync.summary), "It added 0 rows, updated 1, unticked 0 and suggested 0 accounts.");

  // A real view link is rendered, opens in a new tab and says so; hosts that only look like Notion's are refused.
  const ok = render(base);
  assert.ok(ok.includes('<a href="https://www.notion.so/test-workspace/view?v=1" target="_blank" rel="noreferrer">Open &quot;Needs a Notion account&quot; in Notion<span class="visually-hidden"> (opens in a new tab)</span></a>'), ok);
  for (const url of ["http://www.notion.so/view", "https://notion.so.example.test/view", "https://user:pass@www.notion.so/view", "//www.notion.so/view", ""]) assert.equal(/<a /.test(render({ ...base, needsAccountViewUrl: url })), false, url);

  // The interactive section renders the same values through React text nodes and never as HTML.
  for (const file of ["notion-people-settings.tsx", "notion-people-model.ts"]) assert.equal(readFileSync(new URL(`../apps/dashboard/src/${file}`, import.meta.url), "utf8").includes("dangerouslySetInnerHTML"), false, file);
});
