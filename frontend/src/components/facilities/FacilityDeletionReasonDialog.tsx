"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { RiAlertLine as AlertTriangle, RiCloseLine as X } from "@remixicon/react";
import { facilityNoun, type CfsYardEntry } from "@/types/cfs-yard";
import { showError } from "@/lib/feedback";

/**
 * Our Facilities: a non-Admin can't delete a CFS / Yard directly (the backend's
 * DELETE /cfs-yard/{id} is Admin-only) — this sends a deletion request with a
 * reason, approved on Deletion Approvals. (Moved here from the Assign Trip form.)
 */
export function FacilityDeletionReasonDialog({
  entry, onClose, onSubmit,
}: {
  entry: CfsYardEntry;
  onClose: () => void;
  onSubmit: (reason: string) => Promise<void>;
}) {
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => { textareaRef.current?.focus(); }, []);

  async function handleSubmit() {
    if (!reason.trim()) return;
    setSubmitting(true);
    try {
      await onSubmit(reason.trim());
      onClose();
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to submit deletion request. Please try again.");
      setSubmitting(false);
    }
  }

  return createPortal(
    <div className="fixed inset-0 z-[200] flex items-center justify-center bg-scrim/60 p-4">
      <div className="w-full max-w-md overflow-hidden rounded-2xl bg-background-primary-default shadow-2xl">
        <div className="flex items-center justify-between border-b border-separator-border bg-warning-surface px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-warning-solid text-on-solid">
              <AlertTriangle className="h-4 w-4" />
            </div>
            <div>
              <p className="text-body-semibold text-text-primary">Request Deletion</p>
              <p className="text-[11px] text-text-secondary">Admin approval required</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="rounded-lg border border-separator-border p-1.5 text-text-tertiary transition-colors hover:bg-fill-3 hover:text-text-secondary"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="border-b border-separator-border bg-fill-1 px-5 py-3">
          <p className="mb-1.5 text-caption-2-semibold text-text-tertiary">Entry to delete</p>
          <p className="text-xs text-text-primary">{facilityNoun(entry.kind)} — {entry.name}</p>
        </div>

        <div className="flex flex-col gap-4 px-5 py-5">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="facility-delete-reason" className="text-body-semibold text-text-primary">
              Reason for deletion <span className="text-danger-text">*</span>
            </label>
            <textarea
              id="facility-delete-reason"
              ref={textareaRef}
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Explain why this entry needs to be deleted…"
              className="w-full resize-none rounded-xl border border-separator-border bg-fill-1 px-4 py-3 text-sm text-text-primary outline-none transition placeholder:text-text-placeholder focus:border-warning-border-strong focus:bg-background-primary-default focus:ring-2 focus:ring-warning-border"
            />
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-separator-border px-4 py-2 text-body-semibold text-text-secondary transition-colors hover:bg-fill-2"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleSubmit}
              disabled={!reason.trim() || submitting}
              className="rounded-lg bg-warning-solid px-5 py-2 text-body-semibold text-on-solid transition-colors hover:bg-warning-solid-hover disabled:opacity-50"
            >
              {submitting ? "Submitting…" : "Submit Request"}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
