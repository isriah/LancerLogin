// Update all kiosks: each online Raspberry Pi kiosk that the latest release is an upgrade for, one at a time. A kiosk is
// sent the same install_latest command as its own Update kiosk button, and the next is started only once it reports the
// new release, so the others keep taking attendance meanwhile. The run stops at the first kiosk that is refused or does
// not come back on the new release in time; a kiosk whose new release fails to start switches back by itself.
export type BulkKiosk = { id: string; name: string; active: number; kind?: "pi" | "web"; lastSeenAt?: string; releaseVersion?: string };
export const kioskOnlineWindowMs = 90_000;
export const kioskUpdateTimeoutMs = 10 * 60_000;
export const kioskUpdatePollMs = 10_000;

/** Kiosks Update all would update now: active Pi kiosks seen in the last 90 seconds for which `transition` says upgrade. */
export function kiosksToUpdate<T extends BulkKiosk>(kiosks: readonly T[], transition: (installed: string) => string, now = Date.now()): T[] {
  return kiosks.filter((kiosk) => kiosk.active === 1 && kiosk.kind !== "web" && Boolean(kiosk.lastSeenAt) && now - Date.parse(kiosk.lastSeenAt!) < kioskOnlineWindowMs
    // A development build is replaced only from the kiosk's own button, which asks first.
    && transition(kiosk.releaseVersion ?? "") === "upgrade");
}

export type BulkUpdateResult = { updated: string[]; stopped?: { name: string; reason: string }; remaining: string[] };
/**
 * Run the updates in order. `send` queues the command for one kiosk and throws when the server refuses it; `read`
 * returns the current kiosk list; `done` says whether a kiosk now runs the target release.
 */
export async function runKioskUpdates<T extends BulkKiosk>({ targets, send, read, done, onProgress = () => {}, wait = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)), now = () => Date.now(), timeoutMs = kioskUpdateTimeoutMs, pollMs = kioskUpdatePollMs }: {
  targets: readonly T[]; send: (kiosk: T) => Promise<void>; read: () => Promise<readonly BulkKiosk[]>; done: (kiosk: BulkKiosk) => boolean;
  onProgress?: (index: number, kiosk: T) => void; wait?: (ms: number) => Promise<void>; now?: () => number; timeoutMs?: number; pollMs?: number;
}): Promise<BulkUpdateResult> {
  const updated: string[] = [];
  for (const [index, kiosk] of targets.entries()) {
    const remaining = targets.slice(index + 1).map((item) => item.name);
    onProgress(index, kiosk);
    try { await send(kiosk); }
    catch (error) { return { updated, stopped: { name: kiosk.name, reason: (error as Error).message }, remaining }; }
    const started = now(); let finished = false;
    while (now() - started < timeoutMs) {
      await wait(pollMs);
      // A failed read is tried again: the dashboard being briefly unreachable says nothing about the kiosk.
      const current = (await read().catch(() => undefined))?.find((item) => item.id === kiosk.id);
      if (current && done(current)) { finished = true; break; }
    }
    if (!finished) return { updated, stopped: { name: kiosk.name, reason: `It did not report the new release within ${Math.round(timeoutMs / 60_000)} minutes.` }, remaining };
    updated.push(kiosk.name);
  }
  return { updated, remaining: [] };
}
