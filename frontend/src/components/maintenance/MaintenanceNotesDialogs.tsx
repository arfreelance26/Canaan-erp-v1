"use client";

import { useEffect, useState, type FormEvent } from "react";
import { RiCheckLine as Done, RiTimeLine as Late } from "@remixicon/react";
import { Dialog } from "@/components/ui/Dialog";
import { Field, inputClass } from "@/components/ui/Field";
import { EmptyState } from "@/components/ui/EmptyState";
import { maintenanceJobsApi, type MaintenanceJob, type MaintenanceJobLog } from "@/lib/api";
import { formatDate, formatDateTime, todayIst } from "@/lib/format-date";
import { showError, showSuccess } from "@/lib/feedback";
import { useAuth } from "@/context/AuthContext";

/**
 * Active Maintenance's daily notes (2026-12-08): one note per record per day,
 * Sundays too, from the day it started. A missed day can still be written
 * (marked late); a day that hasn't come yet can't. Rules live in
 * backend/routers/maintenance_jobs.py (add_log / edit_log).
 */

/** Same rule as the server (edit_log): the writer on the day they wrote it, or Admin.
 *  written_at is UTC without a zone mark; its IST day is compared with today. */
function istDay(utc: string) {
  return new Date(/[zZ]|[+-]\d\d:\d\d$/.test(utc) ? utc : `${utc}Z`).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}

/** Every day from the start to today, newest first (YYYY-MM-DD). */
function daysSince(start: string, today: string): string[] {
  const out: string[] = [];
  const d = new Date(`${today}T00:00:00Z`);
  const first = new Date(`${start}T00:00:00Z`);
  while (d >= first && out.length < 3660) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() - 1);
  }
  return out;
}

/** Day card colours: green written, blue today (still to write), red missed. */
const DAY_TONE = {
  written: { text: "text-success-text", dot: "bg-success-solid" },
  today: { text: "text-accent-text", dot: "bg-accent-solid" },
  missed: { text: "text-danger-text", dot: "bg-danger-solid" },
};

/** "Log Note": pick any day since the start. A day without a note gets one
 *  (marked late if missed); a day with a note opens it for editing. */
export function WriteNoteDialog({ job, onClose, onSaved }: { job: MaintenanceJob | null; onClose: () => void; onSaved: () => void }) {
  const { user } = useAuth();
  const isAdmin = user?.softwareDesignation === "Admin";
  const today = todayIst();
  const [logs, setLogs] = useState<MaintenanceJobLog[] | null>(null);
  const [day, setDay] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);

  const byDay = new Map((logs ?? []).map((l) => [l.log_date, l]));
  const days = job ? daysSince(job.start_date ?? today, today) : [];
  const existing = byDay.get(day) ?? null;
  const canEdit = (l: MaintenanceJobLog) =>
    isAdmin || (l.written_by === user?.name && !!l.written_at && istDay(l.written_at) === today);
  const locked = existing !== null && !canEdit(existing);

  // Load the notes, then open on the first day still owed (today first), else today.
  useEffect(() => {
    if (!job) return;
    let live = true;
    setLogs(null);
    setDay("");
    setNote("");
    maintenanceJobsApi.logs(job.id)
      .then((r) => {
        if (!live) return;
        setLogs(r.logs);
        const written = new Set(r.logs.map((l) => l.log_date));
        const first = daysSince(job.start_date ?? today, today).find((d) => !written.has(d)) ?? today;
        setDay(first);
        setNote(r.logs.find((l) => l.log_date === first)?.note ?? "");
      })
      .catch((err: unknown) => { if (live) { setLogs([]); setDay(today); showError(err instanceof Error ? err.message : "Couldn't load the notes."); } });
    return () => { live = false; };
  }, [job, today]);

  function pickDay(d: string) {
    setDay(d);
    setNote(byDay.get(d)?.note ?? "");
  }

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!job || !day || !note.trim() || saving || locked) return;
    setSaving(true);
    try {
      if (existing) {
        await maintenanceJobsApi.editLog(job.id, existing.id, note.trim());
        showSuccess(`Note updated for ${job.code} (${formatDate(day)}).`);
      } else {
        await maintenanceJobsApi.addLog(job.id, day, note.trim());
        showSuccess(`Note saved for ${job.code}${day === today ? "" : ` (${formatDate(day)})`}.`);
      }
      onSaved();
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Couldn't save the note. Please try again.", "Not saved");
    } finally {
      setSaving(false);
    }
  }

  const unchanged = existing !== null && note.trim() === existing.note;

  return (
    <Dialog open={job !== null} onClose={onClose} title={job ? `Daily Note — ${job.code}` : "Daily Note"} className="sm:max-w-lg">
      {job && (
        <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
          <p className="text-xs text-text-secondary">
            {job.registration_number ?? job.truck_code} · {job.maintenance_type}. Write what was done on the truck that day.
          </p>
          {logs === null ? (
            <p className="py-6 text-center text-sm text-text-tertiary">Loading notes…</p>
          ) : (
            <>
              <Field label="Which day?" required group>
                <div role="radiogroup" aria-label="Which day?" className="flex max-h-52 flex-wrap gap-2 overflow-auto p-0.5">
                  {days.map((d) => {
                    const written = byDay.has(d);
                    const tone = written ? DAY_TONE.written : d === today ? DAY_TONE.today : DAY_TONE.missed;
                    const status = written ? "Written" : d === today ? "To write" : "Missed";
                    const picked = d === day;
                    const date = new Date(`${d}T00:00:00Z`);
                    return (
                      <button key={d} type="button" role="radio" aria-checked={picked} onClick={() => pickDay(d)}
                        aria-label={`${formatDate(d)}${d === today ? " (today)" : ""}: ${status}`}
                        className={`flex w-[5.25rem] flex-col items-center gap-0.5 rounded-xl border px-2 py-2 transition duration-200 ${
                          picked
                            ? "border-accent-solid bg-accent-surface ring-2 ring-accent-border"
                            : "border-separator-border bg-background-primary-default hover:bg-fill-2"}`}>
                        <span className="text-caption-2-semibold uppercase text-text-tertiary">
                          {d === today ? "Today" : date.toLocaleDateString("en-IN", { weekday: "short", timeZone: "UTC" })}
                        </span>
                        <span className="text-body-semibold tabular-nums text-text-primary">
                          {date.toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" })}
                        </span>
                        <span className={`inline-flex items-center gap-0.5 text-caption-2-semibold ${tone.text}`}>
                          {written ? <Done className="h-3 w-3" /> : <span className={`h-1.5 w-1.5 rounded-full ${tone.dot}`} />}
                          {status}
                        </span>
                      </button>
                    );
                  })}
                </div>
                {existing ? (
                  <p className={`mt-2 rounded-lg px-3 py-2 text-xs ${locked ? "bg-danger-surface text-danger-text" : "bg-success-surface text-success-text"}`}>
                    {locked
                      ? `${formatDate(day)} was written by ${existing.written_by ?? "someone else"}. Only they can change it, on the day they wrote it. After that, ask Admin.`
                      : `${formatDate(day)} already has a note (by ${existing.written_by ?? "—"}). Change it below and press Update Note.`}
                  </p>
                ) : day && day !== today ? (
                  <p className="mt-2 rounded-lg bg-warning-surface px-3 py-2 text-xs text-warning-text">
                    {formatDate(day)} was missed. The note will be marked as written late.
                  </p>
                ) : null}
              </Field>
              <Field label="Note" required>
                <textarea required value={note} onChange={(e) => setNote(e.target.value)} rows={5} maxLength={5000} readOnly={locked}
                  className={inputClass} placeholder="e.g. Removed the damaged bumper; new one ordered, arriving tomorrow." />
              </Field>
            </>
          )}
          <div className="mt-1 flex justify-end gap-3">
            <button type="button" onClick={onClose}
              className="btn-interactive rounded-lg border border-separator-border px-4 py-2 text-body-medium text-text-primary transition duration-200 hover:bg-fill-2">
              {locked ? "Close" : "Cancel"}
            </button>
            {!locked && (
              <button type="submit" disabled={saving || logs === null || !note.trim() || unchanged}
                className="btn-interactive rounded-lg bg-accent-solid px-4 py-2 text-body-medium text-on-solid transition duration-200 hover:bg-accent-solid-hover disabled:cursor-not-allowed disabled:opacity-50">
                {saving ? "Saving…" : existing ? "Update Note" : "Save Note"}
              </button>
            )}
          </div>
        </form>
      )}
    </Dialog>
  );
}

/** "View Log": every day's note, newest first, with the missed days. Read-only:
 *  notes are written and changed from Log Note (pick the day). */
export function NotesLogDialog({ job, onClose }: { job: MaintenanceJob | null; onClose: () => void; onChanged?: () => void }) {
  const today = todayIst();
  const [logs, setLogs] = useState<MaintenanceJobLog[] | null>(null);
  const [missing, setMissing] = useState<string[]>([]);
  useEffect(() => {
    if (!job) return;
    let live = true;
    setLogs(null);
    maintenanceJobsApi.logs(job.id)
      .then((r) => { if (live) { setLogs(r.logs); setMissing(r.missing_days); } })
      .catch((err: unknown) => { if (live) { setLogs([]); showError(err instanceof Error ? err.message : "Couldn't load the notes."); } });
    return () => { live = false; };
  }, [job]);

  return (
    <Dialog open={job !== null} onClose={onClose} title={job ? `Daily Notes — ${job.code}` : "Daily Notes"} className="sm:max-w-2xl">
      {job && (
        <div className="flex flex-col gap-4">
          <p className="text-xs text-text-secondary">
            {job.registration_number ?? job.truck_code} · {job.maintenance_type} · started {job.start_date ? formatDate(job.start_date) : "—"}
          </p>
          {missing.length > 0 && (
            <p className="rounded-lg border border-danger-border bg-danger-surface px-3 py-2 text-xs text-danger-text">
              No note yet for {missing.map(formatDate).join(", ")}.
            </p>
          )}
          {logs === null ? (
            <p className="py-8 text-center text-sm text-text-tertiary">Loading notes…</p>
          ) : logs.length === 0 ? (
            <EmptyState size="compact" illustration="logistics" title="No notes written yet" />
          ) : (
            <ol className="flex max-h-[60vh] flex-col gap-3 overflow-auto pr-1">
              {logs.map((l) => (
                <li key={l.id} className="rounded-xl border border-separator-border bg-background-primary-default px-4 py-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-body-semibold text-text-primary">
                      {formatDate(l.log_date)}{l.log_date === today && <span className="ml-1.5 text-caption-1-regular text-text-tertiary">today</span>}
                    </span>
                    <div className="flex items-center gap-2">
                      {l.late && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-warning-surface-strong px-2 py-0.5 text-caption-2-semibold text-warning-text">
                          <Late className="h-3 w-3" /> Written late
                        </span>
                      )}
                    </div>
                  </div>
                  <p className="mt-1.5 whitespace-pre-wrap text-sm text-text-primary">{l.note}</p>
                  <p className="mt-2 text-caption-2-regular text-text-tertiary">
                    {l.written_by ?? "—"}{l.written_at ? ` · ${formatDateTime(l.written_at)}` : ""}
                    {l.edited_by ? ` · edited by ${l.edited_by}${l.edited_at ? ` (${formatDateTime(l.edited_at)})` : ""}` : ""}
                  </p>
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </Dialog>
  );
}
