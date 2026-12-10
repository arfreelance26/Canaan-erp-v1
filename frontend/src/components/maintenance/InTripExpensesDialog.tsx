"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  RiAttachment2 as Paperclip,
  RiCheckLine as Check,
  RiCloseLine as X,
  RiFileTextLine as FileText,
  RiMapPinLine as MapPin,
  RiTruckLine as TruckIcon,
  RiUserLine as User,
} from "@remixicon/react";
import { Dialog } from "@/components/ui/Dialog";
import { Field, inputClass } from "@/components/ui/Field";
import { GlassCombobox } from "@/components/ui/GlassCombobox";
import { DecimalInput } from "@/components/ui/DecimalInput";
import { DatePickerInput } from "@/components/ui/DatePickerInput";
import { maintenanceCategoriesApi, maintenanceRequestsApi, vendorsApi } from "@/lib/api";
import type { MaintenanceRequest } from "@/types/maintenance-request";
import { categoryLabel } from "@/lib/trip-data";
import { formatDate, todayIst } from "@/lib/format-date";
import { confirmAction, showError, showSuccess } from "@/lib/feedback";
import type { MaintenanceCategory } from "@/types/maintenance-category";
import type { Trip } from "@/types/trip";
import type { Truck } from "@/types/truck";
import type { Vendor } from "@/types/vendor";
import { PROOF_MAX_BYTES, PROOF_MAX_IMAGES, PROOF_MAX_PDFS, type MaintenanceRecord, type RepairLine } from "@/types/truck-maintenance";
import { RepairCard, emptyRepairLine } from "@/components/maintenance/RepairCard";
import { fileSize, proofKind, proofTypeLabel } from "@/components/maintenance/MaintenanceRecordFormDialog";

/**
 * Maintenance Hub → In Trip Maintenance → "Enter In-Trip Expenses"
 * (2026-12-09): the repairs done on a truck during one trip. The trip is fixed
 * (its card on top); the form asks for the day and odometer of the repair, the
 * Maintenance Type and Repair Types (one card each: cost, place, who did it,
 * invoice), remarks and Proof of Payment. Save puts the repairs on the truck's
 * record straight away (an IN-TRIP REPAIR, as Truck Maintenance did) and marks
 * the trip's in-trip repairs complete, so they go to Trip Verification
 * (?complete=true — both or neither). The proofs upload onto the record after.
 */

type PickedProof = { key: string; file: File; kind: "image" | "pdf"; url: string | null };
/** fixReason: the trip's expenses were sent back (Rejected) — the form opens on what was
 *  entered before and saving replaces it (Fix In-Trip Expenses), not adds to it. */
type Props = { trip: Trip | null; truck: Truck | null; onClose: () => void; onSaved: () => void; fixReason?: string | null };

const money = (n: number) => `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

export function InTripExpensesDialog({ trip, truck, onClose, onSaved, fixReason }: Props) {
  const fixing = fixReason !== undefined && fixReason !== null;
  // Fix: the earlier entries (null while loading) and how many files they carry over.
  const [earlier, setEarlier] = useState<MaintenanceRequest[] | null>(null);
  const today = todayIst();
  const [date, setDate] = useState(today);
  const [odometer, setOdometer] = useState("");
  const [maintenanceType, setMaintenanceType] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [repairLines, setRepairLines] = useState<RepairLine[]>([]);
  const [remarks, setRemarks] = useState("");
  const [checked, setChecked] = useState(false);
  const [saving, setSaving] = useState(false);
  const [categories, setCategories] = useState<MaintenanceCategory[]>([]);
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [vendorsLoaded, setVendorsLoaded] = useState(false);

  // ── Proof of Payment (5 images + 3 PDFs, 10 MB each, as everywhere) ──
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
        if (kind === "image") images += 1; else pdfs += 1;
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
    if (!trip) return;
    setDate(today);
    const odo = truck ? Number(truck.odometer) || 0 : 0;
    setOdometer(odo > 0 ? String(odo) : "");
    setMaintenanceType("");
    setPicked([]);
    setRepairLines([]);
    setRemarks("");
    setChecked(false);
    clearProofs();
    setEarlier(null);
    if (fixing) {
      // Start from what was entered before (the set that was sent back).
      maintenanceRequestsApi.list({ kind: "IN-TRIP REPAIR" })
        .then((rows) => {
          const mine = rows.filter((r) => r.tripId === trip.id && r.status === "Approved");
          setEarlier(mine);
          const first = mine[0];
          if (!first) return;
          setDate(first.date || today);
          setOdometer(String(first.odometer || ""));
          setMaintenanceType(first.maintenanceType);
          const all = mine.flatMap((r) => r.repairLines);
          setPicked(all.map((l) => l.repairType));
          setRepairLines(all);
          setRemarks(mine.map((r) => r.description).filter(Boolean).join("\n"));
        })
        .catch(() => setEarlier([]));
    }
    maintenanceCategoriesApi.list().then(setCategories).catch(() => setCategories([]));
    vendorsApi.list().then(setVendors).catch(() => setVendors([])).finally(() => setVendorsLoaded(true));
  }, [trip, truck, today, fixing]);

  // ── Maintenance Type → Repair Types → one card each ──
  const chips = (categories.find((c) => c.name === maintenanceType)?.repairs ?? []).map((r) => r.name);
  const wanted = chips.length > 0 ? picked : maintenanceType ? [maintenanceType] : [];
  const lines = wanted.map((name) => repairLines.find((l) => l.repairType === name) ?? emptyRepairLine(name));
  const total = lines.reduce((s, l) => s + (parseFloat(l.cost) || 0), 0);
  const vendorOptions = [...vendors]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((v) => ({ value: v.id, label: v.category ? `${v.name} — ${v.category}` : v.name }));

  function updateLine(name: string, patch: Partial<RepairLine>) {
    setRepairLines((prev) => prev.some((l) => l.repairType === name)
      ? prev.map((l) => (l.repairType === name ? { ...l, ...patch } : l))
      : [...prev, { ...emptyRepairLine(name), ...patch }]);
  }
  function toggle(name: string) {
    setPicked((prev) => (prev.includes(name) ? prev.filter((r) => r !== name) : chips.filter((r) => r === name || prev.includes(r))));
  }

  // The repair happened during this trip: from the day it was assigned up to today.
  const tripStart = (trip?.assignedDate || trip?.scheduledDate || "").slice(0, 10) || undefined;
  const repairMissing = checked && chips.length > 0 && picked.length === 0;
  const costMissing = (l: RepairLine) => checked && l.cost.trim() === "";

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setChecked(true);
    if (!trip || saving || (chips.length > 0 && picked.length === 0) || lines.some((l) => l.cost.trim() === "")) return;
    if (!truck) { showError(`Couldn't find ${trip.tripId}'s truck in Our Fleet.`); return; }
    const { isConfirmed } = await confirmAction(
      fixing ? `Replace ${trip.tripId}'s in-trip expenses?` : `Save ${trip.tripId}'s in-trip expenses?`,
      fixing
        ? `The expenses sent back come off ${truck.registrationNumber || truck.truckId}'s record, and these ${lines.length} repair${lines.length === 1 ? "" : "s"} (${money(total)}) go on it instead. They're sent for verification again.`
        : `${lines.length} repair${lines.length === 1 ? "" : "s"} (${money(total)}) go on ${truck.registrationNumber || truck.truckId}'s record now and are sent with the trip to Trip Verification. No more repairs can be added to this trip unless it's sent back.`,
      fixing ? "Replace & Send Again" : "Save & Send for Verification",
    );
    if (!isConfirmed) return;
    const record: MaintenanceRecord = {
      id: "", truckId: truck.id, date, maintenanceEndDate: date, odometer,
      maintenanceType, repairType: picked.join(", "), compliant: "",
      maintenanceLocation: "", maintenanceBy: "", description: remarks.trim(),
      cost: String(total), repairLines: lines,
    };
    setSaving(true);
    try {
      const request = fixing
        ? await maintenanceRequestsApi.fixInTripSet(trip.id, record, truck.id)
        : await maintenanceRequestsApi.submit(record, truck.id, { kind: "IN-TRIP REPAIR", tripId: trip.id, complete: true });
      // Proof of Payment needs the record, so it uploads after; one at a time.
      const failed: string[] = [];
      for (const p of proofs) {
        try { await maintenanceRequestsApi.uploadProof(request.id, p.file); }
        catch (err: unknown) { failed.push(`${p.file.name}: ${err instanceof Error ? err.message : "upload failed"}`); }
      }
      if (failed.length) {
        showError(`The expenses were saved, but ${failed.length} proof file(s) didn't upload:\n${failed.join("\n")}`, "Some files weren't uploaded");
      } else {
        showSuccess(fixing
          ? `${trip.tripId}'s in-trip expenses were replaced on the truck's record and sent for verification again.`
          : `Added to the truck's record and sent for verification. Accounts will check them with ${trip.tripId} in Trip Verification.`,
          fixing ? "Fixed & sent again" : "Saved & sent");
      }
      onSaved();
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Couldn't save the in-trip expenses. Please try again.", "Not saved");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={trip !== null} onClose={onClose} title={trip ? `${fixing ? "Fix " : ""}In-Trip Expenses — ${trip.tripId}` : "In-Trip Expenses"} className="sm:max-w-2xl">
      {trip && (
        <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
          {fixing && (
            <div className="flex flex-col gap-1 rounded-lg border border-danger-border bg-danger-surface px-3 py-2 text-sm text-danger-text">
              <span>Sent back{fixReason ? `: "${fixReason}"` : "."} Fix what&apos;s wrong below. Saving <span className="font-semibold">replaces</span> the earlier expenses on the truck&apos;s record, it doesn&apos;t add to them.</span>
              {earlier === null ? (
                <span className="text-xs">Loading what was entered before…</span>
              ) : earlier.length > 0 && (
                <span className="text-xs">
                  Filled in from before ({earlier.length} entr{earlier.length === 1 ? "y" : "ies"}).
                  {earlier.reduce((n, r) => n + r.proofCount, 0) > 0 && ` Its ${earlier.reduce((n, r) => n + r.proofCount, 0)} Proof of Payment file(s) stay attached.`}
                </span>
              )}
            </div>
          )}

          {/* The trip these expenses belong to */}
          <div className="flex flex-col gap-2 rounded-xl border border-separator-border bg-fill-1 px-4 py-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="text-body-semibold text-text-primary">
                {trip.truckRegistration ?? truck?.registrationNumber ?? trip.vehicleId}
                <span className="ml-2 text-caption-1-medium text-text-tertiary">{trip.tripId}</span>
              </span>
              <span className="text-caption-2-semibold text-text-tertiary">
                {trip.tripCategory ? `${categoryLabel(trip.tripCategory)} · ` : ""}{trip.status}
              </span>
            </div>
            <div className="flex items-center gap-2 text-body-semibold text-text-primary">
              <span className="min-w-0 max-w-[40%] truncate" title={trip.origin}>{trip.origin || "?"}</span>
              <span className="flex min-w-6 flex-1 items-center">
                <span className="h-0 flex-1 border-t-2 border-dotted border-separator-border" />
                <TruckIcon className="mx-1 h-4 w-4 shrink-0 text-text-tertiary" />
                <span className="h-0 flex-1 border-t-2 border-dotted border-separator-border" />
              </span>
              <span className="flex min-w-0 items-center gap-1" title={trip.destination}>
                <MapPin className="h-4 w-4 shrink-0 text-text-tertiary" />
                <span className="truncate">{trip.destination || "?"}</span>
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-text-secondary">
              <span className="flex items-center gap-1"><User className="h-3 w-3 text-text-tertiary" /> {trip.driverName || "No driver"}</span>
              {trip.assignedDate && <span>Assigned {formatDate(trip.assignedDate)}</span>}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Date of the Repair" required>
              <DatePickerInput required value={date} onChange={setDate} minDate={tripStart} maxDate={today} className={inputClass} />
            </Field>
            <Field label="Odometer at the Repair (km)" required>
              <DecimalInput type="number" required min="0" value={odometer} onChange={(e) => setOdometer(e.target.value)}
                className={inputClass} placeholder="e.g. 85000" />
              {truck && Number(truck.odometer) > 0 && (
                <p className="mt-1 text-xs text-text-tertiary">Filled in from Our Fleet. Change it to the reading at the repair.</p>
              )}
            </Field>
            <Field label="Maintenance Type" required className="sm:col-span-2">
              <GlassCombobox required strictSelect value={maintenanceType}
                onChange={(v) => { setMaintenanceType(v); setPicked([]); }}
                placeholder="Select a maintenance type" options={categories.map((c) => ({ value: c.name, label: c.name }))} />
            </Field>
          </div>

          {/* Repair Types: several can be picked. Not a <Field>: a label would forward clicks to the first chip. */}
          {chips.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-body-medium text-text-primary">
                  Repair Type <span className="ml-1 text-danger-text">*</span>
                  <span className="ml-1.5 text-caption-1-regular text-text-tertiary">pick all that were done</span>
                </span>
                {picked.length > 0 && <span className="text-caption-1-semibold text-accent-text">{picked.length} selected</span>}
              </div>
              <div role="group" aria-label="Repair types"
                className={`flex flex-wrap gap-1.5 rounded-lg border p-2 ${repairMissing ? "border-danger-border-strong bg-danger-surface/40" : "border-separator-border bg-fill-1"}`}>
                {chips.map((name) => {
                  const on = picked.includes(name);
                  return (
                    <button key={name} type="button" aria-pressed={on} onClick={() => toggle(name)}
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

          {/* One card per repair: cost, place, who did it, invoice */}
          {lines.length > 0 && (
            <div className="flex flex-col gap-3">
              <span className="text-body-semibold text-text-primary">
                Repairs <span className="ml-1 text-caption-1-regular text-text-tertiary">({lines.length})</span>
              </span>
              {lines.map((line, i) => (
                <RepairCard key={line.repairType} line={line} index={i}
                  onChange={(patch) => updateLine(line.repairType, patch)}
                  onRemove={chips.length > 0 && lines.length > 1 ? () => toggle(line.repairType) : undefined}
                  vendorOptions={vendorOptions}
                  vendorName={(id) => vendors.find((v) => v.id === id)?.name ?? ""}
                  vendorsLoaded={vendorsLoaded}
                  costMissing={costMissing(line)}
                  rememberLocation />
              ))}
              <div className="flex items-center justify-between gap-4 rounded-xl border border-accent-border bg-accent-surface px-4 py-3">
                <p className="text-body-semibold text-accent-text-strong">
                  Total in-trip expense <span className="font-normal text-accent-text">· {lines.length} repair{lines.length === 1 ? "" : "s"}</span>
                </p>
                <span className="text-title-3-semibold tabular-nums text-accent-text-strong">{money(total)}</span>
              </div>
            </div>
          )}

          <Field label="Remarks" required>
            <textarea required value={remarks} onChange={(e) => setRemarks(e.target.value)} rows={3} maxLength={5000} className={inputClass}
              placeholder="What happened on the road, e.g. tyre burst near Madurai, replaced at a roadside shop" />
          </Field>

          {/* Proof of Payment. Not a <Field>/<label>: a label would forward clicks to the remove buttons. */}
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-body-medium text-text-primary">Proof of Payment</span>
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

          <div className="mt-1 flex justify-end gap-3">
            <button type="button" onClick={onClose}
              className="btn-interactive rounded-lg border border-separator-border px-4 py-2 text-body-medium text-text-primary transition duration-200 hover:bg-fill-2">
              Cancel
            </button>
            <button type="submit" disabled={saving}
              className="btn-interactive rounded-lg bg-accent-solid px-4 py-2 text-body-medium text-on-solid transition duration-200 hover:bg-accent-solid-hover disabled:opacity-60">
              {saving ? "Saving…" : fixing ? "Replace & Send Again" : "Save & Send for Verification"}
            </button>
          </div>
        </form>
      )}
    </Dialog>
  );
}
