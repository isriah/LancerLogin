import { useState, type FormEvent } from "react";

// Marking a member Present, Excused or Absent by hand saves at once (N47). The row then says so, with a link that opens
// a field for an optional note. The line and its link stay until the page is left, so a note can be added later.

export type MarkDisposition = "present" | "absent" | "excused";
export type AttendanceMark = { disposition: MarkDisposition; note: string; editing: boolean };

/** The marks made on this page, by row key. Only one note field is open at a time. */
export function useAttendanceMarks() {
  const [marks, setMarks] = useState<Record<string, AttendanceMark>>({});
  const closed = (current: Record<string, AttendanceMark>) => Object.fromEntries(Object.entries(current).map(([key, mark]) => [key, { ...mark, editing: false }]));
  return {
    marks,
    marked: (key: string, disposition: MarkDisposition) => setMarks((current) => ({ ...closed(current), [key]: { disposition, note: "", editing: false } })),
    edit: (key: string) => setMarks((current) => current[key] ? { ...closed(current), [key]: { ...current[key]!, editing: true } } : current),
    /** Closes the note field; `note` is the note that was saved, when one was. */
    close: (key: string, note?: string) => setMarks((current) => current[key] ? { ...current, [key]: { ...current[key]!, editing: false, ...(note === undefined ? {} : { note }) } } : current),
    forget: (key: string) => setMarks((current) => { const next = { ...current }; delete next[key]; return next; }),
    reset: () => setMarks({}),
  };
}

/** "Marked present." with the link to add or edit the note; `showNote` adds the saved note on a line below. */
export function AttendanceMarkStatus({ mark, onEdit, showNote = true }: { mark: AttendanceMark; onEdit: () => void; showNote?: boolean }) {
  return <>
    <small className="member-action-notice attendance-mark-status" role="status">Marked {mark.disposition}.{!mark.editing && <> <button type="button" className="attendance-note-link" onClick={onEdit}>{mark.note ? "Edit note" : "Add a note"}</button></>}</small>
    {showNote && mark.note && !mark.editing && <small className="attendance-mark-note">Note: {mark.note}</small>}
  </>;
}

/** The note field for a mark. Enter saves, Escape cancels. `onSave` rejects with the message to show. */
export function AttendanceNoteForm({ label, mark, onSave, onCancel }: { label: string; mark: AttendanceMark; onSave: (note: string) => Promise<void>; onCancel: () => void }) {
  const [note, setNote] = useState(mark.note); const [busy, setBusy] = useState(false); const [error, setError] = useState("");
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError("");
    try { await onSave(note.trim()); } catch (failure) { setError((failure as Error).message); setBusy(false); }
  }
  return <form className="attendance-note-form" onSubmit={(event) => void submit(event)} onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); onCancel(); } }}>
    <input type="text" autoFocus maxLength={300} value={note} aria-label={label} placeholder="Optional note" disabled={busy} onChange={(event) => setNote(event.target.value)} />
    <button className="ui-button ui-button--primary" type="submit" disabled={busy}>{busy ? "Saving…" : "Save note"}</button>
    <button className="ui-button" type="button" disabled={busy} onClick={onCancel}>Cancel</button>
    {error && <small className="ui-status" data-tone="error" role="alert">{error}</small>}
  </form>;
}
