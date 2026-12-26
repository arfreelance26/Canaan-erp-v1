"use client";

import { useState, useEffect, useRef, type FormEvent } from "react";
import { Dialog } from "@/components/ui/Dialog";
import { GlassSelect } from "@/components/ui/GlassSelect";
import { GlassCombobox } from "@/components/ui/GlassCombobox";
import { Field, inputClass } from "@/components/ui/Field";
import { DatePickerInput } from "@/components/ui/DatePickerInput";
import type { Trip, PaymentType } from "@/types/trip";
import type { Driver } from "@/types/driver";
import type { Truck } from "@/types/truck";
import type { Branch } from "@/types/branch";
import type { Customer } from "@/types/customer";
import type { TripClosureData, BillTo } from "@/types/trip-closure";
import { branchesApi, customersApi, defaultBattaApi, tripsApi, type DefaultBattaRate } from "@/lib/api";
import { CONTAINER_REGEX, enforceContainerFormat, handleContainerKeyDown } from "@/lib/container-number";
import { confirmAction, showError } from "@/lib/feedback";
import {
  approxKmText, battaTripType, BILL_TO_OPTIONS, CARGO_WEIGHT_OPTIONS, cargoChoices, cargoLabel, cargoLocked, categoryLabel, categoryOptions,
  CONTAINER_SPECIFICATION_OPTIONS, DRIVER_ADVANCE_PAYMENT_METHOD_OPTIONS, DRIVER_COMPENSATION_TYPE_OPTIONS, isOutstation,
  MOVEMENT_CATEGORY_OPTIONS, PAYMENT_TYPE_OPTIONS, SHOW_ALL_CARGO, takesReturn,
} from "@/lib/trip-data";
import { calcCompensation, toDefaultBattaCargoType } from "@/lib/driver-batta";
import { withTripOwn } from "@/lib/with-own-option";
import { cn } from "@/lib/utils";
import { approxKmNote, emptyKmNote } from "@/lib/approx-km";
import { todayIst } from "@/lib/format-date";
import { useFormDraft, clearFormDraft } from "@/hooks/useFormDraft";
import { computeHaltPay, haltRatesFor } from "@/lib/halt-pay";
import { DecimalInput } from "@/components/ui/DecimalInput";

import { RiErrorWarningLine as WarnIcon, RiInformationLine as InfoIcon } from "@remixicon/react";
import { DriverReportedAdvance } from "@/components/trips/ReceivedAdvanceNote";
const readonlyClass =
  "w-full rounded-lg border border-separator-border bg-fill-1 px-3 py-2 text-sm text-text-primary cursor-not-allowed";

const sectionHeadingClass =
  "text-caption-1-semibold text-accent-text-strong bg-accent-surface px-3 py-2 rounded-lg";

/** A booking detail shown for checking, not changed here (Booking Sheet Edit does that). */
function ReadOnlyField({ label, value, note, rows, className }: { label: string; value: string | null | undefined; note?: string; rows?: number; className?: string }) {
  return (
    <Field label={label} className={className}>
      {rows ? (
        <textarea readOnly disabled rows={rows} value={value ?? ""} className={`${readonlyClass} resize-none`} />
      ) : (
        <input readOnly disabled value={value ?? ""} className={readonlyClass} />
      )}
      {note && <span className="mt-1 text-xs text-text-tertiary">{note}</span>}
    </Field>
  );
}

function emptyForm(tripId: string): TripClosureData {
  return {
    tripId,
    // 1. Shipment Information
    bookingNo: "",
    containerNo: "",
    releaseOrderNo: "",
    containerType: "",
    line: "",
    loadType: "",
    movementCategory: "",
    // 2. Assignment
    vehicleId: "",
    driverId: "",
    assignmentDate: "",
    // 3. Route
    fromLocation: "",
    toLocation: "",
    tripCompletedDate: "",
    // 4. Billing
    hireAmount: "",
    transportAmount: "",
    billingAmount: "",
    advanceAmount: "",
    driverAdvance: "",
    additionalDriverAdvance: "",
    billTo: "",
    paymentType: "",
    // 5. Halt Information
    companyHaltDays: "",
    partyHaltDays: "",
    haltRemarks: "",
    driverHaltCompensation: "",
    closureRemarks: "",
    closedAt: "",
  };
}

type CloseTripDialogProps = {
  open: boolean;
  trip: Trip | null;
  driver: Driver | undefined;
  truck: Truck | undefined;
  /** Full lists for the Vehicle / Driver dropdowns */
  drivers?: Driver[];
  trucks?: Truck[];
  onClose: () => void;
  onSubmit: (data: TripClosureData) => void;
};

export function CloseTripDialog({ open, trip, driver, truck, drivers = [], trucks = [], onClose, onSubmit }: CloseTripDialogProps) {
  const [form, setForm] = useState<TripClosureData>(emptyForm(""));
  const [branches, setBranches] = useState<Branch[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  // Booking details changed here (2026-12-24: every field editable). Saved to the
  // trip, like a Booking Sheet edit, when the trip is closed.
  const [edits, setEdits] = useState<Partial<Trip>>({});
  const [showAllCargo, setShowAllCargo] = useState(false);
  const [defaultBattaRates, setDefaultBattaRates] = useState<DefaultBattaRate[]>([]);
  const wasOpenRef = useRef(false);

  // Reloaded each time the dialog opens, so halt fees just changed in Branch
  // Management are the ones used. Customers tell the Self/CGI account apart.
  useEffect(() => {
    if (!open) return;
    branchesApi.list().then(setBranches).catch(() => setBranches([]));
    customersApi.list().then(setCustomers).catch(() => setCustomers([]));
  }, [open]);

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (justOpened && trip) {
      const f = emptyForm(trip.id);

      // 1. Shipment Information — auto-populate from trip
      f.bookingNo = trip.bookingReferenceNo ?? "";
      f.containerNo = trip.containerNumber ?? trip.containerNumber1 ?? "";
      f.releaseOrderNo = trip.releaseOrderReference ?? "";
      f.containerType = trip.containerSpecification ?? "";
      f.line = trip.shippingLine ?? "";
      f.loadType = trip.cargoClassification ?? "";
      f.movementCategory = trip.movementCategory ?? "";

      // 2. Assignment — auto-populate from trip
      f.vehicleId = trip.vehicleId ?? "";
      f.driverId = trip.driverId ?? "";
      f.assignmentDate = trip.scheduledDate ?? "";

      // 3. Route — auto-populate from trip
      f.fromLocation = trip.origin ?? "";
      f.toLocation = trip.destination ?? "";
      f.tripCompletedDate = todayIst();

      // 4. Billing — pre-fill what we know
      f.hireAmount = trip.transportHireAmount ?? "";
      f.transportAmount = trip.transportHireAmount ?? "";
      f.advanceAmount = trip.customerCashAdvance ?? "";
      f.driverAdvance = trip.driverAdvance ?? "";
      f.billTo = (trip.billTo as BillTo) ?? "";
      // Trips created before Payment Type moved here already have one.
      f.paymentType = trip.paymentType ?? "";
      // Container number(s) from Assign Trip, to check and correct here.
      f.containerNumber = trip.containerNumber ?? "";
      f.containerNumber1 = trip.containerNumber1 ?? "";
      f.containerNumber2 = trip.containerNumber2 ?? "";

      setForm(f);
      setEdits({});
      setShowAllCargo(false);
    }
  }, [open, trip]);

  const draftKey = `erp_close_trip_draft_${trip?.id ?? "none"}`;
  const editsDraftKey = `erp_close_trip_booking_draft_${trip?.id ?? "none"}`;
  useFormDraft(draftKey, open, form, setForm);
  useFormDraft(editsDraftKey, open, edits, setEdits);

  function update<K extends keyof TripClosureData>(key: K, value: TripClosureData[K]) {
    setForm((prev) => ({ ...prev, [key]: value }));
  }
  /** The trip as it will be saved: as booked, with this form's changes. */
  const tf: Trip | null = trip ? { ...trip, ...edits } : null;
  function updateTrip<K extends keyof Trip>(key: K, value: Trip[K]) {
    setEdits((prev) => ({ ...prev, [key]: value }));
  }
  /** A field held both on the trip and on the closure (e.g. Line, Bill To, Hire). */
  function updateBoth<K extends keyof TripClosureData, T extends keyof Trip>(key: K, tripKey: T, value: string) {
    update(key, value as TripClosureData[K]);
    updateTrip(tripKey, value as Trip[T]);
  }

  // Payment Type — chosen here (it used to be on the Trip Form). Not asked on a
  // Shifting trip with no billing; always Credit for the Self/CGI customer or
  // Bill To = SELF/CGI (the backend applies the same rule).
  const billingApplies = !(tf?.tripCategory === "SHIFTING" && tf.isBillingApplicable === false);
  const isSelfCustomer = (() => {
    if (!tf || tf.useCustomCustomer) return false;
    const c = customers.find((x) => x.id === tf.customerId);
    const name = (c?.name ?? tf.shipperConsignee ?? "").trim().toLowerCase();
    return name === "self" || name === "cgi";
  })();
  const paymentLockedToCredit = isSelfCustomer || form.billTo === "SELF/CGI";
  const paymentTypeValue: PaymentType | "" = !billingApplies ? "" : paymentLockedToCredit ? "Credit" : (form.paymentType ?? "");
  const paymentTypeMissing = billingApplies && !paymentTypeValue;

  // Container number(s): optional at Assign Trip, checked and required here
  // (2026-12-23). Open Load trips have a Cargo Reference instead: no card.
  const isTwin = form.containerType === "2 X 20 FEET CONTAINERS";
  const hasContainer = isTwin || form.containerType === "20 FT CONTAINER" || form.containerType === "40 FT CONTAINER";
  const containerBoxes: { key: "containerNumber" | "containerNumber1" | "containerNumber2"; label: string; was: string }[] =
    !hasContainer ? []
    : isTwin ? [
        { key: "containerNumber1", label: "First Container", was: trip?.containerNumber1 ?? "" },
        { key: "containerNumber2", label: "Second Container", was: trip?.containerNumber2 ?? "" },
      ]
    : [{ key: "containerNumber", label: "Container Number", was: trip?.containerNumber ?? "" }];
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (paymentTypeMissing || submitting) return;
    const numbers = containerBoxes.map((b) => (form[b.key] ?? "").trim().toUpperCase());
    for (const [i, b] of containerBoxes.entries()) {
      if (!numbers[i]) {
        await showError(`Enter the ${isTwin ? `container number for the ${b.label}` : "Container Number"} to close this trip.`, "Container Number Required");
        return;
      }
      if (!CONTAINER_REGEX.test(numbers[i])) {
        await showError(`Container numbers must be exactly 4 letters followed by 7 digits.\nExample: TWCU2081370\n\nGot: "${numbers[i]}"`, `Invalid ${b.label}`);
        return;
      }
    }
    if (isTwin && numbers[0] === numbers[1]) {
      await showError("The two containers can't have the same number.", "Same Container Number");
      return;
    }
    setSubmitting(true);
    try {
      // Same container already on another active trip: warn, but it can still be closed.
      if (numbers.length && trip) {
        const inUse = await tripsApi.containerInUse(numbers, trip.id).catch(() => []);
        if (inUse.length) {
          const refs = inUse.map((t) => `${t.bookingReferenceNo || t.tripId} (${t.containers.join(", ")})`).join(", ");
          const res = await confirmAction("Duplicate Warning", `This container is already on active trip(s): ${refs}\n\nClose this trip anyway?`, "Yes, Continue");
          if (!res.isConfirmed) return;
        }
      }
      // Booking details changed here are saved to the trip first (logged as a
      // Booking edit); the closure below then carries the same values.
      if (trip && Object.keys(edits).length) {
        try {
          await tripsApi.update(trip.id, { ...trip, ...edits }, "BookingSheet");
        } catch (err: unknown) {
          await showError(err instanceof Error ? err.message : "The booking changes couldn't be saved.", "Trip Not Closed");
          return;
        }
      }
    } finally {
      setSubmitting(false);
    }
    clearFormDraft(draftKey);
    clearFormDraft(editsDraftKey);
    onSubmit({
      ...form,
      containerNo: hasContainer ? numbers.join(", ") : form.containerNo,
      containerNumber: isTwin || !hasContainer ? "" : numbers[0],
      containerNumber1: isTwin ? numbers[0] : "",
      containerNumber2: isTwin ? numbers[1] : "",
      paymentType: paymentTypeValue,
      driverHaltCompensation: String(halt.total),
      companyHaltPay: String(halt.companyPay),
      partyHaltPay: String(halt.partyPay),
    });
  }

  // Company and Customer halt days, each at the branch's fee for this trip's
  // container type (20FT / 40FT / 2×20FT / Open Load — Branch Management).
  const tripTruck = trucks.find((t) => t.truckId === tf?.vehicleId) ?? truck;
  const truckBranch = branches.find((b) => b.name === tripTruck?.branchRegisteredTo);
  const haltRates = haltRatesFor(truckBranch, form.containerType);
  const halt = computeHaltPay(haltRates, Number(form.companyHaltDays || 0), Number(form.partyHaltDays || 0));
  const totalHaltDays = halt.companyDays + halt.partyDays;
  // Days entered but no fee to price them — say so instead of quietly paying ₹0.
  const haltWarnings: string[] = [];
  if (totalHaltDays > 0) {
    if (!truckBranch) {
      haltWarnings.push(`This truck's branch${tripTruck?.branchRegisteredTo ? ` "${tripTruck.branchRegisteredTo}"` : ""} wasn't found, so no halt fees could be applied.`);
    } else {
      if (halt.companyDays > 0 && !haltRates.companyRateSet)
        haltWarnings.push(`No Company Halt Fee is set for ${haltRates.sizeLabel} in ${truckBranch.name}.`);
      if (halt.partyDays > 0 && !haltRates.partyRateSet)
        haltWarnings.push(`No Customer Halt Fee is set for ${haltRates.sizeLabel} in ${truckBranch.name}.`);
    }
  }

  // Default Batta Management rates for the truck's branch: the "DEFAULT"
  // compensation type looks the batta up by trip category + container type.
  const branchId = truckBranch?.id;
  useEffect(() => {
    if (!open || branchId == null) { setDefaultBattaRates([]); return; }
    defaultBattaApi.list(String(branchId)).then(setDefaultBattaRates).catch(() => setDefaultBattaRates([]));
  }, [open, branchId]);

  // Same as the Booking Sheet: a new compensation type works the batta out again.
  function handleCompensationTypeChange(val: string) {
    if (!tf) return;
    const type = val as Trip["driverCompensationType"];
    if (tf.tripCategory === "RETURN TRIP") { updateTrip("driverCompensationType", type); return; }
    let amount = tf.driverAdvanceAmount;
    if (val === "Normal") {
      const pct = truckBranch ? parseFloat(truckBranch.driverHaltDayPercentage || "0") : null;
      amount = calcCompensation(tf.transportHireAmount, pct);
    } else if (val === "DEFAULT") {
      const cargoType = toDefaultBattaCargoType(tf.containerSpecification ?? "");
      const row = defaultBattaRates.find((r) => r.tripType === battaTripType(tf.tripCategory) && r.cargoType === cargoType);
      amount = row?.amount != null ? String(row.amount) : "";
    }
    setEdits((prev) => ({ ...prev, driverCompensationType: type, driverAdvanceAmount: amount }));
  }

  if (!trip || !tf) return null;

  const truckLabel = tripTruck?.registrationNumber ?? trip.truckRegistration ?? trip.vehicleId ?? "";
  const driverLabel = drivers.find((d) => d.driverId === tf.driverId)?.name ?? (tf.driverId === trip.driverId ? (trip.driverName ?? driver?.name) : undefined) ?? tf.driverId ?? "";
  const isOpenLoad = form.containerType === "OPEN LOAD CARGO";
  // Open Load, ton based: weight × rate is the hire.
  const reHire = (weight: string | null | undefined, rate: string | null | undefined) => {
    const hire = parseFloat(weight ?? "") * parseFloat(rate ?? "");
    if (!isNaN(hire) && hire > 0) updateBoth("hireAmount", "transportHireAmount", String(hire));
  };

  return (
    <Dialog open={open} onClose={onClose} title="Close Trip" className="max-w-4xl" tour="close-trip">
      <form onSubmit={handleSubmit} className="flex flex-col gap-6">

        {/* Everything on the Booking Sheet, editable here too (2026-12-24). Booking
            details changed here are saved to the trip when it is closed. */}

        {/* 1. Booking Information */}
        <section className="flex flex-col gap-5">
          <p className={sectionHeadingClass}>1. Booking Information</p>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
            {/* The booking number is the trip's reference: locked, as on the Booking Sheet. */}
            <ReadOnlyField label="Booking No" value={form.bookingNo} />
            <Field label="Booking Created Date">
              <DatePickerInput value={tf.bookingCreatedDate ?? ""} onChange={(v) => updateTrip("bookingCreatedDate", v)} className={inputClass} clearable={false} />
            </Field>
            <Field label="Trip Category">
              <GlassSelect
                value={tf.tripCategory ?? ""}
                onChange={(val) => {
                  updateTrip("tripCategory", val as Trip["tripCategory"]);
                  setShowAllCargo(false);
                  // Same rules as the Booking Sheet: Import / Export fill in their cargo
                  // unless it already fits; a Return Load's cargo is fixed.
                  const fits = val === "IMPORT TRIP (OUTSTATION)" ? ["IMPORT", "OPEN LOAD"]
                    : val === "EXPORT TRIP (OUTSTATION)" ? ["EXPORT", "COASTAL"] : null;
                  if (fits && !fits.includes(tf.cargoClassification ?? "")) updateBoth("loadType", "cargoClassification", fits[0]);
                  else if (cargoLocked(val)) updateBoth("loadType", "cargoClassification", cargoLocked(val) as string);
                  else if (!fits && tf.cargoClassification === "RETURN TRIP") updateBoth("loadType", "cargoClassification", "");
                }}
                options={[{ value: "", label: "Select trip category" }, ...categoryOptions(tf.tripCategory).map((o) => ({ value: o, label: categoryLabel(o) }))]}
              />
            </Field>
            <Field label="Movement Category">
              <GlassSelect
                value={form.movementCategory}
                onChange={(val) => updateBoth("movementCategory", "movementCategory", val)}
                options={[{ value: "", label: "Select movement category" }, ...MOVEMENT_CATEGORY_OPTIONS.map((o) => ({ value: o, label: o }))]}
              />
            </Field>
          </div>
        </section>

        {/* 2. Customer Information */}
        <section className="flex flex-col gap-5">
          <p className={sectionHeadingClass}>2. Customer Information</p>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
            <Field label="Customer Account">
              {tf.useCustomCustomer ? (
                <input value={tf.customCustomerName ?? ""} onChange={(e) => updateTrip("customCustomerName", e.target.value)} className={inputClass} />
              ) : (
                <GlassCombobox
                  value={tf.customerId}
                  onChange={(val) => updateTrip("customerId", val)}
                  options={customers.map((c) => ({ value: c.id, label: c.name }))}
                  placeholder="Select a customer"
                />
              )}
            </Field>
            <Field label="Shipper / Consignee">
              <input value={tf.shipperConsignee ?? ""} onChange={(e) => updateTrip("shipperConsignee", e.target.value)} className={inputClass} />
            </Field>
          </div>
        </section>

        {/* 3. Cargo Information */}
        <section className="flex flex-col gap-5">
          <p className={sectionHeadingClass}>3. Cargo Information</p>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
            <Field label="Container Type">
              <GlassSelect
                value={form.containerType}
                onChange={(val) => updateBoth("containerType", "containerSpecification", val)}
                options={[{ value: "", label: "Select container type" }, ...CONTAINER_SPECIFICATION_OPTIONS.map((o) => ({ value: o, label: o }))]}
              />
            </Field>
            {/* Container trips: checked in their own card below. Open Load: its Cargo Reference. */}
            {!hasContainer && (
              isOpenLoad ? (
                <Field label="Cargo Reference">
                  <input value={tf.cargoReference ?? ""} onChange={(e) => updateTrip("cargoReference", e.target.value)} className={inputClass} />
                </Field>
              ) : (
                <ReadOnlyField label="Container No" value={form.containerNo} note="Pick the Container Type to enter the container number." />
              )
            )}
            <Field label="Load Type">
              {cargoLocked(tf.tripCategory) ? (
                <input readOnly disabled value={cargoLabel(cargoLocked(tf.tripCategory))} className={readonlyClass} />
              ) : (() => {
                const { options, more } = cargoChoices(tf.tripCategory, tf.cargoClassification, showAllCargo);
                return (
                  <GlassSelect
                    value={tf.cargoClassification ?? ""}
                    onChange={(val) => { if (val === SHOW_ALL_CARGO) setShowAllCargo(true); else updateBoth("loadType", "cargoClassification", val); }}
                    options={[{ value: "", label: "Select load type" }, ...options.map((o) => ({ value: o, label: cargoLabel(o) })),
                      ...(more ? [{ value: SHOW_ALL_CARGO, label: "Show all cargo types\u2026" }] : [])]}
                  />
                );
              })()}
            </Field>
            <Field label="Release Order No">
              <input value={form.releaseOrderNo} onChange={(e) => updateBoth("releaseOrderNo", "releaseOrderReference", e.target.value)} className={inputClass} />
            </Field>
            <Field label="Cargo Weight (tons)">
              <GlassSelect
                value={tf.cargoWeight ?? ""}
                onChange={(val) => { updateTrip("cargoWeight", val); if (isOpenLoad && tf.ratePerTon) reHire(val, tf.ratePerTon); }}
                options={[{ value: "", label: "Select cargo weight" }, ...CARGO_WEIGHT_OPTIONS.map((o) => ({ value: o, label: o }))]}
              />
            </Field>
          </div>
        </section>

        {/* Container Number — entered (or not) at Assign Trip; checked, corrected and required here. */}
        {hasContainer && (
          <section className="flex flex-col gap-3 rounded-xl border border-separator-border bg-fill-1 p-4">
            <div>
              <p className="text-body-semibold text-text-primary">Container Number: check and correct</p>
              <p className="text-caption-1-regular text-text-secondary">
                Check against the trip sheet / EIR. Changing it here updates the trip everywhere (trip sheet, invoices, search, driver app).
              </p>
            </div>
            <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
              {containerBoxes.map((b) => {
                const value = form[b.key] ?? "";
                const changed = !!b.was && value !== b.was;
                return (
                  <Field key={b.key} label={isTwin ? `Container Number for the ${b.label}` : "Container Number"} required>
                    <input
                      type="text"
                      required
                      value={value}
                      onKeyDown={handleContainerKeyDown}
                      onChange={(e) => update(b.key, enforceContainerFormat(e.target.value))}
                      maxLength={11}
                      className={inputClass}
                      placeholder="e.g. TWCU2081370"
                    />
                    <span className="mt-1 text-xs text-text-secondary">
                      {!b.was ? "Not entered at Assign Trip." : changed ? <>Was <span className="font-mono">{b.was}</span> at Assign Trip.</> : "As entered at Assign Trip."}
                    </span>
                  </Field>
                );
              })}
            </div>
          </section>
        )}

        {/* 4. Shipping Information */}
        <section className="flex flex-col gap-5">
          <p className={sectionHeadingClass}>4. Shipping Information</p>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
            <Field label="Line">
              <input value={form.line} onChange={(e) => updateBoth("line", "shippingLine", e.target.value)} className={inputClass} />
            </Field>
            <Field label="Vessel Name">
              <input value={tf.vesselName ?? ""} onChange={(e) => updateTrip("vesselName", e.target.value)} className={inputClass} />
            </Field>
          </div>
        </section>

        {/* 5. Assignment */}
        <section className="flex flex-col gap-5">
          <p className={sectionHeadingClass}>5. Assignment</p>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-3">
            <Field label="Vehicle">
              <GlassCombobox
                value={tf.vehicleId ?? ""}
                onChange={(val) => updateBoth("vehicleId", "vehicleId", val)}
                options={withTripOwn(trucks.map((t) => ({ value: t.truckId, label: t.registrationNumber })), trip.vehicleId, truckLabel)}
                placeholder="Type truck number to search…"
              />
            </Field>
            <Field label="Driver">
              <GlassCombobox
                value={tf.driverId ?? ""}
                onChange={(val) => updateBoth("driverId", "driverId", val)}
                options={withTripOwn(drivers.map((d) => ({ value: d.driverId, label: d.name })), trip.driverId, driverLabel)}
                placeholder="Type driver name to search…"
              />
            </Field>
            <Field label="Date">
              <DatePickerInput value={form.assignmentDate} onChange={(v) => updateBoth("assignmentDate", "scheduledDate", v)} className={inputClass} clearable={false} />
            </Field>
          </div>
        </section>

        {/* 6. Route */}
        <section className="flex flex-col gap-5">
          <p className={sectionHeadingClass}>6. Route</p>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-3">
            <Field label="From">
              <input
                value={form.fromLocation}
                onChange={(e) => {
                  const v = e.target.value;
                  update("fromLocation", v);
                  // Typed over a place from the list: no longer that place's map point.
                  setEdits((prev) => ({ ...prev, origin: v, ...(tf.originState ? { originLat: "", originLon: "", originTyped: true } : {}) }));
                }}
                className={inputClass}
              />
              {tf.originState && (
                <span className="mt-1 text-xs text-text-tertiary">
                  {tf.originState}{tf.originTyped ? " \u00b7 typed, not from the place list" : tf.originLat ? " \u00b7 from the place list" : ""}
                </span>
              )}
            </Field>
            <Field label="To">
              <input
                value={form.toLocation}
                onChange={(e) => {
                  const v = e.target.value;
                  update("toLocation", v);
                  setEdits((prev) => ({ ...prev, destination: v, ...(tf.destinationState ? { destinationLat: "", destinationLon: "", destinationTyped: true } : {}) }));
                }}
                className={inputClass}
              />
              {tf.destinationState && (
                <span className="mt-1 text-xs text-text-tertiary">
                  {tf.destinationState}{tf.destinationTyped ? " \u00b7 typed, not from the place list" : tf.destinationLat ? " \u00b7 from the place list" : ""}
                </span>
              )}
            </Field>
            {/* Worked out from the route, as on the Booking Sheet: not typed. */}
            <ReadOnlyField
              label="Approx Distance"
              value={approxKmText(tf.approxKm, tf.approxTripDistance, tf.tripCategory)}
              note={tf.approxKm ? approxKmNote(tf.approxKmSource, tf.approxKmBy) || undefined : undefined}
            />
            {(tf.tripCategory === "RETURN TRIP" || isOutstation(tf.tripCategory)) && tf.returnOfTripId && (
              <ReadOnlyField
                label="Empty run before this trip"
                value={tf.emptyKmBefore !== "" && tf.emptyKmBefore != null ? `${Number(tf.emptyKmBefore).toLocaleString("en-IN")} KM` : "\u2014"}
                note={`${isOutstation(tf.tripCategory) ? "After" : "Return of"} ${tf.returnOfTripCode || "the last trip"}${tf.returnOfDestination ? ` (ended at ${tf.returnOfDestination})` : ""}${emptyKmNote(tf.emptyKmSource, tf.emptyKmBy) ? ` \u00b7 ${emptyKmNote(tf.emptyKmSource, tf.emptyKmBy)}` : ""}`}
              />
            )}
            {takesReturn(tf.tripCategory) && tf.noReturnConfirmedBy && (
              <ReadOnlyField
                label="Return Load"
                value="None \u2014 the truck came back empty"
                note={`Confirmed by ${tf.noReturnConfirmedBy}${tf.noReturnConfirmedAt ? ` on ${new Date(tf.noReturnConfirmedAt + (tf.noReturnConfirmedAt.endsWith("Z") ? "" : "Z")).toLocaleDateString("en-IN")}` : ""} when the truck's next Outstation trip was booked`}
              />
            )}
            <Field label="Trip Completed Date" required>
              <DatePickerInput
                required
                value={form.tripCompletedDate}
                onChange={(v) => update("tripCompletedDate", v)}
                className={inputClass}
              />
            </Field>
          </div>
        </section>

        {/* 7. Payment & Advances */}
        <section className="flex flex-col gap-5">
          <p className={sectionHeadingClass}>7. Payment &amp; Advances</p>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
            <Field label="Bill To">
              <GlassSelect
                value={form.billTo}
                onChange={(val) => updateBoth("billTo", "billTo", val)}
                options={[{ value: "", label: "Select bill to" }, ...BILL_TO_OPTIONS.map((o) => ({ value: o, label: o }))]}
              />
            </Field>
            {billingApplies && (
              <Field label="Payment Type" required>
                {paymentLockedToCredit ? (
                  <>
                    <input readOnly disabled value="Credit" className={readonlyClass} />
                    <span className="mt-1 text-xs text-accent-text">
                      {isSelfCustomer ? "Locked to Credit for Self customer" : "Locked to Credit — Bill To is SELF/CGI"}
                    </span>
                  </>
                ) : (
                  <>
                    <GlassSelect
                      value={paymentTypeValue}
                      onChange={(val) => update("paymentType", val as PaymentType)}
                      options={[
                        { value: "", label: "Select payment type" },
                        ...PAYMENT_TYPE_OPTIONS.map((opt) => ({ value: opt, label: opt })),
                      ]}
                    />
                    {paymentTypeValue === "To Be Paid" && (
                      <span className="mt-1 text-caption-1-medium text-purple-text">
                        This trip&apos;s invoice will be waived automatically when it&apos;s verified.
                      </span>
                    )}
                  </>
                )}
              </Field>
            )}
            <Field label="Customer Advance Amount (₹)">
              <DecimalInput type="number" min="0" value={form.advanceAmount} onChange={(e) => updateBoth("advanceAmount", "customerCashAdvance", e.target.value)} onWheel={(e) => e.currentTarget.blur()} className={inputClass} />
            </Field>
            <Field label="Customer Fuel Advance (₹)">
              <DecimalInput type="number" min="0" value={tf.customerFuelAdvanceAmount ?? ""} onChange={(e) => updateTrip("customerFuelAdvanceAmount", e.target.value)} onWheel={(e) => e.currentTarget.blur()} className={inputClass} />
            </Field>
            <Field label="Customer Fuel Advance (Litres)">
              <DecimalInput type="number" min="0" value={tf.customerFuelAdvanceLitres ?? ""} onChange={(e) => updateTrip("customerFuelAdvanceLitres", e.target.value)} onWheel={(e) => e.currentTarget.blur()} className={inputClass} />
            </Field>
          </div>
        </section>

        {/* 8. Driver Compensation */}
        <section className="flex flex-col gap-5">
          <p className={sectionHeadingClass}>8. Driver Compensation</p>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
            <Field label="Driver Compensation Type">
              <GlassSelect
                value={tf.driverCompensationType ?? ""}
                onChange={handleCompensationTypeChange}
                options={[{ value: "", label: "Select compensation type" }, ...DRIVER_COMPENSATION_TYPE_OPTIONS.map((o) => ({ value: o, label: o }))]}
              />
            </Field>
            <Field label="Driver Advance Payment Method">
              <GlassCombobox
                value={tf.driverAdvancePaymentMethod ?? ""}
                onChange={(val) => updateTrip("driverAdvancePaymentMethod", val as Trip["driverAdvancePaymentMethod"])}
                placeholder="Select or type payment method"
                options={DRIVER_ADVANCE_PAYMENT_METHOD_OPTIONS.map((o) => ({ value: o, label: o }))}
              />
            </Field>
            {/* The advance first: what the office gave beside what the driver reported (user, 2026-12-20). */}
            <Field label="Driver Advance (₹)">
              <DecimalInput type="number" min="0" value={form.driverAdvance} onChange={(e) => updateBoth("driverAdvance", "driverAdvance", e.target.value)} onWheel={(e) => e.currentTarget.blur()} className={inputClass} />
            </Field>
            {/* What the driver typed in the driver app; shown only when he did. */}
            {(trip.driverReceivedAdvance != null || trip.driverEndAdvance != null) && (
              <Field label="Advance Reported by Driver (₹)">
                <DriverReportedAdvance
                  received={trip.driverReceivedAdvance}
                  endAdvance={trip.driverEndAdvance}
                  driverAdvance={form.driverAdvance}
                  additionalAdvance={form.additionalDriverAdvance}
                  inputClassName={readonlyClass}
                />
              </Field>
            )}
            <Field label="Additional Driver Advance (₹)">
              <DecimalInput type="number"
                min="0"
                step="0.01"
                value={form.additionalDriverAdvance}
                onChange={(e) => update("additionalDriverAdvance", e.target.value)}
                onWheel={(e) => e.currentTarget.blur()}
                className={inputClass}
                placeholder="e.g. 500"
              />
            </Field>
            <Field label="Driver Batta Amount (₹)">
              <DecimalInput type="number" min="0" value={tf.driverAdvanceAmount ?? ""} onChange={(e) => updateTrip("driverAdvanceAmount", e.target.value)} onWheel={(e) => e.currentTarget.blur()} className={inputClass} />
              {tf.tripCategory === "RETURN TRIP" && (
                <span className="mt-1 text-xs text-text-secondary">
                  {tf.isBattaApplicable
                    ? "Paid in salary: added to the driver\u2019s Net Payable."
                    : "Already paid beforehand: recorded only, not added to Net Payable."}
                </span>
              )}
            </Field>
            {/* Return Trips only, like the Booking Sheet and the server. */}
            {tf.tripCategory === "RETURN TRIP" && (
              <Field label="Is Batta Applicable" group>
                <div className="relative flex w-fit rounded-full border border-separator-border bg-fill-2 p-1">
                  <span
                    className={cn(
                      "absolute top-1 bottom-1 left-1 w-20 rounded-full bg-background-primary-default shadow-sm transition-transform duration-200 ease-out",
                      tf.isBattaApplicable ? "translate-x-20" : "translate-x-0",
                    )}
                  />
                  {(["No", "Yes"] as const).map((label) => {
                    const value = label === "Yes";
                    const active = !!tf.isBattaApplicable === value;
                    return (
                      <button
                        key={label}
                        type="button"
                        aria-pressed={active}
                        onClick={() => updateTrip("isBattaApplicable", value)}
                        className={cn(
                          "relative z-10 w-20 rounded-full py-1.5 text-body-semibold transition-colors focus:outline-none",
                          active ? "text-accent-text" : "text-text-secondary",
                        )}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              </Field>
            )}
          </div>
        </section>

        {/* 9. Transport Cost */}
        <section className="flex flex-col gap-5">
          <p className={sectionHeadingClass}>9. Transport Cost</p>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
            {/* Set when the trip was booked, and locked on the Booking Sheet too. */}
            {isOpenLoad && (
              <ReadOnlyField label="Open Load Hire Type" value={tf.openLoadHireType || "Ton Based"} />
            )}
            {isOpenLoad && (tf.openLoadHireType === "Ton Based" || !tf.openLoadHireType) && (
              <Field label="Rate per Ton (₹)">
                <DecimalInput type="number" min="0"
                  value={tf.ratePerTon ?? ""}
                  onChange={(e) => { updateTrip("ratePerTon", e.target.value); reHire(tf.cargoWeight, e.target.value); }}
                  onWheel={(e) => e.currentTarget.blur()}
                  className={inputClass}
                />
                {tf.cargoWeight && tf.ratePerTon && (
                  <span className="mt-1 text-xs text-text-tertiary">
                    {tf.cargoWeight} tons × ₹{tf.ratePerTon}/ton = ₹{(parseFloat(tf.cargoWeight) * parseFloat(tf.ratePerTon)).toLocaleString("en-IN")}
                  </span>
                )}
              </Field>
            )}
            <Field label="Hire Amount (₹)">
              <DecimalInput type="number" min="0" step="0.01" value={form.hireAmount} onChange={(e) => updateBoth("hireAmount", "transportHireAmount", e.target.value)} onWheel={(e) => e.currentTarget.blur()} className={inputClass} />
            </Field>
            <Field label="Transport Amount (₹)">
              <DecimalInput type="number" min="0" step="0.01" value={form.transportAmount} onChange={(e) => update("transportAmount", e.target.value)} onWheel={(e) => e.currentTarget.blur()} className={inputClass} />
            </Field>
            <Field label="Transport Crossing Amount (₹)">
              <DecimalInput type="number" min="0" value={tf.transportCrossingAmount ?? ""} onChange={(e) => updateTrip("transportCrossingAmount", e.target.value)} onWheel={(e) => e.currentTarget.blur()} className={inputClass} />
            </Field>
          </div>
        </section>

        {/* 10. Halt Information */}
        <section className="flex flex-col gap-5">
          <p className={sectionHeadingClass}>10. Halt Information</p>
          {/* Days the driver marked On Halt in the driver app during this trip:
              information for filling the halt days below (user, 2026-12-21). */}
          {(trip.driverHaltDays ?? 0) > 0 && (
            <div className="flex items-start gap-2 rounded-lg border border-accent-border bg-accent-surface px-4 py-3 text-sm text-accent-text-strong">
              <InfoIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
              <p>
                <span className="font-semibold">Halt Days Count Entered by the driver: {trip.driverHaltDays}</span>
                <span className="text-accent-text"> · marked On Halt in the driver app during this trip</span>
              </p>
            </div>
          )}
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
            <Field label="Company Halt Days (Driver)">
              <input
                type="number"
                min="0"
                step="1"
                value={form.companyHaltDays}
                onKeyDown={(e) => { if ([".", ",", "e", "E", "+", "-"].includes(e.key)) e.preventDefault(); }}
                onChange={(e) => { const v = e.target.value; update("companyHaltDays", v === "" ? "" : String(Math.trunc(Number(v)))); }}
                onWheel={(e) => e.currentTarget.blur()}
                className={inputClass}
                placeholder="0"
              />
            </Field>
            <Field label="Party Halt Days (Customer)">
              <input
                type="number"
                min="0"
                step="1"
                value={form.partyHaltDays}
                onKeyDown={(e) => { if ([".", ",", "e", "E", "+", "-"].includes(e.key)) e.preventDefault(); }}
                onChange={(e) => { const v = e.target.value; update("partyHaltDays", v === "" ? "" : String(Math.trunc(Number(v)))); }}
                onWheel={(e) => e.currentTarget.blur()}
                className={inputClass}
                placeholder="0"
              />
            </Field>
            {totalHaltDays > 0 && (
              <>
                <Field label="Halt Remarks" className="sm:col-span-2">
                  <textarea
                    rows={3}
                    value={form.haltRemarks}
                    onChange={(e) => update("haltRemarks", e.target.value)}
                    className={inputClass}
                    placeholder="e.g. Delayed at port due to documentation issues"
                  />
                </Field>
                <div className="sm:col-span-2 rounded-lg border border-accent-border bg-accent-surface px-4 py-3 flex flex-col gap-1.5">
                  <p className="text-caption-1-semibold text-accent-text">
                    Halt Compensation Summary · {haltRates.sizeLabel} · {truckBranch?.name ?? "Branch"}
                  </p>
                  {halt.companyDays > 0 && (
                    <div className="flex items-center justify-between text-sm text-accent-text-strong">
                      <span>Company Halt — {halt.companyDays} day{halt.companyDays !== 1 ? "s" : ""} × ₹{halt.companyRate.toLocaleString("en-IN")}</span>
                      <span className="font-semibold">₹{halt.companyPay.toLocaleString("en-IN")}</span>
                    </div>
                  )}
                  {halt.partyDays > 0 && (
                    <div className="flex items-center justify-between text-sm text-accent-text-strong">
                      <span>Customer Halt — {halt.partyDays} day{halt.partyDays !== 1 ? "s" : ""} × ₹{halt.partyRate.toLocaleString("en-IN")} <span className="text-xs text-accent-text">(billed to customer)</span></span>
                      <span className="font-semibold">₹{halt.partyPay.toLocaleString("en-IN")}</span>
                    </div>
                  )}
                  <div className="mt-1 flex items-center justify-between border-t border-accent-border pt-1.5 text-body-semibold text-accent-text-strong">
                    <span>Driver Halt Compensation</span>
                    <span>₹{halt.total.toLocaleString("en-IN")}</span>
                  </div>
                  {haltWarnings.length > 0 && (
                    <div className="mt-1.5 rounded-md border border-warning-border bg-warning-surface px-3 py-2 text-xs text-warning-text-strong">
                      {haltWarnings.map((w) => <p key={w} className="flex items-start gap-1.5"><WarnIcon className="mt-0.5 size-3.5 shrink-0" />{w}</p>)}
                      <p className="mt-0.5 text-warning-text">Set it in Branch Management, then reopen this dialog.</p>
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </section>

        {/* 11. Operational Notes */}
        <section className="flex flex-col gap-5">
          <p className={sectionHeadingClass}>11. Operational Notes</p>
          <div className="grid grid-cols-1 gap-5">
            <Field label="Internal Remarks">
              <textarea rows={3} value={tf.internalRemarks ?? ""} onChange={(e) => updateTrip("internalRemarks", e.target.value)} className={`${inputClass} resize-none`} />
            </Field>
            <Field label="Booking Instructions">
              <textarea rows={3} value={tf.bookingInstructions ?? ""} onChange={(e) => updateTrip("bookingInstructions", e.target.value)} className={`${inputClass} resize-none`} />
            </Field>
          </div>
        </section>

        {/* Closure Remarks */}
        <section className="flex flex-col gap-5">
          <p className={sectionHeadingClass}>Closure Remarks</p>
          <Field label="Remarks">
            <textarea
              rows={3}
              value={form.closureRemarks}
              onChange={(e) => update("closureRemarks", e.target.value)}
              className={`${inputClass} resize-none`}
              placeholder="Enter any remarks about this trip closure"
            />
          </Field>
        </section>

        <div className="flex justify-end gap-3 border-t border-separator-border pt-4">
          <button
            type="button"
            onClick={() => { clearFormDraft(draftKey); clearFormDraft(editsDraftKey); onClose(); }}
            className="rounded-lg border border-separator-border px-4 py-2 text-body-medium text-text-secondary hover:bg-fill-2"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={paymentTypeMissing || submitting}
            title={paymentTypeMissing ? "Select a Payment Type first" : undefined}
            className="rounded-lg bg-success-solid px-5 py-2 text-body-semibold text-on-solid hover:bg-success-solid-hover disabled:cursor-not-allowed disabled:opacity-50"
          >
            Close Trip
          </button>
        </div>
      </form>
    </Dialog>
  );
}
