"use client";

import { useEffect, useState, type FormEvent } from "react";
import {
  RiNotification4Line as BellRing,
  RiDashboard3Line as Gauge,
  RiTruckLine as TruckIcon,
  RiMapPinLine as MapPin,
  RiUserLine as User,
  RiLoader4Line as Loader2,
  RiCheckLine as Check,
} from "@remixicon/react";
import { Dialog } from "@/components/ui/Dialog";
import { Field, inputClass } from "@/components/ui/Field";
import { GlassCombobox } from "@/components/ui/GlassCombobox";
import { DecimalInput } from "@/components/ui/DecimalInput";
import { DatePickerInput } from "@/components/ui/DatePickerInput";
import { maintenanceCategoriesApi, maintenanceJobsApi, trucksApi, tripsApi, vendorsApi, type MaintenanceJob } from "@/lib/api";
import { categoryLabel } from "@/lib/trip-data";
import { formatDate, todayIst } from "@/lib/format-date";
import { showError } from "@/lib/feedback";
import type { MaintenanceCategory } from "@/types/maintenance-category";
import type { Truck } from "@/types/truck";
import type { Vendor } from "@/types/vendor";
import type { RepairLine } from "@/types/truck-maintenance";
import { RepairCard, emptyRepairLine } from "@/components/maintenance/RepairCard";
import { REMIND_SOON_KM, splitRepairs } from "@/components/maintenance/MaintenanceRecordFormDialog";

/**
 * Maintenance Hub → Assign Maintenance → "Create Maintenance Record"
 * (2026-12-08). Replaces Truck Maintenance's "Update Maintenance Record" form:
 * the same Maintenance Type, Repair Type, Compliant, Remarks and reminder
 * fields (as MaintenanceRecordFormDialog), with no Proof of Payment. The
 * Record Date starts as today and any day can be picked (unlocked 2026-12-10). Each picked repair type gets its own card (RepairCard: cost,
 * place, vendor or individual); the quoted cost can be left for later.
 * With editJob it edits that record (the Record ID and Record Date stay).
 */

type Props = { open: boolean; onClose: () => void; onSaved: (job: MaintenanceJob) => void; editJob?: MaintenanceJob | null };

const money = (n: number) => `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

/** The fields "Same vendor & invoice for all" copies from the first repair. */
const SHARED: (keyof RepairLine)[] = ["maintenanceLocation", "maintenanceByType", "vendorId", "maintenanceBy"];

const emptyForm = { truckId: "", odometer: "", maintenanceType: "", repairType: "", compliant: "", remarks: "", remindAtOdometer: "" };

export function CreateMaintenanceRecordDialog({ open, onClose, onSaved, editJob = null }: Props) {
  const isEdit = editJob !== null;
  const [saving, setSaving] = useState(false);
  const today = todayIst();
  const [form, setForm] = useState(emptyForm);
  // Maintenance Record Date: today for a new record; any day can be picked.
  const [recordDate, setRecordDate] = useState(today);
  const [trucks, setTrucks] = useState<Truck[]>([]);
  const [categories, setCategories] = useState<MaintenanceCategory[]>([]);
  const [repairMissing, setRepairMissing] = useState(false);
  // "Notify me when this is due again": the target odometer is form.remindAtOdometer;
  // "remind after" is the same as a distance from this record's odometer.
  const [remindOn, setRemindOn] = useState(false);
  const [remindAfter, setRemindAfter] = useState("");
  // One card per picked repair: its details, kept by repair name (so unticking
  // and ticking a repair again keeps what was typed).
  const [repairLines, setRepairLines] = useState<RepairLine[]>([]);
  const [sameForAll, setSameForAll] = useState(false);
  // "Maintenance By → Vendor" picks from Our Vendors, as on the old form.
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [vendorsLoaded, setVendorsLoaded] = useState(false);

  useEffect(() => {
    if (!open) return;
    setRepairMissing(false);
    setSameForAll(false);
    setRecordDate(editJob ? editJob.record_date : todayIst());
    if (editJob) {
      setForm({
        truckId: String(editJob.truck_id), odometer: String(editJob.odometer),
        maintenanceType: editJob.maintenance_type, repairType: editJob.repair_type, compliant: editJob.compliant,
        remarks: editJob.remarks, remindAtOdometer: editJob.remind_at_odometer ? String(editJob.remind_at_odometer) : "",
      });
      setRepairLines(editJob.lines.map((l) => ({
        repairType: l.repair_type, cost: l.quoted_cost !== null ? String(l.quoted_cost) : "",
        maintenanceLocation: l.maintenance_location, maintenanceByType: l.maintenance_by_type ?? "Vendor",
        vendorId: l.vendor_id !== null ? String(l.vendor_id) : null, maintenanceBy: l.maintenance_by,
        invoiceNumber: "", invoiceDate: "",
      })));
      const target = editJob.remind_at_odometer ?? 0;
      setRemindOn(target > 0);
      setRemindAfter(target > 0 ? String(target - editJob.odometer) : "");
    } else {
      setForm(emptyForm);
      setRemindOn(false);
      setRemindAfter("");
      setRepairLines([]);
    }
    vendorsApi.list().then(setVendors).catch(() => setVendors([])).finally(() => setVendorsLoaded(true));
    trucksApi.list().then(setTrucks).catch(() => setTrucks([]));
    maintenanceCategoriesApi.list().then(setCategories).catch(() => setCategories([]));
  }, [open, editJob]);

  const update = (key: keyof typeof emptyForm, value: string) => setForm((p) => ({ ...p, [key]: value }));

  // ── Truck and odometer ──
  const truck = trucks.find((t) => t.id === form.truckId) ?? null;
  const truckOptions = [...trucks]
    .sort((a, b) => a.registrationNumber.localeCompare(b.registrationNumber))
    .map((t) => ({ value: t.id, label: t.registrationNumber || t.truckId }));
  const currentOdometer = truck ? Number(truck.odometer) || 0 : 0;
  const enteredOdometer = form.odometer !== "" ? Number(form.odometer) : null;

  // The picked truck's card: its current odometer and its last trip (as on Assign Trip).
  const [truckLast, setTruckLast] = useState<Awaited<ReturnType<typeof tripsApi.lastTrip>> | "loading">(null);
  const truckCode = truck?.truckId ?? "";
  useEffect(() => {
    if (!open || !truckCode) { setTruckLast(null); return; }
    let stale = false;
    setTruckLast("loading");
    tripsApi.lastTrip(truckCode)
      .then((t) => { if (!stale) setTruckLast(t); })
      .catch(() => { if (!stale) setTruckLast(null); });
    return () => { stale = true; };
  }, [open, truckCode]);

  // ── Maintenance Type and Repair Type (Admin → Maintenance Management) ──
  const categoryOptions = categories.map((c) => ({ value: c.name, label: c.name }));
  const listed = (categories.find((c) => c.name === form.maintenanceType)?.repairs ?? []).map((r) => r.name);
  // An edit keeps its repair types even if since removed from Maintenance Management.
  const keptRepairs = editJob && form.maintenanceType === editJob.maintenance_type ? splitRepairs(editJob.repair_type) : [];
  const repairChips = [...listed, ...keptRepairs.filter((r) => !listed.includes(r))];
  const selectedRepairs = splitRepairs(form.repairType);

  // A maintenance type with no repair types set up gets a single card named after it.
  const wanted = repairChips.length > 0 ? selectedRepairs : form.maintenanceType ? [form.maintenanceType] : [];
  const lines = ((): RepairLine[] => {
    const byName = new Map(repairLines.map((l) => [l.repairType, l]));
    const own = wanted.map((name) => byName.get(name) ?? emptyRepairLine(name));
    if (!sameForAll || own.length < 2) return own;
    const first = own[0];
    return own.map((l, i) => (i === 0 ? l : { ...l, ...Object.fromEntries(SHARED.map((k) => [k, first[k]])) }));
  })();
  const total = lines.reduce((sum, l) => sum + (parseFloat(l.cost) || 0), 0);
  const costsLeft = lines.filter((l) => l.cost.trim() === "").length;
  const vendorOptions = [...vendors]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((v) => ({ value: v.id, label: v.category ? `${v.name} — ${v.category}` : v.name }));

  function updateLine(name: string, patch: Partial<RepairLine>) {
    setRepairLines((prev) => prev.some((l) => l.repairType === name)
      ? prev.map((l) => (l.repairType === name ? { ...l, ...patch } : l))
      : [...prev, { ...emptyRepairLine(name), ...patch }]);
  }

  function handleMaintenanceTypeChange(value: string) {
    // Repair types belong to a maintenance type: a new type clears them.
    setForm((p) => ({ ...p, maintenanceType: value, repairType: "" }));
    setRepairMissing(false);
  }
  function toggleRepair(name: string) {
    const next = selectedRepairs.includes(name)
      ? selectedRepairs.filter((r) => r !== name)
      : repairChips.filter((r) => r === name || selectedRepairs.includes(r));   // keep the list's order
    update("repairType", next.join(", "));
    if (next.length) setRepairMissing(false);
  }

  // ── Reminder ──
  const remindTarget = form.remindAtOdometer ? Number(form.remindAtOdometer) : null;
  const remindFloor = Math.max(currentOdometer, enteredOdometer ?? 0);
  const remindError = !remindOn
    ? ""
    : remindTarget === null || remindTarget <= 0
      ? "Enter the odometer to be reminded at."
      : remindTarget <= remindFloor && !(editJob && remindTarget === editJob.remind_at_odometer)
        ? `Must be above ${remindFloor.toLocaleString("en-IN")} km (the truck's current odometer).`
        : "";


  // Picking a truck fills in its current odometer (Our Fleet); it stays editable.
  function handleTruckChange(id: string) {
    const t = trucks.find((x) => x.id === id);
    const odo = t ? Number(t.odometer) || 0 : 0;
    update("truckId", id);
    handleOdometerChange(odo > 0 ? String(odo) : "");
  }

  function handleOdometerChange(value: string) {
    setForm((p) => ({
      ...p,
      odometer: value,
      // Keep "remind after N km" meaning N km after this repair.
      remindAtOdometer: remindAfter && value !== "" ? String(Number(value) + Number(remindAfter)) : p.remindAtOdometer,
    }));
  }
  function handleRemindAfterChange(value: string) {
    setRemindAfter(value);
    update("remindAtOdometer", value !== "" && form.odometer !== "" ? String(Number(form.odometer) + Number(value)) : "");
  }
  function handleRemindAtChange(value: string) {
    update("remindAtOdometer", value);
    setRemindAfter(value !== "" && form.odometer !== "" ? String(Number(value) - Number(form.odometer)) : "");
  }
  function handleRemindToggle(on: boolean) {
    setRemindOn(on);
    if (!on) {
      setRemindAfter("");
      update("remindAtOdometer", "");
    }
  }


  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (remindError || saving || !truck) return;
    if (!recordDate) {
      showError("Pick the Maintenance Record Date.", "Not saved");
      return;
    }
    if (repairChips.length > 0 && selectedRepairs.length === 0) {
      setRepairMissing(true);
      return;
    }
    // Saved as a job on Assign Maintenance (backend/routers/maintenance_jobs.py);
    // the server also adds the locations to Maintenance Location's shared list.
    setSaving(true);
    try {
      const body = {
        truck_id: Number(truck.id),
        record_date: recordDate,
        odometer: Number(form.odometer),
        maintenance_type: form.maintenanceType,
        repair_type: form.repairType,
        compliant: form.compliant,
        remarks: form.remarks,
        remind_at_odometer: remindOn && form.remindAtOdometer ? Number(form.remindAtOdometer) : null,
        lines: lines.map((l) => ({
          repair_type: l.repairType,
          quoted_cost: l.cost,
          maintenance_location: l.maintenanceLocation,
          maintenance_by_type: l.maintenanceByType,
          vendor_id: l.vendorId ? Number(l.vendorId) : null,
          maintenance_by: l.maintenanceBy,
        })),
      };
      onSaved(editJob ? await maintenanceJobsApi.update(editJob.id, body) : await maintenanceJobsApi.create(body));
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Couldn't save the maintenance record. Please try again.", "Not saved");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onClose={onClose} title={editJob ? `Edit Maintenance Record — ${editJob.code}` : "Create Maintenance Record"} className="sm:max-w-2xl">
      <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-4">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Maintenance Record Date" required>
            <DatePickerInput required value={recordDate} onChange={setRecordDate} />
          </Field>

          <Field label="Truck" required>
            <GlassCombobox
              required
              strictSelect
              value={form.truckId}
              onChange={handleTruckChange}
              placeholder="Select the truck"
              options={truckOptions}
            />
          </Field>

          {truck && (
            <div className="flex flex-col gap-3 rounded-xl border border-separator-border bg-fill-1 px-4 py-3 sm:col-span-2">
              <div className="flex items-center justify-between gap-3">
                <span className="flex items-center gap-1.5 text-caption-2-semibold text-text-tertiary">
                  <Gauge className="h-3.5 w-3.5" /> Current odometer (Our Fleet)
                </span>
                <span className="text-body-semibold tabular-nums text-text-primary">
                  {currentOdometer > 0 ? `${currentOdometer.toLocaleString("en-IN")} km` : "Not recorded"}
                </span>
              </div>
              {truckLast === "loading" ? (
                <div className="flex items-center gap-1.5 border-t border-separator-border pt-3 text-xs text-text-tertiary">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> Finding this truck&apos;s last trip…
                </div>
              ) : truckLast ? (
                <div className="flex flex-col gap-1.5 border-t border-separator-border pt-3">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-caption-2-semibold text-text-tertiary">Last trip</span>
                    <span className="truncate text-caption-2-semibold text-text-tertiary">
                      {truckLast.trip_code} · {formatDate(truckLast.date)}
                      {truckLast.category ? ` · ${categoryLabel(truckLast.category)}` : ""}
                      {truckLast.status ? ` · ${truckLast.status}` : ""}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 text-body-semibold text-text-primary">
                    <span className="min-w-0 max-w-[40%] truncate" title={truckLast.origin ?? ""}>{truckLast.origin || "?"}</span>
                    <span className="flex min-w-6 flex-1 items-center">
                      <span className="h-0 flex-1 border-t-2 border-dotted border-separator-border" />
                      <TruckIcon className="mx-1 h-4 w-4 shrink-0 text-text-tertiary" />
                      <span className="h-0 flex-1 border-t-2 border-dotted border-separator-border" />
                    </span>
                    <span className="flex min-w-0 items-center gap-1" title={truckLast.destination ?? ""}>
                      <MapPin className="h-4 w-4 shrink-0 text-text-tertiary" />
                      <span className="truncate">{truckLast.destination || "?"}</span>
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-text-secondary">
                    <span className="flex items-center gap-1">
                      <User className="h-3 w-3 shrink-0 text-text-tertiary" /> {truckLast.driver_name || "No driver"}
                    </span>
                    <span className="tabular-nums">
                      {truckLast.approx_km
                        ? `${truckLast.approx_km.toLocaleString("en-IN")} km${truckLast.round_trip ? " · Round trip" : ""}`
                        : truckLast.sheet_km
                          ? `${truckLast.sheet_km.toLocaleString("en-IN")} km (trip sheet)`
                          : truckLast.after_trip
                            ? `Km on ${truckLast.after_trip}'s sheet (journey)`
                            : "No km saved"}
                    </span>
                  </div>
                </div>
              ) : (
                <p className="border-t border-separator-border pt-3 text-xs text-text-tertiary">No trips yet for this truck.</p>
              )}
            </div>
          )}

          <Field label="Odometer of the Truck (During Repair)" required>
            <DecimalInput type="number"
              required
              min="0"
              value={form.odometer}
              onChange={(e) => handleOdometerChange(e.target.value)}
              className={inputClass}
              placeholder="e.g. 85000"
            />
            {truck && currentOdometer > 0 && (
              <p className="mt-1 text-xs text-text-tertiary">Filled in from Our Fleet. Change it if the reading at the repair is different.</p>
            )}
          </Field>

          <Field label="Maintenance Type" required>
            <GlassCombobox
              required
              strictSelect
              value={form.maintenanceType}
              onChange={handleMaintenanceTypeChange}
              placeholder="Select a maintenance type"
              options={categoryOptions}
            />
          </Field>

          {/* Shown once a maintenance type with repair types is chosen; several can be
              picked. Not a <Field>: a <label> would forward clicks to the first chip. */}
          {repairChips.length > 0 && (
            <div className="flex flex-col gap-1.5 sm:col-span-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-body-medium text-text-primary">
                  Repair Type <span className="ml-1 text-danger-text">*</span>
                  <span className="ml-1.5 text-caption-1-regular text-text-tertiary">pick all that apply</span>
                </span>
                {selectedRepairs.length > 0 && (
                  <span className="text-caption-1-semibold text-accent-text">{selectedRepairs.length} selected</span>
                )}
              </div>
              <div role="group" aria-label="Repair types"
                className={`flex flex-wrap gap-1.5 rounded-lg border p-2 ${repairMissing ? "border-danger-border-strong bg-danger-surface/40" : "border-separator-border bg-fill-1"}`}>
                {repairChips.map((name) => {
                  const on = selectedRepairs.includes(name);
                  return (
                    <button key={name} type="button" aria-pressed={on} onClick={() => toggleRepair(name)}
                      className={`flex items-center gap-1 rounded-full border px-3 py-1 text-caption-1-semibold transition duration-150 ${
                        on ? "border-accent-solid bg-accent-solid text-on-solid shadow-md"
                          : "border-separator-border bg-background-primary-default text-text-secondary hover:border-accent-border-strong hover:text-accent-text"}`}>
                      {on && <Check className="h-3 w-3" />}
                      {name}
                    </button>
                  );
                })}
              </div>
              {repairMissing && <p className="text-xs text-danger-text">Pick at least one repair type.</p>}
            </div>
          )}
        </div>

        {/* The picked repairs, one card each: cost, place, who does it and the invoice. */}
        {lines.length > 0 && (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-body-semibold text-text-primary">
                Repairs <span className="ml-1 text-caption-1-regular text-text-tertiary">({lines.length})</span>
              </span>
              {lines.length > 1 && (
                <label className="flex cursor-pointer items-center gap-2 text-caption-1-semibold text-text-secondary">
                  <input type="checkbox" checked={sameForAll} onChange={(e) => setSameForAll(e.target.checked)}
                    className="size-4 rounded border-border-button-default" />
                  Same vendor for all
                </label>
              )}
            </div>
            {lines.map((line, i) => (
              <RepairCard
                key={line.repairType}
                line={line}
                index={i}
                onChange={(patch) => updateLine(line.repairType, patch)}
                onRemove={repairChips.length > 0 && lines.length > 1 ? () => toggleRepair(line.repairType) : undefined}
                vendorOptions={vendorOptions}
                vendorName={(id) => vendors.find((v) => v.id === id)?.name ?? ""}
                vendorsLoaded={vendorsLoaded}
                followsFirst={sameForAll && i > 0}
                costOptional
                quote
              />
            ))}
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl border border-accent-border bg-accent-surface px-4 py-3">
              <div className="min-w-0 flex-1">
                <p className="text-body-semibold text-accent-text-strong">
                  Total quoted cost <span className="font-normal text-accent-text">· {lines.length} repair{lines.length === 1 ? "" : "s"}</span>
                </p>
                {lines.length > 1 && (
                  <p className="mt-0.5 truncate text-xs text-accent-text">
                    {lines.map((l) => `${l.repairType} ${l.cost.trim() === "" ? "later" : money(parseFloat(l.cost) || 0)}`).join(" · ")}
                  </p>
                )}
              </div>
              <span className="text-title-3-semibold tabular-nums text-accent-text-strong">
                {costsLeft === lines.length ? "Added later" : costsLeft > 0 ? `${money(total)} so far` : money(total)}
              </span>
            </div>
          </div>
        )}

        <Field label="Compliant">
          <textarea value={form.compliant} onChange={(e) => update("compliant", e.target.value)} className={inputClass} rows={3} />
        </Field>

        <Field label="Remarks" required>
          <textarea required value={form.remarks} onChange={(e) => update("remarks", e.target.value)} className={inputClass} rows={3} />
        </Field>

        {/* Maintenance reminder. Not a <Field>/<label>: it holds buttons. */}
        <div className={`rounded-xl border px-4 py-3 transition-colors ${remindOn ? "border-warning-border bg-warning-surface/50" : "border-separator-border bg-fill-1"}`}>
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full ${remindOn ? "bg-warning-surface-strong text-warning-text" : "bg-background-primary-default text-text-tertiary ring-1 ring-separator-border"}`}>
                <BellRing className="h-4 w-4" />
              </span>
              <div className="min-w-0">
                <p className="text-body-medium text-text-primary">Notify me when this is due again?</p>
                <p className="text-xs text-text-secondary">Get an alert when the truck reaches a set odometer.</p>
              </div>
            </div>
            <div role="radiogroup" aria-label="Maintenance reminder" className="flex shrink-0 gap-0.5 rounded-full border border-separator-border bg-fill-2 p-0.5 shadow-inner">
              {([false, true] as const).map((on) => (
                <button key={String(on)} type="button" role="radio" aria-checked={remindOn === on} onClick={() => handleRemindToggle(on)}
                  className={`rounded-full px-3 py-1 text-caption-1-semibold transition duration-200 ${
                    remindOn === on ? "bg-accent-solid text-on-solid shadow-md" : "text-text-secondary hover:bg-fill-2 hover:text-text-primary"}`}>
                  {on ? "Yes" : "No"}
                </button>
              ))}
            </div>
          </div>
          {remindOn && (
            <div className="mt-3 grid grid-cols-1 gap-3 border-t border-warning-border/70 pt-3 sm:grid-cols-2">
              <Field label="Remind after (km)">
                <DecimalInput type="number" min="1" value={remindAfter} onChange={(e) => handleRemindAfterChange(e.target.value)}
                  disabled={form.odometer === ""} className={inputClass}
                  placeholder={form.odometer === "" ? "Enter the odometer first" : "e.g. 10000"} />
              </Field>
              <Field label="Remind at odometer (km)" required>
                <DecimalInput type="number" required min="1" value={form.remindAtOdometer} onChange={(e) => handleRemindAtChange(e.target.value)}
                  className={`${inputClass} ${remindError && form.remindAtOdometer ? "border-danger-border-strong ring-2 ring-danger-border" : ""}`}
                  placeholder="e.g. 95000" />
              </Field>
              <p className={`text-xs sm:col-span-2 ${remindError && form.remindAtOdometer ? "text-danger-text" : "text-text-secondary"}`}>
                {remindError && form.remindAtOdometer
                  ? remindError
                  : remindTarget
                    ? <>Admin, Commercial Managers and Maintenance get a heads-up at <span className="font-semibold text-text-primary">{Math.max(remindTarget - REMIND_SOON_KM, 0).toLocaleString("en-IN")} km</span> and an alert when the truck reaches <span className="font-semibold text-text-primary">{remindTarget.toLocaleString("en-IN")} km</span>.</>
                    : `Admin, Commercial Managers and Maintenance get a heads-up ${REMIND_SOON_KM} km before, and an alert when the truck reaches it.`}
              </p>
            </div>
          )}
        </div>

        <div className="mt-2 flex justify-end gap-3">
          <button type="button" onClick={onClose}
            className="btn-interactive rounded-lg border border-separator-border px-4 py-2 text-body-medium text-text-primary transition duration-200 hover:bg-fill-2">
            Cancel
          </button>
          <button type="submit" disabled={!!remindError || saving}
            className="btn-interactive rounded-lg bg-accent-solid px-4 py-2 text-body-medium text-on-solid transition duration-200 hover:bg-accent-solid-hover disabled:cursor-not-allowed disabled:opacity-50">
            {saving ? "Saving…" : isEdit ? "Save Changes" : "Create Record"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
