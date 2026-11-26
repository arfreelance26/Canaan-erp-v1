"use client";

import { useEffect, useState } from "react";
import type { Trip } from "@/types/trip";
import { Dialog } from "@/components/ui/Dialog";
import { inputClass } from "@/components/ui/Field";
import { showError } from "@/lib/feedback";

type Props = {
  trip: Trip | null;
  onClose: () => void;
  /** Resolves once the invoice is waived; the dialog closes on success. */
  onConfirm: (trip: Trip, reason: string) => Promise<void>;
};

/** Waive Invoice asks why — the reason is kept on the trip (Trip Overview Report). */
export function WaiveInvoiceDialog({ trip, onClose, onConfirm }: Props) {
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (trip) setReason("");
  }, [trip]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!trip) return;
    const trimmed = reason.trim();
    if (trimmed.length < 3) {
      showError("Type the reason for waiving this invoice.");
      return;
    }
    setSaving(true);
    try {
      await onConfirm(trip, trimmed);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={trip !== null} onClose={() => !saving && onClose()} title={trip ? `Waive Invoice — ${trip.tripId}` : "Waive Invoice"}>
      <form onSubmit={handleSubmit} className="flex flex-col gap-4 p-1">
        <p className="text-sm text-text-secondary">
          The trip will be marked complete without an invoice.
        </p>
        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium text-text-primary">Reason <span className="text-danger-text">*</span></span>
          <textarea
            required
            rows={3}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="e.g. Free trip agreed with the customer"
            className={`${inputClass} resize-none`}
          />
        </label>
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" onClick={onClose} disabled={saving}
            className="rounded-lg border border-border-button-default px-4 py-2 text-body-medium text-text-primary hover:bg-fill-2 disabled:opacity-50">
            Cancel
          </button>
          <button type="submit" disabled={saving}
            className="rounded-lg bg-purple-solid px-4 py-2 text-body-medium text-on-solid hover:bg-purple-solid-hover disabled:opacity-50">
            {saving ? "Waiving…" : "Waive Invoice"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
