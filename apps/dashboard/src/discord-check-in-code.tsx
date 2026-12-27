import { useEffect, useState } from "react";
import { api } from "./dashboard-api";
import type { Meeting } from "./meeting-management";

/**
 * The meeting's Discord check-in code (meetings whose Discord check-in is "On with a meeting code"), shown while attendance
 * is open so the host can read it out or share their screen. New code replaces it, which stops the old one working.
 */
export function DiscordCheckInCode({ meeting, clock }: { meeting: Meeting; clock: number }) {
  const opens = Date.parse(meeting.attendanceOpensAt ?? meeting.startsAt); const closes = Date.parse(meeting.attendanceClosesAt);
  const open = meeting.discordCheckInMode === "code" && clock >= opens && clock <= closes;
  const [code, setCode] = useState<string>(); const [error, setError] = useState(""); const [busy, setBusy] = useState(false); const [fullScreen, setFullScreen] = useState(false);
  useEffect(() => {
    if (!open) { setCode(undefined); return; }
    let active = true;
    void api<{ code: string }>(`/meetings/${encodeURIComponent(meeting.id)}/discord-code`).then((result) => { if (active) { setCode(result.code); setError(""); } }).catch((reason: Error) => { if (active) setError(reason.message); });
    return () => { active = false; };
  }, [meeting.id, open]);
  useEffect(() => {
    if (!fullScreen) return;
    const close = (event: KeyboardEvent) => { if (event.key === "Escape") setFullScreen(false); };
    window.addEventListener("keydown", close); return () => window.removeEventListener("keydown", close);
  }, [fullScreen]);
  if (!open) return null;
  async function replace() {
    setBusy(true); setError("");
    try { setCode((await api<{ code: string }>(`/meetings/${encodeURIComponent(meeting.id)}/discord-code`, { method: "POST" })).code); }
    catch (reason) { setError((reason as Error).message); }
    finally { setBusy(false); }
  }
  const until = new Date(closes).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return <section className="task-card discord-check-in-code ui-card" aria-labelledby="discord-check-in-code-title">
    <div className="panel-heading"><h2 id="discord-check-in-code-title">Discord check-in code</h2><span className="progress-count">Open until {until}</span></div>
    {code ? <div className="discord-check-in-code-row"><strong className="discord-check-in-code-value" aria-label={`Code ${code.split("").join(" ")}`}>{code}</strong><button type="button" onClick={() => setFullScreen(true)}>Show full screen</button><button type="button" disabled={busy} onClick={() => void replace()}>{busy ? "Making a new code…" : "New code"}</button></div> : !error && <p className="field-help">Loading the code…</p>}
    {error && <p className="inline-messages error" role="alert">{error}</p>}
    <p className="field-help">Read this out or share your screen. Members choose <b>Check in</b> on the meeting's Discord message and type it, or run <b>/checkin code:{code ?? "…"}</b>. A new code stops the old one working.</p>
    {fullScreen && code && <div className="discord-check-in-code-full" role="dialog" aria-modal="true" aria-label="Discord check-in code" onClick={() => setFullScreen(false)}><p>{meeting.title}</p><strong>{code}</strong><p>Choose <b>Check in</b> in Discord and type this code</p><button type="button" onClick={() => setFullScreen(false)}>Close</button></div>}
  </section>;
}

/** Shown when Discord refused the meeting's check-in message, with why, until it is posted or attendance closes. */
export function DiscordCheckInMessageProblem({ meeting, clock, onPosted }: { meeting: Meeting; clock: number; onPosted: () => void }) {
  const [busy, setBusy] = useState(false); const [error, setError] = useState<string>(); const [posted, setPosted] = useState(false);
  const open = clock >= Date.parse(meeting.attendanceOpensAt ?? meeting.startsAt) && clock <= Date.parse(meeting.attendanceClosesAt);
  if (posted) return <p className="meeting-discord-notice ui-status" data-tone="success" role="status">The Discord check-in message was posted.</p>;
  if (!meeting.discordCheckInMessageProblem || !open || (meeting.discordCheckInMode ?? "off") === "off") return null;
  async function post() {
    setBusy(true); setError(undefined);
    try { await api(`/meetings/${encodeURIComponent(meeting.id)}/discord-message`, { method: "POST" }); setPosted(true); onPosted(); }
    catch (reason) { setError((reason as Error).message); }
    finally { setBusy(false); }
  }
  return <section className="task-card discord-check-in-code ui-card" aria-labelledby="discord-check-in-message-title">
    <div className="panel-heading"><h2 id="discord-check-in-message-title">The Discord check-in message wasn't posted</h2><button type="button" disabled={busy} onClick={() => void post()}>{busy ? "Posting…" : "Post again"}</button></div>
    <p className="inline-messages error" role="alert">{error ?? meeting.discordCheckInMessageProblem}</p>
    <p className="field-help">Members can still run <b>/checkin</b> and <b>/checkout</b>.</p>
  </section>;
}

/** A small tag beside a check-in or check-out time saying how it was recorded: Discord or a kiosk. */
export function AttendanceSourceTag({ via }: { via?: string | null }) {
  if (via !== "discord" && via !== "kiosk") return null;
  return <span className="label-chip attendance-source" data-source={via}>{via === "discord" ? "Discord" : "Kiosk"}</span>;
}
