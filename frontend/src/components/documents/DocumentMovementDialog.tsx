"use client";

import { useEffect, useState } from "react";
import { RiAddLine as Plus, RiDeleteBinLine as Trash } from "@remixicon/react";
import { Dialog } from "@/components/ui/Dialog";
import { Field, inputClass, inputClassLower } from "@/components/ui/Field";
import { GlassCombobox } from "@/components/ui/GlassCombobox";
import { DatePickerInput } from "@/components/ui/DatePickerInput";
import { documentMovementsApi, type DocumentMovement, type DocumentMovementOptions } from "@/lib/api";
import { todayIst } from "@/lib/format-date";
import { showError } from "@/lib/feedback";
import { useAuth } from "@/context/AuthContext";
import { cn } from "@/lib/utils";

/**
 * Connect → Document Movement → Create / Edit (2026-12-09): which documents
 * (name + ID, one or more), why, to whom, and whether they must come back by a
 * date. The sender is the person logged in.
 */

type Row = { name: string; docNumber: string };
const EMPTY_ROW: Row = { name: "", docNumber: "" };

export function DocumentMovementDialog({ open, editing, onClose, onSaved }: {
  open: boolean;
  /** Edit this movement (only before the receiver confirms). */
  editing: DocumentMovement | null;
  onClose: () => void;
  onSaved: (m: DocumentMovement) => void;
}) {
  const { user } = useAuth();
  const [options, setOptions] = useState<DocumentMovementOptions | null>(null);
  const [rows, setRows] = useState<Row[]>([EMPTY_ROW]);
  const [reason, setReason] = useState("");
  const [receiver, setReceiver] = useState("");
  const [truck, setTruck] = useState("");
  const [sentDate, setSentDate] = useState(todayIst());
  const [needsReturn, setNeedsReturn] = useState(true);
  const [expected, setExpected] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    documentMovementsApi.options().then(setOptions).catch(() => showError("Couldn't load the lists. Close this and try again."));
    if (editing) {
      setRows(editing.items.map((i) => ({ name: i.name, docNumber: i.doc_number })));
      setReason(editing.reason);
      setReceiver(String(editing.receiver_id));
      setTruck(editing.truck_id ? String(editing.truck_id) : "");
      setSentDate(editing.sent_date);
      setNeedsReturn(editing.needs_return);
      setExpected(editing.expected_return ?? "");
    } else {
      setRows([EMPTY_ROW]); setReason(""); setReceiver(""); setTruck("");
      setSentDate(todayIst()); setNeedsReturn(true); setExpected("");
    }
  }, [open, editing]);

  const setRow = (i: number, patch: Partial<Row>) => setRows((p) => p.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const today = todayIst();

  function problem(): string | null {
    if (rows.some((r) => !r.name.trim() || !r.docNumber.trim())) return "Fill in each document's name and ID.";
    if (!reason.trim()) return "Write the reason.";
    if (!receiver) return "Pick who the documents are going to.";
    if (!sentDate) return "Pick the date sent.";
    if (sentDate > today) return "The date sent can't be in the future.";
    if (needsReturn && !expected) return "Pick the date the documents should come back by.";
    if (needsReturn && expected < sentDate) return "The return date can't be before the date sent.";
    return null;
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const bad = problem();
    if (bad) { showError(bad); return; }
    setSaving(true);
    const body = {
      items: rows.map((r) => ({ name: r.name.trim(), doc_number: r.docNumber.trim() })),
      reason: reason.trim(), receiver_id: Number(receiver), truck_id: truck ? Number(truck) : null,
      sent_date: sentDate, needs_return: needsReturn, expected_return: needsReturn ? expected : null,
    };
    try {
      onSaved(editing ? await documentMovementsApi.update(editing.id, body) : await documentMovementsApi.create(body));
    } catch (err) {
      showError(err instanceof Error ? err.message : "Couldn't save it. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  const people = (options?.people ?? []).map((p) => ({ value: String(p.id), label: `${p.name} · ${p.role}` }));
  const trucks = (options?.trucks ?? []).map((t) => ({ value: String(t.id), label: t.registration }));
  const names = (options?.document_names ?? []).map((n) => ({ value: n, label: n }));

  return (
    <Dialog open={open} onClose={onClose} title={editing ? `Edit ${editing.code}` : "Create Document Movement"} className="sm:max-w-2xl">
      <form onSubmit={save} className="flex flex-col gap-5">
        <div className="flex flex-col gap-2">
          <span className="text-body-medium text-text-primary">Documents <span className="text-danger-text">*</span></span>
          {rows.map((r, i) => (
            <div key={i} className="grid grid-cols-[1fr_1fr_auto] items-center gap-2">
              <GlassCombobox value={r.name} onChange={(v) => setRow(i, { name: v })} options={names} allowCustom
                placeholder="Document name (pick or type)" />
              <input value={r.docNumber} onChange={(e) => setRow(i, { docNumber: e.target.value })} maxLength={80}
                placeholder="Document ID" aria-label="Document ID" className={inputClass} />
              <button type="button" aria-label="Remove this document" title="Remove this document"
                disabled={rows.length === 1} onClick={() => setRows((p) => p.filter((_, j) => j !== i))}
                className="flex h-9 w-9 items-center justify-center rounded-lg text-text-tertiary transition hover:bg-danger-surface-strong hover:text-danger-text disabled:invisible">
                <Trash className="h-4 w-4" />
              </button>
            </div>
          ))}
          {rows.length < 20 && (
            <button type="button" onClick={() => setRows((p) => [...p, EMPTY_ROW])}
              className="flex w-fit items-center gap-1 text-caption-1-semibold text-accent-text transition hover:text-accent-text-strong">
              <Plus className="h-3.5 w-3.5" /> Add another document
            </button>
          )}
        </div>

        <Field label="Reason" required>
          <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} maxLength={1000}
            placeholder="e.g. FC renewal at the RTO" className={inputClassLower} />
        </Field>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Document Sent By">
            <input value={editing?.sender_name ?? user?.name ?? ""} disabled className={cn(inputClass, "cursor-not-allowed opacity-70")} />
          </Field>
          <Field label="Document Sent To" required>
            <GlassCombobox value={receiver} onChange={setReceiver} options={people} strictSelect placeholder="Pick a person" />
          </Field>
          <Field label="Truck (if these are a truck's papers)">
            <GlassCombobox value={truck} onChange={setTruck} options={trucks} strictSelect placeholder="None" />
          </Field>
          <Field label="Date Sent" required>
            <DatePickerInput value={sentDate} onChange={setSentDate} maxDate={today} className={inputClass} />
          </Field>
        </div>

        <Field label="Do the documents need to come back?" required group>
          <div className="flex gap-2">
            {[true, false].map((v) => (
              <button key={String(v)} type="button" onClick={() => setNeedsReturn(v)} aria-pressed={needsReturn === v}
                className={cn("rounded-lg border px-4 py-2 text-body-medium transition",
                  needsReturn === v ? "border-accent-solid bg-accent-surface text-accent-text" : "border-separator-border text-text-secondary hover:bg-fill-2")}>
                {v ? "Yes, they come back" : "No, handed over for good"}
              </button>
            ))}
          </div>
        </Field>
        {needsReturn && (
          <Field label="Should come back by" required>
            <DatePickerInput value={expected} onChange={setExpected} minDate={sentDate || undefined} className={inputClass} />
          </Field>
        )}

        <div className="flex justify-end gap-3">
          <button type="button" onClick={onClose}
            className="btn-interactive rounded-lg border border-separator-border px-4 py-2 text-body-medium text-text-primary transition duration-200 hover:bg-fill-2">
            Cancel
          </button>
          <button type="submit" disabled={saving || !options}
            className="btn-interactive rounded-lg bg-accent-solid px-4 py-2 text-body-medium text-on-solid transition duration-200 hover:bg-accent-solid-hover disabled:cursor-not-allowed disabled:opacity-50">
            {saving ? "Saving…" : editing ? "Save Changes" : "Create"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
