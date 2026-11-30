// Live scans: the scans whose screen is still waiting for the server's answer, by event ID. Only these are sent with
// moduleChecks, so a module can refuse a check-out only while the member is at the kiosk to see why (module SDK 1.13.0).
// Queued and offline replays never send it.
//
// A refusal settles the scan: the queue removes it and nothing is recorded. That is right only when the member is shown
// the refusal, so the sender does not judge that by the clock. It asks the scanner, with `live.showRefusal(result)`:
// - true: the scanner was still waiting and now owns the refusal screen. The refusal is returned and settled.
// - false: the screen has already said "Saved for sync". The scan is sent again without moduleChecks, so the check-out
//   is recorded as the member was told. If that send fails, the scan stays queued and replays without moduleChecks.
// The scanner makes that choice and its own "stop waiting" in synchronous code on one thread (see the live handle in
// scanner.mjs), so the two can never disagree, however long the queue's journal write takes afterwards.
export function createLiveScans() {
  const scans = new Map();
  return {
    /** Registers the scanner's live handle ahead of a flush, and drops the handles of screens that have moved on. */
    watch({ live } = {}) {
      for (const [eventId, scan] of scans) if (!scan.waiting()) scans.delete(eventId);
      if (live) scans.set(live.eventId, live);
    },
    /** Sends one queued event with `send`, asking for module checks only when its screen is still waiting. */
    async send(event, send) {
      const live = scans.get(event.eventId); scans.delete(event.eventId);
      if (!live?.waiting()) return send(event);
      const result = await send({ ...event, moduleChecks: true });
      if (result?.moduleRefused && !live.showRefusal(result)) return send(event);
      return result;
    },
  };
}
