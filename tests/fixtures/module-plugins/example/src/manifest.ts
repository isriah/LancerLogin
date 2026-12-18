// Synthetic, unshipped module definition for composition tests. It declares every contribution point a plugin
// can use: a job, a Discord command, a report dataset, workspace, public service and setup routes, an interface other
// modules call (tests/fixtures/module-plugins/consumer uses it), and one Notion database through Core's connection.
const text = ["contains", "equals", "empty", "not_empty"] as const;
const number = ["minimum", "equals", "maximum", "between", "empty", "not_empty"] as const;

const manifest = {
  id: "example",
  label: "Example",
  description: "Synthetic external module that exercises every plugin contribution point.",
  contractVersion: 1,
  available: true,
  dependencies: [],
  capabilities: [{ id: "example.manage", label: "Manage Example", operator: true }],
  interfaces: [{
    id: "example.items", version: 1, label: "Example items",
    operations: [
      { id: "list", label: "List Example items", capability: "example.manage", grantable: true },
      { id: "create", label: "Create Example items", capability: "example.manage", grantable: true },
      { id: "close", label: "Close Example items", capability: "example.manage", grantable: false },
    ],
  }],
  // One optional Notion database. It declares no pages.trash, so tests can confirm Core refuses an undeclared operation.
  notion: { users: ["list"], bindings: [{ id: "items", label: "Example items database", reason: "Example items are copied to this Notion database", required: false, kind: "data_source", operations: ["query", "pages.create", "pages.update", "comments.create"] }] },
  navigation: [{ label: "Example", path: "/example" }],
  settings: [{ label: "Example", path: "/settings/example" }],
  setup: { version: 1, steps: [{ id: "catalog", label: "First Example item", required: true }] },
  jobs: [{ id: "example.digest", interval: 300_000 }],
  discordCommands: [{ name: "example-status", type: 1, description: "Show how many Example items are open", options: [{ name: "title", description: "Only count items with this exact title", type: 3, autocomplete: true }] }, { name: "example-items", type: 1, description: "Close open Example items with buttons" }, { name: "example-slow", type: 1, description: "Answer after a wait", slow: "channel" }, { name: "example-options", type: 1, description: "Show the options it received", options: [
    { name: "count", description: "How many", type: 4, required: true, min_value: 1, max_value: 10 }, { name: "size", description: "Which size", type: 3, choices: [{ name: "Small", value: "s" }, { name: "Large", value: "l" }] },
    { name: "urgent", description: "Whether it is urgent", type: 5 }, { name: "owner", description: "Who owns it", type: 6 }, { name: "where", description: "Which channel", type: 7, channel_types: [5, 0] }, { name: "team", description: "Which role", type: 8 }, { name: "weight", description: "How heavy", type: 10, min_value: 0.5 },
  ] }],
  discordActions: [{ id: "close", kind: "button" }, { id: "choose", kind: "dropdown" }, { id: "edit", kind: "button" }, { id: "rename", kind: "form" }, { id: "sync", kind: "button", slow: "update" }],
  reportDatasets: [{
    id: "example.items", label: "Example items", description: "Synthetic Example items with public request totals.", rowIdentity: "example.item.id", capability: "example.manage",
    fields: [
      { id: "example.item.id", label: "Item record ID", group: "Item", kind: "dimension", valueType: "text", sortable: true, filterOperators: text },
      { id: "example.item.title", label: "Title", group: "Item", kind: "dimension", valueType: "text", sortable: true, filterOperators: text },
      { id: "example.item.requests", label: "Public requests", group: "Item", kind: "measure", valueType: "number", sortable: true, filterOperators: number },
    ],
    filters: [], groupBy: ["example.item.id"], defaultColumns: ["example.item.title", "example.item.requests"], defaultSort: { field: "example.item.title", direction: "asc" }, relationships: [],
  }],
  apiRoutes: [
    { path: "/module-setup/example", match: "prefix", access: "setup" },
    { path: "/admin/example", match: "prefix", access: "workspace" },
    { path: "/public/example", match: "prefix", access: "service" },
  ],
  tablePrefix: "example_",
  persistence: { tables: ["example_items", "example_requests"], sharedFields: [], transientAuthority: [] },
  backup: { version: 1, tables: ["example_items"], nonPortableTables: ["example_requests"] },
  lifecycle: { cleanupTargets: ["example_requests", "example_items", "platform_module_setup_progress:example", "platform_module_assignments:example"] },
  deletedData: ["Example items and their public requests"],
} as const;

export default manifest;
