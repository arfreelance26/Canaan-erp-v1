"use client";

import { useEffect, useState, type FormEvent } from "react";
import {
  RiCheckLine as Check,
  RiCloseLine as X,
  RiErrorWarningLine as Warn,
} from "@remixicon/react";
import { Dialog } from "@/components/ui/Dialog";
import { Field, inputClass } from "@/components/ui/Field";
import { DatePickerInput } from "@/components/ui/DatePickerInput";
import { DecimalInput } from "@/components/ui/DecimalInput";
import { GlassCombobox } from "@/components/ui/GlassCombobox";
import { maintenanceCategoriesApi, maintenanceJobsApi, vendorsApi, type MaintenanceJob } from "@/lib/api";
import type { Vendor } from "@/types/vendor";
import type { RepairLine } from "@/types/truck-maintenance";
import { RepairCard, emptyRepairLine } from "@/components/maintenance/RepairCard";
import type { MaintenanceCategory } from "@/types/maintenance-category";
import { formatDate, todayIst } from "@/lib/format-date";
import { showError, showSuccess } from "@/lib/feedback";

/**
 * Active Maintenance → "Close Maintenance": the work is over (2026-12-09 split).
 * Which repairs were done (or Not done), additional repairs found during the
 * work (Maintenance Type + Repair Type, any type), end date + odometer and a
 * closing remark. No costs: the bill often comes later, so they go in on
 * Resolved Maintenance → Resolved Work → Enter Bill Details (EnterBillDialog).
 */

/** Additional repairs use the RepairLine fields too: cost = their quote, place, who. */
type Row = RepairLine & { notDone: boolean; added: boolean; quoted: number | null; maintenanceType: string };

const money = (n: number) => `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const num = (v: string) => (v.trim() === "" || Number.isNaN(Number(v)) ? null : Number(v));

type Props = { job: MaintenanceJob | null; onClose: () => void; onClosed: (job: MaintenanceJob) => void };

export function CloseMaintenanceDialog({ job, onClose, onClosed }: Props) {
  const today = todayIst();
  const [rows, setRows] = useState<Row[]>([]);
  const [endDate, setEndDate] = useState(today);
  const [endOdo, setEndOdo] = useState("");
  const [remark, setRemark] = useState("");
  const [categories, setCategories] = useState<MaintenanceCategory[]>([]);
  const [extra, setExtra] = useState<"yes" | "no" | "">("");
  const [extraType, setExtraType] = useState("");
  const [checked, setChecked] = useState(false);
  const [saving, setSaving] = useState(false);
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [vendorsLoaded, setVendorsLoaded] = useState(false);

  useEffect(() => {
    if (!job) return;
    // A reopened record starts from what was entered at its first close.
    setRows(job.lines.map((l) => ({
      ...emptyRepairLine(l.repair_type), notDone: l.not_done, added: l.added_at_close, quoted: l.quoted_cost,
      maintenanceType: l.added_at_close ? l.maintenance_type : job.maintenance_type,
      ...(l.added_at_close ? {
        cost: l.quoted_cost !== null ? String(l.quoted_cost) : "", maintenanceLocation: l.maintenance_location,
        maintenanceByType: l.maintenance_by_type ?? "Vendor", vendorId: l.vendor_id !== null ? String(l.vendor_id) : null,
        maintenanceBy: l.maintenance_by,
      } : {}),
    })));
    setEndDate(job.end_date ?? today);
    setEndOdo(job.end_odometer !== null ? String(job.end_odometer) : "");
    setRemark(job.closing_remark);
    setExtra(job.reopened_at ? (job.lines.some((l) => l.added_at_close) ? "yes" : "no") : "");
    setExtraType("");
    setChecked(false);
    maintenanceCategoriesApi.list().then(setCategories).catch(() => setCategories([]));
    vendorsApi.list().then(setVendors).catch(() => setVendors([])).finally(() => setVendorsLoaded(true));
  }, [job, today]);
  const vendorOptions = [...vendors]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((v) => ({ value: v.id, label: v.category ? `${v.name} — ${v.category}` : v.name }));

  const patch = (name: string, p: Partial<Row>) => setRows((prev) => prev.map((r) => (r.repairType === name ? { ...r, ...p } : r)));

  // Days without a note, up to the end date picked (2026-12-21: notes aren't
  // needed after the truck left). Close stays locked until they're written.
  const noteUntil = endDate || today;
  const gaps = job
    ? [...job.missing_days, ...(job.today_note === null ? [today] : [])].filter((d) => d <= noteUntil)
    : [];
  const blocked = gaps.length > 0;

  const done = rows.filter((r) => !r.notDone);
  const days = job?.start_date ? Math.max(1, Math.round((Date.parse(endDate || today) - Date.parse(job.start_date)) / 86_400_000) + 1) : null;
  const endOdoNum = num(endOdo);
  const odoProblem = job && endOdoNum !== null && endOdoNum < job.odometer
    ? `Can't be below the reading during the repair (${job.odometer.toLocaleString("en-IN")} km).` : "";

  // ── Additional repairs found during the work: Maintenance Type, then its Repair Types ──
  const original = rows.filter((r) => !r.added);
  const additional = rows.filter((r) => r.added);
  const extraChips = categories.find((c) => c.name === extraType)?.repairs.map((r) => r.name) ?? [];
  // Repairs of the picked type that are already on this record can't be added again.
  const onRecord = (name: string) => original.some((r) => r.repairType === name);
  const allOnRecord = extraChips.length > 0 && extraChips.every(onRecord);
  const extraMissing = checked && extra === "yes" && additional.length === 0;

  function toggleExtra(name: string) {
    const picked = additional.find((r) => r.repairType === name);
    if (picked) {
      setRows((prev) => prev.filter((r) => r !== picked));
      return;
    }
    setRows((prev) => [...prev, { ...emptyRepairLine(name), notDone: false, added: true, quoted: null, maintenanceType: extraType }]);
  }

  function answerExtra(v: "yes" | "no") {
    setExtra(v);
    if (v === "no") setRows((prev) => prev.filter((r) => !r.added));
  }

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!job || blocked || saving) return;
    setChecked(true);
    if (done.length === 0 || odoProblem || endOdoNum === null || extra === "" || extraMissing) return;
    setSaving(true);
    try {
      const closed = await maintenanceJobsApi.close(job.id, {
        end_date: endDate, end_odometer: endOdoNum, closing_remark: remark,
        lines: rows.map((r) => ({
          repair_type: r.repairType, not_done: r.notDone, added_at_close: r.added,
          maintenance_type: r.added ? r.maintenanceType : null,
          ...(r.added ? {
            quoted_cost: r.cost, maintenance_location: r.maintenanceLocation, maintenance_by_type: r.maintenanceByType,
            vendor_id: r.vendorId ? Number(r.vendorId) : null, maintenance_by: r.maintenanceBy,
          } : {}),
        })),
      });
      showSuccess(`${closed.code} is closed. Enter its bill on Resolved Maintenance → Resolved Work when it comes.`, "Moved to Resolved Maintenance");
      onClosed(closed);
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Couldn't close the maintenance. Please try again.", "Not closed");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={job !== null} onClose={onClose} title={job ? `Close Maintenance — ${job.code}` : "Close Maintenance"} className="sm:max-w-2xl">
      {job && (
        <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
          {/* The job at a glance */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl border border-separator-border bg-fill-1 px-4 py-3 text-sm">
            <span className="text-body-semibold text-text-primary">{job.registration_number ?? job.truck_code}</span>
            <span className="text-text-secondary">{job.maintenance_type}</span>
            <span className="text-text-secondary">Started {job.start_date ? formatDate(job.start_date) : "—"}</span>
            {days !== null && <span className="text-text-secondary">{days} day{days === 1 ? "" : "s"} in the workshop</span>}
            <span className="text-text-secondary">{job.note_count} note{job.note_count === 1 ? "" : "s"}</span>
          </div>

          {job.reopened_at && job.request_status === "Rejected" && (
            <p className="flex items-start gap-2 rounded-lg border border-danger-border bg-danger-surface px-3 py-2 text-sm text-danger-text">
              <Warn className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                Reopened by {job.reopened_by} after Maintenance Approvals rejected it{job.reject_reason ? `: "${job.reject_reason}"` : "."} Fix what&apos;s
                needed below and close it again; the bill you entered stays.
              </span>
            </p>
          )}

          {blocked && (
            <p className="flex items-start gap-2 rounded-lg border border-danger-border bg-danger-surface px-3 py-2 text-sm text-danger-text">
              <Warn className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                No daily note for {gaps.map((d) => (d === today ? "today" : formatDate(d))).join(", ")}. Write {gaps.length === 1 ? "it" : "them"} first with
                <span className="font-semibold"> Log Note</span>, then close. If the truck left earlier, pick that day as the
                <span className="font-semibold"> Maintenance End Date</span>: notes aren&apos;t needed after it.
              </span>
            </p>
          )}

          {/* Not locked while notes are missing: an earlier end date may need none. */}
          <fieldset disabled={saving} className="flex flex-col gap-4 disabled:opacity-60">
            {/* Every repair: done, or Not done */}
            <div className="flex flex-col gap-2">
              <span className="text-body-semibold text-text-primary">
                Repairs <span className="ml-1 text-caption-1-regular text-text-tertiary">({original.length}) · mark any that weren&apos;t needed</span>
              </span>
              {original.map((r) => (
                <div key={r.repairType}
                  className={`flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border px-4 py-3 transition-colors ${
                    r.notDone ? "border-separator-border bg-fill-1" : "border-success-border bg-success-surface/40"}`}>
                  <span className={`min-w-0 flex-1 text-body-semibold ${r.notDone ? "text-text-tertiary line-through" : "text-text-primary"}`}>{r.repairType}</span>
                  <span className="text-xs text-text-secondary">Quoted {r.quoted !== null ? money(r.quoted) : "—"}</span>
                  <div role="radiogroup" aria-label={`Was ${r.repairType} done?`} className="flex gap-0.5 rounded-full border border-separator-border bg-fill-2 p-0.5">
                    {([false, true] as const).map((nd) => (
                      <button key={String(nd)} type="button" role="radio" aria-checked={r.notDone === nd} onClick={() => patch(r.repairType, { notDone: nd })}
                        className={`flex items-center gap-1 rounded-full px-3 py-1 text-caption-1-semibold transition duration-200 ${
                          r.notDone === nd
                            ? nd ? "bg-text-secondary text-on-solid shadow-md" : "bg-success-solid text-on-solid shadow-md"
                            : "text-text-secondary hover:text-text-primary"}`}>
                        {nd ? <><X className="h-3 w-3" /> Not done</> : <><Check className="h-3 w-3" /> Done</>}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
              {checked && done.length === 0 && (
                <p className="text-xs text-danger-text">Every repair is marked Not done. If nothing was done, delete the record instead.</p>
              )}
            </div>

            {/* Additional repairs found during the work */}
            <div className="flex flex-col gap-3 rounded-xl border border-separator-border bg-fill-1 p-4">
              <Field label="Were there any additional repairs?" required group>
                <div role="radiogroup" aria-label="Were there any additional repairs?" className="flex gap-2">
                  {(["no", "yes"] as const).map((v) => (
                    <button key={v} type="button" role="radio" aria-checked={extra === v} onClick={() => answerExtra(v)}
                      className={`min-w-20 rounded-lg border px-4 py-1.5 text-body-medium transition duration-150 ${
                        extra === v ? "border-accent-solid bg-accent-solid text-on-solid shadow-md"
                          : "border-separator-border bg-background-primary-default text-text-secondary hover:border-accent-border-strong hover:text-accent-text"}`}>
                      {v === "yes" ? "Yes" : "No"}
                    </button>
                  ))}
                </div>
                {checked && extra === "" && <p className="mt-1 text-xs text-danger-text">Choose Yes or No.</p>}
              </Field>

              {extra === "yes" && (
                <>
                  <Field label="Maintenance Type" required>
                    <GlassCombobox required strictSelect value={extraType} onChange={setExtraType} placeholder="Select a maintenance type"
                      options={categories.map((c) => ({ value: c.name, label: c.name }))} />
                    <p className="mt-1 text-xs text-text-tertiary">Any type, not only this record&apos;s ({job.maintenance_type}).</p>
                  </Field>
                  {extraType && (
                    <div className="flex flex-col gap-1.5">
                      <span className="text-body-medium text-text-primary">
                        Repair Type <span className="ml-1 text-danger-text">*</span>
                        <span className="ml-1.5 text-caption-1-regular text-text-tertiary">pick all that were done</span>
                      </span>
                      {extraChips.length === 0 ? (
                        <p className="text-xs text-text-tertiary">{extraType} has no repair types. Add them in Maintenance Management.</p>
                      ) : allOnRecord ? (
                        <p className="rounded-lg border border-warning-border bg-warning-surface px-3 py-2 text-xs text-warning-text">
                          Every {extraType} repair ({extraChips.join(", ")}) is already on this record, so there&apos;s nothing to add here.
                          Pick another Maintenance Type for the additional repair.
                        </p>
                      ) : (
                        <div role="group" aria-label="Additional repair types"
                          className={`flex flex-wrap gap-1.5 rounded-lg border p-2 ${extraMissing ? "border-danger-border-strong bg-danger-surface/40" : "border-separator-border bg-background-primary-default"}`}>
                          {extraChips.map((name) => {
                            if (onRecord(name)) {
                              return (
                                <span key={name} title="Already on this record, see the repairs above"
                                  className="flex items-center gap-1 rounded-full border border-dashed border-separator-border px-3 py-1 text-caption-1-semibold text-text-tertiary">
                                  {name} <span className="text-caption-2-regular">· already on record</span>
                                </span>
                              );
                            }
                            const pickedHere = additional.find((r) => r.repairType === name);
                            const otherType = pickedHere && pickedHere.maintenanceType !== extraType;
                            const on = !!pickedHere && !otherType;
                            const off = otherType;
                            return (
                              <button key={name} type="button" aria-pressed={on} disabled={off} onClick={() => toggleExtra(name)}
                                title={otherType ? `Already added under ${pickedHere.maintenanceType}` : undefined}
                                className={`flex items-center gap-1 rounded-full border px-3 py-1 text-caption-1-semibold transition duration-150 disabled:cursor-not-allowed disabled:opacity-40 ${
                                  on ? "border-accent-solid bg-accent-solid text-on-solid shadow-md"
                                    : "border-separator-border bg-background-primary-default text-text-secondary hover:border-accent-border-strong hover:text-accent-text"}`}>
                                {on && <Check className="h-3 w-3" />}
                                {name}
                              </button>
                            );
                          })}
                        </div>
                      )}
                      {extraMissing && <p className="text-xs text-danger-text">Pick at least one additional repair, or choose No.</p>}
                    </div>
                  )}
                  {/* Each additional repair: what's known now — its quote (if given), where, who. The actual cost comes with the bill. */}
                  {additional.map((r, i) => (
                    <RepairCard
                      key={r.repairType}
                      line={r}
                      index={original.length + i}
                      onChange={(p) => patch(r.repairType, p)}
                      onRemove={() => setRows((prev) => prev.filter((x) => x.repairType !== r.repairType))}
                      vendorOptions={vendorOptions}
                      vendorName={(id) => vendors.find((v) => v.id === id)?.name ?? ""}
                      vendorsLoaded={vendorsLoaded}
                      quote
                      costOptional
                      tag={<span className="rounded-full bg-purple-surface-strong px-2 py-0.5 text-caption-2-semibold text-purple-text">Additional · {r.maintenanceType}</span>}
                    />
                  ))}
                </>
              )}
            </div>

            {/* End details */}
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label="Maintenance End Date" required>
                <DatePickerInput required value={endDate} onChange={setEndDate} className={inputClass}
                  minDate={job.start_date ?? undefined} clearable={false} />
              </Field>
              <Field label="Odometer when it left (km)" required>
                <DecimalInput type="number" required min="0" value={endOdo} onChange={(e) => setEndOdo(e.target.value)}
                  className={inputClass} placeholder={`At least ${job.odometer.toLocaleString("en-IN")}`} />
                {odoProblem
                  ? <p className="mt-1 text-xs text-danger-text">{odoProblem}</p>
                  : <p className="mt-1 text-xs text-text-tertiary">During the repair: {job.odometer.toLocaleString("en-IN")} km.</p>}
              </Field>
            </div>
            <Field label="Closing remark">
              <textarea value={remark} onChange={(e) => setRemark(e.target.value)} rows={2} maxLength={5000} className={inputClass}
                placeholder="Optional, e.g. test drive done, all fine" />
            </Field>
          </fieldset>

          <p className="text-xs text-text-tertiary">
            Closing moves {job.code} to <span className="font-semibold">Resolved Maintenance → Resolved Work</span>. Enter the actual costs
            there with <span className="font-semibold">Enter Bill Details</span> when the bill comes, then send it for approval.
          </p>

          <div className="flex justify-end gap-3">
            <button type="button" onClick={onClose}
              className="btn-interactive rounded-lg border border-separator-border px-4 py-2 text-body-medium text-text-primary transition duration-200 hover:bg-fill-2">
              Cancel
            </button>
            <button type="submit" disabled={blocked || saving}
              className="btn-interactive rounded-lg bg-success-solid px-4 py-2 text-body-medium text-on-solid transition duration-200 hover:bg-success-solid-hover disabled:cursor-not-allowed disabled:opacity-50">
              {saving ? "Closing…" : "Close Maintenance"}
            </button>
          </div>
        </form>
      )}
    </Dialog>
  );
}
