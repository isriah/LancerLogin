import test from "node:test";
import assert from "node:assert/strict";
import { type DiscordForm, discordFormBody, DiscordMessageError, type DiscordMessageContent, discordMessageBody, discordReplyBody, readFormAnswers, readModuleActionId } from "../apps/api/src/module-discord-message.ts";

const owner = { id: "example", discordActions: [{ id: "go", kind: "button" }, { id: "choose", kind: "dropdown" }, { id: "send", kind: "form" }] } as const;
const body = (message: DiscordMessageContent) => discordMessageBody(owner, message) as any;
const button = (state = "", label = "Go") => ({ action: "go", state, label });
const choices = (count: number) => Array.from({ length: count }, (_, index) => ({ label: `Choice ${index}`, value: String(index) }));
const refused = (message: unknown, reason: RegExp, name?: string) => assert.throws(() => body(message as DiscordMessageContent), (error) => error instanceof DiscordMessageError && reason.test(error.message), name);

test("a message always carries every part, so an edit removes what it leaves out", () => {
  assert.deepEqual(body({ content: "Hello" }), { content: "Hello", embeds: [], components: [], allowed_mentions: { parse: [] } });
  assert.deepEqual(body({ rows: [{ buttons: [{ url: "https://example.test/a", label: "Open" }] }] }).components, [{ type: 1, components: [{ type: 2, style: 5, label: "Open", url: "https://example.test/a" }] }]);
});

test("button IDs carry the module, action and state, and fit Discord's 100 characters at every limit", () => {
  const widest = { id: `m${"x".repeat(30)}`, discordActions: [{ id: "a".repeat(24), kind: "button" }] } as const;
  const id = (discordMessageBody(widest, { rows: [{ buttons: [{ action: "a".repeat(24), state: "s".repeat(40), label: "Go" }] }] }) as any).components[0].components[0].custom_id;
  assert.equal(id.length, 100); assert.deepEqual(readModuleActionId(id), { moduleId: widest.id, action: "a".repeat(24), state: "s".repeat(40) });
  assert.deepEqual(readModuleActionId("m1:example:go:a:b"), { moduleId: "example", action: "go", state: "a:b" });
  for (const damaged of ["m1:example:go", "m1:Example:go:", "m1:example:go:a b", `m1:example:go:${"s".repeat(41)}`, "m2:example:go:", "lancerlogin-attendance:1"]) assert.equal(readModuleActionId(damaged), undefined, damaged);
});

test("text is cut at Discord's limits without splitting a character; IDs and values never are", () => {
  assert.equal(body({ content: "x".repeat(2000) }).content.length, 2000);
  const cut = body({ content: `${"x".repeat(1998)}😀😀` }).content;
  assert.equal(cut, `${"x".repeat(1998)}…`);
  assert.equal(body({ rows: [{ buttons: [button("", "y".repeat(90))] }] }).components[0].components[0].label.length, 80);
  const card = body({ card: { title: "t".repeat(300), description: "d".repeat(9000), footer: "f".repeat(3000) } }).embeds[0];
  assert.equal(card.title.length, 256); assert.equal(card.title.length + card.description.length + card.footer.text.length, 6000);
  assert.deepEqual(body({ card: { title: "Event", color: "#1A2b3c", url: "https://example.test/", fields: [{ name: "When", value: "Now" }] } }).embeds, [{ title: "Event", url: "https://example.test/", color: 0x1a2b3c, fields: [{ name: "When", value: "Now", inline: false }] }]);
});

test("blank optional text is left out", () => {
  assert.deepEqual(body({ card: { title: "Event", description: " ", footer: "\n" } }).embeds, [{ title: "Event" }]);
  assert.deepEqual(body({ rows: [{ dropdown: { action: "choose", choices: [{ label: "A", value: "1", description: "  " }] } }] }).components[0].components[0].options, [{ label: "A", value: "1" }]);
});

test("a message Discord would refuse is refused here, with a reason that quotes none of it", () => {
  refused({}, /must not be empty/); refused({ content: "  " }, /must not be empty/); refused({ card: {} }, /card must not be empty/);
  refused({ rows: Array.from({ length: 6 }, (_, index) => ({ buttons: [button(String(index))] })) }, /at most 5 rows/);
  refused({ rows: [{ buttons: Array.from({ length: 6 }, (_, index) => button(String(index))) }] }, /1 to 5 buttons/);
  refused({ rows: [{ buttons: [] }] }, /1 to 5 buttons/); refused({ rows: [{}] }, /buttons or one dropdown/);
  refused({ rows: [{ buttons: [button("a"), button("a")] }] }, /different action or state/);
  refused({ rows: [{ buttons: [button("a b")] }] }, /printable ASCII/); refused({ rows: [{ buttons: [button("s".repeat(41))] }] }, /at most 40/); refused({ rows: [{ buttons: [button("é")] }] }, /printable ASCII/);
  refused({ rows: [{ buttons: [{ action: "choose", label: "Go" }] }] }, /does not declare as a button/); refused({ rows: [{ buttons: [{ action: "secret", label: "Go" }] }] }, /^A button names an action the manifest/);
  refused({ rows: [{ buttons: [button("", " ")] }] }, /label must not be empty/); refused({ rows: [{ buttons: [{ ...button(), style: "constructor" }] }] }, /style is unknown/);
  for (const url of ["http://example.test", "javascript:alert(1)", "nonsense", `https://example.test/${"x".repeat(512)}`]) { refused({ rows: [{ buttons: [{ url, label: "Open" }] }] }, /https address/, url); refused({ card: { title: "A", url } }, /https address/, url); }
  const dropdown = (extra: object) => ({ rows: [{ dropdown: { action: "choose", ...extra } }] });
  refused(dropdown({ choices: choices(26) }), /at most 25 choices/); refused(dropdown({ choices: [] }), /fit its choices/); refused(dropdown({}), /choices or something to pick/); refused(dropdown({ pick: "constructor" }), /something to pick/);
  refused(dropdown({ choices: choices(2), maximum: 3 }), /fit its choices/); refused(dropdown({ choices: choices(3), minimum: 3, maximum: 2 }), /fit its choices/);
  refused(dropdown({ choices: [{ label: "A", value: "1" }, { label: "B", value: "1" }] }), /different values/); refused(dropdown({ choices: [{ label: "A", value: "v".repeat(101) }] }), /1 to 100/);
  refused(dropdown({ choices: choices(3).map((choice) => ({ ...choice, selected: true })) }), /selects more/);
  refused({ card: { title: "A", color: "red" } }, /#1a2b3c/); refused({ card: { fields: [{ name: "A", value: "" }] } }, /field value must not be empty/);
  refused({ card: { fields: Array.from({ length: 26 }, () => ({ name: "A", value: "B" })) } }, /at most 25 fields/); refused({ card: { fields: Array.from({ length: 6 }, () => ({ name: "A", value: "v".repeat(1024) })) } }, /6000/);
});

test("dropdowns list choices or Discord's own members, roles and channels", () => {
  const only = (extra: object) => body({ rows: [{ dropdown: { action: "choose", state: "x", ...extra } as never }] }).components[0].components[0];
  assert.deepEqual(only({ choices: [{ label: "A", value: "1", selected: true }], placeholder: "Pick one" }), { type: 3, custom_id: "m1:example:choose:x", min_values: 1, max_values: 1, placeholder: "Pick one", options: [{ label: "A", value: "1", default: true }] });
  assert.equal(only({ choices: choices(25), minimum: 0, maximum: 25 }).options.length, 25);
  assert.deepEqual([only({ pick: "members" }).type, only({ pick: "roles" }).type, only({ pick: "channels", maximum: 25 }).type], [5, 6, 8]);
});

test("a reply is private unless it says channel, and replaces a message only after a click", () => {
  const parts = { embeds: [], components: [], allowed_mentions: { parse: [] } };
  assert.deepEqual(discordReplyBody(owner, "Hi", true), { type: 4, data: { content: "Hi", flags: 64, allowed_mentions: { parse: [] } } });
  assert.deepEqual(discordReplyBody(owner, { content: "Hi" }, false), { type: 4, data: { content: "Hi", ...parts, flags: 64 } });
  assert.deepEqual(discordReplyBody(owner, { content: "Hi", visibility: "channel" }, false), { type: 4, data: { content: "Hi", ...parts } });
  assert.equal(discordReplyBody(owner, { content: "Hi", visibility: "public" as never }, false).data.flags, 64, "an unknown visibility stays private");
  assert.deepEqual(discordReplyBody(owner, { content: "Hi", update: true }, true), { type: 7, data: { content: "Hi", ...parts } });
  assert.deepEqual(discordReplyBody(owner, { content: "Hi", update: true, visibility: "channel" }, false), { type: 4, data: { content: "Hi", ...parts, flags: 64 } });
  for (const empty of ["", null, undefined, 7]) assert.throws(() => discordReplyBody(owner, empty as never, false), DiscordMessageError);
});

test("a form fits Discord's limits or is refused", () => {
  const form = (fields: unknown, extra: object = {}) => discordFormBody(owner, { action: "send", state: "x", title: "Form", fields, ...extra } as DiscordForm) as any;
  const no = (fields: unknown, reason: RegExp, extra: object = {}) => assert.throws(() => form(fields, extra), (error) => error instanceof DiscordMessageError && reason.test(error.message), String(reason));
  const name = { id: "name", kind: "text", label: "Name" };
  assert.deepEqual(form([{ ...name, long: true, required: false, description: " ", placeholder: "p".repeat(200) }]).components[0], { type: 18, label: "Name", component: { type: 4, custom_id: "name", required: false, placeholder: `${"p".repeat(99)}…`, style: 2, min_length: 0, max_length: 4000 } });
  assert.deepEqual(form([{ id: "day", kind: "dropdown", label: "Day", choices: choices(2) }]).components[0].component, { type: 3, custom_id: "day", required: true, min_values: 1, max_values: 1, options: [{ label: "Choice 0", value: "0" }, { label: "Choice 1", value: "1" }] });
  assert.equal(form([name], { title: "t".repeat(60) }).title.length, 45); assert.equal(form([{ ...name, label: "l".repeat(60) }]).components[0].label.length, 45);
  no([], /1 to 5 fields/); no(undefined, /1 to 5 fields/); no(Array.from({ length: 6 }, (_, index) => ({ ...name, id: `f${index}` })), /1 to 5 fields/); no([name, name], /different IDs/);
  no([{ ...name, id: "Name" }], /field ID/); no([{ ...name, kind: "secret" }], /kind is unknown/); no([name], /does not declare as a form/, { action: "go" }); no([name], /title must not be empty/, { title: " " });
  no([{ ...name, maximum: 3, value: "long" }], /more text than its maximum/); no([{ ...name, maximum: 4001 }], /0 to 4000/); no([{ ...name, minimum: 5, maximum: 4 }], /0 to 4000/);
  no([{ id: "day", kind: "dropdown", label: "Day" }], /needs choices/); no([{ id: "who", kind: "members", label: "Who", minimum: 0 }], /at least 1/); no([{ id: "day", kind: "dropdown", label: "Day", choices: choices(26) }], /at most 25/);
});

test("form answers keep odd field names apart from built-in ones", () => {
  const answer = (id: string, value: unknown) => ({ type: 18, component: { type: 4, custom_id: id, value } });
  assert.equal(readFormAnswers([answer("name", "A")])!.fields.constructor, undefined);
  assert.equal(readFormAnswers([answer("constructor", "A")])!.fields.constructor, "A");
  assert.equal(readFormAnswers([answer("name", null)])!.fields.name, "", "a blank answer");
  for (const bad of [null, {}, [], [null], [answer("__proto__", "A")], [{ type: 18 }], [{ type: 18, component: { type: 23, custom_id: "a", value: true } }]]) assert.equal(readFormAnswers(bad), undefined);
});

test("a form opens alone, and never in answer to a form", () => {
  const form = { action: "send", title: "Form", fields: [{ id: "name", kind: "text", label: "Name" }] } as const;
  assert.equal(discordReplyBody(owner, { form }, false).type, 9);
  assert.throws(() => discordReplyBody(owner, { form }, true, false), /cannot answer another form/);
  assert.throws(() => discordReplyBody(owner, { form, content: "Hi" } as never, true), /not both/);
});
