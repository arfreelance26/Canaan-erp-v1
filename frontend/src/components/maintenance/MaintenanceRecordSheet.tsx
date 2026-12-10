"use client";

import { useEffect, useState, type ReactNode } from "react";
import dynamic from "next/dynamic";
import {
  RiAttachment2 as Paperclip,
  RiCloseLine as X,
  RiDownload2Line as Download,
  RiErrorWarningLine as Warn,
  RiFileTextLine as FileText,
  RiImageLine as ImageIcon,
  RiSendPlaneLine as Send,
} from "@remixicon/react";
import { Dialog } from "@/components/ui/Dialog";
import { maintenanceJobsApi, type MaintenanceJob, type MaintenanceJobLog, type MaintenanceJobProof } from "@/lib/api";
import { formatDate, formatDateTime } from "@/lib/format-date";
import { confirmAction, showError, showSuccess } from "@/lib/feedback";
import { PROOF_MAX_BYTES, PROOF_MAX_IMAGES, PROOF_MAX_PDFS } from "@/types/truck-maintenance";
import { fileSize, proofKind } from "@/components/maintenance/MaintenanceRecordFormDialog";

const FileViewer = dynamic(() => import("@/components/ui/FileViewer").then((m) => m.FileViewer));

/**
 * Resolved Maintenance → "View Maintenance Record" (2026-12-09): the whole job
 * laid out like a paper job card (truck, dates, odometer, every repair with
 * quote vs actual, the daily work log, proof of payment, who did what), with
 * "Send for Approval" at the end. Sending makes the Maintenance Approvals
 * request (backend send_for_approval); a rejected one can be sent again.
 */

const money = (n: number) => `₹${n.toLocaleString("en-IN", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
const km = (n: number) => `${n.toLocaleString("en-IN")} km`;

const STAMP: Record<string, { label: string; cls: string }> = {
  none: { label: "Not sent for approval", cls: "border-border-button-default text-text-secondary" },
  Pending: { label: "Waiting for approval", cls: "border-warning-border-strong text-warning-text" },
  Approved: { label: "Approved", cls: "border-success-border-strong text-success-text" },
  Rejected: { label: "Rejected", cls: "border-danger-border-strong text-danger-text" },
};

/** A labelled box on the sheet, like a printed form's field. */
function Box({ label, children, className = "" }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div className={`min-w-0 bg-background-primary-default px-4 py-2.5 ${className}`}>
      <p className="text-caption-2-semibold uppercase tracking-wide text-text-tertiary">{label}</p>
      <div className="mt-0.5 text-sm font-medium text-text-primary">{children}</div>
    </div>
  );
}

function SectionTitle({ n, children }: { n: number; children: ReactNode }) {
  return (
    <h3 className="flex items-center gap-2 border-b border-separator-border bg-fill-1 px-4 py-2 text-caption-1-semibold uppercase tracking-wide text-text-secondary">
      <span className="flex h-5 w-5 items-center justify-center rounded-full bg-background-primary-default text-caption-2-semibold text-text-primary ring-1 ring-separator-border">{n}</span>
      {children}
    </h3>
  );
}

/** readOnly: Maintenance Approvals' view: no Send for Approval, no file changes. */
type Props = { job: MaintenanceJob | null; onClose: () => void; onChanged?: () => void; readOnly?: boolean };

export function MaintenanceRecordSheet({ job: given, onClose, onChanged, readOnly = false }: Props) {
  const [job, setJob] = useState<MaintenanceJob | null>(given);
  const [logs, setLogs] = useState<MaintenanceJobLog[] | null>(null);
  const [proofs, setProofs] = useState<MaintenanceJobProof[] | null>(null);
  const [viewing, setViewing] = useState<MaintenanceJobProof | null>(null);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const [downloading, setDownloading] = useState(false);

  useEffect(() => {
    setJob(given);
    if (!given) return;
    let live = true;
    setLogs(null);
    setProofs(null);
    maintenanceJobsApi.logs(given.id).then((r) => live && setLogs(r.logs)).catch(() => live && setLogs([]));
    maintenanceJobsApi.proofs(given.id).then((p) => live && setProofs(p)).catch(() => live && setProofs([]));
    return () => { live = false; };
  }, [given]);

  if (!job) return null;

  const status = job.request_status ?? "none";
  const stamp = STAMP[status] ?? STAMP.none;
  const canSend = !readOnly && job.status === "Resolved" && (job.request_status === null || job.request_status === "Rejected");
  // Closed, bill not entered yet (Resolved Work, bill awaited): files can be added, but it can't be sent.
  const billAwaited = job.bill_pending;
  const done = job.lines.filter((l) => !l.not_done);
  const quotedDone = done.filter((l) => l.quoted_cost !== null);
  const quoted = quotedDone.reduce((s, l) => s + (l.quoted_cost ?? 0), 0);
  const actualOfQuoted = quotedDone.reduce((s, l) => s + (l.actual_cost ?? 0), 0);
  const actual = job.actual_total ?? done.reduce((s, l) => s + (l.actual_cost ?? 0), 0);
  const days = job.start_date && job.end_date
    ? Math.max(1, Math.round((Date.parse(job.end_date) - Date.parse(job.start_date)) / 86_400_000) + 1) : null;
  const ran = job.end_odometer !== null ? job.end_odometer - job.odometer : null;
  const images = (proofs ?? []).filter((p) => p.kind === "image").length;
  const pdfs = (proofs ?? []).filter((p) => p.kind === "pdf").length;

  async function upload(list: FileList | null) {
    if (!job || !list?.length) return;
    setUploading(true);
    const problems: string[] = [];
    let img = images;
    let pdf = pdfs;
    for (const file of Array.from(list)) {
      const kind = proofKind(file);
      if (!kind) { problems.push(`"${file.name}" isn't an image or PDF.`); continue; }
      if (file.size > PROOF_MAX_BYTES) { problems.push(`"${file.name}" is over ${PROOF_MAX_BYTES / (1024 * 1024)} MB.`); continue; }
      if (kind === "image" && img >= PROOF_MAX_IMAGES) { problems.push(`Only ${PROOF_MAX_IMAGES} images allowed.`); continue; }
      if (kind === "pdf" && pdf >= PROOF_MAX_PDFS) { problems.push(`Only ${PROOF_MAX_PDFS} PDFs allowed.`); continue; }
      try {
        const p = await maintenanceJobsApi.uploadProof(job.id, file);
        setProofs((prev) => [...(prev ?? []), p]);
        if (kind === "image") img += 1; else pdf += 1;
      } catch (err: unknown) {
        problems.push(`${file.name}: ${err instanceof Error ? err.message : "upload failed"}`);
      }
    }
    setUploading(false);
    if (problems.length) showError(problems.join("\n"), "Some files weren't added");
  }

  async function removeProof(p: MaintenanceJobProof) {
    if (!job) return;
    try {
      await maintenanceJobsApi.removeProof(job.id, p.id);
      setProofs((prev) => (prev ?? []).filter((x) => x.id !== p.id));
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Couldn't remove the file.");
    }
  }

  async function downloadPdf() {
    if (!job || downloading) return;
    setDownloading(true);
    try {
      const { downloadMaintenanceRecordPdf } = await import("@/lib/maintenance-record-pdf");
      await downloadMaintenanceRecordPdf(job, logs ?? [], proofs ?? []);
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Couldn't make the PDF. Please try again.", "PDF not made");
    } finally {
      setDownloading(false);
    }
  }

  async function send() {
    if (!job || sending) return;
    const { isConfirmed } = await confirmAction(
      `Send ${job.code} for approval?`,
      `Its actual cost of ${money(actual)} goes to Maintenance Approvals${(proofs?.length ?? 0) > 0 ? ` with ${proofs!.length} proof file${proofs!.length === 1 ? "" : "s"}` : ""}. Once approved it reaches ${job.registration_number ?? "the truck"}'s maintenance record and the P&L. The record can't be changed after this.`,
      "Yes, send",
    );
    if (!isConfirmed) return;
    setSending(true);
    try {
      const sent = await maintenanceJobsApi.sendForApproval(job.id);
      setJob(sent);
      showSuccess(
        `${sent.code} is with Maintenance Approvals.${sent.reminder_dropped ? " Its reminder was left off: the truck has already passed that odometer." : ""}`,
        "Sent for approval",
      );
      onChanged?.();
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Couldn't send it. Please try again.", "Not sent");
    } finally {
      setSending(false);
    }
  }

  return (
    <Dialog open onClose={onClose} title={`Maintenance Record — ${job.code}`} className="sm:max-w-4xl">
      <div className="flex flex-col gap-4">
        {job.request_status === "Rejected" && !readOnly && (
          <p className="flex items-start gap-2 rounded-lg border border-danger-border bg-danger-surface px-3 py-2 text-sm text-danger-text">
            <Warn className="mt-0.5 h-4 w-4 shrink-0" />
            <span>Maintenance Approvals rejected it{job.reject_reason ? `: "${job.reject_reason}"` : "."} Fix what&apos;s needed, then send it again.</span>
          </p>
        )}

        {/* The sheet */}
        <article className="overflow-hidden rounded-xl border border-separator-border bg-background-primary-default shadow-sm">
          {/* Header */}
          <header>
            {/* Letterhead: logo, company name and motto */}
            <div className="relative overflow-hidden px-6 pb-4 pt-5">
              <div aria-hidden className="pointer-events-none absolute -right-16 -top-20 h-56 w-56 rounded-full bg-gold-surface-strong opacity-60 blur-3xl" />
              <div className="relative flex flex-wrap items-center justify-between gap-4">
                <div className="flex min-w-0 items-center gap-4">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src="/companylogo.png" alt="Canaan Global" className="h-14 w-auto shrink-0 object-contain dark:hidden" />
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src="/companylogo-dark.png" alt="Canaan Global" className="hidden h-14 w-auto shrink-0 object-contain dark:block" />
                  <span aria-hidden className="hidden h-12 w-px bg-gradient-to-b from-transparent via-gold-solid to-transparent sm:block" />
                  <div className="min-w-0">
                    <p className="text-body-semibold tracking-[0.18em] text-text-primary">CANAAN GLOBAL INTERNATIONAL</p>
                    <p className="mt-1 flex flex-wrap items-center gap-x-2 text-caption-2-semibold tracking-[0.28em] text-gold-text">
                      {["COMMIT", "ENDURE", "ACHIEVE", "SATISFY"].map((w, i) => (
                        <span key={w} className="flex items-center gap-2">
                          {i > 0 && <span aria-hidden className="h-1 w-1 rotate-45 bg-gold-solid" />}
                          {w}
                        </span>
                      ))}
                    </p>
                  </div>
                </div>
                <span className={`-rotate-3 rounded-md border-2 border-dashed bg-background-primary-default/70 px-3 py-1.5 text-caption-1-semibold uppercase tracking-wider ${stamp.cls}`}>
                  {stamp.label}
                </span>
              </div>
            </div>

            {/* Navy + gold double rule, like printed letterhead */}
            <div aria-hidden className="h-[3px] bg-text-primary/85" />
            <div aria-hidden className="mt-[2px] h-px bg-gold-solid" />

            {/* Title */}
            <div className="flex flex-wrap items-end justify-between gap-3 px-6 py-4">
              <div>
                <p className="text-caption-2-semibold uppercase tracking-[0.2em] text-text-tertiary">Maintenance Hub</p>
                <h2 className="mt-0.5 text-title-2-semibold tracking-tight text-text-primary">Maintenance Record</h2>
              </div>
              <div className="text-right">
                <p className="text-caption-2-semibold uppercase tracking-[0.2em] text-text-tertiary">Record ID</p>
                <p className="text-title-3-semibold tabular-nums text-text-primary">{job.code}</p>
                <p className="text-xs text-text-secondary">Recorded on {formatDate(job.record_date)}</p>
              </div>
            </div>
          </header>

          {/* 1. Truck and job */}
          <SectionTitle n={1}>Truck and job</SectionTitle>
          <div className="grid grid-cols-2 gap-px border-b border-separator-border bg-separator-border sm:grid-cols-4">
            <Box label="Truck">{job.registration_number ?? "—"}{job.truck_code && <span className="block text-xs font-normal text-text-tertiary">{job.truck_code}</span>}</Box>
            <Box label="Maintenance Type">{job.maintenance_type}</Box>
            <Box label="Started">{job.start_date ? formatDate(job.start_date) : "—"}</Box>
            <Box label="Ended">{job.end_date ? formatDate(job.end_date) : "—"}{days !== null && <span className="block text-xs font-normal text-text-tertiary">{days} day{days === 1 ? "" : "s"} in the workshop</span>}</Box>
            <Box label="Odometer in">{km(job.odometer)}</Box>
            <Box label="Odometer out">{job.end_odometer !== null ? km(job.end_odometer) : "—"}{ran !== null && ran > 0 && <span className="block text-xs font-normal text-text-tertiary">{km(ran)} during the work</span>}</Box>
            <Box label="Next service at">{job.remind_at_odometer ? km(job.remind_at_odometer) : "No reminder"}</Box>
            <Box label="Daily notes">{job.note_count} written</Box>
          </div>
          <div className="grid grid-cols-1 gap-px border-b border-separator-border bg-separator-border sm:grid-cols-2">
            <Box label="Compliant"><span className="whitespace-pre-wrap font-normal">{job.compliant || "—"}</span></Box>
            <Box label="Remarks"><span className="whitespace-pre-wrap font-normal">{job.remarks || "—"}</span></Box>
          </div>

          {/* 2. Work done */}
          <SectionTitle n={2}>Work done</SectionTitle>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px] text-left text-sm">
              <thead className="border-b border-separator-border text-caption-2-semibold uppercase tracking-wide text-text-tertiary">
                <tr>
                  <th className="px-4 py-2">#</th>
                  <th className="px-3 py-2">Repair</th>
                  <th className="px-3 py-2">Done by · where</th>
                  <th className="px-3 py-2">Invoice</th>
                  <th className="px-3 py-2 text-right">Quoted</th>
                  <th className="px-3 py-2 text-right">Actual</th>
                  <th className="px-4 py-2 text-right">Difference</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-separator-border">
                {job.lines.map((l, i) => {
                  const d = !l.not_done && l.quoted_cost !== null && l.actual_cost !== null ? l.actual_cost - l.quoted_cost : null;
                  const pct = d !== null && l.quoted_cost ? (d / l.quoted_cost) * 100 : null;
                  const tone = d === null ? "" : d <= 0 ? "text-success-text" : pct !== null && pct > 10 ? "text-danger-text" : "text-warning-text";
                  return (
                    <tr key={`${l.repair_type}-${i}`} className={l.not_done ? "bg-fill-1 text-text-tertiary" : ""}>
                      <td className="px-4 py-2.5 align-top tabular-nums text-text-tertiary">{i + 1}</td>
                      <td className="px-3 py-2.5 align-top">
                        <span className={`font-semibold ${l.not_done ? "line-through" : "text-text-primary"}`}>{l.repair_type}</span>
                        <span className="mt-0.5 flex flex-wrap gap-1">
                          {l.maintenance_type !== job.maintenance_type && <span className="text-caption-2-regular text-text-tertiary">{l.maintenance_type}</span>}
                          {l.added_at_bill
                            ? <span className="rounded-full bg-orange-surface-strong px-1.5 text-caption-2-semibold text-orange-text">Added with the bill</span>
                            : l.added_at_close && <span className="rounded-full bg-purple-surface-strong px-1.5 text-caption-2-semibold text-purple-text">Additional</span>}
                          {l.not_done && <span className="rounded-full bg-fill-3 px-1.5 text-caption-2-semibold text-text-secondary">Not done</span>}
                        </span>
                        {l.over_reason && <span className="mt-1 block text-xs italic text-text-secondary">Why more: {l.over_reason}</span>}
                      </td>
                      <td className="px-3 py-2.5 align-top text-text-secondary">
                        {l.maintenance_by || "—"}
                        {l.maintenance_by_type && <span className="text-caption-2-regular text-text-tertiary"> ({l.maintenance_by_type})</span>}
                        {l.maintenance_location && <span className="block text-xs text-text-tertiary">{l.maintenance_location}</span>}
                      </td>
                      <td className="px-3 py-2.5 align-top text-text-secondary">
                        {l.invoice_number || "—"}
                        {l.invoice_date && <span className="block text-xs tabular-nums text-text-tertiary">{formatDate(l.invoice_date)}</span>}
                        {l.bill_received_date && <span className="block text-xs tabular-nums text-text-tertiary">Received {formatDate(l.bill_received_date)}</span>}
                      </td>
                      <td className="px-3 py-2.5 text-right align-top tabular-nums">{l.quoted_cost !== null ? money(l.quoted_cost) : "—"}</td>
                      <td className="px-3 py-2.5 text-right align-top font-semibold tabular-nums text-text-primary">
                        {l.not_done ? "—" : l.actual_cost !== null ? money(l.actual_cost) : billAwaited ? <span className="text-xs font-normal text-text-tertiary">Bill awaited</span> : "—"}
                      </td>
                      <td className={`px-4 py-2.5 text-right align-top text-xs font-semibold tabular-nums ${tone}`}>
                        {d === null ? "" : d === 0 ? "Same" : `${d > 0 ? "+" : "−"}${money(Math.abs(d))}${pct !== null ? ` (${d > 0 ? "+" : "−"}${Math.abs(pct).toFixed(0)}%)` : ""}`}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot className="border-t-2 border-text-primary/80">
                <tr>
                  <td colSpan={4} className="px-4 py-3 text-caption-1-semibold uppercase tracking-wide text-text-secondary">
                    Total · {done.length} repair{done.length === 1 ? "" : "s"} done
                  </td>
                  <td className="px-3 py-3 text-right tabular-nums text-text-secondary">{quotedDone.length ? money(quoted) : "—"}</td>
                  <td className="px-3 py-3 text-right text-body-semibold tabular-nums text-text-primary">{billAwaited ? "—" : money(actual)}</td>
                  <td className="px-4 py-3 text-right text-xs font-semibold tabular-nums">
                    {!billAwaited && quotedDone.length > 0 && (() => {
                      const d = actualOfQuoted - quoted;
                      return <span className={d <= 0 ? "text-success-text" : "text-warning-text"}>{d === 0 ? "Same as quote" : `${d > 0 ? "+" : "−"}${money(Math.abs(d))} vs quote`}</span>;
                    })()}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>

          {/* 3. Daily work log */}
          <SectionTitle n={3}>Daily work log</SectionTitle>
          {logs === null ? (
            <p className="px-4 py-4 text-sm text-text-tertiary">Loading notes…</p>
          ) : logs.length === 0 ? (
            <p className="px-4 py-4 text-sm text-text-tertiary">No notes written.</p>
          ) : (
            <ol className="divide-y divide-separator-border">
              {logs.map((l) => (
                <li key={l.id} className="grid grid-cols-[6.5rem_1fr] gap-3 px-4 py-2.5 text-sm">
                  <span className="tabular-nums font-semibold text-text-primary">
                    {formatDate(l.log_date)}
                    {l.late && <span className="block text-caption-2-semibold text-warning-text">written late</span>}
                  </span>
                  <span>
                    <span className="whitespace-pre-wrap text-text-primary">{l.note}</span>
                    <span className="block text-caption-2-regular text-text-tertiary">{l.written_by ?? "—"}</span>
                  </span>
                </li>
              ))}
            </ol>
          )}

          {/* 4. Closing */}
          <SectionTitle n={4}>Closing remark</SectionTitle>
          <p className="whitespace-pre-wrap px-4 py-3 text-sm text-text-primary">{job.closing_remark || <span className="text-text-tertiary">None</span>}</p>

          {/* 5. Proof of payment */}
          <SectionTitle n={5}>Proof of payment</SectionTitle>
          <div className="flex flex-col gap-2 px-4 py-3">
            {proofs === null ? (
              <p className="text-sm text-text-tertiary">Loading files…</p>
            ) : proofs.length === 0 ? (
              <p className="text-sm text-text-tertiary">No files attached.</p>
            ) : (
              <ul className="flex flex-wrap gap-2">
                {proofs.map((p) => (
                  <li key={p.id} className="flex items-center gap-2 rounded-lg border border-separator-border bg-fill-1 py-1.5 pl-2.5 pr-1.5">
                    <button type="button" onClick={() => setViewing(p)} className="flex items-center gap-2 text-left hover:text-accent-text">
                      {p.kind === "pdf" ? <FileText className="h-4 w-4 text-danger-text" /> : <ImageIcon className="h-4 w-4 text-accent-text" />}
                      <span className="max-w-48 truncate text-sm text-text-primary">{p.file_name}</span>
                      <span className="text-xs text-text-tertiary">{fileSize(p.size_bytes)}</span>
                    </button>
                    {canSend && (
                      <button type="button" onClick={() => void removeProof(p)} aria-label={`Remove ${p.file_name}`}
                        className="rounded-full p-0.5 text-text-tertiary hover:bg-danger-surface-strong hover:text-danger-text">
                        <X className="h-4 w-4" />
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {canSend && (images < PROOF_MAX_IMAGES || pdfs < PROOF_MAX_PDFS) && (
              <label className={`inline-flex w-fit cursor-pointer items-center gap-1.5 rounded-lg border border-dashed border-border-button-default px-3 py-1.5 text-caption-1-semibold text-text-secondary hover:border-accent-border-strong hover:text-accent-text ${uploading ? "pointer-events-none opacity-60" : ""}`}>
                <Paperclip className="h-4 w-4" /> {uploading ? "Adding…" : "Add a file"}
                <input type="file" multiple className="sr-only"
                  accept="image/jpeg,image/png,image/webp,image/gif,image/bmp,.jpg,.jpeg,.png,.webp,.gif,.bmp,.pdf,application/pdf"
                  onChange={(e) => { void upload(e.target.files); e.target.value = ""; }} />
              </label>
            )}
          </div>

          {/* Sign-off */}
          <footer className="grid grid-cols-2 gap-px border-t-2 border-text-primary/80 bg-separator-border sm:grid-cols-4">
            {[
              ["Created by", job.created_by, job.created_at],
              ["Started by", job.started_by, job.started_at],
              ["Closed by", job.closed_by, job.closed_at],
              ["Sent for approval by", job.sent_by, job.sent_at],
            ].map(([label, who, when]) => (
              <div key={label} className="bg-background-primary-default px-4 py-3">
                <p className="text-caption-2-semibold uppercase tracking-wide text-text-tertiary">{label}</p>
                <p className="mt-3 border-b border-dashed border-border-button-default pb-0.5 font-medium text-text-primary">{who || " "}</p>
                <p className="mt-0.5 text-caption-2-regular tabular-nums text-text-tertiary">{when ? formatDateTime(when) : " "}</p>
              </div>
            ))}
          </footer>
        </article>

        {/* Actions */}
        <div className="flex flex-wrap items-center justify-end gap-3">
          {billAwaited && !readOnly && (
            <p className="mr-auto text-xs text-text-tertiary">Waiting for the bill: enter it with Enter Bill Details, then send it for approval.</p>
          )}
          {!canSend && job.request_status && !readOnly && (
            <p className="mr-auto text-xs text-text-tertiary">
              {job.request_status === "Pending" ? "With Maintenance Approvals." : "Approved: it's on the truck's maintenance record and the P&L."}
            </p>
          )}
          <button type="button" onClick={() => void downloadPdf()} disabled={downloading || logs === null || proofs === null}
            className="btn-interactive inline-flex items-center gap-1.5 rounded-lg border border-accent-border bg-accent-surface px-4 py-2 text-body-medium text-accent-text transition duration-200 hover:bg-accent-surface-strong disabled:cursor-not-allowed disabled:opacity-50">
            <Download className="h-4 w-4" /> {downloading ? "Making PDF…" : "Download PDF"}
          </button>
          <button type="button" onClick={onClose}
            className="btn-interactive rounded-lg border border-separator-border px-4 py-2 text-body-medium text-text-primary transition duration-200 hover:bg-fill-2">
            Close
          </button>
          {canSend && !billAwaited && (
            <button type="button" onClick={() => void send()} disabled={sending || uploading}
              className="btn-interactive inline-flex items-center gap-1.5 rounded-lg bg-success-solid px-4 py-2 text-body-medium text-on-solid transition duration-200 hover:bg-success-solid-hover disabled:cursor-not-allowed disabled:opacity-50">
              <Send className="h-4 w-4" /> {sending ? "Sending…" : job.request_status === "Rejected" ? "Send for Approval Again" : "Send for Approval"}
            </button>
          )}
        </div>
      </div>

      <FileViewer
        open={!!viewing}
        onClose={() => setViewing(null)}
        title={viewing?.file_name ?? ""}
        filename={viewing?.file_name}
        url={viewing ? `job-proof:${job.id}:${viewing.id}` : ""}
        load={viewing ? () => maintenanceJobsApi.fetchProofBlob(job.id, viewing.id) : undefined}
      />
    </Dialog>
  );
}
