import { HttpError } from "../http-error.ts";
import { discordRequest } from "./discord-core.ts";
import { DiscordPermissionError, DiscordResponseError, type ProviderConfiguration } from "./core.ts";

/** Shown in Discord under Apps when a member right-clicks a message, and sent back as the command's name. */
export const listReactionsCommand = "List reactions";

type ReactionEmoji = { id?: string | null; name?: string | null; animated?: boolean };
type Reaction = { emoji?: ReactionEmoji; count?: number; count_details?: { burst?: number; normal?: number } };
type ReactionUser = { id?: string; username?: string; global_name?: string | null; bot?: boolean };
export type ReactionGroup = { readonly emoji: string; readonly people: readonly { readonly id: string; readonly name: string }[] };

const pageSize = 100;
/** The command runs in one Worker request, which the Free plan limits to 50 outgoing requests, replies included. */
const maximumPages = 25;
const maximumMessages = 12;
/** What Discord accepts in one message. A copied block must also fit in one when it is pasted. */
const messageLimit = 2000;
const blockLimit = 1900;
const nameLineLimit = 1800;

const snowflake = (value: unknown): value is string => typeof value === "string" && /^\d{10,24}$/.test(value);
/** Names are other people's text: no Markdown, link or mention in one may take effect. */
const plainName = (value: string) => value.replace(/\s+/g, " ").trim().replace(/[\\*_~`|<>#@:()[\]-]/g, "\\$&");

function emojiParts(emoji: ReactionEmoji | undefined): { path: string; shown: string } | undefined {
  const name = emoji?.name ?? "";
  if (!emoji?.id) return name ? { path: encodeURIComponent(name), shown: name } : undefined;
  if (!snowflake(emoji.id)) return undefined;
  // A custom emoji whose name Discord no longer gives still has reactions; Discord finds them by ID.
  const safe = /^\w{1,32}$/.test(name) ? name : "emoji";
  return { path: encodeURIComponent(`${safe}:${emoji.id}`), shown: `<${emoji.animated ? "a" : ""}:${safe}:${emoji.id}>` };
}

/** Everyone who reacted to a message, by emoji and without bots. `complete` is false when there were too many to read. */
export async function readReactions(config: ProviderConfiguration, channelId: unknown, messageId: unknown): Promise<{ groups: ReactionGroup[]; complete: boolean }> {
  if (!snowflake(channelId) || !snowflake(messageId)) throw new HttpError(400, "This request is malformed. Try List reactions again, or ask an Operator for help.");
  const message = `/channels/${channelId}/messages/${messageId}`;
  try {
    const { body } = await discordRequest<{ reactions?: Reaction[] }>(config, message, { method: "GET" });
    const groups: ReactionGroup[] = []; let pages = 0; let complete = true;
    for (const reaction of body.reactions ?? []) {
      const emoji = emojiParts(reaction.emoji); if (!emoji) { complete = false; continue; }
      const people = new Map<string, string>();
      // Discord lists super reactions (type 1) apart from normal ones (type 0).
      const kinds = [...(reaction.count_details?.normal === 0 ? [] : [0]), ...(reaction.count_details?.burst ? [1] : [])];
      for (const kind of kinds) {
        for (let after = "0"; ;) {
          if (pages === maximumPages) { complete = false; break; }
          pages += 1;
          const { body: users } = await discordRequest<ReactionUser[]>(config, `${message}/reactions/${emoji.path}?type=${kind}&limit=${pageSize}&after=${after}`, { method: "GET" });
          if (!Array.isArray(users)) throw new HttpError(502, "Discord did not return the list of reactions. Try again.");
          for (const user of users) if (snowflake(user.id) && !user.bot) people.set(user.id, user.global_name || user.username || user.id);
          const last = users.at(-1)?.id;
          if (users.length < pageSize || !snowflake(last) || last === after) break;
          after = last;
        }
      }
      if (people.size) groups.push({ emoji: emoji.shown, people: [...people].map(([id, name]) => ({ id, name })) });
    }
    return { groups, complete };
  } catch (error) {
    if (error instanceof DiscordPermissionError || error instanceof DiscordResponseError && error.discordStatus === 404) throw new HttpError(502, "The LancerLogin bot can't read this message. Give the bot View Channel and Read Message History in this channel, then try again.");
    throw error;
  }
}

/** Joins items into as few strings as fit the limit. */
function packed(items: readonly string[], separator: string, limit: number): string[] {
  const lines: string[] = [];
  for (const item of items) {
    const last = lines.at(-1);
    if (last !== undefined && last.length + separator.length + item.length <= limit) lines[lines.length - 1] = last + separator + item;
    else lines.push(item);
  }
  return lines;
}

/**
 * The private reply: for each emoji the names, to check, then a code block of mention codes, to copy. Discord shows a
 * code block as written, and turns the codes into mentions only when someone pastes and sends them.
 */
export function reactionMessages({ groups, complete }: { groups: readonly ReactionGroup[]; complete: boolean }): string[] {
  const tooMany = "**Some people are missing from this list.** This message has more reactions than LancerLogin can list at once.";
  if (!groups.length) return [complete ? "Nobody has reacted to this message yet." : tooMany];
  const parts = groups.flatMap(({ emoji, people }) => [
    ...packed(people.map((person) => plainName(person.name) || person.id), ", ", nameLineLimit).map((names, index) => index ? names : `${emoji} **(${people.length})** ${names}`),
    ...packed(people.map((person) => `<@${person.id}>`), " ", blockLimit).map((codes) => `\`\`\`\n${codes}\n\`\`\``),
  ]);
  const messages = packed(parts, "\n", messageLimit);
  if (messages.length > maximumMessages) return [...messages.slice(0, maximumMessages - 1), tooMany];
  if (complete) return messages;
  return messages.length < maximumMessages ? [...messages, tooMany] : [...messages.slice(0, -1), tooMany];
}
