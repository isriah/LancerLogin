// Module hooks on kiosk scans (module SDK 1.13.0): a check-in notice on the Welcome screen, and a check-out decision
// (record it, record it with a notice on Goodbye, or refuse it). Core calls them on kiosk scans only, for modules that
// are enabled and set up, each with the module's scoped database as its jobs get it. A hook can never stop attendance
// by failing: a throw, a timeout or a malformed answer counts as no notice or "allow", and is logged with the module
// and a code only, never member data.
import type { D1Database } from "./d1-usage.ts";
import type { KioskNotionReader, KioskScanContext, KioskScanNotice, ModuleKioskHooks } from "./module-contributions.ts";
import { captureModuleServiceDatabase } from "./module-database-scope.ts";
import { moduleServiceGenerations, moduleServiceGenerationsStatement } from "./module-platform.ts";

/** Each hook call's time limit, and the limit for all modules together on one scan. */
export const KIOSK_HOOK_TIMEOUT_MS = 1_500;
export const KIOSK_HOOKS_TOTAL_MS = 3_000;
/** A block refuses a check-out only when the scan was taken this close to the Worker's clock. */
export const KIOSK_BLOCK_WINDOW_MS = 2 * 60_000;
/** At most this many notices go back with one scan, and how long their text may be. */
export const KIOSK_NOTICE_LIMITS = Object.freeze({ notices: 2, title: 60, lines: 2, line: 80 });

export type KioskHookModule = { readonly moduleId: string; readonly kiosk?: ModuleKioskHooks };
/** A notice in the scan's response, in module order. */
export type KioskModuleNotice = { readonly moduleId: string; readonly title: string; readonly lines: readonly string[] };
export type KioskScanInput = Omit<KioskScanContext, "db">;
type HookName = "checkIn" | "checkOut";
type Failure = "error" | "timeout" | "malformed" | "time_budget";
export type KioskHookOptions = {
  /** Module ID to generation for modules that are enabled and set up; read in one query when omitted. */
  readonly generations?: ReadonlyMap<string, number>;
  readonly scopedDatabase?: (db: D1Database, moduleId: string, generation: number) => D1Database;
  /** Check-out only (SDK 1.14.0): the module's Notion reader, given its scoped database. None means no `notion` on the context. */
  readonly notion?: (moduleId: string, db: D1Database) => KioskNotionReader;
  readonly now?: () => number;
  /** Shorter limits for tests; Core always uses KIOSK_HOOK_TIMEOUT_MS and KIOSK_HOOKS_TOTAL_MS. */
  readonly limits?: { readonly hookMs: number; readonly totalMs: number };
  readonly log?: (entry: { readonly event: "module_kiosk_hook_failed"; readonly moduleId: string; readonly hook: HookName; readonly code: Failure }) => void;
};

// Control characters (newlines and tabs included) become spaces; runs of spaces collapse. The text is shown as text,
// never markup, so nothing else needs escaping here.
const plain = (value: string) => value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
function cut(value: string, limit: number) {
  const characters = Array.from(value);
  return characters.length <= limit ? value : `${characters.slice(0, limit - 1).join("").trimEnd()}\u2026`;
}

/** A module's notice made safe to show: plain text, a title of at most 60 characters and at most 2 lines of 80. */
export function kioskNoticeFrom(value: unknown): KioskScanNotice | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { title, lines } = value as { title?: unknown; lines?: unknown };
  if (typeof title !== "string" || !Array.isArray(lines) || lines.some((line) => typeof line !== "string")) return undefined;
  const shownTitle = cut(plain(title), KIOSK_NOTICE_LIMITS.title);
  if (!shownTitle) return undefined;
  return { title: shownTitle, lines: (lines as string[]).map(plain).filter(Boolean).slice(0, KIOSK_NOTICE_LIMITS.lines).map((line) => cut(line, KIOSK_NOTICE_LIMITS.line)) };
}

const timedOut = Symbol("timeout");
async function withinTime<T>(work: () => Promise<T>, ms: number): Promise<T | typeof timedOut> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([Promise.resolve().then(work), new Promise<typeof timedOut>((resolve) => { timer = setTimeout(() => resolve(timedOut), ms); })]); }
  finally { if (timer !== undefined) clearTimeout(timer); }
}

/**
 * Calls one hook on each module that has it, in module order, one after another, each within its time limit and all
 * within the total. `answer` reads each result and says whether to call the next module. No module with the hook means
 * no query at all; otherwise one read finds the modules that are enabled and set up.
 */
async function callHooks(db: D1Database, modules: readonly KioskHookModule[], hook: HookName, input: KioskScanInput, options: KioskHookOptions, answer: (moduleId: string, value: unknown) => boolean | undefined) {
  const hooked = modules.filter((module) => typeof module.kiosk?.[hook] === "function");
  if (!hooked.length) return;
  const now = options.now ?? Date.now;
  const log = options.log ?? ((entry) => console.error(JSON.stringify(entry)));
  const fail = (moduleId: string, code: Failure) => { try { log({ event: "module_kiosk_hook_failed", moduleId, hook, code }); } catch { /* Diagnostics never block attendance. */ } };
  let generations = options.generations;
  if (!generations) {
    try { generations = moduleServiceGenerations((await moduleServiceGenerationsStatement(db).all<{ moduleId: string; generation: number }>()).results); }
    catch { for (const module of hooked) fail(module.moduleId, "error"); return; }
  }
  const scoped = options.scopedDatabase ?? captureModuleServiceDatabase;
  const { hookMs, totalMs } = options.limits ?? { hookMs: KIOSK_HOOK_TIMEOUT_MS, totalMs: KIOSK_HOOKS_TOTAL_MS };
  const deadline = now() + totalMs;
  for (const module of hooked) {
    const generation = generations.get(module.moduleId);
    if (generation === undefined) continue;
    const remaining = Math.min(hookMs, deadline - now());
    if (remaining <= 0) { fail(module.moduleId, "time_budget"); continue; }
    let value: unknown;
    try {
      const moduleDb = scoped(db, module.moduleId, generation);
      const notion = hook === "checkOut" && options.notion ? options.notion(module.moduleId, moduleDb) : undefined;
      const context: KioskScanContext = Object.freeze({ ...input, meeting: Object.freeze({ ...input.meeting }), db: moduleDb, ...(notion ? { notion: Object.freeze({ page: (bindingId: string, pageId: string) => notion.page(bindingId, pageId) }) } : {}) });
      const run = module.kiosk![hook]! as (context: KioskScanContext) => Promise<unknown>;
      value = await withinTime(() => run(context), remaining);
    } catch { fail(module.moduleId, "error"); continue; }
    if (value === timedOut) { fail(module.moduleId, "timeout"); continue; }
    const next = answer(module.moduleId, value);
    if (next === undefined) fail(module.moduleId, "malformed");
    else if (!next) return;
  }
}

/** Check-in notices from every module, in module order, at most two. */
export async function kioskCheckInNotices(db: D1Database, modules: readonly KioskHookModule[], input: KioskScanInput, options: KioskHookOptions = {}): Promise<KioskModuleNotice[]> {
  const notices: KioskModuleNotice[] = [];
  await callHooks(db, modules, "checkIn", input, options, (moduleId, value) => {
    if (value === undefined || value === null) return true;
    const notice = kioskNoticeFrom(value);
    if (!notice) return undefined;
    notices.push({ moduleId, ...notice });
    return notices.length < KIOSK_NOTICE_LIMITS.notices;
  });
  return notices;
}

/**
 * The modules' decision on a check-out: the first block wins (with its module), otherwise the warn notices, in module
 * order, at most two. A malformed answer counts as allow. `woken` lists every module that warned or blocked, whose jobs
 * Core wakes so it can refresh what it decided from.
 */
export async function kioskCheckOutDecision(db: D1Database, modules: readonly KioskHookModule[], input: KioskScanInput, options: KioskHookOptions = {}): Promise<{ block?: KioskModuleNotice; notices: KioskModuleNotice[]; woken: string[] }> {
  const notices: KioskModuleNotice[] = []; const woken: string[] = []; let block: KioskModuleNotice | undefined;
  await callHooks(db, modules, "checkOut", input, options, (moduleId, value) => {
    const outcome = value && typeof value === "object" ? (value as { outcome?: unknown }).outcome : undefined;
    if (outcome === "allow") return true;
    if (outcome !== "warn" && outcome !== "block") return undefined;
    const notice = kioskNoticeFrom((value as { notice?: unknown }).notice);
    if (!notice) return undefined;
    woken.push(moduleId);
    if (outcome === "block") { block = { moduleId, ...notice }; return false; }
    if (notices.length < KIOSK_NOTICE_LIMITS.notices) notices.push({ moduleId, ...notice });
    return true;
  });
  return { ...(block ? { block } : {}), notices, woken };
}

/** Whether a block may refuse this check-out: a live scan from a kiosk that asked for module checks, taken just now. */
export function kioskBlockApplies(moduleChecks: boolean, occurredAt: string, now = Date.now()) {
  return moduleChecks && Math.abs(now - Date.parse(occurredAt)) <= KIOSK_BLOCK_WINDOW_MS;
}
