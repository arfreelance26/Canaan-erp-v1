"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  RiAttachment2 as Paperclip,
  RiCheckLine as Check,
  RiCloseLine as X,
  RiFileTextLine as FileText,
} from "@remixicon/react";
import { Dialog } from "@/components/ui/Dialog";
import { Field, inputClass } from "@/components/ui/Field";
import { DecimalInput } from "@/components/ui/DecimalInput";
import { maintenanceCategoriesApi, maintenanceJobsApi, vendorsApi, type MaintenanceJob } from "@/lib/api";
import type { MaintenanceCategory } from "@/types/maintenance-category";
import { GlassCombobox } from "@/components/ui/GlassCombobox";
import { DatePickerInput } from "@/components/ui/DatePickerInput";
import { formatDate } from "@/lib/format-date";
import { showError, showSuccess } from "@/lib/feedback";
import { PROOF_MAX_BYTES, PROOF_MAX_IMAGES, PROOF_MAX_PDFS, type RepairLine } from "@/types/truck-maintenance";
import type { Vendor } from "@/types/vendor";
import { RepairCard, emptyRepairLine } from "@/components/maintenance/RepairCard";
import { fileSize, proofKind, proofTypeLabel } from "@/components/maintenance/MaintenanceRecordFormDialog";

/**
 * Resolved Maintenance → "Enter Bill Details" (2026-12-09). The work was closed
 * on Active Maintenance (what was done); the bill often comes later, so the
 * costs go in here: each done repair's actual cost beside its locked quote
 * (more than 10% over needs a reason), who did it, the invoice, the day the
 * bill reached us (Bill Received Date), and Proof of
 * Payment. Can be entered again until it's sent for approval, and after a
 * rejection. Then View Maintenance Record → Send for Approval.
 * A repair missed out at close (it's on the bill) is added here too, under any
 * Maintenance Type, with its cost — no Reopen needed.
 */

type Row = RepairLine & { added: boolean; quoted: number | null; overReason: string; maintenanceType: string;
  /** Additional repairs: the quote as typed (they have none from Assign). */
  quoteText: string;
  /** Missed out at close, added here with the bill. */
  billAdded: boolean;
  /** YYYY-MM-DD the bill reached us, "" when not given. */
  billReceived: string };
type PickedProof = { key: string; file: File; kind: "image" | "pdf"; url: string | null };

const OVER = 0.1;
const money = (n: number) => `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
/** Today as YYYY-MM-DD (this computer's date). */
const todayLocal = () => new Date().toLocaleDateString("en-CA");
const num = (v: string) => (v.trim() === "" || Number.isNaN(Number(v)) ? null : Number(v));

/** Actual vs quote: amount, % and colour (green at or under, amber up to 10% over, red beyond). */
function diff(quoted: number | null, actual: number | null) {
  if (quoted === null || actual === null) return null;
  const d = actual - quoted;
  const pct = quoted > 0 ? d / quoted : null;
  const tone = d <= 0 ? "success" : pct !== null && pct > OVER ? "danger" : "warning";
  return { d, pct, tone } as const;
}

const TONE = {
  success: "border-success-border bg-success-surface text-success-text",
  warning: "border-warning-border bg-warning-surface text-warning-text",
  danger: "border-danger-border bg-danger-surface text-danger-text",
} as const;

function DiffChip({ quoted, actual }: { quoted: number | null; actual: number | null }) {
  const x = diff(quoted, actual);
  if (!x) return null;
  const sign = x.d > 0 ? "+" : x.d < 0 ? "−" : "";
  return (
    <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-caption-1-semibold tabular-nums ${TONE[x.tone]}`}>
      {x.d === 0 ? "Same as quote" : `${sign}${money(Math.abs(x.d))}${x.pct !== null ? ` (${sign}${Math.abs(x.pct * 100).toFixed(0)}%)` : ""}`}
    </span>
  );
}

type Props = { job: MaintenanceJob | null; onClose: () => void; onSaved: (job: MaintenanceJob) => void };

export function EnterBillDialog({ job, onClose, onSaved }: Props) {
  const [rows, setRows] = useState<Row[]>([]);
  const [checked, setChecked] = useState(false);
  const [saving, setSaving] = useState(false);
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [vendorsLoaded, setVendorsLoaded] = useState(false);
  const [categories, setCategories] = useState<MaintenanceCategory[]>([]);
  const [missType, setMissType] = useState("");

  // ── Proof of Payment (5 images + 3 PDFs, 10 MB each, counting files already on the record) ──
  const [proofs, setProofs] = useState<PickedProof[]>([]);
  const [proofError, setProofError] = useState("");
  const proofsRef = useRef<PickedProof[]>([]);
  useEffect(() => { proofsRef.current = proofs; }, [proofs]);
  useEffect(() => () => proofsRef.current.forEach((p) => p.url && URL.revokeObjectURL(p.url)), []);
  function clearProofs() {
    proofsRef.current.forEach((p) => p.url && URL.revokeObjectURL(p.url));
    setProofs([]);
    setProofError("");
  }
  function addProofs(list: FileList | null) {
    if (!list || list.length === 0) return;
    const problems: string[] = [];
    let images = proofs.filter((p) => p.kind === "image").length;
    let pdfs = proofs.filter((p) => p.kind === "pdf").length;
    const added: PickedProof[] = [];
    for (const file of Array.from(list)) {
      const kind = proofKind(file);
      if (!kind) problems.push(`"${file.name}" isn't an image or PDF.`);
      else if (file.size > PROOF_MAX_BYTES) problems.push(`"${file.name}" is over ${PROOF_MAX_BYTES / (1024 * 1024)} MB.`);
      else if (kind === "image" && images >= PROOF_MAX_IMAGES) problems.push(`Only ${PROOF_MAX_IMAGES} images allowed — "${file.name}" was skipped.`);
      else if (kind === "pdf" && pdfs >= PROOF_MAX_PDFS) problems.push(`Only ${PROOF_MAX_PDFS} PDFs allowed — "${file.name}" was skipped.`);
      else {
        if (kind === "image") images += 1;
        else pdfs += 1;
        added.push({ key: crypto.randomUUID(), file, kind, url: kind === "image" ? URL.createObjectURL(file) : null });
      }
    }
    if (added.length) setProofs((prev) => [...prev, ...added]);
    setProofError(problems.join(" "));
  }
  function removeProof(key: string) {
    setProofs((prev) => {
      const gone = prev.find((p) => p.key === key);
      if (gone?.url) URL.revokeObjectURL(gone.url);
      return prev.filter((p) => p.key !== key);
    });
    setProofError("");
  }
  const imageCount = proofs.filter((p) => p.kind === "image").length;
  const pdfCount = proofs.filter((p) => p.kind === "pdf").length;
  const proofsFull = imageCount >= PROOF_MAX_IMAGES && pdfCount >= PROOF_MAX_PDFS;

  useEffect(() => {
    if (!job) return;
    // The done repairs; a bill entered before (corrected, or after a rejection) fills in again.
    setRows(job.lines.filter((l) => !l.not_done).map((l) => ({
      repairType: l.repair_type, cost: l.actual_cost !== null ? String(l.actual_cost) : "",
      maintenanceLocation: l.maintenance_location, maintenanceByType: l.maintenance_by_type ?? "Vendor",
      vendorId: l.vendor_id !== null ? String(l.vendor_id) : null, maintenanceBy: l.maintenance_by,
      invoiceNumber: l.invoice_number, invoiceDate: l.invoice_date ?? "",
      added: l.added_at_close, quoted: l.quoted_cost, overReason: l.over_reason, maintenanceType: l.maintenance_type,
      quoteText: l.added_at_close && l.quoted_cost !== null ? String(l.quoted_cost) : "",
      billAdded: l.added_at_bill, billReceived: l.bill_received_date ?? "",
    })));
    setMissType("");
    maintenanceCategoriesApi.list().then(setCategories).catch(() => setCategories([]));
    setChecked(false);
    clearProofs();
    vendorsApi.list().then(setVendors).catch(() => setVendors([])).finally(() => setVendorsLoaded(true));
  }, [job]);

  const vendorOptions = [...vendors]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((v) => ({ value: v.id, label: v.category ? `${v.name} — ${v.category}` : v.name }));

  const patch = (name: string, p: Partial<Row>) => setRows((prev) => prev.map((r) => (r.repairType === name ? { ...r, ...p } : r)));

  // ── Missed out at close: Maintenance Type, then its Repair Types (not already on the record) ──
  const missChips = categories.find((c) => c.name === missType)?.repairs.map((r) => r.name) ?? [];
  const onJob = (name: string) => (job?.lines ?? []).some((l) => l.repair_type === name && !l.added_at_bill);
  function toggleMissed(name: string) {
    const picked = rows.find((r) => r.repairType === name && r.billAdded);
    if (picked) { setRows((prev) => prev.filter((r) => r !== picked)); return; }
    setRows((prev) => [...prev, {
      ...emptyRepairLine(name), added: true, billAdded: true, quoted: null, overReason: "", maintenanceType: missType, quoteText: "",
      billReceived: "",
    }]);
  }

  const actualTotal = rows.reduce((s, r) => s + (num(r.cost) ?? 0), 0);
  const compared = rows.filter((r) => r.quoted !== null && num(r.cost) !== null);
  const quotedCompared = compared.reduce((s, r) => s + (r.quoted ?? 0), 0);
  const actualCompared = compared.reduce((s, r) => s + (num(r.cost) ?? 0), 0);

  const needsReason = (r: Row) => {
    const x = diff(r.quoted, num(r.cost));
    return x !== null && x.pct !== null && x.pct > OVER;
  };
  const rowProblem = (r: Row): string => {
    if (num(r.cost) === null) return "Enter the actual cost.";
    if (needsReason(r) && !r.overReason.trim()) return "More than 10% over the quote: say why.";
    if (r.billReceived && r.billReceived > todayLocal()) return "The Bill Received Date can't be in the future.";
    if (r.billReceived && r.invoiceDate && r.billReceived < r.invoiceDate) return "The bill can't be received before its Invoice Date.";
    return "";
  };

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!job || saving) return;
    setChecked(true);
    if (rows.some((r) => rowProblem(r))) return;
    setSaving(true);
    try {
      const saved = await maintenanceJobsApi.enterBill(job.id, {
        lines: rows.map((r) => ({
          repair_type: r.repairType, actual_cost: r.cost, over_reason: needsReason(r) ? r.overReason : "",
          added_at_bill: r.billAdded, maintenance_type: r.billAdded ? r.maintenanceType : null,
          quoted_cost: r.added ? r.quoteText : null, maintenance_location: r.maintenanceLocation,
          maintenance_by_type: r.maintenanceByType, vendor_id: r.vendorId ? Number(r.vendorId) : null,
          maintenance_by: r.maintenanceBy, invoice_number: r.invoiceNumber, invoice_date: r.invoiceDate || null,
          bill_received_date: r.billReceived || null,
        })),
      });
      // Proof of Payment stays on the record; it's copied onto the approval request when sent.
      const failed: string[] = [];
      for (const p of proofs) {
        try { await maintenanceJobsApi.uploadProof(saved.id, p.file); }
        catch (err: unknown) { failed.push(`${p.file.name}: ${err instanceof Error ? err.message : "upload failed"}`); }
      }
      if (failed.length) {
        showError(`${saved.code}'s bill was saved, but ${failed.length} proof file(s) didn't upload. Add them on View Maintenance Record:\n${failed.join("\n")}`, "Some files weren't uploaded");
      } else {
        showSuccess(`${saved.code}'s bill is in. Open View Maintenance Record to check it and send it for approval.`, "Bill saved");
      }
      onSaved(saved);
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Couldn't save the bill. Please try again.", "Not saved");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={job !== null} onClose={onClose} title={job ? `Enter Bill Details — ${job.code}` : "Enter Bill Details"} className="sm:max-w-3xl">
      {job && (
        <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
          {/* The job at a glance */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl border border-separator-border bg-fill-1 px-4 py-3 text-sm">
            <span className="text-body-semibold text-text-primary">{job.registration_number ?? job.truck_code}</span>
            <span className="text-text-secondary">{job.maintenance_type}</span>
            <span className="text-text-secondary">
              {job.start_date ? formatDate(job.start_date) : "—"} → {job.end_date ? formatDate(job.end_date) : "—"}
            </span>
            {job.closed_by && <span className="text-text-secondary">Closed by {job.closed_by}</span>}
            {job.request_status === "Rejected" && job.reject_reason && (
              <span className="basis-full text-xs text-danger-text">Rejected: &ldquo;{job.reject_reason}&rdquo;</span>
            )}
          </div>

          <fieldset disabled={saving} className="flex flex-col gap-4 disabled:opacity-60">
            {/* Every done repair: actual cost beside the locked quote */}
            <div className="flex flex-col gap-3">
              <span className="text-body-semibold text-text-primary">
                Repairs done <span className="ml-1 text-caption-1-regular text-text-tertiary">({rows.length})</span>
              </span>
              {rows.map((r, i) => {
                const problem = checked && num(r.cost) !== null ? rowProblem(r) : "";
                return (
                  <div key={r.repairType} className="flex flex-col gap-1">
                    <RepairCard
                      line={r}
                      index={i}
                      onChange={(p) => patch(r.repairType, p)}
                      onRemove={r.billAdded ? () => setRows((prev) => prev.filter((x) => x !== r)) : undefined}
                      vendorOptions={vendorOptions}
                      vendorName={(id) => vendors.find((v) => v.id === id)?.name ?? ""}
                      vendorsLoaded={vendorsLoaded}
                      costLabel="Actual Cost"
                      rememberLocation
                      costMissing={checked && num(r.cost) === null}
                      extra={
                        <Field label="Bill Received Date">
                          <DatePickerInput value={r.billReceived} onChange={(v) => patch(r.repairType, { billReceived: v })}
                            className={inputClass} />
                        </Field>
                      }
                      tag={r.billAdded
                        ? <span className="rounded-full bg-orange-surface-strong px-2 py-0.5 text-caption-2-semibold text-orange-text">Added with the bill · {r.maintenanceType}</span>
                        : r.added
                          ? <span className="rounded-full bg-purple-surface-strong px-2 py-0.5 text-caption-2-semibold text-purple-text">Additional · {r.maintenanceType}</span>
                          : null}
                      top={
                        <div className="flex flex-col gap-2">
                          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                            {r.added ? (
                              <label className="flex items-center gap-2 text-sm text-text-secondary">
                                Quoted Cost
                                <DecimalInput type="number" min="0" value={r.quoteText} placeholder="If one was given"
                                  onChange={(e) => patch(r.repairType, { quoteText: e.target.value, quoted: num(e.target.value) })}
                                  className={`${inputClass} w-40`} />
                              </label>
                            ) : (
                              <span className="text-sm text-text-secondary">
                                Quoted: <span className="font-semibold tabular-nums text-text-primary">{r.quoted !== null ? money(r.quoted) : "No quote"}</span>
                              </span>
                            )}
                            <DiffChip quoted={r.quoted} actual={num(r.cost)} />
                          </div>
                          {needsReason(r) && (
                            <Field label="Why more than the quote?" required>
                              <input type="text" value={r.overReason} maxLength={2000}
                                onChange={(e) => patch(r.repairType, { overReason: e.target.value })}
                                className={inputClass} placeholder="e.g. found a cracked bracket too" />
                            </Field>
                          )}
                        </div>
                      }
                    />
                    {problem && <p className="text-xs text-danger-text">{r.repairType}: {problem}</p>}
                  </div>
                );
              })}
            </div>

            {/* A repair on the bill that nobody listed at close */}
            <div className="flex flex-col gap-3 rounded-xl border border-separator-border bg-fill-1 p-4">
              <div>
                <p className="text-body-semibold text-text-primary">Missed out a repair?</p>
                <p className="text-xs text-text-secondary">On the bill but not entered at close: pick its type and repair, then enter its cost above.</p>
              </div>
              <Field label="Maintenance Type">
                <GlassCombobox strictSelect value={missType} onChange={setMissType} placeholder="Select a maintenance type"
                  options={categories.map((c) => ({ value: c.name, label: c.name }))} />
              </Field>
              {missType && (missChips.length === 0 ? (
                <p className="text-xs text-text-tertiary">{missType} has no repair types. Add them in Maintenance Management.</p>
              ) : (
                <div role="group" aria-label="Missed repair types" className="flex flex-wrap gap-1.5 rounded-lg border border-separator-border bg-background-primary-default p-2">
                  {missChips.map((name) => {
                    if (onJob(name)) {
                      return (
                        <span key={name} title="Already on this record (Reopen to change one marked Not done)"
                          className="flex items-center gap-1 rounded-full border border-dashed border-separator-border px-3 py-1 text-caption-1-semibold text-text-tertiary">
                          {name} <span className="text-caption-2-regular">· already on record</span>
                        </span>
                      );
                    }
                    const picked = rows.find((r) => r.repairType === name && r.billAdded);
                    const otherType = !!picked && picked.maintenanceType !== missType;
                    const on = !!picked && !otherType;
                    return (
                      <button key={name} type="button" aria-pressed={on} disabled={otherType} onClick={() => toggleMissed(name)}
                        title={otherType ? `Already added under ${picked.maintenanceType}` : undefined}
                        className={`flex items-center gap-1 rounded-full border px-3 py-1 text-caption-1-semibold transition duration-150 disabled:cursor-not-allowed disabled:opacity-40 ${
                          on ? "border-accent-solid bg-accent-solid text-on-solid shadow-md"
                            : "border-separator-border bg-background-primary-default text-text-secondary hover:border-accent-border-strong hover:text-accent-text"}`}>
                        {on && <Check className="h-3 w-3" />}
                        {name}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>

            {/* Quoted vs actual */}
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl border border-accent-border bg-accent-surface px-4 py-3">
              <div className="min-w-0 flex-1">
                <p className="text-body-semibold text-accent-text-strong">
                  Actual cost <span className="font-normal text-accent-text">· {rows.length} repair{rows.length === 1 ? "" : "s"}</span>
                </p>
                {compared.length > 0 && (
                  <p className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-accent-text">
                    Quoted {money(quotedCompared)} → actual {money(actualCompared)} <DiffChip quoted={quotedCompared} actual={actualCompared} />
                  </p>
                )}
              </div>
              <span className="text-title-3-semibold tabular-nums text-accent-text-strong">{money(actualTotal)}</span>
            </div>

            {/* Proof of Payment. Not a <Field>/<label>: a label would forward clicks to the remove buttons. */}
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-body-medium text-text-primary">
                  Proof of Payment
                  {job.proof_count > 0 && <span className="ml-1.5 text-caption-1-regular text-text-tertiary">{job.proof_count} already on the record</span>}
                </span>
                <span className="text-xs text-text-tertiary">Images {imageCount}/{PROOF_MAX_IMAGES} · PDFs {pdfCount}/{PROOF_MAX_PDFS}</span>
              </div>
              <label className={`flex cursor-pointer items-center justify-center gap-2 rounded-lg border-2 border-dashed px-4 py-4 text-sm transition-colors ${
                proofsFull ? "cursor-not-allowed border-separator-border bg-fill-1 text-text-tertiary"
                  : "border-border-button-default text-text-secondary hover:border-accent-border-strong hover:bg-accent-surface-strong/40 hover:text-accent-text"}`}>
                <Paperclip className="h-4 w-4" />
                {proofsFull ? "Maximum files added" : "Upload the bill: images or PDFs (max 10 MB each)"}
                <input type="file" multiple disabled={proofsFull}
                  accept="image/jpeg,image/png,image/webp,image/gif,image/bmp,.jpg,.jpeg,.png,.webp,.gif,.bmp,.pdf,application/pdf"
                  className="sr-only" onChange={(e) => { addProofs(e.target.files); e.target.value = ""; }} />
              </label>
              {proofError && <p className="text-xs text-danger-text">{proofError}</p>}
              {proofs.length > 0 && (
                <ul className="flex flex-col gap-1.5">
                  {proofs.map((p) => (
                    <li key={p.key} className="flex items-center gap-3 rounded-lg border border-separator-border bg-background-primary-default px-2.5 py-2">
                      {p.url ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={p.url} alt="" className="h-9 w-9 shrink-0 rounded object-cover" />
                      ) : (
                        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded bg-danger-surface text-danger-text">
                          <FileText className="h-4 w-4" />
                        </span>
                      )}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm text-text-primary">{p.file.name}</span>
                        <span className="block text-xs text-text-tertiary">{proofTypeLabel(p.file.name, p.kind)} · {fileSize(p.file.size)}</span>
                      </span>
                      <button type="button" onClick={() => removeProof(p.key)} aria-label={`Remove ${p.file.name}`}
                        className="rounded-full p-1 text-text-tertiary transition-colors hover:bg-danger-surface-strong hover:text-danger-text">
                        <X className="h-4 w-4" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </fieldset>

          <p className="text-xs text-text-tertiary">
            Once saved, View Maintenance Record on Resolved Work shows the
            whole record and <span className="font-semibold">Send for Approval</span> sends its actual costs to Maintenance Approvals.
          </p>

          <div className="flex justify-end gap-3">
            <button type="button" onClick={onClose}
              className="btn-interactive rounded-lg border border-separator-border px-4 py-2 text-body-medium text-text-primary transition duration-200 hover:bg-fill-2">
              Cancel
            </button>
            <button type="submit" disabled={saving}
              className="btn-interactive rounded-lg bg-success-solid px-4 py-2 text-body-medium text-on-solid transition duration-200 hover:bg-success-solid-hover disabled:cursor-not-allowed disabled:opacity-50">
              {saving ? "Saving…" : "Save Bill Details"}
            </button>
          </div>
        </form>
      )}
    </Dialog>
  );
}
