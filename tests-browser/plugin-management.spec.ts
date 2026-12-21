import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { attendanceSnapshot } from "./module-fixtures";
import type { ModuleAccessUse } from "../apps/dashboard/src/module-access-grants";
import type { PluginState } from "../apps/dashboard/src/plugin-management";
import type { WebUpdateRequest } from "../apps/dashboard/src/web-update";
import { encodeBase64Url } from "../packages/shared/src/password-hash.mjs";
import { derivePasswordKey } from "../packages/shared/src/password-key.mjs";

// The browser hashes the password before identity confirmation, which only module access grants ask for now. The preview
// API's salt is sixteen 0x01 bytes, so this is the K a correct password ("correct") produces; the mocks accept only that.
const correctKey = derivePasswordKey("correct", new Uint8Array(16).fill(1)).then(encodeBase64Url);

const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version as string;
const workflowUrl = "https://github.example.test/private/actions/workflows/upgrade-web.yml";
const source = "https://github.com/example/lancerlogin-carpool.git";
const commit = "c".repeat(40); const next = "d".repeat(40); const selectionSha = "1".repeat(40); const reviewToken = `1795190000000.${"t".repeat(43)}`;
const stableRelease = { tag: "v1.0.0", kind: "stable", commit: "a".repeat(40), url: "https://github.com/example/lancerlogin-carpool/releases/tag/v1.0.0" };
const newerRelease = { tag: "v1.0.1", kind: "stable", commit: "b".repeat(40), url: "https://github.com/example/lancerlogin-carpool/releases/tag/v1.0.1" };
const official = { id: "hour-tracking", source: "https://github.com/isriah/lancerlogin-outreach.git", commit: "e".repeat(40), official: true, selected: false, phase: "enabled" as const };
const requestId = "33333333-3333-4333-8333-333333333333";

function pluginState(overrides: Partial<PluginState> = {}): PluginState {
  return {
    releaseVersion: version, repository: "example/private-install",
    credential: { state: "ready", expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString() },
    selection: { sha: selectionSha, present: true, officialModules: true, modules: [] },
    installed: [official], pending: [],
    allowlist: { state: "none" }, activeUpdate: null, error: null,
    ...overrides,
  };
}
const review = { action: "add", id: "carpool", label: "Carpool", trustRequired: true, source, commit, previousCommit: null, official: false, selectionSha, reviewToken,
  metadata: { state: "compatible", version: "1.0.0", contract: 1, core: ">=2.0.0-beta.11 <3.0.0", tablePrefix: "carpool_", migrations: ["0001_carpool.sql"] },
  declaredNote: "Routes, jobs and Discord commands are declared in the module's code. LancerLogin does not run module code to show them here.",
  trustStatement: "A module from a git repository runs inside this installation's Worker and dashboard with the same access as LancerLogin.", allowlist: "none" };
type ChangeBody = { action: string; id?: string; source?: string; commit?: string; follow?: "stable" | "hold" };
const followStatement = "A module that follows its releases installs each later stable release from this source without a review of that commit.";
/** The Worker's review of exactly what was posted: an addition or a new source asks for trust, a same-source update does not. */
const reviewFor = (body: ChangeBody, overrides: Record<string, unknown> = {}) => ({ ...review, action: body.action, id: body.id ?? "carpool", source: body.source ?? source, commit: body.commit ?? null,
  // As the Worker decides it: an addition asks for trust, and so does a held module that is to follow its releases.
  previousCommit: body.action === "add" ? null : commit, trustRequired: body.action === "add" || body.follow === "stable",
  // Whether the entry would follow its releases, and that this source's releases can be followed.
  ...(body.action === "remove" ? {} : { following: body.follow === "stable", follow: { available: true }, followStatement }), ...overrides });

/** The selection's SHA after a commit: "1…" becomes "2…", then "3…". */
const nextSha = (sha: string) => (Number.parseInt(sha[0]!, 16) % 15 + 1).toString(16).repeat(40);
async function setup(page: Page, initial = pluginState(), snapshot = attendanceSnapshot({ enabled: true, selectionCompleted: true, setupReady: true })) {
  let state = initial; let update: WebUpdateRequest | null = null; let completed: WebUpdateRequest | null = null; let prepares = 0; let statusFailure = false;
  // The cancelled request that holds the next preparation, as the Worker's two-minute rule does.
  let cancelHold: WebUpdateRequest | undefined;
  const posts: Array<{ path: string; body: unknown }> = [];
  await page.route("**/platform/modules", (route) => route.fulfill({ json: snapshot }));
  await page.route("**/admin/update-info", (route) => route.fulfill({ json: { releaseVersion: version, workflowUrl } }));
  await page.route("**/__lancerlogin-release", (route) => route.fulfill({ json: { releaseVersion: version } }));
  await page.route("**/admin/plugins", (route) => route.fulfill({ json: state }));
  // As the Worker does, a review is of the selection it read, and a commit made against another selection is refused.
  await page.route("**/admin/plugins/review", (route) => { const body = route.request().postDataJSON() as ChangeBody; posts.push({ path: "review", body }); return route.fulfill({ json: reviewFor(body, state.selection ? { selectionSha: state.selection.sha } : {}) }); });
  await page.route("**/admin/plugins/release", (route) => {
    posts.push({ path: "release", body: route.request().postDataJSON() });
    return route.fulfill({ json: { release: stableRelease } });
  });
  await page.route("**/admin/plugins/change", (route) => {
    const body = route.request().postDataJSON() as Required<ChangeBody> & { selectionSha?: string }; posts.push({ path: "change", body });
    if (state.selection && body.selectionSha !== state.selection.sha) return route.fulfill({ status: 409, json: { error: "The module selection changed since you reviewed it. Review the change again.", code: "selection_changed" } });
    const previous = state.selection!.modules.find((entry) => entry.id === body.id);
    // As the Worker does: an update that names no choice keeps what the entry says.
    const follow = body.follow ? body.follow === "stable" ? "stable" as const : null : previous?.follow ?? null;
    const modules = [...state.selection!.modules.filter((entry) => entry.id !== body.id), ...(body.action === "remove" ? [] : [{ id: body.id, source: body.source, commit: body.commit, follow, phase: null }])];
    const installed = state.installed.find((item) => item.id === body.id);
    // Switching between following and held at the commit the build runs changes nothing to deploy.
    const nothingToDeploy = body.action === "upgrade" && installed?.commit === body.commit;
    state = { ...state, selection: { ...state.selection!, sha: nextSha(state.selection!.sha), modules }, pending: nothingToDeploy ? state.pending.filter((change) => change.id !== body.id) : [...state.pending.filter((change) => change.id !== body.id), body.action === "add" ? { kind: "add", id: body.id, source: body.source, commit: body.commit } : body.action === "upgrade" ? { kind: "upgrade", id: body.id, source: body.source, commit: body.commit, installedCommit: installed?.commit ?? commit } : { kind: "remove", id: body.id, installedCommit: installed?.commit ?? commit }] };
    // As the Worker does, a commit expires a prepared update: its backup and confirmation no longer apply. It also ends
    // the hold a cancelled request puts on preparing the same thing again.
    if (update?.state === "prepared") update = { ...update, state: "expired" };
    cancelHold = undefined;
    return route.fulfill({ status: 201, json: { committed: { action: body.action, id: body.id, commit: body.commit ?? null } } });
  });
  const result = () => ({ releaseVersion: version, workflowUrl, request: update, activeRequest: update && !["succeeded", "failed", "expired"].includes(update.state) ? update : null, latestCompletedRequest: completed });
  await page.route("**/admin/web-updates/status", (route) => statusFailure ? route.fulfill({ status: 503, json: { code: "provider_unavailable" } }) : route.fulfill({ json: result() }));
  await page.route("**/admin/web-updates/prepare", (route) => {
    posts.push({ path: "prepare", body: route.request().postDataJSON() });
    // As the Worker does: a cancelled request holds the same preparation until two minutes after it was prepared, unless
    // a module change was committed since (which changes what is prepared).
    if (cancelHold && Date.now() - Date.parse(cancelHold.createdAt) < 120_000) return route.fulfill({ status: 429, json: { code: "cooldown" } });
    update = { requestId: prepares++ ? `${requestId.slice(0, -1)}${prepares}` : requestId, mode: "modules", targetTag: `v${version}`, targetCommit: "b".repeat(40), releaseNotes: "Apply plugin changes.", releaseUrl: "", previousVersion: version, state: "prepared", stage: "prepared", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 1_800_000).toISOString(), updatedAt: new Date().toISOString(), backupExported: false, maintenance: false, errorCode: null, runUrl: null, reloadReady: false };
    return route.fulfill({ json: result() });
  });
  await page.route("**/admin/data/backup?scope=installation&updateRequestId=*", (route) => {
    // The backup of an expired request is refused, as the Worker refuses it.
    if (update?.state !== "prepared" || new URL(route.request().url()).searchParams.get("updateRequestId") !== update.requestId) return route.fulfill({ status: 409, json: { error: "This update is no longer prepared.", code: "request_expired" } });
    update = { ...update!, backupExported: true }; return route.fulfill({ body: "{}", headers: { "content-disposition": 'attachment; filename="plugin-backup.json"', "access-control-expose-headers": "content-disposition" } }); });
  await page.route("**/admin/web-updates/cancel", (route) => {
    const body = route.request().postDataJSON() as { requestId: string }; posts.push({ path: "cancel", body });
    // As the Worker does: only a request still prepared is withdrawn.
    const cancelled = update?.state === "prepared" && update.requestId === body.requestId;
    if (cancelled) { completed = { ...update!, state: "expired", errorCode: "cancelled" }; update = completed; cancelHold = completed; }
    return route.fulfill({ json: { ...result(), cancelled } });
  });
  await page.route("**/admin/web-updates/start", (route) => {
    posts.push({ path: "start", body: route.request().postDataJSON() });
    update = { ...update!, state: "awaiting_approval", stage: "dispatch" }; state = { ...state, activeUpdate: { requestId: update.requestId, mode: "modules", state: "awaiting_approval" } };
    return route.fulfill({ status: 202, json: result() });
  });
  return { posts, get state() { return state; }, set state(value: PluginState) { state = value; }, set statusFailure(value: boolean) { statusFailure = value; }, get update() { return update; }, set update(value: WebUpdateRequest | null) { update = value; }, set completed(value: WebUpdateRequest | null) { completed = value; } };
}
const instantText = "Turning a module on or off takes effect as soon as you save, with no deploy. Adding or updating a module backs up this installation and installs it once you confirm; removing one takes effect when you select Apply changes.";
const moduleRow = (page: Page, id: string) => page.locator(`.module-card .module-row[data-module="${id}"]`);
const modulesRequest = (overrides: Partial<WebUpdateRequest> = {}): WebUpdateRequest => ({ requestId: "44444444-4444-4444-8444-444444444444", mode: "modules", targetTag: `v${version}`, targetCommit: "b".repeat(40), releaseNotes: "Module changes.", releaseUrl: "", previousVersion: version, state: "awaiting_approval", stage: "dispatch", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 1_800_000).toISOString(), updatedAt: new Date().toISOString(), backupExported: true, maintenance: false, errorCode: null, runUrl: null, reloadReady: false, ...overrides });
const posted = (mock: { posts: Array<{ path: string; body: unknown }> }, path: string) => mock.posts.filter((post) => post.path === path).map((post) => post.body);
const dark = (page: Page) => page.addInitScript(() => localStorage.setItem("lancerlogin-theme", "dark"));
// This spec runs with and without Carpool composed: the row and its dialog are named "Carpool" when installed and "carpool" (its ID) when not.
const updateCarpool = /^Update carpool$/i;

test("Admin adds a module from its repository URL alone, confirms trust once and the update that installs it starts straight away", async ({ page }, testInfo) => {
  const mock = await setup(page);
  await dark(page);
  await page.goto("/settings/modules");
  const card = page.locator(".module-card");
  await expect(card.locator("legend")).toHaveText("Modules");
  // One card lists every module; there is no separate plugins card and no plugin wording.
  await expect(page.locator(".plugin-management")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: /Plugins/ })).toHaveCount(0);
  await expect(card).toContainText(instantText);
  await expect(card).not.toContainText(/plugin/i);
  await expect(card).not.toContainText("Production approval");
  await expect(card).not.toContainText("required reviewers");
  // A built-in module has a switch and no repository actions.
  const attendance = moduleRow(page, "attendance");
  await expect(attendance.getByRole("switch", { name: "Attendance", exact: true })).toBeVisible();
  await expect(attendance.getByText("Built-in", { exact: true })).toBeVisible();
  await expect(attendance.getByRole("button")).toHaveCount(0);
  // A module from a git repository shows its repository and short commit, with Update on its row.
  const officialRow = moduleRow(page, "hour-tracking");
  await expect(officialRow.getByText("Git repository", { exact: true })).toBeVisible();
  await expect(officialRow).toContainText(official.source);
  await expect(officialRow).toContainText(`Commit ${official.commit.slice(0, 12)}`);
  await expect(officialRow).toContainText("Included with LancerLogin");
  await expect(officialRow).toContainText("Follows its own releases");
  await expect(officialRow).not.toContainText(/Stable track|Nightly|release track/i);
  await expect(officialRow).not.toHaveAttribute("data-track", /.*/);
  // It follows its own releases, so with no newer release there is no Update button.
  await expect(officialRow.getByRole("button", { name: /^Update / })).toHaveCount(0);
  await expect(officialRow.locator(".module-pending-badge")).toHaveCount(0);
  const details = officialRow.locator(".module-source-details");
  await expect(details).not.toHaveAttribute("open", /.*/);
  await expect(officialRow.getByText(official.source)).toBeHidden();
  await details.getByText("Details", { exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(details).toHaveAttribute("open", "");
  await expect(officialRow.getByText(official.source)).toBeVisible();
  // Nothing is pending, so Pending changes and its card are out of sight, and there is one module to update at most.
  await expect(card.locator(".plugin-pending")).toBeHidden();
  await expect(card.getByRole("button", { name: /^Update all/ })).toHaveCount(0);

  await card.getByRole("button", { name: "Add module" }).click();
  const dialog = page.getByRole("dialog", { name: "Add module" });
  // Only the repository URL is asked for: no module ID, no commit and no password.
  await expect(dialog.getByLabel("Git repository URL")).toBeFocused();
  await expect(dialog.getByLabel("Module ID")).toHaveCount(0);
  await expect(dialog.getByLabel("Commit SHA")).toBeHidden();
  await expect(dialog.getByLabel("Your password")).toHaveCount(0);
  const addButton = dialog.getByRole("button", { name: "Add module" });
  await expect(addButton).toBeDisabled();
  await dialog.getByLabel("Git repository URL").fill(source);
  // The newest Stable release is looked up and checked by itself; the module ID comes from the repository.
  await expect(dialog.getByRole("heading", { name: "Carpool (carpool)" })).toBeVisible();
  expect(posted(mock, "release")).toEqual([{ source }]);
  // Following the module's releases is the default for a module added here.
  expect(posted(mock, "review")).toEqual([{ action: "add", source, commit: stableRelease.commit, follow: "stable" }]);
  await expect(dialog).toContainText("Follows its own releases");
  await expect(dialog).toContainText(followStatement);
  await expect(dialog).toContainText("v1.0.0");
  await expect(dialog.getByRole("link", { name: "Release notes" })).toHaveAttribute("href", stableRelease.url);
  await expect(dialog).toContainText("Compatible with this installation");
  await expect(dialog).toContainText("Tables named carpool_*");
  await expect(dialog).toContainText("does not run module code");
  await expect(dialog).toContainText("same access as LancerLogin");
  const add = dialog.getByRole("button", { name: "Add Carpool" });
  await expect(add).toBeDisabled();
  await dialog.getByRole("checkbox", { name: "I trust this source, and its later releases can be installed without my review of each commit." }).check();
  await expect(add).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath("plugin-add-panel.png") });
  const download = page.waitForEvent("download");
  await add.click();
  await expect(dialog).toHaveCount(0);
  expect(posted(mock, "change")).toEqual([{ action: "add", id: "carpool", source, commit: stableRelease.commit, follow: "stable", selectionSha, reviewToken, trustConfirmed: true }]);
  await expect(card.getByRole("status").filter({ hasText: "Added Carpool. Save the backup below, then confirm to install it. Carpool turns on once the update is verified." })).toBeVisible();
  // The commit starts the update card's first step: prepare, then the backup download, with no Apply changes press.
  await download;
  expect(posted(mock, "prepare")).toEqual([{ mode: "modules" }]);
  const pending = card.locator(".plugin-pending");
  await expect(pending.getByRole("heading", { name: "Installing module changes" })).toBeVisible();
  await expect(pending.locator(".plugin-pending-badge")).toHaveCount(0);
  await expect(pending).toContainText(`Add carpool at ${stableRelease.commit.slice(0, 12)}`);
  const confirmation = card.getByRole("button", { name: "I saved the backup: start update", exact: true });
  await expect(confirmation).toBeEnabled();
  // Focus is on the card's status, never on the confirmation, so a stray key cannot start the update.
  await expect(card.locator(".web-update-status")).toBeFocused();
  expect(posted(mock, "start")).toEqual([]);
  // The added module waits to be turned on once its update is verified, tied to the request when it starts.
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("lancerlogin-pending-module-enable") ?? "[]").map((entry: { moduleId: string; requestId: string | null }) => [entry.moduleId, entry.requestId]))).toEqual([["carpool", null]]);
  await confirmation.click();
  expect(posted(mock, "start")).toEqual([{ requestId, backupSaved: true }]);
  await expect(card.locator(".web-update-status")).toContainText(`Module changes for v${version}. Waiting for production approval`);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("lancerlogin-pending-module-enable") ?? "[]")[0]?.requestId)).toBe(requestId);
  await expect(card.getByRole("button", { name: "Add module" })).toBeDisabled();
  // The added module has a row marked Not deployed until the update finishes.
  const carpoolRow = moduleRow(page, "carpool");
  await expect(carpoolRow).toHaveAttribute("data-pending", "add");
  await expect(carpoolRow.locator(".module-pending-badge")).toHaveText("Not deployed");
});

test("a repository that declares more than one module, or an invalid module ID, is refused with a clear message", async ({ page }) => {
  const mock = await setup(page);
  const refusal = "This repository declares 2 modules (carpool, rideshare). A module repository must provide exactly one module, so it cannot be added. Ask its maintainer to publish each module from its own repository.";
  await page.route("**/admin/plugins/review", (route) => { mock.posts.push({ path: "review", body: route.request().postDataJSON() }); return route.fulfill({ status: 422, json: { error: refusal, code: "multiple_modules" } }); });
  await page.goto("/settings/modules");
  await page.locator(".module-card").getByRole("button", { name: "Add module" }).click();
  const dialog = page.getByRole("dialog", { name: "Add module" });
  await dialog.getByLabel("Git repository URL").fill(source);
  await expect(dialog.getByRole("alert")).toHaveText(refusal);
  await expect(dialog.locator(".plugin-review")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Add module" })).toBeDisabled();
  expect(posted(mock, "change")).toEqual([]);
  // A repository LancerLogin cannot read asks for the module ID under Details, and the next check sends it.
  await page.route("**/admin/plugins/review", (route) => {
    const body = route.request().postDataJSON() as ChangeBody; mock.posts.push({ path: "review", body });
    return body.id ? route.fulfill({ json: reviewFor(body) }) : route.fulfill({ status: 422, json: { error: "LancerLogin could not read the module ID from the repository. Enter the module ID under Details.", code: "module_id_required" } });
  });
  await dialog.getByRole("button", { name: "Check again" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Enter the module ID under Details.");
  await dialog.getByLabel("Module ID").fill("carpool");
  await dialog.getByRole("button", { name: "Check this commit" }).click();
  await expect(dialog.getByRole("heading", { name: "Carpool (carpool)" })).toBeVisible();
  expect(posted(mock, "review").at(-1)).toEqual({ action: "add", id: "carpool", source, commit: stableRelease.commit, follow: "stable" });
});

test("a repository that uses a known module's ID but is not its repository is flagged in the review, as text, and not named as that module", async ({ page }) => {
  const mock = await setup(page);
  // The Worker's review says the source is not Carpool's own. The names below stand in for remote text with markup in it.
  const hostileSource = `https://github.com/evil/<img src=x onerror="window.__pwned=1">.git`;
  const known = { label: `Carpool <b>bold</b>`, source: "https://github.com/isriah/<script>window.__pwned=1</script>.git", matches: false };
  await page.route("**/admin/plugins/review", (route) => { const body = route.request().postDataJSON() as ChangeBody; mock.posts.push({ path: "review", body }); return route.fulfill({ json: reviewFor(body, { label: "carpool", source: hostileSource, knownSource: known }) }); });
  await page.goto("/settings/modules");
  await page.locator(".module-card").getByRole("button", { name: "Add module" }).click();
  const dialog = page.getByRole("dialog", { name: "Add module" });
  await dialog.getByLabel("Git repository URL").fill(source);
  // Named by its ID only, never as the known module.
  await expect(dialog.getByRole("heading", { name: "carpool", exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Add carpool", exact: true })).toBeDisabled();
  const warning = dialog.locator(".plugin-source-mismatch");
  await expect(warning).toHaveText(`This repository uses the ID of Carpool <b>bold</b>, but it is not Carpool <b>bold</b>'s repository (github.com/isriah/<script>window.__pwned=1</script>).`);
  await expect(warning).toHaveAttribute("data-tone", "warning");
  // The Source row and the trust tick are still there; nothing in the remote text became markup.
  await expect(dialog.locator(".plugin-review-details")).toContainText(`Source${hostileSource}`);
  await expect(dialog.getByRole("checkbox", { name: /I trust this source/ })).toBeVisible();
  await expect(dialog.locator(".plugin-review img, .plugin-review b, .plugin-review script")).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  // The known module's own repository gets no warning and keeps its name.
  await page.unroute("**/admin/plugins/review");
  await page.route("**/admin/plugins/review", (route) => route.fulfill({ json: reviewFor(route.request().postDataJSON() as ChangeBody, { knownSource: { label: "Carpool", source: "https://github.com/isriah/lancerlogin-carpool.git", matches: true } }) }));
  await dialog.getByLabel("Git repository URL").fill("https://github.com/isriah/lancerlogin-carpool.git");
  await expect(dialog.getByRole("heading", { name: "Carpool (carpool)" })).toBeVisible();
  await expect(dialog.locator(".plugin-source-mismatch")).toHaveCount(0);
});

test("a commit the Worker refuses as incompatible shows its reason in the dialog and commits nothing", async ({ page }) => {
  const mock = await setup(page);
  // The review could not determine compatibility; the Worker reads the metadata again at commit and refuses.
  const refusal = "The module supports LancerLogin >=3.0.0; this installation runs 2.1.0-beta.10.";
  await page.route("**/admin/plugins/review", (route) => { const body = route.request().postDataJSON() as ChangeBody; mock.posts.push({ path: "review", body }); return route.fulfill({ json: reviewFor(body, { metadata: { state: "unknown", reason: "GitHub could not be reached to inspect the module repository. Composition checks it before the change is applied." } }) }); });
  await page.route("**/admin/plugins/change", (route) => { mock.posts.push({ path: "change", body: route.request().postDataJSON() }); return route.fulfill({ status: 409, json: { error: refusal, code: "module_core_unsupported" } }); });
  await page.goto("/settings/modules");
  const card = page.locator(".module-card");
  await card.getByRole("button", { name: "Add module" }).click();
  const dialog = page.getByRole("dialog", { name: "Add module" });
  await dialog.getByLabel("Git repository URL").fill(source);
  await expect(dialog).toContainText("Not determined here");
  await dialog.getByRole("checkbox", { name: /I trust this source/ }).check();
  await dialog.getByRole("button", { name: "Add Carpool" }).click();
  await expect(dialog.getByRole("alert")).toHaveText(refusal);
  // The dialog stays on the reviewed change, which is what was posted, and nothing is reported as added or started.
  await expect(dialog.getByRole("heading", { name: "Carpool (carpool)" })).toBeVisible();
  expect(posted(mock, "change")).toEqual([{ action: "add", id: "carpool", source, commit: stableRelease.commit, follow: "stable", selectionSha, reviewToken, trustConfirmed: true }]);
  expect(posted(mock, "prepare")).toEqual([]);
  await expect(card.locator(".plugin-pending")).toBeHidden();
});

test("removal is blocked while a module is on, an incompatible update cannot be made and a missing credential disables changes", async ({ page }) => {
  const mock = await setup(page, pluginState({ installed: [official, { id: "carpool", source, commit, official: false, selected: true, phase: "enabled" }], selection: { sha: selectionSha, present: true, officialModules: true, modules: [{ id: "carpool", source, commit, phase: "enabled" }] } }));
  const reason = "The module supports LancerLogin >=3.0.0.";
  await page.route("**/admin/plugins/review", (route) => route.fulfill({ json: reviewFor(route.request().postDataJSON() as ChangeBody, { metadata: { state: "incompatible", reason } }) }));
  await page.goto("/settings/modules");
  const card = page.locator(".module-card");
  const carpoolRow = moduleRow(page, "carpool");
  await expect(carpoolRow.getByRole("button", { name: /^Remove / })).toBeDisabled();
  await expect(carpoolRow).toContainText("Turn this module off and save before removing it.");
  const update = carpoolRow.getByRole("button", { name: /^Update / });
  await update.click();
  const dialog = page.getByRole("dialog", { name: updateCarpool });
  // The panel looks up and checks the newest release by itself, then shows why it cannot be installed.
  await expect(dialog).toContainText("Incompatible with this installation");
  await expect(dialog.locator(".plugin-refusal")).toHaveText(`Carpool can't be updated to this commit: ${reason}`);
  await expect(dialog.getByRole("button", { name: updateCarpool })).toBeDisabled();
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(update).toBeFocused();
  mock.state = pluginState({ credential: { state: "missing", expiresAt: null }, selection: null, installed: [official, { id: "carpool", source, commit, official: false, selected: true, phase: "enabled" }] });
  await page.reload();
  await expect(card.getByText("Adding, updating and removing modules from the dashboard is not set up yet.")).toBeVisible();
  // Only the Actions-scoped update token is configured: the optional selection token is explained, not reported as broken.
  await expect(card.getByText("Adding, updating and removing modules from the dashboard is not set up yet.")).toHaveAttribute("data-tone", "neutral");
  const optional = card.locator(".module-optional-credential");
  await expect(optional).toContainText("Reading and changing the module selection from the dashboard needs the optional GitHub token with Actions and Contents: Read and write, pasted under Settings > Updates > Setup.");
  await expect(optional).toContainText("Without it, installed modules keep working; edit lancerlogin.modules.json in the private deployment repository instead.");
  await expect(optional).toContainText("\"Module management credential\" in docs/MODULE-PLUGINS.md");
  // The selection cannot be read without the token, so nothing is reported as pending or undeployed, and Apply changes is not offered.
  await expect(card.locator(".plugin-pending")).toBeHidden();
  await expect(card.locator(".module-pending-badge")).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Apply changes", exact: true })).toHaveCount(0);
  const unreadRows = card.locator('.module-row[data-module="hour-tracking"], .module-row[data-module="carpool"]');
  await expect(unreadRows).toHaveCount(2);
  for (const unread of await unreadRows.all()) {
    await expect(unread).not.toContainText(/Stable track|Nightly|release track/i);
    await expect(unread).not.toContainText("Pinned by LancerLogin");
    await expect(unread).not.toHaveAttribute("data-track", /.*/);
  }
  await expect(card).not.toContainText("Production approval");
  await expect(card.getByRole("button", { name: "Add module" })).toBeDisabled();
  expect(posted(mock, "change")).toEqual([]);
});

test("Update finds the newest release by itself and one press commits it and starts the backup, with no trust tick for the same source", async ({ page }, testInfo) => {
  const carpool = { id: "carpool", source, commit, official: false, selected: true, phase: "enabled" as const, version: "v0.9.0", latest: { tag: "v1.0.0", kind: "stable" as const, commit: stableRelease.commit }, latestUnavailable: false, updateAvailable: true };
  const mock = await setup(page, pluginState({ installed: [official, carpool], selection: { sha: selectionSha, present: true, officialModules: true, modules: [{ id: "carpool", source, commit, phase: "enabled" }] } }));
  await dark(page);
  await page.goto("/settings/modules");
  const card = page.locator(".module-card");
  const row = moduleRow(page, "carpool");
  await expect(row).not.toContainText(/Stable track|Nightly|release track/i);
  await row.getByRole("button", { name: /^Update carpool to v1\.0\.0$/i }).click();
  const dialog = page.getByRole("dialog", { name: updateCarpool });
  // What it found: version from and to, the same source, the short commit and the release notes.
  const summary = dialog.locator(".plugin-review");
  await expect(summary.getByRole("heading")).toHaveText("Carpool: v0.9.0 → v1.0.0");
  await expect(summary).toContainText(`Same source as installed: ${source}`);
  await expect(summary).not.toContainText(/Stable track|Nightly|release track/i);
  await expect(summary.locator("code")).toHaveText(stableRelease.commit.slice(0, 12));
  await expect(dialog.getByRole("link", { name: "Release notes" })).toHaveAttribute("href", stableRelease.url);
  expect(posted(mock, "release")).toEqual([{ id: "carpool", source }]);
  expect(posted(mock, "review")).toEqual([{ action: "upgrade", id: "carpool", source, commit: stableRelease.commit }]);
  // No Review change, no trust tick, no Commit change and no password: one button and Cancel.
  for (const name of ["Review change", "Commit change", "Confirm identity"]) await expect(dialog.getByRole("button", { name })).toHaveCount(0);
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("plugin-update-panel.png") });
  const download = page.waitForEvent("download");
  await dialog.getByRole("button", { name: updateCarpool }).click();
  await expect(dialog).toHaveCount(0);
  expect(posted(mock, "change")).toEqual([{ action: "upgrade", id: "carpool", source, commit: stableRelease.commit, selectionSha, reviewToken }]);
  await expect(card.getByRole("status").filter({ hasText: "Updating Carpool to v1.0.0. Save the backup below, then confirm to install it." })).toBeVisible();
  await download;
  expect(posted(mock, "prepare")).toEqual([{ mode: "modules" }]);
  await expect(card.locator(".plugin-pending").getByRole("heading", { name: "Installing module changes" })).toBeVisible();
  await expect(card.getByRole("button", { name: "I saved the backup: start update", exact: true })).toBeEnabled();
  await expect(card.locator(".web-update-status")).toBeFocused();
  await expect(card.locator(".web-update-status")).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath("plugin-update-backup.png") });
  expect(posted(mock, "start")).toEqual([]);
  // An update never asks to turn anything on later.
  expect(await page.evaluate(() => localStorage.getItem("lancerlogin-pending-module-enable"))).toBeNull();
});

test("Update offers only stable releases: there is no release track choice or track label", async ({ page }) => {
  const carpool = { id: "carpool", source, commit, official: false, selected: true, phase: "enabled" as const };
  const mock = await setup(page, pluginState({ installed: [official, carpool], selection: { sha: selectionSha, present: true, officialModules: true, modules: [{ id: "carpool", source, commit, phase: "enabled" }] } }));
  await page.goto("/settings/modules");
  const card = page.locator(".module-card");
  const row = moduleRow(page, "carpool");
  await expect(row).not.toHaveAttribute("data-track", /.*/);
  await expect(row).not.toContainText(/Stable track|Nightly|release track/i);
  await row.getByRole("button", { name: /^Update / }).click();
  const dialog = page.getByRole("dialog", { name: updateCarpool });
  await expect(dialog.locator(".plugin-review").getByRole("heading")).toHaveText(`Carpool: ${commit.slice(0, 12)} → v1.0.0`);
  // Keyboard: Details opens with Enter. It holds the commit and the release lookup, and no release track choice.
  await dialog.locator(".plugin-change-details > summary").focus();
  await page.keyboard.press("Enter");
  await expect(dialog.getByLabel("Commit SHA")).toHaveValue(stableRelease.commit);
  await expect(dialog.getByRole("button", { name: "Find newest release" })).toBeEnabled();
  await expect(dialog.getByLabel("Release track")).toHaveCount(0);
  await expect(dialog.getByRole("combobox")).toHaveCount(0);
  await expect(dialog).not.toContainText(/Stable track|Nightly|release track/i);
  expect(posted(mock, "release")).toEqual([{ id: "carpool", source }]);
  await dialog.getByRole("button", { name: updateCarpool }).click();
  await expect(dialog).toHaveCount(0);
  expect(posted(mock, "change")).toEqual([{ action: "upgrade", id: "carpool", source, commit: stableRelease.commit, selectionSha, reviewToken }]);
  await expect(card.getByRole("status").filter({ hasText: "Updating Carpool to v1.0.0. Save the backup below, then confirm to install it." })).toBeVisible();
  await expect(row.locator(".module-pending-badge")).toHaveText("Not deployed");
  await expect(row).toHaveAttribute("data-pending", "upgrade");
  await expect.poll(() => posted(mock, "prepare").length).toBe(1);
});

test("while a release lookup is in flight nothing can be installed, and what is installed is the release the panel last showed", async ({ page }) => {
  const carpool = { id: "carpool", source, commit, official: false, selected: true, phase: "enabled" as const };
  const mock = await setup(page, pluginState({ installed: [official, carpool], selection: { sha: selectionSha, present: true, officialModules: true, modules: [{ id: "carpool", source, commit, phase: "enabled" }] } }));
  // A newer release is published while the panel is open. The second lookup is held until the test lets it go, as a
  // slow GitHub answer would be.
  let releaseSecond = () => {};
  const secondHeld = new Promise<void>((resolve) => { releaseSecond = resolve; });
  let lookups = 0;
  await page.route("**/admin/plugins/release", async (route) => {
    mock.posts.push({ path: "release", body: route.request().postDataJSON() });
    if (++lookups === 1) return route.fulfill({ json: { release: stableRelease } });
    await secondHeld;
    return route.fulfill({ json: { release: newerRelease } });
  });
  await page.goto("/settings/modules");
  await moduleRow(page, "carpool").getByRole("button", { name: /^Update / }).click();
  const dialog = page.getByRole("dialog", { name: updateCarpool });
  const install = dialog.getByRole("button", { name: updateCarpool });
  await expect(install).toBeEnabled();
  await dialog.locator(".plugin-change-details > summary").click();
  await dialog.getByRole("button", { name: "Find newest release" }).click();
  // While the lookup is in flight the earlier review is gone, so nothing can be installed, and nothing else can be
  // looked up or checked: not with the buttons, and not with Enter in the commit field.
  await expect(dialog.getByRole("status").filter({ hasText: "Looking up the newest Stable release…" })).toBeVisible();
  await expect(dialog.locator(".plugin-review")).toHaveCount(0);
  await expect(install).toBeDisabled();
  for (const control of [dialog.getByLabel("Commit SHA"), dialog.getByRole("button", { name: "Check this commit" }), dialog.getByRole("button", { name: "Find newest release" })]) await expect(control).toBeDisabled();
  await page.keyboard.press("Enter");
  expect(posted(mock, "review")).toHaveLength(1);
  releaseSecond();
  await expect(dialog.locator(".plugin-review").getByRole("heading")).toHaveText(`Carpool: ${commit.slice(0, 12)} → v1.0.1`);
  await install.click();
  await expect(dialog).toHaveCount(0);
  // What is committed is the request the last review answered, field for field.
  const reviewed = posted(mock, "review");
  expect(reviewed).toEqual([{ action: "upgrade", id: "carpool", source, commit: stableRelease.commit }, { action: "upgrade", id: "carpool", source, commit: newerRelease.commit }]);
  expect(posted(mock, "change")).toEqual([{ ...reviewed[1] as object, selectionSha, reviewToken }]);
});

test("module rows show current and latest versions, accent Update when outdated, versioned pending changes and an unavailable state", async ({ page }) => {
  const outreach = { ...official, version: "v0.2.0", latest: { tag: "v0.2.0", kind: "stable" as const, commit: official.commit }, latestUnavailable: false, updateAvailable: false, releasePinVersion: "v0.2.0" };
  const carpool = { id: "carpool", source, commit, official: false, selected: true, phase: "enabled" as const, version: "v1.0.0", latest: { tag: "v1.0.1", kind: "stable" as const, commit: next }, latestUnavailable: false, updateAvailable: true };
  const mock = await setup(page, pluginState({ installed: [outreach, carpool], selection: { sha: selectionSha, present: true, officialModules: true, modules: [{ id: "carpool", source, commit: next, phase: "enabled" }] }, pending: [{ kind: "upgrade", id: "carpool", source, commit: next, installedCommit: commit, version: "v1.0.1", installedVersion: "v1.0.0" }] }));
  await page.goto("/settings/modules");
  const card = page.locator(".module-card");
  const outreachRow = moduleRow(page, "hour-tracking");
  await expect(outreachRow.locator(".plugin-version")).toHaveText("v0.2.0 · Up to date");
  await expect(outreachRow.locator(".plugin-release-pin")).toHaveCount(0);
  const outreachDetails = outreachRow.locator(".module-source-details");
  await expect(outreachDetails).toContainText(`Commit ${official.commit.slice(0, 12)}`);
  await expect(outreachDetails).toContainText("Latest on Stable: v0.2.0");
  await expect(outreachDetails).toContainText(`Included with LancerLogin ${version}: v0.2.0`);
  await expect(outreachDetails.getByText("Latest on Stable: v0.2.0")).toBeHidden();
  await expect(outreachRow).toHaveAttribute("data-version-status", "current");
  await expect(outreachRow.locator(".module-pending-badge")).toHaveCount(0);
  // An official module follows its own releases: with nothing newer there is nothing to update.
  await expect(outreachRow.getByRole("button", { name: /^Update / })).toHaveCount(0);
  const carpoolRow = moduleRow(page, "carpool");
  await expect(carpoolRow.locator(".plugin-version")).toHaveText("v1.0.0 · v1.0.1 available");
  await expect(carpoolRow.locator(".module-source-details")).toContainText(`Commit ${commit.slice(0, 12)}`);
  await expect(carpoolRow).not.toContainText("Included with LancerLogin");
  await expect(carpoolRow.locator(".module-pending-badge")).toHaveText("Not deployed");
  await expect(carpoolRow.getByRole("button", { name: /^Update carpool to v1\.0\.1$/i })).toHaveText("Update to v1.0.1");
  const accent = (id: string) => moduleRow(page, id).getByRole("button", { name: /^Update / }).evaluate((element) => {
    const probe = document.createElement("span"); probe.style.backgroundColor = "var(--primary)"; element.append(probe);
    const same = getComputedStyle(element).backgroundColor === getComputedStyle(probe).backgroundColor; probe.remove(); return same;
  });
  expect(await accent("carpool")).toBe(true);
  // A committed change that is not deployed is the recovery state: Pending changes, with Apply changes.
  const pending = card.locator(".plugin-pending");
  await expect(pending.getByRole("heading", { name: /Pending changes/ })).toContainText("Not deployed");
  await expect(pending).toContainText("Update carpool from v1.0.0 to v1.0.1");
  await expect(card.getByRole("button", { name: "Apply changes", exact: true })).toBeVisible();
  // One module has a newer release and it already waits to be applied: no Update all.
  await expect(card.getByRole("button", { name: /^Update all/ })).toHaveCount(0);
  await expect(card).not.toContainText("Production approval");
  mock.state = pluginState({ installed: [{ ...official, latestUnavailable: true, latest: null, version: null, updateAvailable: false, releasePinVersion: "v0.2.0" }, { ...carpool, version: null, updateAvailable: false }], selection: { sha: selectionSha, present: true, officialModules: true, modules: [{ id: "carpool", source, commit: next, phase: "enabled" }] }, pending: [{ kind: "upgrade", id: "carpool", source, commit: next, installedCommit: commit, version: null, installedVersion: null }] });
  await page.reload();
  const unavailableRow = moduleRow(page, "hour-tracking");
  await expect(unavailableRow.locator(".plugin-version")).toHaveText(`${official.commit.slice(0, 12)} · Latest version unavailable`);
  await expect(unavailableRow).not.toContainText("Unreleased commit");
  await expect(unavailableRow.locator(".plugin-release-pin")).toHaveText(`LancerLogin ${version} ships v0.2.0.`);
  await expect(unavailableRow.locator(".plugin-release-pin")).toBeVisible();
  await expect(unavailableRow).not.toContainText("Included with LancerLogin " + version);
  const muted = unavailableRow.getByText("Latest version unavailable");
  await expect(muted).toBeVisible();
  expect(await muted.evaluate((element) => { const probe = document.createElement("span"); probe.style.color = "var(--ui-text-muted)"; element.append(probe); const same = getComputedStyle(element).color === getComputedStyle(probe).color; probe.remove(); return same; })).toBe(true);
  await expect(card.getByRole("alert")).toHaveCount(0);
  const unreleasedRow = moduleRow(page, "carpool");
  await expect(unreleasedRow.locator(".plugin-version")).toHaveText(`${commit.slice(0, 12)} · Unreleased commit`);
  await expect(unreleasedRow.locator(".module-source-details")).toContainText("Latest on Stable: v1.0.1");
  await expect(unreleasedRow).not.toContainText("available");
  await expect(unreleasedRow.getByRole("button", { name: /^Update carpool$/i })).toHaveText("Update");
  expect(await accent("carpool")).toBe(false);
  await expect(card.locator(".plugin-pending")).toContainText(`Update carpool from ${commit.slice(0, 12)} to ${next.slice(0, 12)}`);
});

test("Settings > Updates no longer applies module changes, and the Modules card shows the apply in progress and the last result", async ({ page }) => {
  const mock = await setup(page, pluginState({ selection: { sha: selectionSha, present: true, officialModules: true, modules: [{ id: "carpool", source, commit, phase: null }] }, pending: [{ kind: "add", id: "carpool", source, commit }] }));
  await page.route("**/admin/plugins/migrations", (route) => route.fulfill({ json: { required: [] } }));
  await page.route("**/admin/kiosks", (route) => route.fulfill({ json: { kiosks: [] } }));
  mock.update = modulesRequest();
  await page.goto("/settings/updates");
  const updates = page.locator(".release-comparisons");
  await expect(updates.locator(".web-update-status")).toHaveText("Module changes are being applied from Settings > Modules. Follow them there; release updates are available after they finish.");
  await expect(updates.getByRole("link", { name: "Open Settings > Modules" })).toHaveAttribute("href", "/settings/modules");
  for (const name of [/Apply changes/, /I saved the backup/, /plugin/i, /^Update to /]) await expect(updates.getByRole("button", { name })).toHaveCount(0);
  await expect(updates).not.toContainText(/Module changes for|plugin/i);
  await page.goto("/settings/modules");
  const card = page.locator(".module-card");
  await expect(card.locator(".web-update-status")).toContainText(`Module changes for v${version}. Waiting for production approval`);
  await expect(card.getByRole("button", { name: "Add module" })).toBeDisabled();
  // Once it finishes, the result stays on the Modules card and Settings > Updates offers release updates again.
  mock.update = null;
  mock.completed = modulesRequest({ state: "succeeded", stage: "succeeded", reloadReady: true, updatedAt: "2026-01-01T00:00:00.000Z" });
  mock.state = pluginState({ selection: { sha: selectionSha, present: true, officialModules: true, modules: [{ id: "carpool", source, commit, phase: null }] } });
  await page.reload();
  await expect(card.locator(".web-update-last-result")).toBeAttached();
  await expect(card.locator(".web-update-last-result")).toContainText(`Last apply: Module changes for v${version}. Update verified successfully.`);
  // Nothing is pending and nothing runs, so the card is out of sight.
  await expect(card.locator(".plugin-pending")).toBeHidden();
  await page.goto("/settings/updates");
  await expect(updates.locator(".web-update-status")).not.toContainText("Module changes");
  await expect(updates.getByRole("link", { name: "Open Settings > Modules" })).toHaveCount(0);
  await expect(updates).not.toContainText(/Previous module changes|plugin/i);
});

test("module controls use shared themed styles at desktop and mobile in light and dark", async ({ page }) => {
  await setup(page, pluginState({ installed: [official, { id: "carpool", source, commit, official: false, selected: true, phase: "disabled" }], pending: [{ kind: "upgrade", id: "carpool", source, commit: next, installedCommit: commit }], selection: { sha: selectionSha, present: true, officialModules: true, modules: [{ id: "carpool", source, commit: next, phase: "disabled" }] } }));
  for (const theme of ["light", "dark"]) for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.addInitScript((value) => localStorage.setItem("lancerlogin-theme", value), theme);
    await page.goto("/settings/modules");
    await expect(page.locator(".app")).toHaveAttribute("data-theme", theme);
    const add = page.locator(".module-card").getByRole("button", { name: "Add module" });
    await expect(add).toBeEnabled();
    await expect(page.locator(".plugin-pending")).toContainText("Not deployed");
    await add.focus();
    const styles = await add.evaluate((element) => {
      const actual = getComputedStyle(element); const probe = document.createElement("span"); probe.style.color = "var(--on-primary)"; probe.style.backgroundColor = "var(--primary)"; probe.style.borderRadius = "var(--radius-control)"; element.append(probe); const expected = getComputedStyle(probe);
      const result = { background: actual.backgroundColor === expected.backgroundColor, color: actual.color === expected.color, radius: actual.borderRadius === expected.borderRadius, focus: actual.outlineStyle, height: element.getBoundingClientRect().height }; probe.remove(); return result;
    });
    expect(styles).toMatchObject({ background: true, color: true, radius: true }); expect(styles.focus).not.toBe("none"); expect(styles.height).toBeGreaterThanOrEqual(44);
    const pendingBorder = await page.locator(".plugin-pending").evaluate((element) => getComputedStyle(element).borderStyle);
    expect(pendingBorder).toBe("dashed");
    for (const button of await page.locator(".module-row-actions button").all()) expect(await button.evaluate((element) => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    // On desktop, Apply changes keeps its natural width beside its heading instead of stretching across the card.
    const apply = page.locator(".module-card").getByRole("button", { name: "Apply changes", exact: true });
    if (width === 1280) expect(await apply.evaluate((element) => element.getBoundingClientRect().width < element.closest(".plugin-pending")!.getBoundingClientRect().width / 2)).toBe(true);
    await page.screenshot({ path: test.info().outputPath(`modules-card-${theme}-${width}.png`), fullPage: true });
    await add.click();
    const dialog = page.getByRole("dialog", { name: "Add module" });
    expect(await dialog.getByLabel("Git repository URL").evaluate((element) => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    await dialog.locator(".plugin-change-details > summary").click();
    expect(await dialog.getByLabel("Commit SHA").evaluate((element) => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.screenshot({ path: test.info().outputPath(`modules-dialog-${theme}-${width}.png`) });
    await page.keyboard.press("Escape");
  }
});

test("Settings > Updates explains a used module that moved into its own repository and keeps it through the module flow", async ({ page }) => {
  const mock = await setup(page);
  let required = [{ id: "carpool", label: "Carpool", plugin: { source, commit } }];
  await page.route("**/admin/plugins/migrations", (route) => route.fulfill({ json: { required } }));
  await page.route("**/admin/kiosks", (route) => route.fulfill({ json: { kiosks: [] } }));
  await page.route("**/admin/plugins/change", (route) => { mock.posts.push({ path: "change", body: route.request().postDataJSON() }); required = []; return route.fulfill({ status: 201, json: { committed: { action: "add", id: "carpool", commit } } }); });
  await page.goto("/settings/updates");
  const notice = page.getByRole("group", { name: "Carpool is in use and is now a separate module." });
  await expect(notice).toBeVisible();
  await expect(page.getByRole("button", { name: /^Update to / })).toHaveCount(0);
  await expect(notice.getByRole("link", { name: "Remove Carpool" })).toHaveAttribute("href", "/settings/modules");
  await notice.getByRole("button", { name: "Keep Carpool (add module)" }).click();
  const dialog = page.getByRole("dialog", { name: "Add module" });
  await expect(dialog.getByLabel("Git repository URL")).toHaveValue(source);
  // The known commit is checked by itself; it is the module's own ID, shown under Details.
  await expect(dialog.getByRole("heading", { name: "Carpool (carpool)" })).toBeVisible();
  expect(posted(mock, "review")).toEqual([{ action: "add", id: "carpool", source, commit, follow: "stable" }]);
  await dialog.locator(".plugin-change-details > summary").click();
  await expect(dialog.getByLabel("Module ID")).toHaveValue("carpool");
  await expect(dialog.getByLabel("Commit SHA")).toHaveValue(commit);
  await dialog.getByRole("checkbox", { name: /I trust this source/ }).check();
  await dialog.getByRole("button", { name: "Add Carpool" }).click();
  await expect(page.getByText("Added the carpool module. The next update installs LancerLogin and the module together.")).toBeVisible();
  await expect(notice).toHaveCount(0);
  expect(posted(mock, "change")[0]).toMatchObject({ action: "add", id: "carpool", source, commit, trustConfirmed: true });
  // Settings > Updates installs it with the release, so nothing starts here and nothing waits to be turned on.
  expect(posted(mock, "prepare")).toEqual([]);
  expect(await page.evaluate(() => localStorage.getItem("lancerlogin-pending-module-enable"))).toBeNull();
});


type AccessUse = ModuleAccessUse;
const accessUse = (overrides: Partial<AccessUse> = {}): AccessUse => ({
  consumer: { id: "consumer", label: "Consumer", phase: "enabled" }, provider: { id: "example", label: "Example", state: "ready" },
  interface: { id: "example.items", version: 1, label: "Example items" }, required: false, reason: "Copy Example items into Consumer runs",
  operations: [{ id: "list", label: "List Example items", grantable: true }, { id: "create", label: "Create Example items", grantable: true }, { id: "close", label: "Close Example items", grantable: false }],
  grantable: ["list", "create"], grant: null, ...overrides,
});
async function accessSetup(page: Page) {
  const mock = await setup(page);
  const ledger = accessUse({ consumer: { id: "relay", label: "Relay", phase: "enabled" }, provider: { id: "ledger", label: "Ledger", state: "disabled" }, interface: { id: "ledger.entries", version: 2, label: "Ledger entries" }, required: true, reason: "Post relay totals", operations: [{ id: "post", label: "Post Ledger entries", grantable: true }], grantable: ["post"], grant: { id: "grant-ledger", operations: ["post"], grantedAt: "2026-10-20T15:00:00.000Z", grantedBy: "admin", current: true } });
  let uses = [accessUse(), ledger]; let freshUntil: number | null = null; let stale = false;
  const state = () => ({ uses, reauthentication: { freshUntil, password: true, google: false } });
  await page.route("**/admin/modules/grants", (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: state() });
    mock.posts.push({ path: "grant", body: route.request().postDataJSON() });
    if (stale) { stale = false; freshUntil = null; return route.fulfill({ status: 401, json: { error: "Confirm your identity again before changing module access.", code: "reauthentication_required" } }); }
    uses = [accessUse({ grant: { id: "grant-consumer", operations: ["list", "create"], grantedAt: new Date().toISOString(), grantedBy: "admin", current: true } }), ledger];
    return route.fulfill({ status: 201, json: state() });
  });
  await page.route("**/admin/modules/grants/revoke", (route) => {
    mock.posts.push({ path: "revoke", body: route.request().postDataJSON() });
    uses = [accessUse(), ledger];
    return route.fulfill({ json: state() });
  });
  await page.route("**/admin/plugins/reauthenticate", async (route) => {
    const body = route.request().postDataJSON() as { key?: string; password?: string; purpose?: string }; mock.posts.push({ path: "reauthenticate", body: { key: body.key ? "[provided]" : "", ...(body.password === undefined ? {} : { password: "[sent]" }), purpose: body.purpose } });
    if (body.key !== await correctKey) return route.fulfill({ status: 401, json: { error: "The password is incorrect.", code: "reauthentication_failed" } });
    freshUntil = Date.now() + 600_000;
    return route.fulfill({ json: { ok: true, freshUntil } });
  });
  return { posts: mock.posts, expire() { stale = true; } };
}

test("Admin reviews, grants and revokes module access in Settings > Modules after confirming identity", async ({ page }) => {
  const mock = await accessSetup(page);
  await page.goto("/settings/modules");
  const access = page.locator(".module-access");
  await expect(access.getByRole("heading", { name: "Module access", exact: true })).toBeVisible();
  const consumer = access.locator(".module-access-row").filter({ hasText: "Consumer asks to use Example" });
  await expect(consumer).toContainText("List Example items");
  await expect(consumer).toContainText("Close Example items (signed-in people only)");
  await expect(consumer).toContainText("Reason: Copy Example items into Consumer runs");
  await expect(consumer).toContainText("Not granted. Signed-in people with access to Example can still use it from Consumer.");
  const relay = access.locator(".module-access-row").filter({ hasText: "Relay asks to use Ledger" });
  await expect(relay).toContainText("Ledger is not enabled, so this access is unavailable until it is.");
  await expect(relay).toContainText("Relay cannot be enabled without Ledger.");
  await expect(relay).toContainText("Granted by admin on");
  await expect(relay.getByRole("button", { name: /^Grant/ })).toHaveCount(0);

  // Escape closes the dialog without a change and returns focus to its button.
  const grantButton = consumer.getByRole("button", { name: "Grant Consumer access to Example" });
  await grantButton.click();
  let dialog = page.getByRole("dialog", { name: "Grant Consumer access" });
  await expect(dialog).toContainText("List Example items");
  await expect(dialog).toContainText("Not included: Close Example items. Only signed-in people with access to Example can do this.");
  await expect(dialog).toContainText("Copy Example items into Consumer runs");
  await expect(dialog.getByRole("button", { name: "Grant access" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(grantButton).toBeFocused();

  // A wrong password is refused; the confirmed identity then allows the grant of exactly the grantable operations.
  await page.keyboard.press("Enter");
  dialog = page.getByRole("dialog", { name: "Grant Consumer access" });
  await dialog.getByLabel("Your password").fill("wrong");
  await dialog.getByRole("button", { name: "Confirm identity" }).click();
  await expect(dialog.getByRole("alert")).toContainText("The password is incorrect.");
  await dialog.getByLabel("Your password").fill("correct");
  await page.keyboard.press("Enter");
  await expect(dialog.getByText(/Identity confirmed until/)).toBeVisible();
  await dialog.getByRole("button", { name: "Grant access" }).click();
  await expect(dialog).toHaveCount(0);
  expect(mock.posts.find((post) => post.path === "grant")?.body).toEqual({ consumer: "consumer", interface: "example.items", version: 1, operations: ["list", "create"] });
  expect(mock.posts.filter((post) => post.path === "reauthenticate").map((post) => post.body)).toEqual([{ key: "[provided]", purpose: "module_access" }, { key: "[provided]", purpose: "module_access" }], "identity confirmation sends K, never the password");
  await expect(access.getByRole("status").filter({ hasText: "Consumer can now use Example without a signed-in user." })).toBeFocused();
  await expect(consumer).toContainText("Granted by admin on");
  await expect(consumer.getByRole("button", { name: /^Grant/ })).toHaveCount(0);

  // Revoking within the confirmation window needs no second password.
  await consumer.getByRole("button", { name: "Revoke Consumer access to Example" }).click();
  dialog = page.getByRole("dialog", { name: "Revoke Consumer access" });
  await expect(dialog).toContainText("A call already running stops at its next step");
  await expect(dialog.getByText(/Identity confirmed until/)).toBeVisible();
  await dialog.getByRole("button", { name: "Revoke access" }).click();
  await expect(dialog).toHaveCount(0);
  expect(mock.posts.find((post) => post.path === "revoke")?.body).toEqual({ grantId: "grant-consumer" });
  await expect(access.getByRole("status").filter({ hasText: "Revoked Consumer's access to Example." })).toBeFocused();
  await expect(consumer).toContainText("Not granted.");

  // When the session's confirmation has lapsed, the Worker refuses and the dialog asks for identity again.
  mock.expire();
  await consumer.getByRole("button", { name: "Grant Consumer access to Example" }).click();
  dialog = page.getByRole("dialog", { name: "Grant Consumer access" });
  await dialog.getByRole("button", { name: "Grant access" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Confirm your identity again before changing module access.");
  await expect(dialog.getByLabel("Your password")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Grant access" })).toBeDisabled();
});

test("module access controls use shared themed styles at desktop and mobile in light and dark", async ({ page }) => {
  await accessSetup(page);
  for (const theme of ["light", "dark"]) for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.addInitScript((value) => localStorage.setItem("lancerlogin-theme", value), theme);
    await page.goto("/settings/modules");
    await expect(page.locator(".app")).toHaveAttribute("data-theme", theme);
    const grant = page.getByRole("button", { name: "Grant Consumer access to Example" });
    const revoke = page.getByRole("button", { name: "Revoke Relay access to Ledger" });
    const styles = (locator: typeof grant, expected: { background: string; color: string }) => locator.evaluate((element, colors) => {
      const actual = getComputedStyle(element); const probe = document.createElement("span"); probe.style.color = colors.color; probe.style.backgroundColor = colors.background; probe.style.borderRadius = "var(--radius-control)"; element.append(probe); const reference = getComputedStyle(probe);
      const result = { background: actual.backgroundColor === reference.backgroundColor, color: actual.color === reference.color, radius: actual.borderRadius === reference.borderRadius, focus: actual.outlineStyle, height: element.getBoundingClientRect().height }; probe.remove(); return result;
    }, expected);
    await grant.focus();
    const primary = await styles(grant, { background: "var(--primary)", color: "var(--on-primary)" });
    expect(primary).toMatchObject({ background: true, color: true, radius: true }); expect(primary.focus).not.toBe("none"); expect(primary.height).toBeGreaterThanOrEqual(44);
    await revoke.focus();
    const secondary = await styles(revoke, { background: "var(--ui-surface)", color: "var(--ui-text)" });
    expect(secondary).toMatchObject({ radius: true }); expect(secondary.focus).not.toBe("none"); expect(secondary.height).toBeGreaterThanOrEqual(44);
    const granted = await page.locator(".module-access-row[data-status='granted'] .module-access-status").evaluate((element) => { const probe = document.createElement("span"); probe.style.color = "var(--ui-success)"; element.append(probe); const same = getComputedStyle(element).color === getComputedStyle(probe).color; probe.remove(); return same; });
    expect(granted).toBe(true);
    await page.locator(".module-access").screenshot({ path: test.info().outputPath(`module-access-list-${theme}-${width}.png`) });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await grant.click();
    const dialog = page.getByRole("dialog", { name: "Grant Consumer access" });
    expect(await dialog.getByLabel("Your password").evaluate((element) => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    expect(await dialog.getByRole("button", { name: "Grant access" }).evaluate((element) => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.screenshot({ path: test.info().outputPath(`module-access-${theme}-${width}.png`) });
    await page.keyboard.press("Escape");
  }
});

test("Settings > Modules shows an unfinished module update on the module, with its reason and when it was last tried", async ({ page }) => {
  const message = "This version of Attendance can't be installed as an upgrade yet. Install an earlier Attendance release first: this installation hasn't applied the Attendance migration 0002_synthetic_moved.sql (it has applied up to 0001_synthetic_records.sql).";
  const lastTriedAt = "2026-11-01T11:01:00.000Z";
  await setup(page, pluginState({ updateFailures: [{ moduleId: "attendance", code: "module_migration_upgrade_path_required", message, firstFailedAt: "2026-11-01T11:00:00.000Z", lastTriedAt }] }));
  await page.goto("/settings/modules");
  const attendance = moduleRow(page, "attendance");
  await expect(attendance.locator(".module-choice-badge", { hasText: "Update not finished" })).toHaveAttribute("data-tone", "warning");
  const notice = attendance.locator(".module-update-failure");
  await expect(notice).toHaveAttribute("data-tone", "warning");
  await expect(notice).toContainText(`Update not finished: ${message}`);
  await expect(notice).toContainText(`Last tried ${await page.evaluate((value) => new Date(value).toLocaleString(), lastTriedAt)}.`);
  await expect(notice).toContainText("Failing since");
  // The notice uses the theme's warning tokens, like the other status pills.
  const warning = await notice.evaluate((element) => { const probe = document.createElement("span"); probe.style.borderColor = "var(--ui-warning)"; probe.style.backgroundColor = "var(--ui-warning-surface)"; probe.style.borderStyle = "solid"; element.append(probe); const reference = getComputedStyle(probe); const actual = getComputedStyle(element); const result = actual.borderTopColor === reference.borderTopColor && actual.backgroundColor === reference.backgroundColor; probe.remove(); return result; });
  expect(warning).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await attendance.screenshot({ path: test.info().outputPath("module-update-failure.png") });

  // Once reconciliation succeeds the Worker reports no failure, and the notice is gone.
  await setup(page, pluginState({ updateFailures: [] }));
  await page.reload();
  await expect(attendance.getByRole("switch", { name: "Attendance", exact: true })).toBeVisible();
  await expect(attendance.locator(".module-update-failure")).toHaveCount(0);
  await expect(attendance.getByText("Update not finished")).toHaveCount(0);
});


test("an incompatible module can go back to the commit this build runs, but not newly pin an incompatible commit", async ({ page }) => {
  // The selection pins carpool at `next`, not deployed yet; this build runs it at `commit`. Both are now incompatible.
  const mock = await setup(page, pluginState({ installed: [official, { id: "carpool", source, commit, official: false, selected: true, phase: "enabled" }], selection: { sha: selectionSha, present: true, officialModules: true, modules: [{ id: "carpool", source, commit: next, phase: "enabled" }] }, pending: [{ kind: "upgrade", id: "carpool", source, commit: next, installedCommit: commit }] }));
  const reason = "The module supports LancerLogin >=3.0.0.";
  await page.route("**/admin/plugins/review", (route) => {
    const body = route.request().postDataJSON() as ChangeBody; mock.posts.push({ path: "review", body });
    return route.fulfill({ json: reviewFor(body, { previousCommit: next, metadata: { state: "incompatible", reason } }) });
  });
  await page.goto("/settings/modules");
  await moduleRow(page, "carpool").getByRole("button", { name: /^Update / }).click();
  const dialog = page.getByRole("dialog", { name: updateCarpool });
  const install = dialog.getByRole("button", { name: updateCarpool });
  // Newly pinning the incompatible newest release stays refused, with the reason shown.
  await expect(dialog).toContainText(`Incompatible with this installation. ${reason}`);
  await expect(install).toBeDisabled();
  // Going back to the commit this build runs is accepted by the Worker, so it can be installed.
  await dialog.locator(".plugin-change-details > summary").click();
  await dialog.getByLabel("Commit SHA").fill(commit);
  await dialog.getByRole("button", { name: "Check this commit" }).click();
  await expect(dialog.locator(".plugin-review code")).toHaveText(commit.slice(0, 12));
  await expect(install).toBeEnabled();
  await install.click();
  await expect(dialog).toHaveCount(0);
  expect(posted(mock, "change")).toEqual([{ action: "upgrade", id: "carpool", source, commit, selectionSha, reviewToken }]);
});

test("an added module is turned on once after the reload that installs it, and a failure to turn it on is reported", async ({ page }) => {
  const added = "attendance"; // Every dashboard build lists Attendance; it stands in for a newly installed module here.
  const completed = modulesRequest({ requestId, state: "succeeded", stage: "succeeded", reloadReady: true, updatedAt: "2026-01-01T00:00:00.000Z" });
  const mock = await setup(page, pluginState(), attendanceSnapshot({ enabled: false, selectionCompleted: true, setupReady: true }));
  mock.completed = completed;
  const puts: unknown[] = []; let refuse = false;
  await page.route("**/admin/modules", (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    puts.push(route.request().postDataJSON());
    return refuse ? route.fulfill({ status: 409, json: { error: "Module settings changed elsewhere." } }) : route.fulfill({ json: { ok: true } });
  });
  // The wish this tab saved when it added the module, tied to the request that installed it. Seeded once per tab.
  const seed = (key: string) => page.addInitScript(([entryKey, moduleId, id, seedKey]) => {
    if (sessionStorage.getItem(seedKey)) return;
    sessionStorage.setItem(seedKey, "1");
    localStorage.setItem(entryKey, JSON.stringify([{ moduleId, commit: "c".repeat(40), requestId: id, savedAt: Date.now(), userId: "admin-1" }]));
  }, ["lancerlogin-pending-module-enable", added, requestId, key] as const);
  await seed("seeded-success");
  await page.goto("/settings/modules");
  const card = page.locator(".module-controls");
  await expect(card.getByRole("status").filter({ hasText: "Attendance was added and turned on." })).toBeVisible();
  expect(puts).toEqual([{ enabled: [added], revision: 0, confirmDisable: [] }]);
  expect(await page.evaluate(() => localStorage.getItem("lancerlogin-pending-module-enable"))).toBe("[]");
  // Only once: another reload does not turn it on again.
  await page.reload();
  await expect(moduleRow(page, added)).toBeVisible();
  await page.waitForTimeout(500);
  expect(puts).toHaveLength(1);
  // A refused enable leaves the module off, says so, and is not retried.
  refuse = true;
  await page.evaluate(([entryKey, moduleId, id]) => localStorage.setItem(entryKey, JSON.stringify([{ moduleId, commit: "c".repeat(40), requestId: id, savedAt: Date.now(), userId: "admin-1" }])), ["lancerlogin-pending-module-enable", added, requestId] as const);
  await page.reload();
  await expect(card.getByRole("alert").filter({ hasText: "Attendance was added, but turning it on failed: Module settings changed elsewhere. Turn it on below and select Save modules." })).toBeVisible();
  await expect(moduleRow(page, added).getByRole("switch", { name: "Attendance", exact: true })).not.toBeChecked();
  expect(puts).toHaveLength(2);
  await page.reload();
  await expect(moduleRow(page, added)).toBeVisible();
  await page.waitForTimeout(500);
  expect(puts).toHaveLength(2);
  // A request that failed turns nothing on; the addition is no longer pending here, so the wish is forgotten.
  mock.completed = { ...completed, state: "failed", stage: "failed" };
  await page.evaluate(([entryKey, moduleId, id]) => localStorage.setItem(entryKey, JSON.stringify([{ moduleId, commit: "c".repeat(40), requestId: id, savedAt: Date.now(), userId: "admin-1" }])), ["lancerlogin-pending-module-enable", added, requestId] as const);
  await page.reload();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("lancerlogin-pending-module-enable") ?? "[]")[0]?.requestId ?? null)).not.toBe(requestId);
  expect(puts).toHaveLength(2);
  // It waits for a retry of the same addition; with no addition pending here, the next selection read forgets it.
  await page.reload();
  await expect.poll(() => page.evaluate(() => localStorage.getItem("lancerlogin-pending-module-enable"))).toBe("[]");
  expect(puts).toHaveLength(2);
});

test("on a shared browser profile, another Admin's wish to turn an added module on is neither acted on nor deleted, and an old unowned wish is dropped", async ({ page }) => {
  const added = "attendance";
  const mock = await setup(page, pluginState(), attendanceSnapshot({ enabled: false, selectionCompleted: true, setupReady: true }));
  mock.completed = modulesRequest({ requestId, state: "succeeded", stage: "succeeded", reloadReady: true, updatedAt: "2026-01-01T00:00:00.000Z" });
  const puts: unknown[] = [];
  await page.route("**/admin/modules", (route) => { if (route.request().method() !== "PUT") return route.fallback(); puts.push(route.request().postDataJSON()); return route.fulfill({ json: { ok: true } }); });
  // The signed-in Admin is admin-1. admin-2 added the module in this browser profile; an entry from the previous version names nobody.
  const other = { moduleId: added, commit: "c".repeat(40), requestId, savedAt: Date.now(), userId: "admin-2" };
  const unowned = { moduleId: "carpool", commit: "c".repeat(40), requestId, savedAt: Date.now() };
  await page.addInitScript(([key, entries]) => { if (!sessionStorage.getItem("seeded")) { sessionStorage.setItem("seeded", "1"); localStorage.setItem(key, entries); } }, ["lancerlogin-pending-module-enable", JSON.stringify([other, unowned])] as const);
  await page.goto("/settings/modules");
  await expect(moduleRow(page, added).getByRole("switch", { name: "Attendance", exact: true })).not.toBeChecked();
  // The selection read prunes this Admin's wishes only: admin-2's stays as it was, and the unowned one is dropped.
  await expect.poll(() => page.evaluate(() => localStorage.getItem("lancerlogin-pending-module-enable"))).toBe(JSON.stringify([other]));
  await page.waitForTimeout(500);
  expect(puts).toEqual([]);
  await expect(page.locator(".module-controls").getByText("was added and turned on")).toHaveCount(0);
});

const outreachUpdate = { ...official, version: "v0.2.0", latest: { tag: "v0.2.1", kind: "stable" as const, commit: "7".repeat(40) }, latestUnavailable: false, updateAvailable: true };
const carpoolUpdate = { id: "carpool", source, commit, official: false, selected: true, phase: "enabled" as const, version: "v0.9.0", latest: { tag: "v1.0.0", kind: "stable" as const, commit: stableRelease.commit }, latestUnavailable: false, updateAvailable: true };
// Both are pinned by the installation, so each update is a reviewed commit to the private repository.
const twoUpdates = () => pluginState({ installed: [{ ...outreachUpdate, selected: true }, carpoolUpdate], selection: { sha: selectionSha, present: true, officialModules: true, modules: [{ id: "hour-tracking", source: official.source, commit: official.commit, phase: "enabled" }, { id: "carpool", source, commit, phase: "enabled" }] } });

test("an official module follows its own releases: Update installs a newer one with no commit and no module management credential", async ({ page }, testInfo) => {
  // No module management credential, so the selection is unread: the official module can still be updated.
  const mock = await setup(page, pluginState({ credential: { state: "missing", expiresAt: null }, selection: null, installed: [outreachUpdate, { ...carpoolUpdate }] }));
  await dark(page);
  await page.goto("/settings/modules");
  const card = page.locator(".module-card");
  const row = moduleRow(page, "hour-tracking");
  await expect(row.locator(".plugin-version")).toHaveText("v0.2.0 · v0.2.1 available");
  await expect(row.locator(".module-source-details")).toContainText("Follows its own releases");
  const update = row.getByRole("button", { name: /^Update .+ to v0\.2\.1$/ });
  await expect(update).toBeEnabled();
  // A module the installation pins still needs the credential.
  await expect(moduleRow(page, "carpool").getByRole("button", { name: /^Update / })).toBeDisabled();
  await page.screenshot({ path: testInfo.outputPath("official-module-update-button.png") });
  const download = page.waitForEvent("download");
  await update.click();
  await download;
  expect(posted(mock, "prepare")).toEqual([{ mode: "modules" }]);
  for (const path of ["release", "review", "change"]) expect(posted(mock, path)).toEqual([]);
  await expect(card.getByRole("status").filter({ hasText: /^Updating .+ to v0\.2\.1\. Save the backup below, then confirm to install it\.$/ })).toBeVisible();
  const pending = card.locator(".plugin-pending");
  await expect(pending.getByRole("heading", { name: "Installing module changes" })).toBeVisible();
  await expect(pending).toContainText(/Back up this installation, then confirm to install .+ to v0\.2\.1\./);
  const confirmation = card.getByRole("button", { name: "I saved the backup: start update", exact: true });
  await expect(confirmation).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath("official-module-update.png"), fullPage: true });
  await confirmation.click();
  expect(posted(mock, "start")).toEqual([{ requestId, backupSaved: true }]);
});

// These run with and without plugins composed: a module is named by its ID when it is not installed here and by its
// label, which may be several words ("Outreach Participation"), when it is.
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
test("Update all lists each module's version change before anything is committed, then commits exactly those and starts one update", async ({ page }, testInfo) => {
  const mock = await setup(page, twoUpdates());
  await dark(page);
  await page.goto("/settings/modules");
  const card = page.locator(".module-card");
  const all = card.getByRole("button", { name: "Update all (2)" });
  await expect(all).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath("plugin-update-all-button.png") });
  await all.click();
  // Every module was looked up and reviewed, and nothing was committed: the dialog lists the change first.
  const dialog = page.getByRole("dialog", { name: "Update 2 modules" });
  await expect(dialog).toContainText("The changes are committed to lancerlogin.modules.json in the private deployment repository, then installed by one update with one backup and one confirmation.");
  await expect(dialog).toContainText("Versions checked just now. If the module selection changes before you confirm, the list is checked again and shown before anything is committed.");
  expect(posted(mock, "release")).toEqual([{ id: "hour-tracking", source: official.source }, { id: "carpool", source }]);
  expect(posted(mock, "review").map((body) => (body as ChangeBody).id)).toEqual(["hour-tracking", "carpool"]);
  expect(posted(mock, "change")).toEqual([]);
  const rows = dialog.locator(".update-all-list .plugin-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText(/^.+ v0\.2\.0 → v1\.0\.0/);
  await expect(rows.nth(0)).toContainText(`${official.source} · commit ${stableRelease.commit.slice(0, 12)}`);
  await expect(rows.nth(1)).toContainText(/^carpool v0\.9\.0 → v1\.0\.0/i);
  await expect(dialog.getByText("Not updated", { exact: true })).toHaveCount(0);
  const download = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Update 2 modules" }).click();
  await download;
  await expect(dialog).toHaveCount(0);
  // Two commits, each the change its review answered, without the trust flag (same source). The second module was
  // reviewed again at the same commit, against the selection the first commit made; then one prepare.
  expect(posted(mock, "review").map((body) => (body as ChangeBody).id)).toEqual(["hour-tracking", "carpool", "carpool"]);
  expect(posted(mock, "change")).toEqual([
    { action: "upgrade", id: "hour-tracking", source: official.source, commit: stableRelease.commit, selectionSha, reviewToken },
    { action: "upgrade", id: "carpool", source, commit: stableRelease.commit, selectionSha: "2".repeat(40), reviewToken },
  ]);
  expect(posted(mock, "prepare")).toEqual([{ mode: "modules" }]);
  await expect(card.getByRole("status").filter({ hasText: /^Updating .+? v1\.0\.0 and carpool v1\.0\.0\. Save the backup below, then confirm to install them\.$/i })).toBeVisible();
  const pending = card.locator(".plugin-pending");
  await expect(pending.getByRole("heading", { name: "Installing module changes" })).toBeVisible();
  await expect(pending.locator(".plugin-row")).toHaveCount(2);
  const confirmation = card.getByRole("button", { name: "I saved the backup: start update", exact: true });
  await expect(confirmation).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath("plugin-update-all.png"), fullPage: true });
  await confirmation.click();
  expect(posted(mock, "start")).toEqual([{ requestId, backupSaved: true }]);
  expect(posted(mock, "prepare")).toHaveLength(1);
});

test("Update all lists the modules it does not update with the reason, and commits only the ones it listed", async ({ page }, testInfo) => {
  const refusal = "The module supports LancerLogin >=3.0.0; this installation runs 2.1.0-beta.10.";
  // A module the page already knows has a newer release that is not offered: listed without a lookup.
  const notOffered = { ...carpoolUpdate, id: "skipper", source: "https://github.com/example/skipper.git", version: "v2.0.0", latest: { tag: "v2.0.0", kind: "stable" as const, commit: "f".repeat(40) }, updateAvailable: false, skipped: { tag: "v3.0.0", reason: "It needs LancerLogin 3.0.0 or later." } };
  const state = twoUpdates();
  const mock = await setup(page, { ...state, installed: [...state.installed, notOffered], selection: { ...state.selection!, modules: [...state.selection!.modules, { id: "skipper", source: notOffered.source, commit, phase: "enabled" }] } });
  await page.route("**/admin/plugins/review", (route) => {
    const body = route.request().postDataJSON() as ChangeBody; mock.posts.push({ path: "review", body });
    return route.fulfill({ json: reviewFor(body, { selectionSha: mock.state.selection!.sha, ...(body.id === "carpool" ? { metadata: { ...review.metadata, state: "incompatible", reason: refusal } } : {}) }) });
  });
  await dark(page);
  await page.goto("/settings/modules");
  await page.locator(".module-card").getByRole("button", { name: "Update all (2)" }).click();
  const dialog = page.getByRole("dialog", { name: "Update 1 module" });
  await expect(dialog.locator(".update-all-list .plugin-row")).toHaveCount(1);
  await expect(dialog.locator(".update-all-list")).toContainText(/v0\.2\.0 → v1\.0\.0/);
  const skipped = dialog.locator(".update-all-skipped");
  await expect(skipped).toHaveCount(2);
  await expect(skipped.nth(0)).toContainText(new RegExp(`^carpool v1\\.0\\.0 can't run on this LancerLogin; stays on v0\\.9\\.0\\.${escaped(refusal)} Update LancerLogin under Settings > Updates, then update carpool on its own\\.$`, "i"));
  await expect(skipped.nth(1)).toHaveText("skipper v3.0.0 is not offered yet; stays on v2.0.0.It needs LancerLogin 3.0.0 or later.");
  // Only the two modules with a newer release were looked up.
  expect(posted(mock, "release").map((body) => (body as ChangeBody).id)).toEqual(["hour-tracking", "carpool"]);
  await page.screenshot({ path: testInfo.outputPath("plugin-update-all-dialog.png") });
  const download = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Update 1 module" }).click();
  await download;
  expect(posted(mock, "change").map((body) => (body as ChangeBody).id)).toEqual(["hour-tracking"]);
  expect(posted(mock, "prepare")).toEqual([{ mode: "modules" }]);
});

test("Update all with nothing that can be updated says so and offers only Close", async ({ page }) => {
  const mock = await setup(page, twoUpdates());
  await page.route("**/admin/plugins/review", (route) => {
    const body = route.request().postDataJSON() as ChangeBody;
    return route.fulfill({ json: reviewFor(body, { selectionSha, metadata: { ...review.metadata, state: "incompatible", reason: "Not for this installation." } }) });
  });
  await page.goto("/settings/modules");
  await page.locator(".module-card").getByRole("button", { name: "Update all (2)" }).click();
  const dialog = page.getByRole("dialog", { name: "Nothing to update" });
  await expect(dialog).toContainText("None of these modules can be updated now. Nothing is committed.");
  await expect(dialog.locator(".update-all-skipped")).toHaveCount(2);
  await expect(dialog.getByRole("button", { name: /^Update / })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(posted(mock, "change")).toEqual([]);
});

test("cancelling Update all commits nothing", async ({ page }) => {
  const mock = await setup(page, twoUpdates());
  await page.goto("/settings/modules");
  const card = page.locator(".module-card");
  await card.getByRole("button", { name: "Update all (2)" }).click();
  const dialog = page.getByRole("dialog", { name: "Update 2 modules" });
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(posted(mock, "change")).toEqual([]);
  expect(posted(mock, "prepare")).toEqual([]);
  await expect(card.locator(".plugin-pending")).toBeHidden();
  await expect(card.getByRole("button", { name: "Update all (2)" })).toBeEnabled();
});

test("Update all checks the list again and shows it again when the selection changed after it was checked", async ({ page }) => {
  const mock = await setup(page, twoUpdates());
  await page.goto("/settings/modules");
  await page.locator(".module-card").getByRole("button", { name: "Update all (2)" }).click();
  const dialog = page.getByRole("dialog", { name: "Update 2 modules" });
  await expect(dialog.locator(".update-all-list .plugin-row")).toHaveCount(2);
  // Someone else commits to the selection before the Admin confirms; the release the lookup offers moves on too.
  mock.state = { ...mock.state, selection: { ...mock.state.selection!, sha: "9".repeat(40) } };
  await page.route("**/admin/plugins/release", (route) => { mock.posts.push({ path: "release", body: route.request().postDataJSON() }); return route.fulfill({ json: { release: newerRelease } }); });
  await dialog.getByRole("button", { name: "Update 2 modules" }).click();
  await expect(dialog.getByRole("status").filter({ hasText: "The list changed since it was checked, so it was checked again. Review it before you confirm." })).toBeVisible();
  await expect(dialog.locator(".update-all-list")).toContainText(/v0\.2\.0 → v1\.0\.1/);
  // The refused commit is the only one so far: nothing unseen was committed.
  expect(posted(mock, "change").map((body) => (body as { selectionSha: string }).selectionSha)).toEqual([selectionSha]);
  expect(posted(mock, "prepare")).toEqual([]);
  const download = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Update 2 modules" }).click();
  await download;
  expect(posted(mock, "change").slice(1)).toEqual([
    { action: "upgrade", id: "hour-tracking", source: official.source, commit: newerRelease.commit, selectionSha: "9".repeat(40), reviewToken },
    { action: "upgrade", id: "carpool", source, commit: newerRelease.commit, selectionSha: "a".repeat(40), reviewToken },
  ]);
});

test("Update all stops cleanly when an update is refused, leaving the earlier commit under Pending changes", async ({ page }) => {
  const mock = await setup(page, twoUpdates());
  const refusal = "The module supports LancerLogin >=3.0.0; this installation runs 2.1.0-beta.10.";
  let commits = 0;
  await page.route("**/admin/plugins/change", async (route) => {
    commits++;
    if (commits === 2) { mock.posts.push({ path: "change", body: route.request().postDataJSON() }); return route.fulfill({ status: 409, json: { error: refusal, code: "module_core_unsupported" } }); }
    return route.fallback();
  });
  await page.goto("/settings/modules");
  const card = page.locator(".module-card");
  await card.getByRole("button", { name: "Update all (2)" }).click();
  await page.getByRole("dialog", { name: "Update 2 modules" }).getByRole("button", { name: "Update 2 modules" }).click();
  await expect(card.getByRole("alert").filter({ hasText: /^Update all stopped: carpool could not be updated\./i })).toContainText(new RegExp(`${escaped(refusal)} Committed .+? v1\\.0\\.0; it is listed under Pending changes, and Apply changes installs it\\.`));
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(posted(mock, "change").map((body) => (body as ChangeBody).id)).toEqual(["hour-tracking", "carpool"]);
  // Nothing is started: the committed update waits under Pending changes with its Apply changes button.
  expect(posted(mock, "prepare")).toEqual([]);
  const pending = card.locator(".plugin-pending");
  await expect(pending.getByRole("heading", { name: /Pending changes/ })).toContainText("Not deployed");
  await expect(pending).toContainText(`Update hour-tracking from ${official.commit.slice(0, 12)} to ${stableRelease.commit.slice(0, 12)}`);
  await expect(card.getByRole("button", { name: "Apply changes", exact: true })).toBeEnabled();
  // One update is left, so Update all is gone and the carpool row still offers its own update.
  await expect(card.getByRole("button", { name: /^Update all/ })).toHaveCount(0);
  await expect(moduleRow(page, "carpool").getByRole("button", { name: /^Update carpool to v1\.0\.0$/i })).toBeEnabled();
});

test("editing the commit under Details withdraws the review, so the panel never installs a commit other than the one typed", async ({ page }) => {
  const mock = await setup(page);
  await page.goto("/settings/modules");
  await page.locator(".module-card").getByRole("button", { name: "Add module" }).click();
  const dialog = page.getByRole("dialog", { name: "Add module" });
  await dialog.getByLabel("Git repository URL").fill(source);
  await expect(dialog.getByRole("heading", { name: "Carpool (carpool)" })).toBeVisible();
  await dialog.getByRole("checkbox", { name: /I trust this source/ }).check();
  const install = dialog.locator(".module-actions .primary-button");
  await expect(install).toBeEnabled();
  await dialog.locator(".plugin-change-details > summary").click();
  await dialog.getByLabel("Commit SHA").fill(next);
  // The newest release's review and the trust tick are withdrawn at once, so nothing can be installed until the typed
  // commit has been checked.
  await expect(install).toBeDisabled();
  await expect(dialog.getByRole("checkbox", { name: /I trust this source/ })).toHaveCount(0);
  await install.click({ force: true });
  expect(posted(mock, "change")).toEqual([]);
  // The typed commit is checked by itself a moment later; trust is asked again for it.
  await expect(dialog.locator(".plugin-review code")).toHaveText(next.slice(0, 12));
  expect(posted(mock, "review").at(-1)).toEqual({ action: "add", source, commit: next, follow: "stable" });
  await expect(install).toBeDisabled();
  await dialog.getByRole("checkbox", { name: /I trust this source/ }).check();
  await install.click();
  await expect(dialog).toHaveCount(0);
  expect(posted(mock, "change")).toEqual([{ action: "add", id: "carpool", source, commit: next, follow: "stable", selectionSha, reviewToken, trustConfirmed: true }]);
});

for (const step of ["cancelled at the backup step", "backed up but not confirmed"] as const) test(`a second update after the first was ${step} starts a new backup instead of reusing the request the commit expired`, async ({ page }) => {
  const mock = await setup(page, twoUpdates());
  await page.goto("/settings/modules");
  const card = page.locator(".module-card");
  const confirmation = card.getByRole("button", { name: "I saved the backup: start update", exact: true });
  let download = page.waitForEvent("download");
  await moduleRow(page, "carpool").getByRole("button", { name: /^Update carpool to v1\.0\.0$/i }).click();
  await page.getByRole("dialog", { name: updateCarpool }).getByRole("button", { name: updateCarpool }).click();
  await download;
  await expect(confirmation).toBeEnabled();
  if (step === "cancelled at the backup step") {
    await card.locator(".web-update-backup").getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(confirmation).toHaveCount(0);
    // Cancel withdraws the prepared request on the server.
    expect(posted(mock, "cancel")).toEqual([{ requestId }]);
  }
  // Updating another module commits, which expires the first prepared request; the card reads its status again before
  // starting, so it prepares a new request and downloads its backup rather than resuming the expired one.
  download = page.waitForEvent("download");
  await moduleRow(page, "hour-tracking").getByRole("button", { name: /^Update / }).click();
  const second = page.getByRole("dialog", { name: /^Update / });
  await second.locator(".module-actions .primary-button").click();
  await expect(second).toHaveCount(0);
  await download;
  expect(posted(mock, "prepare")).toEqual([{ mode: "modules" }, { mode: "modules" }]);
  await expect(card.locator(".plugin-pending").getByRole("heading", { name: "Installing module changes" })).toBeVisible();
  await expect(card.locator(".plugin-pending .plugin-row")).toHaveCount(2);
  await expect(confirmation).toBeEnabled();
  await expect(card.locator(".web-update-status")).not.toContainText("could not be created");
  await expect(card.locator(".web-update-status")).toBeFocused();
  await confirmation.click();
  // The one start is for the new request.
  expect(posted(mock, "start")).toEqual([{ requestId: mock.update!.requestId, backupSaved: true }]);
  expect(mock.update!.requestId).not.toBe(requestId);
});

test("when the update cannot start after a commit, the change waits under Pending changes and the notice says so", async ({ page }) => {
  const mock = await setup(page, twoUpdates());
  await page.goto("/settings/modules");
  const card = page.locator(".module-card");
  await moduleRow(page, "carpool").getByRole("button", { name: /^Update carpool to v1\.0\.0$/i }).click();
  const dialog = page.getByRole("dialog", { name: updateCarpool });
  await expect(dialog.locator(".plugin-review")).toBeVisible();
  // The status read the card makes before starting fails, so it does not start.
  mock.statusFailure = true;
  await dialog.getByRole("button", { name: updateCarpool }).click();
  await expect(card.getByRole("status").filter({ hasText: "Committed the update of Carpool to v1.0.0, but its update did not start. It is listed under Pending changes; select Apply changes to install it." })).toBeVisible();
  const pending = card.locator(".plugin-pending");
  await expect(pending.getByRole("heading", { name: /Pending changes/ })).toContainText("Not deployed");
  await expect(pending.getByRole("heading", { name: "Installing module changes" })).toHaveCount(0);
  expect(posted(mock, "prepare")).toEqual([]);
  // Once status answers again, Apply changes installs it.
  mock.statusFailure = false;
  await card.getByRole("button", { name: "Refresh update status" }).click();
  const download = page.waitForEvent("download");
  await card.getByRole("button", { name: "Apply changes", exact: true }).click();
  await download;
  expect(posted(mock, "prepare")).toEqual([{ mode: "modules" }]);
});

// Optional modules follow their releases: the default for a module added here, a choice for one already installed.
const followedCarpool = { ...carpoolUpdate, follows: true };
const followedState = (row: Record<string, unknown> = followedCarpool) => pluginState({ installed: [official, row as PluginState["installed"][number]], selection: { sha: selectionSha, present: true, officialModules: true, modules: [{ id: "carpool", source, commit, follow: "stable", phase: "enabled" }] } });

test("Add module follows releases unless the Admin holds it at the commit, and the choice is part of what is reviewed", async ({ page }, testInfo) => {
  const mock = await setup(page);
  await dark(page);
  await page.goto("/settings/modules");
  const card = page.locator(".module-card");
  await card.getByRole("button", { name: "Add module" }).click();
  const dialog = page.getByRole("dialog", { name: "Add module" });
  await dialog.getByLabel("Git repository URL").fill(source);
  await expect(dialog.getByRole("heading", { name: "Carpool (carpool)" })).toBeVisible();
  // The choice sits under Details, clearly labelled, with following chosen.
  await dialog.getByText("Details", { exact: true }).click();
  const choice = dialog.getByRole("group", { name: "After this version" });
  const follow = choice.getByRole("radio", { name: /^Follow releases/ }); const hold = choice.getByRole("radio", { name: /^Hold at this commit/ });
  await expect(follow).toBeChecked(); await expect(hold).not.toBeChecked();
  await expect(choice).toContainText("Each update installs the module's newest stable release that this LancerLogin can run.");
  await expect(choice).toContainText("The module stays at exactly the commit above until you update it yourself.");
  await expect(dialog.locator(".plugin-review-details")).toContainText("Follows its own releases");
  await choice.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath("add-module-follow-choice.png") });
  // Holding withdraws the review at once and reviews the held entry: the trust tick then covers the exact commit.
  await dialog.getByRole("checkbox", { name: /its later releases can be installed without my review/ }).check();
  await hold.check();
  await expect(dialog.getByRole("button", { name: /^Add / })).toBeDisabled();
  await expect(dialog.locator(".plugin-review-details")).toContainText("Held at this commit");
  expect(posted(mock, "review").at(-1)).toEqual({ action: "add", source, commit: stableRelease.commit, follow: "hold" });
  await expect(dialog).not.toContainText(followStatement);
  const trust = dialog.getByRole("checkbox", { name: "I trust this source and reviewed this exact commit." });
  await expect(trust).not.toBeChecked();
  await trust.check();
  await dialog.getByRole("button", { name: "Add Carpool" }).click();
  await expect(dialog).toHaveCount(0);
  expect(posted(mock, "change")).toEqual([{ action: "add", id: "carpool", source, commit: stableRelease.commit, follow: "hold", selectionSha, reviewToken, trustConfirmed: true }]);
});

test("a module whose releases cannot be read is held at its commit, and the dialog says why", async ({ page }) => {
  const mock = await setup(page);
  const reason = "This module's releases could not be read: its repository is private, or GitHub did not answer. It cannot follow releases LancerLogin cannot read, so it is held at the exact commit instead.";
  await page.route("**/admin/plugins/review", (route) => { const body = route.request().postDataJSON() as ChangeBody; mock.posts.push({ path: "review", body }); return route.fulfill({ json: reviewFor(body, { follow: { available: false, reason } }) }); });
  await page.goto("/settings/modules");
  await page.locator(".module-card").getByRole("button", { name: "Add module" }).click();
  const dialog = page.getByRole("dialog", { name: "Add module" });
  await dialog.getByLabel("Git repository URL").fill(source);
  await expect(dialog.getByRole("heading", { name: "Carpool (carpool)" })).toBeVisible();
  // The addition was reviewed again as held, without the Admin doing anything.
  expect(posted(mock, "review")).toEqual([{ action: "add", source, commit: stableRelease.commit, follow: "stable" }, { action: "add", source, commit: stableRelease.commit, follow: "hold" }]);
  await expect(dialog.locator(".plugin-review-details")).toContainText("Held at this commit");
  await dialog.getByText("Details", { exact: true }).click();
  const choice = dialog.getByRole("group", { name: "After this version" });
  await expect(choice.getByRole("radio", { name: /^Hold at this commit/ })).toBeChecked();
  await expect(choice.getByRole("radio", { name: /^Follow releases/ })).toBeDisabled();
  await expect(choice.getByRole("status")).toHaveText(reason);
  await dialog.getByRole("checkbox", { name: "I trust this source and reviewed this exact commit." }).check();
  await dialog.getByRole("button", { name: "Add Carpool" }).click();
  await expect(dialog).toHaveCount(0);
  expect(posted(mock, "change")).toEqual([{ action: "add", id: "carpool", source, commit: stableRelease.commit, follow: "hold", selectionSha, reviewToken, trustConfirmed: true }]);
});

test("a followed module's row behaves like an official one: Update installs its newer release with no commit, and nothing shows when it is current", async ({ page }, testInfo) => {
  const mock = await setup(page, followedState());
  await dark(page);
  await page.goto("/settings/modules");
  const card = page.locator(".module-card");
  const row = moduleRow(page, "carpool");
  await expect(row.locator(".plugin-version")).toHaveText("v0.9.0 · v1.0.0 available");
  await row.locator(".module-source-details").getByText("Details", { exact: true }).click();
  await expect(row.locator(".module-source-details")).toContainText("Follows its own releases");
  await expect(row.locator(".module-source-details")).not.toContainText("Pinned by this installation");
  const update = row.getByRole("button", { name: /^Update .+ to v1\.0\.0$/ });
  await expect(update).toBeEnabled();
  await expect(row.getByRole("button", { name: /^Hold .+ at v0\.9\.0$/ })).toHaveText("Hold at this version");
  await expect(row.getByRole("button", { name: /^Follow releases of/ })).toHaveCount(0);
  await expect(row.getByRole("button", { name: /^Remove / })).toBeVisible();
  await row.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath("followed-module-row.png") });
  const download = page.waitForEvent("download");
  await update.click();
  await download;
  // No release lookup, review or commit: the update itself installs the newest release.
  expect(posted(mock, "prepare")).toEqual([{ mode: "modules" }]);
  for (const path of ["release", "review", "change"]) expect(posted(mock, path)).toEqual([]);
  await expect(card.locator(".plugin-pending")).toContainText(/Back up this installation, then confirm to install .+ to v1\.0\.0\./);
  // The update card names the release the request recorded, before the Admin confirms.
  mock.update = { ...mock.update!, moduleReleases: [{ id: "carpool", tag: "v1.0.0", label: "Carpool" }] };
  await card.getByRole("button", { name: "Refresh update status" }).click();
  await expect(card.locator(".web-update-module-releases")).toHaveText("Modules that follow their releases, after this update: Carpool v1.0.0.");
  await card.getByRole("button", { name: "I saved the backup: start update", exact: true }).click();
  expect(posted(mock, "start")).toEqual([{ requestId, backupSaved: true }]);
});

test("a followed module that is current has nothing to update, and works without the module management credential", async ({ page }) => {
  // Current: no Update button at all.
  await setup(page, followedState({ ...followedCarpool, version: "v1.0.0", updateAvailable: false }));
  await page.goto("/settings/modules");
  const row = moduleRow(page, "carpool");
  await expect(row.locator(".plugin-version")).toHaveText("v1.0.0 · Up to date");
  await expect(row.getByRole("button", { name: /^Update / })).toHaveCount(0);
  await expect(row.getByRole("button", { name: /^Hold / })).toBeEnabled();
});

test("without the module management credential a followed module can still be updated, from what the installed build follows", async ({ page }) => {
  const mock = await setup(page, pluginState({ credential: { state: "missing", expiresAt: null }, selection: null, installed: [official, followedCarpool, { ...carpoolUpdate, id: "held-module" }] }));
  await page.goto("/settings/modules");
  const row = moduleRow(page, "carpool");
  const update = row.getByRole("button", { name: /^Update .+ to v1\.0\.0$/ });
  await expect(update).toBeEnabled();
  // A held module still needs the credential, and changing the choice does too.
  await expect(moduleRow(page, "held-module").getByRole("button", { name: /^Update / })).toBeDisabled();
  const download = page.waitForEvent("download");
  await update.click();
  await download;
  expect(posted(mock, "prepare")).toEqual([{ mode: "modules" }]);
  expect(posted(mock, "change")).toEqual([]);
});

test("a held module can follow its releases and a followed one can be held at its version, each by one commit with nothing to install", async ({ page }) => {
  // Held: today's row, plus Follow releases.
  const held = pluginState({ installed: [official, carpoolUpdate], selection: { sha: selectionSha, present: true, officialModules: true, modules: [{ id: "carpool", source, commit, phase: "enabled" }] } });
  const mock = await setup(page, held);
  await page.goto("/settings/modules");
  const card = page.locator(".module-card");
  const row = moduleRow(page, "carpool");
  await row.locator(".module-source-details").getByText("Details", { exact: true }).click();
  await expect(row.locator(".module-source-details")).toContainText("Pinned by this installation");
  await expect(row.locator(".module-source-details")).not.toContainText("Follows its own releases");
  await expect(row.getByRole("button", { name: /^Update .+ to v1\.0\.0$/ })).toBeVisible();
  await expect(row.getByRole("button", { name: /^Remove / })).toBeVisible();
  await row.getByRole("button", { name: /^Follow releases of/ }).click();
  let dialog = page.getByRole("dialog", { name: /^Follow releases of/ });
  await expect(dialog).toContainText("there is nothing to install");
  await expect(dialog).toContainText("It starts from v0.9.0 and never goes below it.");
  // Following widens trust from one commit to every later release, so it asks for the same acknowledgement, with the
  // same statement, as adding a followed module. No Details, one button.
  await expect(dialog.getByText("Details", { exact: true })).toHaveCount(0);
  expect(posted(mock, "review")).toEqual([{ action: "upgrade", id: "carpool", source, commit, follow: "stable" }]);
  await expect(dialog).toContainText(followStatement);
  const followButton = dialog.getByRole("button", { name: "Follow releases", exact: true });
  await expect(followButton).toBeDisabled();
  await dialog.getByRole("checkbox", { name: "I trust this source, and its later releases can be installed without my review of each commit." }).check();
  await followButton.click();
  await expect(dialog).toHaveCount(0);
  expect(posted(mock, "change")).toEqual([{ action: "upgrade", id: "carpool", source, commit, follow: "stable", selectionSha, reviewToken, trustConfirmed: true }]);
  await expect(card.getByRole("status").filter({ hasText: /now follows its own releases\. Each update installs its newest release that this LancerLogin can run\.$/ })).toBeVisible();
  // Nothing was installed or started: no update was prepared and nothing is pending.
  expect(posted(mock, "prepare")).toEqual([]);
  await expect(card.locator(".plugin-pending")).toBeHidden();
  // The row now follows: Update installs without a commit, and it can be held again.
  await expect(row.locator(".module-source-details")).toContainText("Follows its own releases");
  await expect(row.getByRole("button", { name: /^Follow releases of/ })).toHaveCount(0);
  await row.getByRole("button", { name: /^Hold .+ at v0\.9\.0$/ }).click();
  dialog = page.getByRole("dialog", { name: /^Hold .+ at v0\.9\.0$/ });
  await expect(dialog).toContainText("Held at v0.9.0, the version installed now.");
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Hold at v0.9.0", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  // Reviewed and committed against the selection the first commit made.
  expect(posted(mock, "change").at(-1)).toEqual({ action: "upgrade", id: "carpool", source, commit, follow: "hold", selectionSha: "2".repeat(40), reviewToken });
  await expect(card.getByRole("status").filter({ hasText: /is held at v0\.9\.0\. It stays there until you update it or follow its releases again\.$/ })).toBeVisible();
  await expect(row.getByRole("button", { name: /^Follow releases of/ })).toBeVisible();
  expect(posted(mock, "prepare")).toEqual([]);
});

test("a held module whose releases cannot be read cannot be switched to following", async ({ page }) => {
  const held = pluginState({ installed: [official, carpoolUpdate], selection: { sha: selectionSha, present: true, officialModules: true, modules: [{ id: "carpool", source, commit, phase: "enabled" }] } });
  const mock = await setup(page, held);
  const reason = "Releases can be followed only for modules on github.com. This module is held at the exact commit instead.";
  await page.route("**/admin/plugins/review", (route) => { const body = route.request().postDataJSON() as ChangeBody; return route.fulfill({ json: reviewFor(body, { follow: { available: false, reason } }) }); });
  await page.goto("/settings/modules");
  await moduleRow(page, "carpool").getByRole("button", { name: /^Follow releases of/ }).click();
  const dialog = page.getByRole("dialog", { name: /^Follow releases of/ });
  await expect(dialog.locator(".plugin-refusal")).toContainText(reason);
  await expect(dialog.getByRole("button", { name: "Follow releases", exact: true })).toBeDisabled();
  expect(posted(mock, "change")).toEqual([]);
});

test("Update all handles followed and held modules together: only the held one is committed, and one update installs both", async ({ page }) => {
  const heldRow = { ...carpoolUpdate, id: "held-module" };
  const state = pluginState({ installed: [official, followedCarpool, heldRow], selection: { sha: selectionSha, present: true, officialModules: true, modules: [{ id: "carpool", source, commit, follow: "stable", phase: "enabled" }, { id: "held-module", source: "https://github.com/example/held.git", commit, phase: "enabled" }] } });
  const mock = await setup(page, state);
  await page.goto("/settings/modules");
  const card = page.locator(".module-card");
  await card.getByRole("button", { name: "Update all (2)" }).click();
  const dialog = page.getByRole("dialog", { name: "Update 2 modules" });
  await expect(dialog.locator(".update-all-list .plugin-row").filter({ hasText: /^carpool v0\.9\.0 → v1\.0\.0/i })).toContainText("Follows its own releases");
  const download = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Update 2 modules" }).click();
  await download;
  // The followed module needs no lookup, review or commit; the held one gets each, and keeps being held.
  expect(posted(mock, "release")).toEqual([{ id: "held-module", source: "https://github.com/example/held.git" }]);
  expect(posted(mock, "change")).toEqual([{ action: "upgrade", id: "held-module", source: "https://github.com/example/held.git", commit: stableRelease.commit, selectionSha, reviewToken }]);
  expect(posted(mock, "prepare")).toEqual([{ mode: "modules" }]);
  expect(mock.state.selection!.modules.map(({ id, follow }) => [id, follow ?? null])).toEqual([["carpool", "stable"], ["held-module", null]]);
});

test("a followed module with an undeployed change of source cannot be held at the version installed now", async ({ page }) => {
  // The selection points Carpool at a fork that is not installed yet: the installed commit belongs to the old repository.
  const state = pluginState({ installed: [official, followedCarpool], selection: { sha: selectionSha, present: true, officialModules: true, modules: [{ id: "carpool", source: "https://github.com/example/fork.git", commit, follow: "stable", phase: "enabled" }] } });
  await setup(page, state);
  await page.goto("/settings/modules");
  const row = moduleRow(page, "carpool");
  await expect(row.getByRole("button", { name: /^Remove / })).toBeVisible();
  await expect(row.getByRole("button", { name: /^Hold / })).toHaveCount(0);
});

test("modules a prepared update did not look up are named, and are not reported as being updated", async ({ page }) => {
  const second = { ...followedCarpool, id: "second-module" };
  const state = pluginState({ installed: [official, followedCarpool, second], selection: { sha: selectionSha, present: true, officialModules: true, modules: [{ id: "carpool", source, commit, follow: "stable", phase: "enabled" }, { id: "second-module", source: "https://github.com/example/second.git", commit, follow: "stable", phase: "enabled" }] } });
  const mock = await setup(page, state);
  // The Worker's answer to the preparation says which module it did not look up.
  await page.route("**/admin/web-updates/prepare", (route) => {
    mock.posts.push({ path: "prepare", body: route.request().postDataJSON() });
    mock.update = { ...modulesRequest({ requestId, state: "prepared", stage: "prepared", backupExported: false }), moduleReleases: [{ id: "carpool", tag: "v1.0.0", label: "Carpool" }] };
    return route.fulfill({ json: { releaseVersion: version, workflowUrl, request: mock.update, activeRequest: mock.update, latestCompletedRequest: null, deferredModules: [{ id: "second-module", label: "Second Module" }] } });
  });
  await page.goto("/settings/modules");
  const card = page.locator(".module-card");
  await card.getByRole("button", { name: "Update all (2)" }).click();
  const download = page.waitForEvent("download");
  await page.getByRole("dialog", { name: "Update 2 modules" }).getByRole("button", { name: "Update 2 modules" }).click();
  await download;
  const text = "This update does not update Second Module: LancerLogin could not look up its releases in time, so it keeps the installed version. Update it again after this update finishes. If it is skipped again, choose Hold at this version on its row, update it there, then choose Follow releases.";
  // The notice no longer claims both are being updated, and the card says the same beside what it does install.
  await expect(card.locator(".module-repository-status .settings-notice")).toHaveText(text);
  await expect(card.locator(".web-update-deferred")).toHaveText(text);
  await expect(card.locator(".web-update-module-releases")).toHaveText("Modules that follow their releases, after this update: Carpool v1.0.0.");
});
