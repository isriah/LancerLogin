import test from "node:test";
import assert from "node:assert/strict";
import { discordCommandMatches } from "../apps/api/src/worker/discord-commands.ts";

const config = { applicationId: "123456789012345678", guildId: "223456789012345678" };
const command = (option: object) => ({ name: "example", type: 1, description: "Example", options: [{ name: "option", description: "Option", type: 3, ...option }] });
const matches = (saved: object, declared: object) => discordCommandMatches({ ...command(saved), application_id: config.applicationId, guild_id: config.guildId }, command(declared), config);

test("a change to any part of an option is sent to Discord, and Discord's own defaults are not a change", () => {
  const choices = [{ name: "Small", value: "s" }, { name: "Large", value: "l" }];
  for (const [saved, declared] of [
    [{ choices }, { choices: [choices[0]] }], [{ choices }, { choices: [choices[0], { name: "Large", value: "xl" }] }], [{ choices }, { choices: [choices[0], { name: "Big", value: "l" }] }], [{}, { choices }],
    [{ type: 4 }, { type: 4, min_value: 0 }], [{ type: 4, max_value: 5 }, { type: 4, max_value: 6 }], [{ type: 4 }, { type: 10 }], [{}, { min_length: 1 }], [{ max_length: 10 }, {}], [{ type: 7, channel_types: [0] }, { type: 7, channel_types: [0, 5] }], [{}, { required: true }], [{}, { autocomplete: true }],
  ]) assert.equal(matches(saved!, declared!), false, JSON.stringify([saved, declared]));
  for (const [saved, declared] of [
    [{ choices: choices.map((choice) => ({ ...choice, name_localizations: null })) }, { choices }], [{ type: 7, channel_types: [0, 5] }, { type: 7, channel_types: [5, 0] }], [{ required: false, autocomplete: false, choices: [] }, {}], [{}, { min_length: 0 }], [{ type: 4, min_value: 0, max_value: 5 }, { type: 4, min_value: 0, max_value: 5 }],
  ]) assert.equal(matches(saved!, declared!), true, JSON.stringify([saved, declared]));
});
