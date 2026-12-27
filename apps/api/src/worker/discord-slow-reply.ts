import { DiscordMessageError, type DiscordFormReply, type DiscordReply, discordReplyBody } from "../module-discord-message.ts";
import type { ModuleDiscordActionDefinition } from "../../../../packages/shared/src/module-platform.ts";
import { response } from "./core.ts";

/** How long a slow handler may take. Cloudflare stops work 30 seconds after the answer, and the reply still has to go out. */
const slowReplyLimitMs = 20_000;
const unconfirmed = "This is taking longer than expected. Check whether it went through before trying again.";
const failed = "This could not be completed. Try again or ask an Operator for help.";

export type SlowReply = {
  readonly owner: { readonly id: string; readonly discordActions?: readonly ModuleDiscordActionDefinition[] };
  readonly mode: "private" | "channel" | "update";
  readonly applicationId: string;
  /** Discord's 15-minute token for this one interaction. Anyone who has it can reply, so it is never stored or logged. */
  readonly token: string;
  /** Core's own private handlers may answer with several texts, each sent as its own message. */
  readonly work: () => Promise<string | readonly string[] | DiscordReply | DiscordFormReply | null>;
  /** What to tell the member when the work throws. */
  readonly failure: (error: unknown) => string;
  readonly limitMs?: number;
  readonly wait?: (milliseconds: number) => Promise<void>;
};

const isTexts = (reply: unknown): reply is readonly string[] => Array.isArray(reply);

/** The answer that starts the wait. Discord fixes here whether the reply is private; nothing later can change it. */
export function slowReplyStart(mode: SlowReply["mode"]): Response {
  return response(mode === "update" ? { type: 6 } : { type: 5, data: mode === "channel" ? {} : { flags: 64 } });
}

/** The application and token a slow reply needs, or undefined when the request lacks them and must be answered at once. */
export function slowReplyAddress(interaction: { application_id?: unknown; token?: unknown }): { applicationId: string; token: string } | undefined {
  const { application_id: applicationId, token } = interaction;
  return typeof applicationId === "string" && /^\d{10,24}$/.test(applicationId) && typeof token === "string" && /^[\w.~-]{1,1000}$/.test(token) ? { applicationId, token } : undefined;
}

/** Run the handler, then fill in the reply. Never throws: nobody is left to answer. */
export async function finishSlowReply(slow: SlowReply): Promise<void> {
  const wait = slow.wait ?? ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const base = `https://discord.com/api/v10/webhooks/${slow.applicationId}/${slow.token}`;
  const log = (reason: string) => console.error(JSON.stringify({ event: "module_discord_failed", module: slow.owner.id, reason }));
  /** True once Discord has the message. The address holds the token, so a failure is reported by status only. */
  async function send(method: "POST" | "PATCH", path: string, data: Readonly<Record<string, unknown>>): Promise<boolean> {
    for (let attempt = 0; ; attempt += 1) {
      let status = 0; let delay = 500;
      try {
        const result = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
        if (result.ok) return true;
        status = result.status;
        if (status === 429) delay = Math.ceil(Number((await result.json().catch(() => ({})) as { retry_after?: unknown }).retry_after) * 1000) || 1000;
      } catch { /* no answer: status stays 0 */ }
      // 404: a fast handler can finish before Discord has recorded the answer that started the wait.
      if (attempt === 2 || ![404, 429].includes(status) || delay > 3000) { log(`Discord refused a slow reply (${status || "no answer"})`); return false; }
      await wait(delay);
    }
  }
  const original = "/messages/@original";
  async function deliver(reply: string | readonly string[] | DiscordReply | DiscordFormReply): Promise<boolean> {
    if (isTexts(reply)) {
      for (const [index, content] of reply.entries()) {
        const message = { content, allowed_mentions: { parse: [] } };
        if (!await (index ? send("POST", "", { ...message, flags: 64 }) : send("PATCH", original, message))) return false;
      }
      return reply.length > 0;
    }
    const { type, data } = discordReplyBody(slow.owner, reply, slow.mode === "update", false);
    if (type === 7) return send("PATCH", original, data);
    const { flags, ...message } = data;
    if (slow.mode === "update") return send("POST", "", data);
    if (slow.mode === "private" || flags === undefined) return send("PATCH", original, message);
    // Everyone can see the waiting message, so a private answer goes beside it. Filling it in first matters: until then
    // Discord would put a new message in its place, for everyone to see.
    return await send("PATCH", original, { content: "Answered privately.", allowed_mentions: { parse: [] } }) && await send("POST", "", data);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<string>((resolve) => { timer = setTimeout(() => resolve(unconfirmed), slow.limitMs ?? slowReplyLimitMs); });
  const explain = (error: unknown) => slow.failure(error);
  const reply = await Promise.race([Promise.resolve().then(slow.work).then((result) => result ?? "", explain), late]);
  clearTimeout(timer);
  try {
    if (await deliver(reply)) return;
  } catch (error) { log(error instanceof DiscordMessageError ? error.message : "The reply could not be built"); }
  await deliver(failed).catch(() => false);
}
