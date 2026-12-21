import { identityHeldState } from "./identity-methods.mjs";
import { attendanceNoticeFrom, kioskDisplayForQueuedScan, kioskDisplayForRefusal, refusalOverrides } from "./kiosk-presentation.mjs";

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const validRosterId = (value) => typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(value);

// Shown under an accepted scan whose match score is below the re-enrollment threshold. Attendance is still recorded.
export const weakReadingNotice = "Your fingerprint is reading weakly. Ask a mentor to re-enroll it.";

/** How long the kiosk ignores the same identity again after a scan, so one touch is not recorded twice. */
export const scanDebounceMs = 8_000;

export function createIdentityScanner({ captureIdentity, captureAllowed = () => true, captureTime, setFeedback = async () => undefined, queue, loadPairing, flushAttendance, onDisplay, onInput = () => undefined, onCloud, now = () => Date.now(), delay = wait, eventId = () => crypto.randomUUID(), debounceMs = scanDebounceMs, flushWaitMs = 1_000, weakReading = () => false }) {
  let stopped = false; let paused = false; let lastIdentity; let lastIdentityAt = 0; let lastUnknownAt = -Infinity;
  async function show(id, overrides) { await onDisplay(id, overrides); try { await setFeedback(id); } catch { /* Screen feedback remains available if optional hardware feedback fails. */ } }
  let currentTick, currentCommit, captureGeneration = 0;
  const suspensions = new Set();
  const allowed = () => !suspensions.size && captureAllowed();
  async function performTick() {
    if (paused || !allowed()) { await delay(100); return; }
    const epoch = captureGeneration;
    const valid = () => epoch === captureGeneration && allowed();
    const config = await loadPairing();
    if (!config) { await onDisplay("unpaired"); await delay(500); return; }
    let observation;
    try { observation = await captureIdentity(); onInput(true); }
    catch { onInput(false); await show("reader_offline"); await delay(1_000); return; }
    if (!valid()) return;
    if (!observation || observation.status === "idle") { await delay(100); return; }
    const timestamp = now();
    if (observation.status === "rescan") {
      // The reader answered, but the finger needs placing again: a faint, smudged or unusable image.
      await show("rescan", observation.detail ? { detail: observation.detail } : undefined);
      await delay(1_000); return;
    }
    if (observation.status === "unknown") {
      if (timestamp - lastUnknownAt >= debounceMs) {
        lastUnknownAt = timestamp;
        const overrides = { ...(observation.message ? { message: observation.message } : {}), ...(observation.detail ? { detail: observation.detail } : {}) };
        await show("unknown", Object.keys(overrides).length ? overrides : undefined);
      }
      await delay(250); return;
    }
    if (observation.status !== "identified" || !observation.memberId) { await delay(100); return; }
    const identityKey = observation.identityKey || observation.memberId;
    if (lastIdentity === identityKey && timestamp - lastIdentityAt < debounceMs) { await delay(250); return; }
    await show("processing", observation.processingDetail ? { detail: observation.processingDetail } : undefined);
    let event;
    let queuedDisplay;
    try {
      // rosterId: the member a fingerprint, badge or code was linked to, which the Worker records the scan for even if the
      // typed ID has since been given to someone else (ledger N34 a). A typed member ID has none.
      event = { eventId: eventId(), memberId: observation.memberId, ...(validRosterId(observation.rosterId) ? { rosterId: observation.rosterId } : {}), ...(captureTime ? await captureTime() : { occurredAt: new Date(timestamp).toISOString() }), ...(config.pairingId ? { pairingId: config.pairingId } : {}), ...(Number.isInteger(observation.matchScore) ? { matchScore: observation.matchScore } : {}) };
      queuedDisplay = kioskDisplayForQueuedScan(observation.memberId, await queue.pending());
      if (!valid()) return;
      lastIdentity = identityKey; lastIdentityAt = timestamp;
      // Synchronous ownership before invoking enqueue closes the entry/write
      // race. Strict suspension waits only for this durable commit boundary.
      currentCommit = Promise.resolve().then(() => queue.enqueue(event));
      try { if (!await currentCommit) throw new Error("Scan was not queued"); }
      finally { currentCommit = undefined; }
    } catch {
      await show("rejected", { detail: "This scan could not be saved. Ask an operator for help." });
      await delay(250); return;
    }
    // The live handle: this scan is live while the screen waits for its answer, and only then may a module refuse its
    // check-out (moduleChecks). The sender calls showRefusal with a module's refusal before it lets the queue settle
    // the scan. Whether the member sees the refusal or "Saved for sync" is decided here and nowhere else: showRefusal
    // and the `waiting = false` below are synchronous code on one thread, so exactly one of them comes first.
    // - showRefusal first: it ends the wait at once, and this tick shows the refusal, however late the flush resolves.
    // - `waiting = false` first: showRefusal returns false, and the sender records the check-out the screen promised.
    let waiting = true, refusalTaken, endWait;
    const refusalWait = new Promise((resolve) => { endWait = resolve; });
    const live = { eventId: event.eventId, waiting: () => waiting,
      showRefusal(result) { if (!waiting) return false; waiting = false; refusalTaken = { ...result, eventId: event.eventId }; endWait(); return true; } };
    let result, failed = false, timer;
    try { result = await Promise.race([flushAttendance(config, { live }), refusalWait, new Promise((resolve) => { timer = setTimeout(resolve, flushWaitMs); })]); }
    catch { failed = true; }
    finally { clearTimeout(timer); }
    waiting = false;
    const acknowledgement = refusalTaken ?? result?.acknowledgements?.find((item) => item.eventId === event.eventId);
    // Only a send that got no answer says the server is unreachable (result.unreachable). A flush that was deferred,
    // or that stopped at an earlier scan the server keeps refusing, says nothing about the connection.
    if (acknowledgement) onCloud(true); else if (failed || result?.unreachable) onCloud(false);
    if (!acknowledgement) { await show(queuedDisplay.id, { detail: event.clock?.verified === false ? "Saved on kiosk | Clock needs sync before attendance can be confirmed" : queuedDisplay.detail }); await delay(250); return; }
    if (acknowledgement.rejected) {
      // Nothing wrong with the scan (no meeting open, attendance already settled): say so. Anything else, or a Worker
      // that gives no reason, keeps the generic screen with the server's text.
      const notice = kioskDisplayForRefusal(acknowledgement.refusal);
      if (notice) await show(notice.id, refusalOverrides(notice));
      else await show("rejected", { detail: acknowledgement.error });
      await delay(250); return;
    }
    // A module refused this check-out (module SDK 1.13.0): the member stays checked in and sees why, in the notice amber.
    if (acknowledgement.moduleRefused) {
      const notice = kioskDisplayForRefusal(acknowledgement.refusal) ?? kioskDisplayForRefusal({ reason: "module_refused", title: "Check-out not recorded", lines: [] });
      await show(notice.id, refusalOverrides(notice));
      await delay(250); return;
    }
    // The member scanned on another kiosk moments apart from this scan, so this finger was probably matched to the
    // wrong member. Nothing was recorded. The debounce still applies, so a finger left on the reader is not resent.
    if (acknowledgement.rescan) { await show("rescan"); await delay(250); return; }
    const displayName = acknowledgement.member?.displayName;
    const meetingTitle = acknowledgement.meeting?.title;
    // A module's notice (module SDK 1.13.0) takes the notice box; the weak reading note shows on the member's next scan.
    const moduleNotice = attendanceNoticeFrom(acknowledgement);
    const notice = moduleNotice.noticeTitle ? moduleNotice : !acknowledgement.duplicate && weakReading(event.matchScore) ? { notice: weakReadingNotice, durationMs: 4_000 } : {};
    if (acknowledgement.duplicate) await show("duplicate", { name: displayName, meetingTitle });
    else if (acknowledgement.action === "check_out") await show("goodbye", { name: displayName, meetingTitle, ...notice });
    else await show("welcome", { name: displayName, meetingTitle, ...notice });
    await delay(250);
  }
  function tick() {
    if (!currentTick) currentTick = performTick().finally(() => { currentTick = undefined; });
    return currentTick;
  }
  async function loop() { while (!stopped) await tick(); }
  return { start: loop, pause() { paused = true; }, async pauseAndDrain() { paused = true; await currentTick; }, resume() { paused = false; },
    suspend(reason) { if (!suspensions.has(reason)) { suspensions.add(reason); captureGeneration++; } return currentCommit ? currentCommit.catch(() => undefined) : Promise.resolve(); },
    release(reason) { if (suspensions.delete(reason)) captureGeneration++; }, stop() { stopped = true; }, tick };
}

/**
 * What a matched fingerprint becomes, from the slot's mapping (mapping-store.mjs identityForSlot): the member with their
 * rosterId, a held link the screen explains, or an unlinked slot.
 */
export function fingerprintObservation(identity, slot, extra = {}) {
  if (identity?.held) return { status: "unknown", ...identityHeldState("fingerprint") };
  if (!identity?.memberId) return { status: "unknown", detail: "This fingerprint is not linked to an active roster member" };
  return { status: "identified", memberId: identity.memberId, ...(validRosterId(identity.rosterId) ? { rosterId: identity.rosterId } : {}), identityKey: `fingerprint:${slot}`, ...extra };
}

// Preserve the original fingerprint contract while routing it through the shared
// identity-to-attendance pipeline.
export function createScanner({ scanSensor, setLed, mappings, onReader, ...shared }) {
  return createIdentityScanner({
    ...shared,
    setFeedback: setLed,
    onInput: onReader,
    captureIdentity: async () => {
      const observation = await scanSensor();
      if (!observation || observation.status === "no_finger") return { status: "idle" };
      if (observation.status === "not_found") return { status: "unknown" };
      if (observation.status !== "match") return { status: "idle" };
      return fingerprintObservation(typeof mappings.identityForSlot === "function" ? await mappings.identityForSlot(observation.slot) : { memberId: await mappings.memberForSlot(observation.slot) }, observation.slot);
    },
  });
}
