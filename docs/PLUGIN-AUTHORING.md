# Writing a LancerLogin plugin

A plugin is a git repository that adds one module to LancerLogin Modular. An installation pins it to an exact commit, and LancerLogin composes it into that installation's own Worker and dashboard build. This guide takes a plugin from an empty repository to a release. [Module authoring](MODULE-AUTHORING.md) is the complete reference for the module contract, and [module plugins](MODULE-PLUGINS.md) explains how Administrators select, update and remove plugins.

Start from the template repository, [isriah/lancerlogin-plugin-template](https://github.com/isriah/lancerlogin-plugin-template). It contains a minimal Example Module (module ID `example-module`, table prefix `example_module_`) with a manifest, Worker and dashboard entries, one reviewed migration, unit tests, a release workflow and CI that verifies every commit against a public LancerLogin release; its README lists what to rename first. Two real plugins follow the same rules: the official Outreach plugin ([isriah/lancerlogin-outreach](https://github.com/isriah/lancerlogin-outreach)) and the Carpool plugin ([isriah/lancerlogin-carpool](https://github.com/isriah/lancerlogin-carpool)). Core's synthetic test plugin, `tests/fixtures/module-plugins/example`, uses every contribution point in a few small files.

## Trust model

A plugin is fully trusted code with the same access as LancerLogin itself: it runs inside the installation's Worker and dashboard, with read and write access to the installation's database and the network. Core gives plugin code a module-scoped database and withholds the Worker environment and Core secrets, and composition refuses imports of Core internals and of `cloudflare:` modules, but none of this is a sandbox. Composition imports your manifest and API entries in a child process to check them; that child has no credentials in its environment but runs as the same operating system user as the installation's deployment workflow, which holds its Cloudflare and GitHub credentials. Administrators install only plugins whose source they trust, at a commit they have reviewed. An installation can restrict which sources may be selected with `lancerlogin.plugin-sources.json` in its private deployment repository (see [allowed plugin sources](MODULE-PLUGINS.md#allowed-plugin-sources)). Write your plugin so that a reviewer can read it.

## Repository layout

```text
package.json          "type": "module", the "lancerlogin" field and peer dependencies
package-lock.json     required only when the plugin has runtime dependencies
src/manifest.ts       default export: the module definition
src/api.ts            default export: the Worker contribution
src/dashboard.tsx     default export: the dashboard contribution (optional)
migrations/           0001_name.sql ... and reviewed.json (optional)
```

The repository root is the plugin root. Composition refuses symbolic links and submodules, and every entry path must stay inside the plugin.

```json
{
  "name": "lancerlogin-module-example",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "lancerlogin": {
    "moduleId": "example",
    "contract": 1,
    "core": ">=2.1.0-beta.8 <3.0.0",
    "tablePrefix": "example_",
    "entries": { "manifest": "./src/manifest.ts", "api": "./src/api.ts", "dashboard": "./src/dashboard.tsx" },
    "migrations": "./migrations",
    "adoptedCoreMigrations": []
  },
  "peerDependencies": {
    "@lancerlogin/module-sdk": "^1.6.0",
    "react": "^19.1.1"
  }
}
```

- `moduleId` is lowercase letters, digits and single hyphens, and never changes once installations use it. It must not be a first-party module ID (`attendance`) or another installed plugin's ID.
- `contract` is the module contract major, which is also the major version of `@lancerlogin/module-sdk`. Core 2.x implements contract 1.
- `core` is the range of LancerLogin releases the plugin supports: space-separated `>=`, `>`, `<=`, `<` or `=` comparators, with `||` between alternatives. Composition refuses the plugin for a Core outside it, before an installation build or web update starts. A beta Core sorts just below its release: `>=2.1.0-beta.8 <3.0.0` accepts 2.1.0-beta.8, later 2.1.0 betas, every stable 2.x release from 2.1.0 and later 2.x betas such as 2.2.0-beta.1. An upper bound on a stable release excludes that release's betas, so `<3.0.0` never accepts a 3.0.0 beta, and `>=2.0.0` does not accept a 2.0.0 beta.
- `tablePrefix` names every table, index and trigger the plugin owns. It ends in `_` and must not overlap a Core prefix or another module's.
- `entries.manifest` and `entries.api` are required (`.ts`, `.js` or `.mjs`); `entries.dashboard` is optional (`.tsx`, `.ts`, `.jsx`, `.js` or `.mjs`).
- `migrations` points at the migrations directory, `adoptedCoreMigrations` lists historical Core migrations a module that moved out of Core adopts, and the optional `upgradeRequiresMigrations` names earlier migrations an installation must already have applied before it can upgrade to this release. See [Migrations](#migrations).
- **Peer dependencies.** Declare `@lancerlogin/module-sdk`, `react` and, for maps, `leaflet` as `peerDependencies`. They are never installed for the plugin: the composed build uses Core's single copy, and composition refuses a peer that Core does not provide or whose installed version is outside your range.
- **Other dependencies.** Put any other runtime package in `dependencies` and commit `package-lock.json`. Composition runs `npm ci` with install scripts disabled and without development or peer dependencies. Development dependencies, such as TypeScript or test tools, are for your own repository only: composition refuses an import of a `devDependencies`-only package from any file reachable from your entries through relative imports. Your tests and release scripts, which the entries do not import, may use them.
- **Imports.** Plugin code imports only its own files, declared dependencies, `node:` built-ins and `@lancerlogin/module-sdk` (with its `/api` and `/dashboard` entry points). Imports of Core source, other `@lancerlogin/*` packages, `cloudflare:` modules (such as `cloudflare:workers`, which exposes the Worker environment and its secrets), URLs, absolute paths and `#` specifiers are refused, as are dynamic `import()` or `require()` calls without a string literal and `tsconfig` path remapping. Use the services and module settings the SDK provides instead of Worker bindings.

## Manifest

The manifest declares everything Core needs to know before any plugin code runs. Its `id`, `contractVersion` and `tablePrefix` must equal the package values, and it must be `available`.

```ts
import { defineModuleManifest } from "@lancerlogin/module-sdk";

export default defineModuleManifest({
  id: "example",
  label: "Example",
  description: "Track Example items.",
  contractVersion: 1,
  available: true,
  dependencies: [],
  capabilities: [{ id: "example.manage", label: "Manage Example", operator: true }],
  navigation: [{ label: "Example", path: "/example" }],
  settings: [{ label: "Example", path: "/settings/example" }],
  setup: { version: 1, steps: [{ id: "catalog", label: "First Example item", required: true }] },
  jobs: [{ id: "example.digest", interval: 300_000, label: "Example digest" }],
  discordCommands: [],
  apiRoutes: [
    { path: "/admin/example", match: "prefix", access: "workspace" },
    { path: "/public/example", match: "prefix", access: "service" },
    { path: "/module-setup/example", match: "prefix", access: "setup" },
  ],
  tablePrefix: "example_",
  persistence: { tables: ["example_items"], sharedFields: [], transientAuthority: [] },
  backup: { version: 1, tables: ["example_items"] },
  lifecycle: { cleanupTargets: ["example_items", "platform_module_setup_progress:example", "platform_module_assignments:example"] },
  deletedData: ["Example items"],
});
```

Core's registry rejects conflicting IDs, capabilities, routes, dashboard paths, Discord commands, report datasets, interfaces, tables and table prefixes, so a plugin that clashes with another installed module is refused before the build. Report datasets, report filters, Discord commands and walkthroughs are described in [module authoring](MODULE-AUTHORING.md#manifest).

### Calling other modules

From SDK 1.1.0 (declare `@lancerlogin/module-sdk` `^1.1.0`), a plugin can offer Worker calls to other modules and call theirs, instead of reading their tables. A provider declares `interfaces`, each namespaced by its module ID with a whole-number version and operations; every operation names the provider capability a signed-in caller needs, a plain-language label Admins read, and whether it is `grantable` to another module. A consumer declares `uses` with the interface, version, the operations it calls, whether it is `required` and a `reason` shown to Admins:

```ts
uses: [{ interface: "example.items", version: 1, operations: ["list"], required: false, reason: "Show Example items beside each run" }],
```

A required use behaves like a dependency: composition refuses the plugin without a provider that offers that version and every listed operation, and it can be enabled only with the provider. An optional use may be missing. Calls are available only while both modules are enabled and the provider is set up, and only with the signed-in user's own access to the provider or a grant an Admin gives the consumer in **Settings > Modules**. See [cross-module calls](MODULE-AUTHORING.md#cross-module-calls) for the full rules.

### Notion databases

From SDK 1.8.0 (declare `@lancerlogin/module-sdk` `^1.8.0`), a plugin uses Notion through Core's one connection instead of keeping its own token. Declare the databases it needs in the manifest:

```ts
notion: {
  users: ["list"],
  bindings: [
    { id: "orders", label: "Ordering database", reason: "Part requests are added to this database", required: true, kind: "data_source", operations: ["query", "pages.create"] },
  ],
},
```

`operations` is any of `retrieve`, `query`, `pages.create`, `pages.retrieve`, `pages.update`, `pages.trash`, `pages.content` (SDK 1.15.0: read a row's body) and `comments.create`; `users` is any of `list`, `retrieve` and `email`. Ask only for what the plugin calls: an Admin sees each binding's label and reason when choosing its database, and Core refuses everything else. In the Worker, call `services.notion` with the binding's `id`; see **Notion** in [Module authoring](MODULE-AUTHORING.md) for the calls, the page check, failures and limits. On the dashboard, `<NotionBindingField moduleId="..." bindingId="orders" />` from `@lancerlogin/module-sdk/dashboard` is the picker for an Admin-only setup or settings page. Place one for every binding: the plugin's own page is the only place an Admin chooses its databases, and **Settings > Integrations > Notion** links there from **Used by**, to the first page in the manifest's `settings`. Comments a plugin posts with `createComment` appear in Notion under the plugin's label. From SDK 1.9.0 (declare `@lancerlogin/module-sdk` `^1.9.0`), a plugin that declares `comments.create` can place `<NotionCommentNameField moduleId="..." />` from `@lancerlogin/module-sdk/dashboard` on an Admin-only settings page, so an Admin can choose another name for that plugin's comments; Core stores the name and sends it. `@lancerlogin/module-sdk` also exports helpers that call nothing: `parseNotionId`, `formatNotionId`, `sameNotionId`, `notionLink`, `validNotionUrl` and `decodedNotionPropertyId`.

#### Columns: the standard for every plugin that writes to Notion

From SDK 1.12.0 (declare `@lancerlogin/module-sdk` `^1.12.0`), declare the columns a binding needs instead of requiring exact column names. Every new plugin that links a Notion database does this, and so does any similar workflow that maps a team's own table to what a plugin needs. Core then shows the Admin one table for every plugin: what the plugin needs, Core's best guess from the database's columns, and a match pill for each, and the Admin confirms the guesses, picks other columns, or has Core create a missing column or option. Columns the plugin does not use are listed as ignored, and extra columns never stop a plugin.

```ts
{ id: "log", label: "Chore log", reason: "One row per person per chore per day", required: true, kind: "data_source", operations: ["retrieve", "query", "pages.create"],
  columns: [
    { id: "name", label: "Name", types: ["title"], required: true },
    { id: "person", label: "Person", types: ["people"], required: true, help: "Who is assigned", aliases: ["Assignee", "Member"] },
    { id: "status", label: "Status", types: ["select", "status"], required: true, options: [{ id: "assigned", label: "Assigned" }, { id: "replacement", label: "Replacement" }] },
    { id: "chore", label: "Chore", types: ["relation"], required: true, relatesTo: "chores" },
    { id: "notes", label: "Notes", types: ["rich_text"], required: false },
  ] },
```

- **`id`** is the plugin's own name for the column and must not change between releases. **`label`** is the usual name: it is matched first and is the name a created column gets. **`types`** lists the Notion types the plugin can read and write, in order of preference; a created column gets the first one Core can create. **`aliases`** are other names worth guessing from. **`relatesTo`** names another of the plugin's bindings that a relation must point to. **`options`** lists the dropdown options the plugin writes; each must be matched or created. A binding with `columns` needs the `retrieve` operation, and at most one column may use the title.
- **Guesses** come from the exact name, then the same name ignoring case, spaces, punctuation and a plural "s", then the aliases. Core guesses only columns of a usable type, uses each column once, and makes no guess when two columns are equally likely.
- **Creating.** Core creates text, number, select, multi-select, date, person, files, checkbox, URL, email, phone and timestamp columns, and adds options to select and multi-select columns, all in one request when the Admin saves. It never renames, retypes or removes anything. It cannot create titles, relations, formulas, rollups or status columns, or add status options; the table tells the Admin to add those in Notion.
- **In the Worker**, `services.notion.columns(binding)` reads the database (one request) and returns `{ matches, problems, messages, source }`. Each match holds Notion's `propertyId`, the column's current `name` and `type`, and for declared options Notion's option `id` by the plugin's option ID. Write properties by `propertyId`, and options by their `id`, so renaming a column or option in Notion changes nothing. A non-empty `problems` (a column deleted or retyped in Notion, an option removed, a required column never matched) means stop the work that needs that column and show `messages` on the plugin's status; the Admin fixes it in the same table, where only those rows are flagged. `binding(binding).columns` returns the saved matches without a Notion request, for code that runs between checks.
- **Existing installations** need no new setup: until an Admin saves matches, `columns()` matches by exact name, and Core saves those matches when every required column is found that way. A plugin that recorded property IDs from its own layout check passes them as `columns(binding, { known: { [columnId]: { propertyId, options? } } })`; Core tries those first, so a column renamed before the upgrade stays matched. Each problem carries its own `message`. Matches are not in backups; after a restore the same exact-name check runs again.
- **On the dashboard**, `<NotionBindingField>` shows the table by itself for a binding with columns; there is no separate Verify step to build. Its `onChanged(bound, ready)` says when the database is chosen and its columns are matched, so a plugin that checks its databases can do that as soon as `ready` is true.

A plugin that needs to know which member is which Notion account does not declare a People database of its own: Core keeps that match for every module (**Settings > Integrations > Notion > People matching**), and `listNotionPeopleAccounts(db, installationId)` from `@lancerlogin/module-sdk/api` (SDK 1.10.0) reads it without a Notion request. See **People matching** in [Module authoring](MODULE-AUTHORING.md#worker-contribution).

The scoping keeps one plugin's bug out of another plugin's database. It is not a sandbox: a plugin is trusted code, as the trust model above says. In the README, tell Admins which of Notion's five capabilities the plugin needs (Read content, Insert content, Update content, Insert comments, Read user information).

### Permissions and navigation

- **Routes.** A plugin's API routes are exact or prefix routes under its own name: `/admin/<module>` with `workspace` access (signed-in users), `/public/<module>` with `service` access (no sign-in; the module must be enabled) and `/module-setup/<module>` with `setup` access. The name is the module ID, or the table prefix without its final `_` and with hyphens for underscores.
- **Roles.** Admins can use every module. Operators use a module only when an Admin assigns it to them, and receive the capabilities marked `operator: true`. A navigation link is not authorization: in each handler, call `requireRole(["admin"])` or `requireRole(["admin", "operator"])` for anything narrower than the route's access, and `requireDashboardOrigin(message)` before a state change from the dashboard.
- **Navigation and settings.** `navigation` paths appear in the workspace menu while the module is enabled and set up. `settings` paths appear under **Settings**; they are Admin-only unless the dashboard page is marked `operator: true`. Dashboard paths must not be used by Core or another module.

### Settings and setup steps

Each setup step needs a persisted prerequisite. In the Worker contribution, `setup.predicates[stepId]` returns an SQL predicate Core evaluates for the setup checklist, and `setup.stepValid(db, stepId)` confirms the step against the database. In the dashboard contribution, `setup` is the component shown until the required steps are complete; it receives the module snapshot, `navigate` and `onReady`. Store settings in the plugin's own tables, behind the settings page and its own `/admin/<module>` routes. Secrets such as provider API keys are encrypted with `services.credentials` and stored only as ciphertext in the plugin's tables; plugins never read deployment variables.

## Worker contribution

```ts
import { defineApiModule } from "@lancerlogin/module-sdk/api";

const installationId = "primary";

export default defineApiModule({
  moduleId: "example",
  routes: {
    "/admin/example": async (context) => {
      if (context.url.pathname !== "/admin/example/items") return undefined;
      await context.requireRole(["admin", "operator"]);
      const result = await context.db.prepare("SELECT id, title FROM example_items WHERE installation_id = ? ORDER BY title").bind(installationId).all();
      return context.respond({ items: result.results ?? [] });
    },
    "/public/example": async () => undefined,
    "/module-setup/example": async () => undefined,
  },
  setup: {
    predicates: { catalog: (installation) => ({ sql: "EXISTS (SELECT 1 FROM example_items WHERE installation_id = ?)", bindings: [installation] }) },
    stepValid: async (db, stepId) => stepId === "catalog" && Boolean(await db.prepare("SELECT 1 FROM example_items WHERE installation_id = ? LIMIT 1").bind(installationId).first()),
  },
  jobs: { "example.digest": async ({ db }) => ({ checked: true }) },
  cleanup: { steps: [{ kind: "delete", table: "example_items" }, { kind: "assignments" }] },
  backup: { version: 1, tables: { example_items: ["installation_id", "id", "title", "created_at"] } },
});
```

Provide exactly one handler for every declared route, setup step, job, report dataset, Discord command, Discord command with suggestions, Discord action and interface operation, and nothing undeclared; Core refuses the contribution otherwise. A route handler returns `undefined` for requests in its family that it does not handle. Handlers receive `request`, `url`, the module-scoped `db`, Core `services` (shared Google Calendar, Discord and email connections, FIRST team data, Notion through declared databases, module credentials, and `services.modules` for other modules' interfaces), `requireRole`, `json`, `body`, `respond`, `respondReadOnly` (SDK 1.18.0, below), `requireDashboardOrigin` and `dashboardOrigin`. The database rechecks the module's lifecycle and the user's authority with every statement. Read Core data only through the SDK's projections (`listActiveRosterIdentities`, `activeRosterIdentity`, `listActiveRosterWithLabels`, `installationTimeZone`, `createMeetingReferenceAccess`, and from SDK 1.7.0 the Attendance day projections `meetingsOnLocalDate`, `presentMembersForDay` and `expectedMembersForDay`, which return nothing while Attendance is unavailable, and from SDK 1.10.0 `listNotionPeopleAccounts`, which says which member is which Notion account and returns nothing until an Admin has verified a People database), and from SDK 1.11.0 `listLabels`, every roster label including empty ones (from SDK 1.14.0 with `color`, the linked Discord role's color as `#rrggbb` or `null`), and `reportingStartDate`, a module's reporting start date, and from SDK 1.19.0 `activeRosterIdentityByTypedId` and `activeRosterIdentitiesByTypedIds`, which find active members by a member ID someone typed, former IDs included), never another module's tables. Find a member by a typed member ID only through those two: an Admin can change a member's ID, and Core keeps the old one so forms, files and backups written before the change still find the member. Their rules: case is ignored, the member who holds an ID now always wins over one who held it before, and an ID held now by an inactive member, or by two members differing only by case, finds no one. To keep working on a Core older than SDK 1.19.0, look the function up at run time and fall back to your own query when it is missing: `import * as sdk from "@lancerlogin/module-sdk/api"`, then `const lookup = (sdk as Record<string, unknown>).activeRosterIdentityByTypedId`. Who checked in and who was expected are visible to any enabled module that reads them, so name that in the capability label of the work that uses them. Jobs run on Core's scheduler while the module is enabled; persist retry state and keep provider operations idempotent. Optional fields such as `freshEnable` (idempotent default rows on first enablement), `reportFilters`, `rosterReferences` and `privateResponseRoutes` are covered in [module authoring](MODULE-AUTHORING.md#worker-contribution).

From SDK 1.13.0 (declare `@lancerlogin/module-sdk` `^1.13.0`), a plugin can show a line at the kiosk, or hold a check-out, with `kiosk` on the Worker contribution; the manifest declares nothing for it. Core calls the hooks on kiosk scans only, for an enabled, set-up plugin, with the plugin's scoped `db`, the member, the meeting and the meeting's local date. Text is plain: a title of at most 60 characters and at most 2 lines of at most 80. Each call has 1500 ms; a throw, a timeout or a malformed answer counts as no notice or `allow`, so attendance never waits on a plugin. A `block` refuses only a live scan the member is still standing at; a queued or late scan is recorded with the notice instead. From SDK 1.14.0, a check-out hook can also read one row of a declared Notion database with `notion.page` before it refuses. See **Kiosk scans** in [module authoring](MODULE-AUTHORING.md#worker-contribution) for the full rules.

After a successful `POST`, `PUT`, `PATCH` or `DELETE` on a plugin's routes, Core wakes the plugin's scheduler jobs so the work the request queued runs within seconds. From SDK 1.18.0 (declare `@lancerlogin/module-sdk` `^1.18.0`), a request that changes nothing, such as a `POST` that only previews, answers with `context.respondReadOnly(body, status?)` instead of `context.respond`, and Core wakes no job for it. It is otherwise the same response. Use it only when the request wrote nothing a job acts on; a plugin that never calls it keeps the earlier behaviour.

```ts
if (context.url.pathname === "/admin/example/items/preview" && context.request.method === "POST") {
  await context.requireRole(["admin", "operator"]);
  const input = await context.json<{ id?: string }>(4096);
  const existing = await context.db.prepare("SELECT 1 FROM example_items WHERE installation_id = ? AND id = ?").bind(installationId, input.id).first();
  return context.respondReadOnly({ id: input.id, exists: Boolean(existing) });
}
```

```ts
import type { KioskCheckOutDecision } from "@lancerlogin/module-sdk/api";

// In defineApiModule({ ... }), beside routes and jobs:
kiosk: {
  checkIn: async ({ db, memberId, localDate }) => {
    const chore = await todaysChore(db, memberId, localDate);
    return chore ? { title: `Your chore today: ${chore.name}`, lines: [`Area: ${chore.area}`] } : undefined;
  },
  checkOut: async ({ db, memberId, localDate }): Promise<KioskCheckOutDecision> => {
    const chore = await todaysChore(db, memberId, localDate);
    if (!chore || chore.done) return { outcome: "allow" };
    return { outcome: "warn", notice: { title: "Your chore isn't marked Done", lines: [`${chore.name}: tick it Done before you leave.`] } };
  },
},
```

A provider implements its interfaces under `interfaces`, one handler per declared operation. Each handler receives the provider's own scoped `db` and `services`, the `caller` (calling module, with the signed-in `userId` or the `grantId`) and the JSON input, validates the input and returns a JSON result or throws `HttpError`, which the caller receives with the same status and message. A consumer calls `services.modules.interface(id, version)`, which returns nothing when the interface is unavailable, then `call(operation, input)`. Input and result are plain JSON of at most 64 KB. A call is not atomic with the consumer's own writes, so keep operations idempotent and call them from a job with retry state:

```ts
interfaces: {
  "example.items": { list: async ({ db }) => ({ items: await listItems(db) }) },
},
jobs: {
  "relay.sync": async ({ services }) => {
    const items = await services.modules.interface("example.items", 1);
    if (!items) return { available: false };
    return items.call("list", {});
  },
},
```

## Dashboard contribution

```tsx
import { dashboardApi, defineDashboardModule, type DashboardSetupProps } from "@lancerlogin/module-sdk/dashboard";
import "./example.css";

function Workspace() {
  return <section className="ui-card" aria-labelledby="example-title"><h1 id="example-title">Example</h1></section>;
}

function Setup({ module, onReady }: DashboardSetupProps) {
  return <section className="ui-card"><h1>Set up {module.label}</h1><button className="ui-button" onClick={onReady}>Done</button></section>;
}

export default defineDashboardModule({
  moduleId: "example",
  routes: [{ path: "/example", render: () => <Workspace /> }],
  settingsPages: [{ path: "/settings/example", render: () => <section className="ui-card"><h1>Example settings</h1></section> }],
  setup: Setup,
});
```

`routes` render every navigation path and `settingsPages` exactly the manifest's settings paths. From SDK 1.5.0 (declare `@lancerlogin/module-sdk` `^1.5.0`), a module with report datasets that offer the period filter can place `<ReportingStartDateField moduleId="example" />` in an Admin-only settings section. It edits the module's reporting start date (operational baseline), which Core stores and uses for that module's datasets, through `GET` and `PUT /admin/modules/:moduleId/report-baseline`; it shows a warning for a date in the future. From SDK 1.11.0, a dated report dataset can instead set `baselineModule` to another module's ID, such as `"attendance"`, to use that module's reporting start date; that module must date its own reports with its own date. A module whose dated datasets all borrow a date has no reporting start date of its own, so it places no `ReportingStartDateField`, and can read the same date in its Worker with `reportingStartDate`. `publicPages` render pages anyone can open without signing in at a single-segment base path, such as `/visit`, and every path below it, which `render` receives as `subpath` (see [module authoring](MODULE-AUTHORING.md#dashboard-contribution)). Call the plugin's own routes with `dashboardApi`. Import UI helpers only from the SDK (`useModalFocus`, `usePath`, `RouteLink`, `SettingsSectionNavigation`, `MonthCalendar` and the others listed in [module authoring](MODULE-AUTHORING.md#dashboard-contribution)). From SDK 1.13.0 (declare `@lancerlogin/module-sdk` `^1.13.0`), `<InfoTip label="About this setting">Text</InfoTip>` is Core's "i" tip with its styles; use it instead of a copy. From SDK 1.14.0 (declare `^1.14.0`), `<LabelChip name={label.name} color={label.color} />` shows a label from `listLabels` as Core's label chip, with a colored left edge for a label linked to a colored Discord role; never use the color as text color. Core wraps plugin pages in an element with `data-module="<module id>"`; prefix every selector in the plugin stylesheet with `:where([data-module="<module id>"])` and follow [UI standards](UI-STANDARDS.md). A dashboard contribution that fails validation is left out and reported in the browser console, while Core and other modules keep working.

## Migrations

- Name files `NNNN_name.sql` with lowercase letters, digits and underscores, numbered contiguously from `0001`. List every file, in order, in `migrations/reviewed.json` with its SHA-256 over LF line endings: `[{ "name": "0001_create_example_tables.sql", "sha256": "<64 hex digits>" }]`. The directory holds nothing else.
- Migrations are forward-only. Never edit, rename or remove a released migration; add a new one. Composition refuses a file whose hash does not match `reviewed.json`, and an installation refuses a plugin whose migrations are not an exact continuation of what it already applied, so a plugin can never move to an older commit behind its applied migrations.
- A migration may create, alter and drop only the plugin's own prefixed tables, indexes and triggers. It may reference `installations`, `members`, `users` and `member_labels` by foreign key with `ON DELETE CASCADE` or `ON DELETE SET NULL`. It may not change Core tables or use PRAGMA, ATTACH, views, temporary or virtual tables. Scope every row by `installation_id`.
- The tables the migrations produce must equal the manifest's `persistence.tables`.
- **How Core applies them.** Right after first-Admin setup, before a new deployment serves its first request, and on every five-minute maintenance pass, the Worker applies each plugin's pending migrations through a per-module ledger, one atomic D1 batch per migration, and then registers a new plugin as disabled. A plugin whose migration fails stays "setup incomplete" and retries without affecting other modules.
- **Requiring an earlier release on the upgrade path.** Migrations run before any of the new release's code, so a release whose code moves data at run time and a later release whose migration drops the old table would lose that data on an installation that jumps straight to the later one. The later release lists the earlier release's migration in `upgradeRequiresMigrations`, an array of the plugin's own migration file names in ascending order. Each must be a migration the plugin ships, and not its newest one; composition refuses anything else. The rule applies only to upgrades: an installation that already applied some of the plugin's migrations but not every listed one is refused. A fresh install, with no migrations of the plugin applied yet, runs every migration in order and is unaffected.
  - Settings > Modules refuses to pin such a commit, at review and again at commit, with the code `upgrade_path_required` and a message that names the missing migration and asks the Admin to install the release that adds it first. This check reads `package.json` through GitHub's public API, so it covers `github.com` sources; for other hosts, private repositories and hand-edited pins it cannot run.
  - Reconciliation enforces the same rule. If such a build is deployed anyway, none of the plugin's pending migrations are applied and its new definition is not recorded; the failure is reported for that module and retried on every reconciliation pass (about once a minute per Worker isolate, and on the five-minute maintenance pass). The module keeps its lifecycle state, so while the build runs, the new release's code serves against the older schema. Settings > Modules shows Admins **Update not finished** on the module's row with the same message, when it was last tried and since when it has been failing, until an attempt succeeds. Any other migration failure is shown there too, with a generic message and its error code. Pin the required release, let that update finish, then pin the newer one again.
  - Example: Guest Visits v0.3.0 shipped `0004_drop_first_caches.sql` and moves FIRST credentials out of `visits_first_credentials` into Core's FIRST connection at run time, after migrations. A later release that drops that table in `0005_drop_first_credentials.sql` declares:

    ```json
    "lancerlogin": {
      "migrations": "./migrations",
      "upgradeRequiresMigrations": ["0004_drop_first_caches.sql"]
    }
    ```

    An installation on Guest Visits v0.2.x has applied only `0001` to `0003`, so it must update to v0.3.0 first; a new installation installs the later release directly. Say so in the release notes, since the refusal can name only the migration, not the release that added it.
  - Older Cores refuse a plugin with this key at composition (unknown key), so set the plugin's `core` range to a Core that supports it.
- **Adopting existing tables.** A module that moved out of Core lists the historical Core migrations that created its tables in `adoptedCoreMigrations`, in ascending order. Each must exist in the Core release and change only tables with the plugin's prefix. The ledger records them as an adopted baseline without running SQL, and the plugin's own migrations continue from there. New plugins leave the list empty. See [moving a first-party module into a plugin](MODULE-AUTHORING.md#moving-a-first-party-module-into-a-plugin).

## Backups and restore

Entire-installation backups include each plugin's portable rows in a separate `externalModules` section with its source and commit. Declare portable tables in the manifest's `backup.tables` and operational state (leases, public submissions, stored credentials) in `backup.nonPortableTables`. The Worker contribution's `backup` adapter lists the portable tables in parent-first order with their columns and the manifest's backup version, and may add `normalize` (convert rows from older backup versions), `validate`, `neutralize` (stop transient authority, credentials, leases and pending work from reviving) and `pausedOperations`. Increase `backup.version` whenever the portable shape changes, and keep `normalize` able to read every earlier version. Restoring a backup that holds a plugin the installation does not have, or a newer backup version than the installed plugin supports, is refused until the Administrator installs the plugin or explicitly discards its data. See [backup and restore](BACKUP-RESTORE.md#plugin-modules).

## Cleanup on removal

Disabling a module removes access at once and retains its data for seven days; then Core deletes it with the plugin's cleanup steps. Declare `cleanup.steps` child-first: `delete` or `reset` for the plugin's own tables, `assignments` for its Operator assignments, and optionally `{ kind: "delete", table: "platform_module_setup_progress", where: "module_id=?", bindings: ["<module id>"] }` for its setup progress. List the same targets in the manifest's `lifecycle.cleanupTargets`, and describe what deletion removes in `deletedData`. Core records the cleanup steps when the plugin is installed, so data is still deleted if the plugin's code is removed later. Append new steps at the end; never reorder them, because deletion progress is stored by position. Add a `cleanup.blocker` when in-flight work must finish first.

## Develop locally

From a LancerLogin Core checkout that includes the local development loop (v2.0.0-beta.13 or later), with the plugin in a folder beside it:

```bash
npm ci --no-audit
npm run plugins:dev -- --plugin ../lancerlogin-example
```

The command takes a snapshot of the plugin folder, including uncommitted changes but not ignored files, commits it to a throwaway repository under `.provision/plugin-dev/`, and composes that commit with the same checks an installation build runs: package, contract and Core range, imports, peer dependencies, locked dependency install, manifest, API shape, migrations and conflicts with every other module. Core's official modules are included unless you pass `--no-official-modules`; repeat `--plugin` to compose several plugins. It then applies Core's migrations to a local D1 database under `.provision/plugin-dev/state`, starts the Worker (`wrangler dev`, default `http://localhost:8787`) and the dashboard (Vite, default `http://localhost:5173`), and prints a one-time setup code for creating the first Admin of that local database. Saving a file in the plugin folder recomposes, and both servers reload; if recomposition fails, the error is printed and the next save tries again. Plugin migrations apply as in a deployment: when the first Admin is created, and when a recomposed plugin reaches the restarted Worker. To run scheduled jobs without waiting five minutes, open `http://localhost:8787/__scheduled?cron=*/5+*+*+*+*`. `--api-port`, `--dashboard-port` and `--no-watch` adjust the defaults.

The mode is for development only:

- It refuses to run when CI or deployment variables are set (`CI`, `GITHUB_ACTIONS`, `CF_PAGES`, `WORKERS_CI`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `INSTALLATION_SLUG` and the update credentials).
- Installation builds, web updates and **Settings > Modules > Manage modules** accept only `https` sources pinned to a full commit, so a local folder can never be selected there, and `npm run plugins:dev` never reads `lancerlogin.modules.json`.
- The generated module files it writes start with a `LOCAL PLUGIN DEVELOPMENT` header and are restored to their committed plugin-free defaults when the command stops. If it was killed, the next run restores them first, or run `npm run plugins:dev -- --restore`. Core's tests also fail if a composed generated file is committed.

## Test and release

- **Inspect.** Composition imports the manifest and API entries in a child process (`scripts/inspect-module-plugin.mjs`) with a minimal environment and checks their declarations; the same errors appear from `npm run plugins:dev`. Keep entry modules free of side effects at import time.
- **Unit tests.** `npm test` in the template runs the plugin's own tests, including a package check that `migrations/reviewed.json` matches the migration files.
- **Verify against Core.** `.github/plugin-release.json` names the plugin (`repository`, and the release `title` that patch notes start with) and pins the Core it is verified against: `core.repository` (`isriah/LancerLogin`), `core.commit` (the full commit SHA of the release tag) and `core.tag` (for example `v2.0.0-beta.12`, recorded for people). `scripts/verify-with-core.mjs` composes the committed plugin into a Core checkout with Core's own composer and official plugins, then typechecks the composed Worker and dashboard (`--mode fast`) and also builds them (`--mode acceptance`, the default), and always restores Core's generated files. Run it locally with `npm run verify:core -- ../LancerLogin` from a clean commit, beside a Core checkout at the pinned commit with `npm ci` done; CI refuses any other Core commit.
- **CI.** **Verify** (`.github/workflows/ci.yml`) runs on pushes to `main`, pull requests and on demand: actionlint, `npm ci` and `npm test` in the plugin, then the pinned public Core checkout, `npm ci` and `verify-with-core.mjs --mode acceptance`. Core and the official plugins are public, so no secret is needed; `LANCERLOGIN_CORE_TOKEN` and `LANCERLOGIN_PLUGIN_TOKEN` are optional and used only for a private Core or private plugins. Raise `core.commit` and `core.tag` in their own pull request, and widen `lancerlogin.core` only after Verify passes against that release.
- **Core-side tests.** Tests that run inside Core (they import Core's code and test helpers) live in the plugin under `core-tests/`; see below.
- **Releases.** Enable immutable releases in the repository settings first; installations accept only published, immutable releases. On `main`, set `package.json` `version` (`X.Y.Z` or `X.Y.Z-beta.N`), add `docs/releases/vX.Y.Z.md` (title `# <title> vX.Y.Z`, a short summary, then **Bugs fixed**, **Features added** and **Features removed**) and a `CHANGELOG.md` entry, and commit them as `Release vX.Y.Z`. When Verify has passed for that exact commit, push the tag `vX.Y.Z`. **Release plugin** (`.github/workflows/release.yml`) checks the version, notes, changelog and release commit, requires that Verify run and prepares a draft release. Publish it from your own checkout with `node scripts/plugin-release.mjs publish vX.Y.Z`, then again with `--publish`; beta releases become prereleases. Never move or reuse a tag or replace a published release.
- **Tracks and pins.** Installations never pin a tag. An Administrator updates to the newest stable release in **Settings > Modules > Manage modules**, or a maintainer runs `npm run plugins:resolve -- --selection lancerlogin.modules.json --track stable` (or `--track beta` to include betas); both resolve the newest published, immutable release on the track to its full commit SHA and pin that. Release lookup works for `https://github.com/<owner>/<repository>.git` sources. State the supported Core range in your README.

### Core-side tests (`core-tests/`)

Some of a plugin's tests run inside a Core checkout: they import Core's Worker, dashboard and test helpers by relative path, and Core's module gate (`npm run verify:module -- <fast|acceptance> <module id>`) runs them from the list in `module-tests/<module id>.json`. Keep them in the plugin repository under `core-tests/`, at the same paths they have in Core, so they change in the same commit as the behaviour they test:

```text
core-tests/module-tests/<module id>.json     the gate's list of tests for this module
core-tests/tests-ts/<module>/...              TypeScript test bodies and wrappers (tests-ts/*.test.ts)
core-tests/tests-browser/<module>-*.spec.ts   browser specs
core-tests/tests/<module>-*.test.mjs          JavaScript tests
```

Before Core's module gate, `npm run test:browser -- --compose-selection ...` or Verify's test suites run with a plugin composed, Core fetches that plugin's pinned commit and copies its `core-tests/` over the checkout (`scripts/plugin-core-tests.mjs`), replacing Core's own copies at those paths. A plugin's `scripts/verify-with-core.mjs` should overlay `core-tests/` itself before it runs the gate (the Outreach plugin's does), so verification also works against a published Core that predates the overlay. `npm run compose:modules -- --restore` puts Core's files back and removes the added ones. A plugin without `core-tests/` changes nothing.

- Only `tests/`, `tests-ts/`, `tests-browser/` and the plugin's own `module-tests/<module id>.json` may be carried; anything else refuses the overlay, as do symbolic links and a path another plugin also carries.
- Carry only files that are the plugin's own. A Core test or helper that other Core tests import stays in Core, and the plugin's tests import it by relative path, as before.
- A new browser spec must also be assigned in Core's `tests-browser/groups.json` before Core's own release gate runs it by group, in the `plugin` group with `"overlay": "<module id>"`: the entry is skipped while the file is absent, and a composed group run fails when the composed plugin does not supply it. The module gate runs the specs its manifest lists.
Composition does not check the imports of files under `core-tests/`, because they run in a Core checkout with Core's own test packages (from the LancerLogin release after v2.1.0-beta.22; an earlier Core refuses a plugin whose `core-tests/` import packages the plugin does not declare). Code that is built into the installation may not import from `core-tests/`.

