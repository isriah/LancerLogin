import { useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "./dashboard-api";
import { visiblePoll } from "./visible-poll";
import { readUpdateChannelSetting, announceUpdateChannelChange, channelNoticeEvent, channelNoticeKey, type UpdateChannelSetting } from "./use-release-check";
import type { UpdateChannel } from "../../../packages/shared/src/release-policy.mjs";

export const trackHelpId = "update-track-help";
const trackName = (channel: UpdateChannel) => channel === "beta" ? "Beta" : "Stable";
type Notice = { text: string; tone: "neutral" | "success" | "error" };

/**
 * Settings > Updates header: the installation's update track. Choosing Stable saves at once; choosing Beta first asks for
 * the beta acknowledgement the API requires. Each save sends the revision it read, so a change made in another session
 * is refused instead of overwritten. onSaved runs after a save, to check for updates on the new track.
 * While an update is prepared or running (updateActive), every change asks first: the server expires a prepared update
 * when the track changes, and a select saves on one arrow key press.
 * control goes beside Check for updates; panel (the Beta confirmation and any notice) goes below the header.
 */
export function useUpdateTrack(onSaved?: () => void, updateActive = false): { control: ReactNode; panel: ReactNode } {
  const [setting, setSetting] = useState<UpdateChannelSetting>();
  // pending: Beta was chosen and waits for the acknowledgement. pendingStable: Stable was chosen while an update is
  // prepared or running, and waits for a confirmation.
  const [pending, setPending] = useState(false); const [confirmed, setConfirmed] = useState(false); const [pendingStable, setPendingStable] = useState(false);
  const [busy, setBusy] = useState(false); const [notice, setNotice] = useState<Notice>();
  const currentSetting = useRef<UpdateChannelSetting | undefined>(undefined);
  const select = useRef<HTMLSelectElement>(null); const acknowledgement = useRef<HTMLInputElement>(null);
  const saved = useRef(onSaved); saved.current = onSaved;
  const pendingRef = useRef(false); pendingRef.current = pending;
  const stableConfirm = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (pendingStable) stableConfirm.current?.focus(); }, [pendingStable]);
  function acceptSetting(value: UpdateChannelSetting) {
    const previous = currentSetting.current;
    if (previous && value.revision <= previous.revision) return;
    currentSetting.current = value;
    setSetting(value);
    if (!previous) return;
    if (pendingRef.current && value.channel !== "beta") setNotice({ text: "The installation update track changed. Review your selection before saving.", tone: "neutral" });
    else if (value.channel !== previous.channel) setNotice({ text: `The installation update track changed to ${trackName(value.channel)} in another session.`, tone: "neutral" });
    if (value.channel === "beta") { setPending(false); setConfirmed(false); }
    if (value.channel === "stable") setPendingStable(false);
  }
  useEffect(() => {
    let active = true;
    const read = () => readUpdateChannelSetting().then((value) => { if (active) acceptSetting(value); }).catch((error: Error) => { if (active) setNotice({ text: error.message, tone: "error" }); });
    const refresh = () => { void read(); };
    const onStorage = (event: StorageEvent) => { if (event.key === channelNoticeKey) refresh(); };
    window.addEventListener(channelNoticeEvent, refresh);
    window.addEventListener("storage", onStorage);
    const stop = visiblePoll(read, 30_000, undefined, true);
    return () => { active = false; window.removeEventListener(channelNoticeEvent, refresh); window.removeEventListener("storage", onStorage); stop(); };
  }, []);
  useEffect(() => { if (pending) acknowledgement.current?.focus(); }, [pending]);
  async function save(channel: UpdateChannel, betaConfirmed: boolean) {
    const current = currentSetting.current;
    if (!current) return; setBusy(true); setNotice(undefined);
    try {
      const value = await api<UpdateChannelSetting>("/admin/update-channel", { method: "PUT", body: JSON.stringify({ channel, revision: current.revision, betaConfirmed }) });
      currentSetting.current = value; setSetting(value); setPending(false); setConfirmed(false); setPendingStable(false); announceUpdateChannelChange();
      setNotice({ text: `Update track set to ${trackName(value.channel)}. No update was started; checking for updates again.`, tone: "success" });
      saved.current?.();
    } catch (error) {
      setNotice({ text: (error as Error).message, tone: "error" }); setPending(false); setConfirmed(false); setPendingStable(false);
      readUpdateChannelSetting.invalidate(); const value = await readUpdateChannelSetting().catch(() => undefined); if (value) acceptSetting(value);
    } finally { setBusy(false); }
  }
  function choose(channel: UpdateChannel) {
    if (!setting) return;
    setNotice(undefined);
    if (channel === setting.channel) { setPending(false); setConfirmed(false); setPendingStable(false); }
    else if (channel === "beta") { setPending(true); setConfirmed(false); setPendingStable(false); }
    else if (updateActive) { setPendingStable(true); setPending(false); setConfirmed(false); }
    else void save(channel, false);
  }
  function cancel() { setPending(false); setConfirmed(false); setPendingStable(false); select.current?.focus(); }
  const activeWarning = "An update is prepared or running. Changing tracks cancels a prepared update, and its backup has to be downloaded again.";
  const value = pending ? "beta" : pendingStable ? "stable" : setting?.channel ?? "stable";
  const control = <div className="update-track-field">
    <label htmlFor="update-track-choice">Track</label>
    <select ref={select} id="update-track-choice" aria-describedby={trackHelpId} disabled={!setting || busy} value={value} onChange={(event) => choose(event.target.value as UpdateChannel)}><option value="stable">Stable</option><option value="beta">Beta</option></select>
  </div>;
  const panel = <>
    {pending && <div className="update-track-confirm" role="group" aria-labelledby="update-track-confirm-title">
      <p id="update-track-confirm-title"><strong>Switch to the Beta track?</strong></p>
      {updateActive && <p className="ui-status" data-tone="warning">{activeWarning}</p>}
      <label className="checkbox-field"><input ref={acknowledgement} type="checkbox" checked={confirmed} disabled={busy} onChange={(event) => setConfirmed(event.target.checked)} />I understand beta releases may be unstable and automatic downgrades are not supported.</label>
      <div className="update-track-confirm-actions"><button type="button" className="ui-button ui-button--primary" disabled={busy || !confirmed} onClick={() => void save("beta", true)}>{busy ? "Saving…" : "Switch to Beta"}</button><button type="button" className="ui-button" disabled={busy} onClick={cancel}>Cancel</button></div>
    </div>}
    {pendingStable && <div className="update-track-confirm" role="group" aria-labelledby="update-track-stable-title">
      <p id="update-track-stable-title"><strong>Switch to the Stable track?</strong></p>
      <p className="ui-status" data-tone="warning">{activeWarning}</p>
      <div className="update-track-confirm-actions"><button ref={stableConfirm} type="button" className="ui-button ui-button--primary" disabled={busy} onClick={() => void save("stable", false)}>{busy ? "Saving…" : "Switch to Stable"}</button><button type="button" className="ui-button" disabled={busy} onClick={cancel}>Cancel</button></div>
    </div>}
    {notice && <p className="ui-status update-track-notice" data-tone={notice.tone} role="status">{notice.text}</p>}
  </>;
  return { control, panel };
}
