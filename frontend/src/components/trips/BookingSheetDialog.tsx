"use client";

import { useState, useEffect, useRef, type FormEvent } from "react";
import { withTripOwn } from "@/lib/with-own-option";
import { Dialog } from "@/components/ui/Dialog";
import { GlassSelect } from "@/components/ui/GlassSelect";
import { GlassCombobox } from "@/components/ui/GlassCombobox";
import { Field, inputClass } from "@/components/ui/Field";
import { DatePickerInput } from "@/components/ui/DatePickerInput";
import type { Trip } from "@/types/trip";
import type { Driver } from "@/types/driver";
import type { Truck } from "@/types/truck";
import type { Customer } from "@/types/customer";
import type { Branch } from "@/types/branch";
import type { TripClosureData, BillTo } from "@/types/trip-closure";
import {
  MOVEMENT_CATEGORY_OPTIONS,
  TRIP_CATEGORY_OPTIONS,
  CARGO_CLASSIFICATION_OPTIONS,
  CONTAINER_SPECIFICATION_OPTIONS,
  CARGO_WEIGHT_OPTIONS,
  PAYMENT_TYPE_OPTIONS,
  DRIVER_ADVANCE_PAYMENT_METHOD_OPTIONS,
  DRIVER_COMPENSATION_TYPE_OPTIONS,
  BILL_TO_OPTIONS as TRIP_BILL_TO_OPTIONS,
} from "@/lib/trip-data";
import { branchesApi, tripsApi, defaultBattaApi, type DefaultBattaRate } from "@/lib/api";
import { cn } from "@/lib/utils";
import { approxKmNote, emptyKmNote } from "@/lib/approx-km";
import { showError } from "@/lib/feedback";
import { DecimalInput } from "@/components/ui/DecimalInput";
import { computeHaltPay, haltPayFromClosure, haltRatesFor } from "@/lib/halt-pay";
import { approxKmText, battaTripType, cargoChoices, cargoLabel, cargoLocked, categoryLabel, categoryOptions, isOutstation, SHOW_ALL_CARGO, takesReturn } from "@/lib/trip-data";

const BILL_TO_OPTIONS: BillTo[] = ["CUSTOMER"];

const roClass = "w-full rounded-lg border border-separator-border bg-fill-1 px-3 py-2 text-sm text-text-primary cursor-not-allowed";
const sh = "text-caption-1-semibold text-accent-text-strong bg-accent-surface px-3 py-2 rounded-lg";

// Driver batta = hire amount × branch's halt-day percentage. Mirrors the same
// calculation in TripFormDialog so editing a booking sheet stays consistent
// with how the trip was originally assigned.
function calcCompensation(hireAmount: string | null | undefined, pct: number | null): string {
  if (pct === null || !hireAmount) return "";
  const hire = parseFloat(hireAmount);
  if (isNaN(hire) || hire <= 0) return "";
  return String(Math.round(hire * (pct / 100)));
}

// Default Batta Management keys its cells as "20FT CONTAINER" (no space) while
// the trip stores the spaced form — map one to the other. (Same map as TripFormDialog.)
function toDefaultBattaCargoType(containerSpecification: string): string {
  const map: Record<string, string> = {
    "20 FT CONTAINER": "20FT CONTAINER",
    "40 FT CONTAINER": "40FT CONTAINER",
    "2 X 20 FEET CONTAINERS": "2X20 FEET CONTAINERS",
    "OPEN LOAD CARGO": "OPEN LOAD CARGO",
  };
  return map[containerSpecification] ?? containerSpecification;
}

type Props = {
  open: boolean;
  trip: Trip | null;
  closure: TripClosureData | undefined;
  driver: Driver | undefined;
  truck: Truck | undefined;
  customers: Customer[];
  /** Full lists for the typable vehicle / driver dropdowns (edit mode) */
  drivers?: Driver[];
  trucks?: Truck[];
  readOnly: boolean;
  onClose: () => void;
  onSubmit: (data: TripClosureData) => void;
};

export function BookingSheetDialog({ open, trip, closure, driver, truck, customers, drivers = [], trucks = [], readOnly, onClose, onSubmit }: Props) {
  const [form, setForm] = useState<TripClosureData | null>(null);
  const [tripForm, setTripForm] = useState<Trip | null>(null);
  // Cargo Classification lists what fits the trip category; "Show all" opens the rest.
  const [showAllCargo, setShowAllCargo] = useState(false);
  useEffect(() => { setShowAllCargo(false); }, [open, tripForm?.tripCategory]);
  const [branches, setBranches] = useState<Branch[]>([]);
  const [defaultBattaRates, setDefaultBattaRates] = useState<DefaultBattaRate[]>([]);
  const [saving, setSaving] = useState(false);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    branchesApi.list().then(setBranches).catch(() => setBranches([]));
  }, []);

  // Default Batta Management rates scoped to the assigned truck's branch, so the
  // "DEFAULT" compensation type can look amounts up by trip category + container type.
  useEffect(() => {
    const tb = branches.find((b) => b.name === truck?.branchRegisteredTo);
    if (!tb) { setDefaultBattaRates([]); return; }
    defaultBattaApi.list(String(tb.id)).then(setDefaultBattaRates).catch(() => setDefaultBattaRates([]));
  }, [branches, truck?.branchRegisteredTo]);

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (justOpened) {
      setForm(closure ? { ...closure } : {
        tripId: "", bookingNo: "", containerNo: "", releaseOrderNo: "",
        containerType: "", line: "", loadType: "", movementCategory: "",
        vehicleId: "", driverId: "", assignmentDate: "",
        fromLocation: "", toLocation: "", tripCompletedDate: "",
        hireAmount: "", transportAmount: "", billingAmount: "",
        advanceAmount: "", driverAdvance: "", additionalDriverAdvance: "",
        billTo: "",
        companyHaltDays: "", partyHaltDays: "", haltRemarks: "", driverHaltCompensation: "",
        closureRemarks: "",
        closedAt: "",
      });
    }
    if (justOpened && trip) {
      setTripForm({ ...trip });
    }
    if (!open) { setForm(null); setTripForm(null); }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, closure, trip]);

  function update<K extends keyof TripClosureData>(key: K, value: TripClosureData[K]) {
    setForm((prev) => (prev ? { ...prev, [key]: value } : prev));
  }

  function updateTrip<K extends keyof Trip>(key: K, value: Trip[K]) {
    setTripForm((prev) => (prev ? { ...prev, [key]: value } : prev));
  }

  // Changing the compensation type must recompute the Driver Batta Amount, same
  // as the trip assignment form — otherwise switching to "Normal"/"DEFAULT"
  // leaves a stale batta (e.g. 0.00). RETURN TRIP has no batta calc, so only the
  // type is set there. CUSTOM keeps whatever amount is already entered.
  function handleCompensationTypeChange(val: string) {
    setTripForm((prev) => {
      if (!prev) return prev;
      const type = val as Trip["driverCompensationType"];
      if (prev.tripCategory === "RETURN TRIP") {
        return { ...prev, driverCompensationType: type };
      }
      let driverAdvanceAmount = prev.driverAdvanceAmount;
      if (val === "Normal") {
        const pct = truckBranch ? parseFloat(truckBranch.driverHaltDayPercentage || "0") : null;
        driverAdvanceAmount = calcCompensation(prev.transportHireAmount, pct);
      } else if (val === "DEFAULT") {
        const cargoType = toDefaultBattaCargoType(prev.containerSpecification ?? "");
        const row = defaultBattaRates.find((r) => r.tripType === battaTripType(prev.tripCategory) && r.cargoType === cargoType);
        driverAdvanceAmount = row?.amount != null ? String(row.amount) : "";
      }
      return { ...prev, driverCompensationType: type, driverAdvanceAmount };
    });
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!form) return;
    if (!readOnly && tripForm && trip) {
      setSaving(true);
      try {
        await tripsApi.update(trip.id, tripForm, "BookingSheet");
      } catch (err: unknown) {
        showError(err instanceof Error ? err.message : "Failed to save trip details.");
        setSaving(false);
        return;
      }
      setSaving(false);
    }
    // Halt days edited here are re-priced at the branch's current rates;
    // untouched, the amounts saved at Close Trip are kept as they were.
    onSubmit(haltChanged
      ? {
          ...form,
          driverHaltCompensation: String(halt.total),
          companyHaltPay: String(halt.companyPay),
          partyHaltPay: String(halt.partyPay),
        }
      : form);
  }

  const truckBranch = branches.find((b) => b.name === truck?.branchRegisteredTo);
  const companyDaysNow = Number(form?.companyHaltDays || 0);
  const partyDaysNow = Number(form?.partyHaltDays || 0);
  const totalHaltDays = companyDaysNow + partyDaysNow;
  const haltRates = haltRatesFor(truckBranch, (tripForm ?? trip)?.containerSpecification ?? "");
  const haltChanged = !closure
    || companyDaysNow !== Number(closure.companyHaltDays || 0)
    || partyDaysNow !== Number(closure.partyHaltDays || 0);
  const halt = haltChanged
    ? computeHaltPay(haltRates, companyDaysNow, partyDaysNow)
    : haltPayFromClosure(closure);

  if (!trip || !form) return null;

  const fc = readOnly ? roClass : inputClass;
  // The trip's own truck reg no and driver name: from the lists when given,
  // else from the trip itself, never the bare ID (CGI-T0011 / CGI-D046).
  const truckLabel = truck?.registrationNumber ?? trip.truckRegistration ?? trip.vehicleId ?? "";
  const driverLabel = driver?.name ?? trip.driverName ?? trip.driverId ?? "";
  const tf = tripForm ?? trip;
  const customer = customers.find((c) => c.id === tf.customerId);

  // Resolve container number display based on spec
  const containerSpec = tf.containerSpecification ?? "";
  const containerDisplay =
    containerSpec === "2 X 20 FEET CONTAINERS"
      ? [tf.containerNumber1, tf.containerNumber2].filter(Boolean).join(" / ")
      : containerSpec === "OPEN LOAD CARGO"
      ? tf.cargoReference ?? ""
      : tf.containerNumber ?? "";

  return (
    <Dialog tour={readOnly ? undefined : "booking-sheet"}
      open={open}
      onClose={onClose}
      title={readOnly ? `View Booking Sheet — ${trip.tripId}` : `Edit Booking Sheet — ${trip.tripId}`}
      className="max-w-4xl"
    >
      <form onSubmit={handleSubmit} className="flex flex-col gap-6">

        {/* ── Part 1: Trip Information (from Assign Trip form — always read-only) ── */}

        {/* Booking Information */}
        <section className="flex flex-col gap-4">
          <p className={sh}>Booking Information</p>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Booking Reference No">
              <input readOnly disabled value={trip.bookingReferenceNo ?? ""} className={roClass} />
            </Field>
            <Field label="Booking Created Date">
              <DatePickerInput value={tf.bookingCreatedDate ?? ""} disabled={readOnly} onChange={(v) => updateTrip("bookingCreatedDate", v)} className={fc} clearable={false} />
            </Field>
            <Field label="Trip Category">
              {readOnly ? (
                <input readOnly disabled value={tf.tripCategory ?? ""} className={roClass} />
              ) : (
                <GlassSelect
                  value={tf.tripCategory ?? ""}
                  onChange={(val) => {
                    updateTrip("tripCategory", val as Trip["tripCategory"]);
                    // Import / Export Trip fill in their cargo unless it already fits
                    // (Open Load on Import, Coastal on Export); still editable.
                    const fits = val === "IMPORT TRIP (OUTSTATION)" ? ["IMPORT", "OPEN LOAD"]
                      : val === "EXPORT TRIP (OUTSTATION)" ? ["EXPORT", "COASTAL"] : null;
                    if (fits && !fits.includes(tf.cargoClassification ?? "")) updateTrip("cargoClassification", fits[0] as Trip["cargoClassification"]);
                    // A Return Load's cargo is always RETURN LOAD (AFTER IMPORT); leaving it clears that.
                    else if (cargoLocked(val)) updateTrip("cargoClassification", cargoLocked(val) as Trip["cargoClassification"]);
                    else if (!fits && tf.cargoClassification === "RETURN TRIP") updateTrip("cargoClassification", "" as Trip["cargoClassification"]);
                  }}
                  options={[{ value: "", label: "Select trip category" }, ...categoryOptions(tf.tripCategory).map((o) => ({ value: o, label: categoryLabel(o) }))]}
                />
              )}
            </Field>
            <Field label="Movement Category">
              {readOnly ? (
                <input readOnly disabled value={tf.movementCategory ?? ""} className={roClass} />
              ) : (
                <GlassSelect
                  value={tf.movementCategory ?? ""}
                  onChange={(val) => updateTrip("movementCategory", val as Trip["movementCategory"])}
                  options={[{ value: "", label: "Select movement category" }, ...MOVEMENT_CATEGORY_OPTIONS.map((o) => ({ value: o, label: o }))]}
                />
              )}
            </Field>
          </div>
        </section>

        {/* Customer Information */}
        <section className="flex flex-col gap-4">
          <p className={sh}>Customer Information</p>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Customer Account">
              {readOnly ? (
                <input readOnly disabled value={customer?.name ?? tf.customerId ?? ""} className={roClass} />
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
              <input
                readOnly={readOnly} disabled={readOnly}
                value={tf.shipperConsignee ?? ""}
                onChange={(e) => updateTrip("shipperConsignee", e.target.value)}
                className={fc}
              />
            </Field>
          </div>
        </section>

        {/* Cargo Information */}
        <section className="flex flex-col gap-4">
          <p className={sh}>Cargo Information</p>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Container Specification">
              {readOnly ? (
                <input readOnly disabled value={containerSpec} className={roClass} />
              ) : (
                <GlassSelect
                  value={containerSpec}
                  onChange={(val) => updateTrip("containerSpecification", val as Trip["containerSpecification"])}
                  options={[{ value: "", label: "Select container specification" }, ...CONTAINER_SPECIFICATION_OPTIONS.map((o) => ({ value: o, label: o }))]}
                />
              )}
            </Field>
            {readOnly ? (
              containerDisplay && (
                <Field label={containerSpec === "OPEN LOAD CARGO" ? "Cargo Reference" : "Container Number(s)"}>
                  <input readOnly disabled value={containerDisplay} className={roClass} />
                </Field>
              )
            ) : containerSpec === "2 X 20 FEET CONTAINERS" ? (
              <>
                <Field label="Container Number (1st)">
                  <input className={fc} value={tf.containerNumber1 ?? ""} onChange={(e) => updateTrip("containerNumber1", e.target.value)} />
                </Field>
                <Field label="Container Number (2nd)">
                  <input className={fc} value={tf.containerNumber2 ?? ""} onChange={(e) => updateTrip("containerNumber2", e.target.value)} />
                </Field>
              </>
            ) : containerSpec === "OPEN LOAD CARGO" ? (
              <Field label="Cargo Reference">
                <input className={fc} value={tf.cargoReference ?? ""} onChange={(e) => updateTrip("cargoReference", e.target.value)} />
              </Field>
            ) : (
              <Field label="Container Number">
                <input className={fc} value={tf.containerNumber ?? ""} onChange={(e) => updateTrip("containerNumber", e.target.value)} />
              </Field>
            )}
            <Field label="Cargo Classification">
              {readOnly ? (
                <input readOnly disabled value={cargoLabel(tf.cargoClassification)} className={roClass} />
              ) : cargoLocked(tf.tripCategory) ? (
                <input readOnly disabled value={cargoLabel(cargoLocked(tf.tripCategory))} className={roClass} />
              ) : (() => {
                const { options, more } = cargoChoices(tf.tripCategory, tf.cargoClassification, showAllCargo);
                return (
                  <GlassSelect
                    value={tf.cargoClassification ?? ""}
                    onChange={(val) => { if (val === SHOW_ALL_CARGO) setShowAllCargo(true); else updateTrip("cargoClassification", val as Trip["cargoClassification"]); }}
                    options={[{ value: "", label: "Select cargo classification" }, ...options.map((o) => ({ value: o, label: cargoLabel(o) })),
                      ...(more ? [{ value: SHOW_ALL_CARGO, label: "Show all cargo types\u2026" }] : [])]}
                  />
                );
              })()}
            </Field>
            <Field label="Release Order Reference">
              <input
                readOnly={readOnly} disabled={readOnly}
                value={tf.releaseOrderReference ?? ""}
                onChange={(e) => updateTrip("releaseOrderReference", e.target.value)}
                className={fc}
              />
            </Field>
            <Field label="Cargo Weight (tons)">
              {readOnly ? (
                <input readOnly disabled value={tf.cargoWeight ?? ""} className={roClass} />
              ) : (
                <GlassSelect
                  value={tf.cargoWeight ?? ""}
                  onChange={(val) => {
                    updateTrip("cargoWeight", val);
                    if (containerSpec === "OPEN LOAD CARGO" && tf.ratePerTon) {
                      const hire = parseFloat(val) * parseFloat(tf.ratePerTon);
                      if (!isNaN(hire) && hire > 0) updateTrip("transportHireAmount", String(hire));
                    }
                  }}
                  options={[{ value: "", label: "Select cargo weight" }, ...CARGO_WEIGHT_OPTIONS.map((o) => ({ value: o, label: o }))]}
                />
              )}
            </Field>
          </div>
        </section>

        {/* Route Information */}
        <section className="flex flex-col gap-4">
          <p className={sh}>Route Information</p>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Origin Location">
              <input
                readOnly={readOnly} disabled={readOnly}
                value={tf.origin ?? ""}
                onChange={(e) => { const v = e.target.value; setTripForm((prev) => prev ? { ...prev, origin: v, ...(prev.originState ? { originLat: "", originLon: "", originTyped: true } : {}) } : prev); }}
                className={fc}
              />
              {tf.originState && (
                <span className="mt-1 text-xs text-text-tertiary">
                  {tf.originState}{tf.originTyped ? " \u00b7 typed, not from the place list" : tf.originLat ? " \u00b7 from the place list" : ""}
                </span>
              )}
            </Field>
            <Field label="Destination Location">
              <input
                readOnly={readOnly} disabled={readOnly}
                value={tf.destination ?? ""}
                onChange={(e) => { const v = e.target.value; setTripForm((prev) => prev ? { ...prev, destination: v, ...(prev.destinationState ? { destinationLat: "", destinationLon: "", destinationTyped: true } : {}) } : prev); }}
                className={fc}
              />
              {tf.destinationState && (
                <span className="mt-1 text-xs text-text-tertiary">
                  {tf.destinationState}{tf.destinationTyped ? " \u00b7 typed, not from the place list" : tf.destinationLat ? " \u00b7 from the place list" : ""}
                </span>
              )}
            </Field>
            <Field label="Approx Distance for this Trip">
              <input
                readOnly
                disabled
                value={approxKmText(tf.approxKm, tf.approxTripDistance, tf.tripCategory)}
                className={roClass}
              />
              {tf.approxKm && approxKmNote(tf.approxKmSource, tf.approxKmBy) && (
                <span className="mt-1 text-xs text-text-tertiary">{approxKmNote(tf.approxKmSource, tf.approxKmBy)}</span>
              )}
            </Field>
            {(tf.tripCategory === "RETURN TRIP" || isOutstation(tf.tripCategory)) && tf.returnOfTripId && (
              <Field label="Empty run before this trip">
                <input
                  readOnly
                  value={tf.emptyKmBefore !== "" && tf.emptyKmBefore != null ? `${Number(tf.emptyKmBefore).toLocaleString("en-IN")} KM` : "\u2014"}
                  className={roClass}
                />
                <span className="mt-1 text-xs text-text-tertiary">
                  {isOutstation(tf.tripCategory) ? "After" : "Return of"} {tf.returnOfTripCode || "the last trip"}{tf.returnOfDestination ? ` (ended at ${tf.returnOfDestination})` : ""}
                  {emptyKmNote(tf.emptyKmSource, tf.emptyKmBy) ? ` \u00b7 ${emptyKmNote(tf.emptyKmSource, tf.emptyKmBy)}` : ""}
                </span>
              </Field>
            )}
            {takesReturn(tf.tripCategory) && tf.noReturnConfirmedBy && (
              <Field label="Return Load">
                <input readOnly value="None \u2014 the truck came back empty" className={roClass} />
                <span className="mt-1 text-xs text-text-tertiary">
                  Confirmed by {tf.noReturnConfirmedBy}{tf.noReturnConfirmedAt ? ` on ${new Date(tf.noReturnConfirmedAt + (tf.noReturnConfirmedAt.endsWith("Z") ? "" : "Z")).toLocaleDateString("en-IN")}` : ""} when the truck&apos;s next Outstation trip was booked
                </span>
              </Field>
            )}
          </div>
        </section>

        {/* Shipping Information */}
        <section className="flex flex-col gap-4">
          <p className={sh}>Shipping Information</p>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Shipping Line">
              <input
                readOnly={readOnly} disabled={readOnly}
                value={tf.shippingLine ?? ""}
                onChange={(e) => updateTrip("shippingLine", e.target.value)}
                className={fc}
              />
            </Field>
            <Field label="Vessel Name">
              <input
                readOnly={readOnly} disabled={readOnly}
                value={tf.vesselName ?? ""}
                onChange={(e) => updateTrip("vesselName", e.target.value)}
                className={fc}
              />
            </Field>
          </div>
        </section>

        {/* Vehicle & Trip Assignment */}
        <section className="flex flex-col gap-4">
          <p className={sh}>Vehicle &amp; Trip Assignment</p>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Scheduled Trip Date">
              <DatePickerInput value={tf.scheduledDate ?? ""} disabled={readOnly} onChange={(v) => updateTrip("scheduledDate", v)} className={fc} clearable={false} />
            </Field>
            <Field label="Assigned Vehicle">
              {readOnly ? (
                <input readOnly disabled value={truckLabel} className={roClass} />
              ) : (
                <GlassCombobox
                  value={tf.vehicleId ?? ""}
                  onChange={(val) => updateTrip("vehicleId", val)}
                  options={withTripOwn(trucks.map((t) => ({ value: t.truckId, label: t.registrationNumber })), trip.vehicleId, truckLabel)}
                  placeholder="Type truck number to search…"
                />
              )}
            </Field>
            <Field label="Assigned Driver">
              {readOnly ? (
                <input readOnly disabled value={driverLabel} className={roClass} />
              ) : (
                <GlassCombobox
                  value={tf.driverId ?? ""}
                  onChange={(val) => updateTrip("driverId", val)}
                  options={withTripOwn(drivers.map((d) => ({ value: d.driverId, label: d.name })), trip.driverId, driverLabel)}
                  placeholder="Type driver name to search…"
                />
              )}
            </Field>
          </div>
        </section>

        {/* Payment & Advances */}
        <section className="flex flex-col gap-4">
          <p className={sh}>Payment &amp; Advances</p>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Bill To">
              {readOnly ? (
                <input readOnly disabled value={tf.billTo ?? ""} className={roClass} />
              ) : (
                <GlassSelect
                  value={tf.billTo ?? ""}
                  onChange={(val) => updateTrip("billTo", val as Trip["billTo"])}
                  options={[{ value: "", label: "Select bill to" }, ...TRIP_BILL_TO_OPTIONS.map((o) => ({ value: o, label: o }))]}
                />
              )}
            </Field>
            <Field label="Payment Type">
              {readOnly ? (
                <input readOnly disabled value={tf.paymentType ?? ""} className={roClass} />
              ) : (
                <GlassSelect
                  value={tf.paymentType ?? ""}
                  onChange={(val) => updateTrip("paymentType", val as Trip["paymentType"])}
                  options={[{ value: "", label: "Select payment type" }, ...PAYMENT_TYPE_OPTIONS.map((o) => ({ value: o, label: o }))]}
                />
              )}
            </Field>
            <Field label="Customer Cash Advance (₹)">
              <DecimalInput type="number" min="0"
                readOnly={readOnly} disabled={readOnly}
                value={tf.customerCashAdvance ?? ""}
                onChange={(e) => updateTrip("customerCashAdvance", e.target.value)}
                onWheel={(e) => e.currentTarget.blur()}
                className={fc}
              />
            </Field>
            <Field label="Customer Fuel Advance (₹)">
              <DecimalInput type="number" min="0"
                readOnly={readOnly} disabled={readOnly}
                value={tf.customerFuelAdvanceAmount ?? ""}
                onChange={(e) => updateTrip("customerFuelAdvanceAmount", e.target.value)}
                onWheel={(e) => e.currentTarget.blur()}
                className={fc}
              />
            </Field>
            <Field label="Customer Fuel Advance (Litres)">
              <DecimalInput type="number" min="0"
                readOnly={readOnly} disabled={readOnly}
                value={tf.customerFuelAdvanceLitres ?? ""}
                onChange={(e) => updateTrip("customerFuelAdvanceLitres", e.target.value)}
                onWheel={(e) => e.currentTarget.blur()}
                className={fc}
              />
            </Field>
          </div>
        </section>

        {/* Driver Compensation */}
        <section className="flex flex-col gap-4">
          <p className={sh}>Driver Compensation</p>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Driver Compensation Type">
              {readOnly ? (
                <input readOnly disabled value={tf.driverCompensationType ?? ""} className={roClass} />
              ) : (
                <GlassSelect
                  value={tf.driverCompensationType ?? ""}
                  onChange={handleCompensationTypeChange}
                  options={[{ value: "", label: "Select compensation type" }, ...DRIVER_COMPENSATION_TYPE_OPTIONS.map((o) => ({ value: o, label: o }))]}
                />
              )}
            </Field>
            <Field label="Driver Advance Payment Method">
              {readOnly ? (
                <input readOnly disabled value={tf.driverAdvancePaymentMethod ?? ""} className={roClass} />
              ) : (
                <GlassCombobox
                  value={tf.driverAdvancePaymentMethod ?? ""}
                  onChange={(val) => updateTrip("driverAdvancePaymentMethod", val as Trip["driverAdvancePaymentMethod"])}
                  placeholder="Select or type payment method"
                  options={DRIVER_ADVANCE_PAYMENT_METHOD_OPTIONS.map((o) => ({ value: o, label: o }))}
                />
              )}
            </Field>
                        <Field label="Driver Advance (₹)">
              <DecimalInput type="number"
                readOnly={readOnly} disabled={readOnly}
                value={tf.driverAdvance ?? ""}
                onChange={(e) => {
                  updateTrip("driverAdvance", e.target.value);
                  update("driverAdvance", e.target.value);
                }}
                onWheel={(e) => e.currentTarget.blur()}
                className={fc}
              />
            </Field>
            <Field label="Driver Batta Amount (₹)">
              <DecimalInput type="number"
                readOnly={readOnly} disabled={readOnly}
                value={tf.driverAdvanceAmount ?? ""}
                onChange={(e) => updateTrip("driverAdvanceAmount", e.target.value)}
                onWheel={(e) => e.currentTarget.blur()}
                className={fc}
              />
              {tf.tripCategory === "RETURN TRIP" && (
                <span className="mt-1 text-xs text-text-secondary">
                  {tf.isBattaApplicable
                    ? "Paid in salary: added to the driver’s Net Payable."
                    : "Already paid beforehand: recorded only, not added to Net Payable."}
                </span>
              )}
            </Field>
            {/* Set at Assign Trip; shown and changeable here too (2026-12-22). Return Trips only, like the server. */}
            {tf.tripCategory === "RETURN TRIP" && (
              <Field label="Is Batta Applicable" group>
                <div className={cn("relative flex w-fit rounded-full border border-separator-border bg-fill-2 p-1", readOnly && "opacity-80")}>
                  <span
                    className={`absolute top-1 bottom-1 left-1 w-20 rounded-full bg-background-primary-default shadow-sm transition-transform duration-200 ease-out ${
                      tf.isBattaApplicable ? "translate-x-20" : "translate-x-0"
                    }`}
                  />
                  {(["No", "Yes"] as const).map((label) => {
                    const value = label === "Yes";
                    const active = !!tf.isBattaApplicable === value;
                    return (
                      <button
                        key={label}
                        type="button"
                        disabled={readOnly}
                        aria-pressed={active}
                        onClick={() => updateTrip("isBattaApplicable", value)}
                        className={`relative z-10 w-20 rounded-full py-1.5 text-body-semibold transition-colors focus:outline-none disabled:cursor-not-allowed ${
                          active ? "text-accent-text" : "text-text-secondary"
                        }`}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
                <span className="mt-1 text-xs text-text-secondary">
                  A Return Load&rsquo;s batta is normally paid beforehand (No): recorded only, not added to
                  Net Payable. Set to &ldquo;Yes&rdquo; only if this driver still needs to be paid for it in salary.
                </span>
              </Field>
            )}
          </div>
        </section>

        {/* Transport Cost Details */}
        <section className="flex flex-col gap-4">
          <p className={sh}>Transport Cost Details</p>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {containerSpec === "OPEN LOAD CARGO" && (
              <Field label="Open Load Hire Type">
                <input readOnly disabled value={tf.openLoadHireType || "Ton Based"} className={roClass} />
              </Field>
            )}
            {containerSpec === "OPEN LOAD CARGO" && (tf.openLoadHireType === "Ton Based" || !tf.openLoadHireType) && (
              <Field label="Rate per Ton (₹)">
                <DecimalInput type="number" min="0"
                  readOnly={readOnly} disabled={readOnly}
                  value={tf.ratePerTon ?? ""}
                  onChange={(e) => {
                    const rate = e.target.value;
                    updateTrip("ratePerTon", rate);
                    const hire = parseFloat(tf.cargoWeight ?? "") * parseFloat(rate);
                    if (!isNaN(hire) && hire > 0) updateTrip("transportHireAmount", String(hire));
                  }}
                  onWheel={(e) => e.currentTarget.blur()}
                  className={fc}
                />
                {tf.cargoWeight && tf.ratePerTon && (
                  <p className="mt-1 text-xs text-text-tertiary">
                    {tf.cargoWeight} tons × ₹{tf.ratePerTon}/ton = ₹{(parseFloat(tf.cargoWeight) * parseFloat(tf.ratePerTon)).toLocaleString("en-IN")}
                  </p>
                )}
              </Field>
            )}
            <Field label="Transport Hire Amount (₹)">
              <DecimalInput type="number" min="0"
                readOnly={readOnly} disabled={readOnly}
                value={tf.transportHireAmount ?? ""}
                onChange={(e) => updateTrip("transportHireAmount", e.target.value)}
                onWheel={(e) => e.currentTarget.blur()}
                className={fc}
              />
            </Field>
            <Field label="Transport Crossing Amount (₹)">
              <DecimalInput type="number" min="0"
                readOnly={readOnly} disabled={readOnly}
                value={tf.transportCrossingAmount ?? ""}
                onChange={(e) => updateTrip("transportCrossingAmount", e.target.value)}
                onWheel={(e) => e.currentTarget.blur()}
                className={fc}
              />
            </Field>
          </div>
        </section>

        {/* Operational Notes */}
        <section className="flex flex-col gap-4">
          <p className={sh}>Operational Notes</p>
          <div className="grid grid-cols-1 gap-4">
            <Field label="Internal Remarks">
              <textarea
                readOnly={readOnly} disabled={readOnly}
                rows={3}
                value={tf.internalRemarks ?? ""}
                onChange={(e) => updateTrip("internalRemarks", e.target.value)}
                className={fc}
              />
            </Field>
            <Field label="Booking Instructions">
              <textarea
                readOnly={readOnly} disabled={readOnly}
                rows={3}
                value={tf.bookingInstructions ?? ""}
                onChange={(e) => updateTrip("bookingInstructions", e.target.value)}
                className={fc}
              />
            </Field>
          </div>
        </section>

        {/* ── Part 2: Closure Information (from Close Trip form — editable in edit mode) ── */}

        {/* Closure — Billing */}
        <section className="flex flex-col gap-4">
          <p className={sh}>Closure — Billing</p>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Trip Completed Date">
              <DatePickerInput
                value={form.tripCompletedDate}
                disabled={readOnly}
                clearable={false}
                onChange={(v) => update("tripCompletedDate", v)}
                className={fc}
              />
            </Field>
            <Field label="Movement Category (Closure)">
              {readOnly ? (
                <input readOnly disabled value={form.movementCategory} className={roClass} />
              ) : (
                <GlassSelect
                  value={form.movementCategory}
                  onChange={(val) => update("movementCategory", val)}
                  options={[
                    { value: "", label: "Select movement category" },
                    ...MOVEMENT_CATEGORY_OPTIONS.map((o) => ({ value: o, label: o })),
                  ]}
                />
              )}
            </Field>
            <Field label="Hire Amount (₹)">
              <DecimalInput type="number" min="0" step="0.01"
                value={form.hireAmount}
                readOnly={readOnly} disabled={readOnly}
                onChange={(e) => update("hireAmount", e.target.value)}
                onWheel={(e) => e.currentTarget.blur()}
                className={fc}
                placeholder="e.g. 32000"
              />
            </Field>
            <Field label="Transport Amount (₹)">
              <DecimalInput type="number" min="0" step="0.01"
                value={form.transportAmount}
                readOnly={readOnly} disabled={readOnly}
                onChange={(e) => update("transportAmount", e.target.value)}
                onWheel={(e) => e.currentTarget.blur()}
                className={fc}
                placeholder="e.g. 34000"
              />
            </Field>
            <Field label="Billing Amount (₹)">
              <DecimalInput type="number" min="0" step="0.01"
                value={form.billingAmount}
                readOnly={readOnly} disabled={readOnly}
                onChange={(e) => update("billingAmount", e.target.value)}
                onWheel={(e) => e.currentTarget.blur()}
                className={fc}
                placeholder="e.g. 36000"
              />
            </Field>
            <Field label="Customer Advance Amount (₹)">
              <DecimalInput type="number" min="0" step="0.01"
                value={form.advanceAmount}
                readOnly={readOnly} disabled={readOnly}
                onChange={(e) => update("advanceAmount", e.target.value)}
                onWheel={(e) => e.currentTarget.blur()}
                className={fc}
                placeholder="e.g. 5000"
              />
            </Field>
                        <Field label="Driver Advance (₹)">
              <DecimalInput type="number" min="0" step="0.01"
                value={form.driverAdvance}
                readOnly={readOnly} disabled={readOnly}
                onChange={(e) => {
                  update("driverAdvance", e.target.value);
                  updateTrip("driverAdvance", e.target.value);
                }}
                onWheel={(e) => e.currentTarget.blur()}
                className={fc}
                placeholder="e.g. 2000"
              />
            </Field>
            <Field label="Additional Driver Advance (₹)">
              <DecimalInput type="number" min="0" step="0.01"
                value={form.additionalDriverAdvance}
                readOnly={readOnly} disabled={readOnly}
                onChange={(e) => update("additionalDriverAdvance", e.target.value)}
                onWheel={(e) => e.currentTarget.blur()}
                className={fc}
                placeholder="e.g. 500"
              />
            </Field>
            <Field label="Bill To (Closure)">
              {readOnly ? (
                <input readOnly disabled value={form.billTo} className={roClass} />
              ) : (
                <GlassSelect
                  value={form.billTo}
                  onChange={(val) => update("billTo", val as BillTo)}
                  options={[
                    { value: "", label: "Select bill to" },
                    ...BILL_TO_OPTIONS.map((o) => ({ value: o, label: o })),
                  ]}
                />
              )}
            </Field>
          </div>
        </section>

        {/* Closure — Halt Information */}
        <section className="flex flex-col gap-4">
          <p className={sh}>Closure — Halt Information</p>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Company Halt Days (Driver)">
              <DecimalInput type="number" min="0"
                value={form.companyHaltDays}
                readOnly={readOnly} disabled={readOnly}
                onChange={(e) => update("companyHaltDays", e.target.value)}
                onWheel={(e) => e.currentTarget.blur()}
                className={fc}
                placeholder="0"
              />
            </Field>
            <Field label="Party Halt Days (Customer)">
              <DecimalInput type="number" min="0"
                value={form.partyHaltDays}
                readOnly={readOnly} disabled={readOnly}
                onChange={(e) => update("partyHaltDays", e.target.value)}
                onWheel={(e) => e.currentTarget.blur()}
                className={fc}
                placeholder="0"
              />
            </Field>
            {totalHaltDays > 0 && (
              <>
                <Field label="Halt Remarks" className="sm:col-span-2">
                  <textarea
                    rows={3}
                    value={form.haltRemarks}
                    readOnly={readOnly}
                    disabled={readOnly}
                    onChange={(e) => update("haltRemarks", e.target.value)}
                    className={fc}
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
                </div>
              </>
            )}
          </div>
        </section>

        <div className="flex justify-end gap-3 border-t border-separator-border pt-4">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-separator-border px-4 py-2 text-body-medium text-text-secondary hover:bg-fill-2"
          >
            {readOnly ? "Close" : "Cancel"}
          </button>
          {!readOnly && (
            <button
              type="submit"
              disabled={saving}
              className="rounded-lg bg-accent-solid px-5 py-2 text-body-semibold text-on-solid hover:bg-accent-solid-hover disabled:cursor-not-allowed disabled:opacity-60"
            >
              {saving ? "Saving…" : "Save Changes"}
            </button>
          )}
        </div>
      </form>
    </Dialog>
  );
}
