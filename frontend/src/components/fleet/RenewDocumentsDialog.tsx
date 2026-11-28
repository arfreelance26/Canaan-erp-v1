"use client";

import { useEffect, useState } from "react";
import {
  RiArrowLeftLine as ArrowLeft, RiFileTextLine as FileText, RiFileCloseLine as FileX2, RiRestartLine as RotateCw,
  RiForbidLine as NotNeeded, RiArrowGoBackLine as Undo,
} from "@remixicon/react";
import { useAuth } from "@/context/AuthContext";
import { Dialog } from "@/components/ui/Dialog";
import { ComplianceDocForm } from "@/components/fleet/ComplianceDocForm";
import { complianceRecordsApi, fileUrl, type ComplianceDocInput } from "@/lib/api";
import { COMPLIANCE_DOCS, formatRupees, type ComplianceDocMeta } from "@/lib/compliance-docs";
import { getComplianceStatus, NOT_APPLICABLE_TAG, notApplicableMark, type ComplianceStatus } from "@/lib/compliance";
import { formatDate, formatDateTime } from "@/lib/format-date";
import { confirm, prompt, showError, showSuccess } from "@/lib/feedback";
import { cn } from "@/lib/utils";
import type { NotApplicableMark, Truck } from "@/types/truck";
import dynamic from "next/dynamic";

// Dialogs load on demand, after the page has drawn (next/dynamic).
const FileViewer = dynamic(() => import("@/components/ui/FileViewer").then((m) => m.FileViewer));

const STATUS_PILL: Record<ComplianceStatus, string> = {
  Valid:           "bg-success-surface text-success-text ring-success-border",
  "Expiring Soon": "bg-warning-surface text-warning-text ring-warning-border",
  Expired:         "bg-danger-surface text-danger-text ring-danger-border",
  "Not Uploaded":  "bg-fill-2 text-text-secondary ring-separator-border",
  "Not Applicable": "bg-fill-2 text-text-tertiary ring-separator-border",
};

/** Compliance & Renewals → a truck's "Update Document": its 7 documents as
 *  cards, each with Renew. Mistakes are fixed in View Updation History.
 *  Admin can mark a document Not Applicable (this truck doesn't need it, with a
 *  reason): it then leaves every expired / not uploaded / no cost count and
 *  reminder. Adding or renewing it later clears the mark. */
export function RenewDocumentsDialog({ truck, onClose, onSaved }: { truck: Truck | null; onClose: () => void; onSaved: () => void }) {
  const { user } = useAuth();
  const isAdmin = user?.softwareDesignation === "Admin";
  const [renewing, setRenewing] = useState<ComplianceDocMeta | null>(null);
  const [saving, setSaving] = useState(false);
  const [viewing, setViewing] = useState<{ url: string; title: string } | null>(null);
  // The marks as saved here (the page's truck refreshes behind the dialog).
  const [marks, setMarks] = useState<Record<string, NotApplicableMark>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  useEffect(() => { setMarks(truck?.docsNotApplicable ?? {}); }, [truck]);

  async function markNotApplicable(d: ComplianceDocMeta) {
    if (!truck) return;
    const reason = await prompt({
      title: `${d.label}: Not Applicable`,
      description: `This truck doesn't need a ${d.label}. It will no longer show as expired, not uploaded or without cost, and no reminders will come for it. Adding one later undoes this.`,
      inputLabel: "Why doesn't this truck need it?",
      placeholder: "e.g. Runs only inside Tamil Nadu",
      required: true,
      confirmLabel: "Mark Not Applicable",
    });
    if (reason === null) return;
    if (reason.trim().length < 3) { showError("Please give a reason (a few words)."); return; }
    setBusyKey(d.key);
    try {
      await complianceRecordsApi.markNotApplicable(truck.id, d.key, reason.trim());
      setMarks((m) => ({ ...m, [d.key]: { reason: reason.trim(), by: user?.name ?? "", at: new Date().toISOString() } }));
      onSaved();
      showSuccess(`${d.label} marked Not Applicable for ${truck.registrationNumber || truck.truckId}.`);
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Couldn't mark it Not Applicable.");
    } finally {
      setBusyKey(null);
    }
  }

  async function clearNotApplicable(d: ComplianceDocMeta) {
    if (!truck) return;
    const ok = await confirm({
      title: `Make ${d.label} applicable again?`,
      description: "It will be counted again (as not uploaded until one is added) and reminders will come for it.",
      confirmLabel: "Make applicable",
    });
    if (!ok) return;
    setBusyKey(d.key);
    try {
      await complianceRecordsApi.clearNotApplicable(truck.id, d.key);
      setMarks((m) => { const next = { ...m }; delete next[d.key]; return next; });
      onSaved();
      showSuccess(`${d.label} is applicable again.`);
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Couldn't undo Not Applicable.");
    } finally {
      setBusyKey(null);
    }
  }

  function close() {
    setRenewing(null);
    onClose();
  }

  async function renew(input: ComplianceDocInput) {
    if (!truck || !renewing) return;
    setSaving(true);
    try {
      await complianceRecordsApi.renew(truck.id, renewing.key, input);
      onSaved();
      showSuccess(marks[renewing.key]
        ? `${renewing.label} added. It's no longer Not Applicable.`
        : `${renewing.label} renewed. The previous one is kept in the history.`);
      close();
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to renew the document.");
    } finally {
      setSaving(false);
    }
  }

  const title = truck ? `Update Document — ${truck.registrationNumber || truck.truckId}` : "Update Document";

  return (
    <Dialog tour="renew-documents" open={!!truck} onClose={close} title={title} className="sm:max-w-3xl">
      {truck && (renewing ? (
        <div className="flex flex-col gap-4">
          <button
            type="button"
            onClick={() => setRenewing(null)}
            className="flex w-fit items-center gap-1 text-caption-1-semibold text-text-secondary hover:text-text-primary"
          >
            <ArrowLeft className="h-3.5 w-3.5" /> All documents
          </button>
          <div className="rounded-lg border border-separator-border bg-fill-1 px-4 py-3 text-xs text-text-secondary">
            <p className="font-semibold text-text-tertiary">Renewing {renewing.label}</p>
            <p className="mt-1">
              Current: valid until <span className="font-medium text-text-primary">{formatDate(truck[renewing.dateKey] as string)}</span>
              {" · "}cost <span className="font-medium text-text-primary">{costOf(truck, renewing)}</span>
              {renewing.numberKey && <> · No. <span className="font-medium text-text-primary">{(truck[renewing.numberKey] as string) || "—"}</span></>}
            </p>
            <p className="mt-1 flex items-center gap-1 text-text-tertiary">
              <RotateCw className="h-3 w-3" /> The current one stays in the history with its cost and file.
            </p>
          </div>
          <ComplianceDocForm key={renewing.key} doc={renewing} mode="renew" saving={saving} onSubmit={renew} onCancel={() => setRenewing(null)} />
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {COMPLIANCE_DOCS.map((d) => {
            const date = truck[d.dateKey] as string;
            const mark = notApplicableMark({ docsNotApplicable: marks }, d.key);
            const status: ComplianceStatus | null = mark ? "Not Applicable" : date ? getComplianceStatus(date, d.statusField) : null;
            const number = d.numberKey ? (truck[d.numberKey] as string) : "";
            const hasFile = !!truck[d.fileNameKey];
            return (
              <div key={d.key} className="flex flex-col gap-2.5 rounded-xl border border-separator-border bg-background-primary-default p-3.5 shadow-sm">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-caption-1-semibold text-text-secondary">{d.label}</span>
                  {status ? (
                    <span className={cn("rounded-full px-2 py-0.5 text-caption-2-semibold ring-1", STATUS_PILL[status])}>{status}</span>
                  ) : (
                    <span className="rounded-full bg-fill-2 px-2 py-0.5 text-caption-2-semibold text-text-secondary">Not on record</span>
                  )}
                </div>
                {mark ? (
                  <div className={cn("rounded-lg px-2.5 py-2 text-xs", NOT_APPLICABLE_TAG)}>
                    <p className="text-text-secondary">Not needed: <span className="font-semibold text-text-primary">{mark.reason}</span></p>
                    <p className="mt-0.5">{mark.by}{mark.at && <> · {formatDateTime(mark.at)}</>}</p>
                  </div>
                ) : (
                  <div>
                    <p className="text-headline-semibold tabular-nums text-text-primary">{date ? formatDate(date) : "—"}</p>
                    <p className="text-xs text-text-secondary">
                      {costOf(truck, d)}{number && <> · No. {number}</>}
                    </p>
                  </div>
                )}
                <div className="mt-auto flex items-center justify-between gap-2">
                  {hasFile ? (
                    <button
                      type="button"
                      onClick={() => setViewing({ url: fileUrl("trucks", truck.id, d.key), title: `${truck.registrationNumber} — ${d.label}` })}
                      className="flex items-center gap-1 text-caption-1-semibold text-accent-text hover:text-accent-text-strong"
                    >
                      <FileText className="h-3.5 w-3.5" /> View file
                    </button>
                  ) : (
                    <span className="flex items-center gap-1 text-xs text-text-tertiary"><FileX2 className="h-3.5 w-3.5" /> No file</span>
                  )}
                  <div className="flex items-center gap-3">
                  {isAdmin && (mark ? (
                    <button
                      type="button"
                      disabled={busyKey === d.key}
                      onClick={() => clearNotApplicable(d)}
                      className="flex items-center gap-1 text-caption-1-semibold text-text-secondary hover:text-text-primary disabled:opacity-50"
                    >
                      <Undo className="h-3.5 w-3.5" /> Make applicable
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={busyKey === d.key}
                      onClick={() => markNotApplicable(d)}
                      title="This truck doesn't need this document"
                      className="flex items-center gap-1 text-caption-1-semibold text-text-tertiary hover:text-text-primary disabled:opacity-50"
                    >
                      <NotNeeded className="h-3.5 w-3.5" /> Not applicable
                    </button>
                  ))}
                  <button
                    type="button"
                    onClick={() => setRenewing(d)}
                    className="flex items-center gap-1.5 rounded-lg bg-accent-solid px-3 py-1.5 text-caption-1-semibold text-on-solid transition hover:bg-accent-solid-hover"
                  >
                    <RotateCw className="h-3.5 w-3.5" /> {date ? "Renew" : "Add"}
                  </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      ))}
      <FileViewer open={!!viewing} onClose={() => setViewing(null)} url={viewing?.url ?? ""} title={viewing?.title ?? ""} />
    </Dialog>
  );
}

function costOf(truck: Truck, d: ComplianceDocMeta) {
  const n = parseFloat(truck[d.expensesKey] as string);
  return Number.isNaN(n) || n <= 0 ? "No cost" : formatRupees(n);
}
