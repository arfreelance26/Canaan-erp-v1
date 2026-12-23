"use client";

import { useState, useEffect, useRef, type FormEvent } from "react";
import { Dialog } from "@/components/ui/Dialog";
import { GlassSelect } from "@/components/ui/GlassSelect";
import { Field, inputClass } from "@/components/ui/Field";
import { DatePickerInput } from "@/components/ui/DatePickerInput";
import type { Trip, PaymentType } from "@/types/trip";
import type { Driver } from "@/types/driver";
import type { Truck } from "@/types/truck";
import type { Branch } from "@/types/branch";
import type { Customer } from "@/types/customer";
import type { TripClosureData, BillTo } from "@/types/trip-closure";
import { branchesApi, customersApi, tripsApi } from "@/lib/api";
import { CONTAINER_REGEX, enforceContainerFormat, handleContainerKeyDown } from "@/lib/container-number";
import { confirmAction, showError } from "@/lib/feedback";
import { approxKmText, PAYMENT_TYPE_OPTIONS } from "@/lib/trip-data";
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
  onClose: () => void;
  onSubmit: (data: TripClosureData) => void;
};

export function CloseTripDialog({ open, trip, driver, truck, onClose, onSubmit }: CloseTripDialogProps) {
  const [form, setForm] = useState<TripClosureData>(emptyForm(""));
  const [branches, setBranches] = useState<Branch[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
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
    }
  }, [open, trip]);

  const draftKey = `erp_close_trip_draft_${trip?.id ?? "none"}`;
  useFormDraft(draftKey, open, form, setForm);

  function update<K extends keyof TripClosureData>(key: K, value: TripClosureData[K]) {
    setForm((prev) => ({ ...prev, [key]: value }));
  }

  // Payment Type — chosen here (it used to be on the Trip Form). Not asked on a
  // Shifting trip with no billing; always Credit for the Self/CGI customer or
  // Bill To = SELF/CGI (the backend applies the same rule).
  const billingApplies = !(trip?.tripCategory === "SHIFTING" && trip.isBillingApplicable === false);
  const isSelfCustomer = (() => {
    if (!trip || trip.useCustomCustomer) return false;
    const c = customers.find((x) => x.id === trip.customerId);
    const name = (c?.name ?? trip.shipperConsignee ?? "").trim().toLowerCase();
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
    } finally {
      setSubmitting(false);
    }
    clearFormDraft(draftKey);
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
  const truckBranch = branches.find((b) => b.name === truck?.branchRegisteredTo);
  const haltRates = haltRatesFor(truckBranch, form.containerType);
  const halt = computeHaltPay(haltRates, Number(form.companyHaltDays || 0), Number(form.partyHaltDays || 0));
  const totalHaltDays = halt.companyDays + halt.partyDays;
  // Days entered but no fee to price them — say so instead of quietly paying ₹0.
  const haltWarnings: string[] = [];
  if (totalHaltDays > 0) {
    if (!truckBranch) {
      haltWarnings.push(`This truck's branch${truck?.branchRegisteredTo ? ` "${truck.branchRegisteredTo}"` : ""} wasn't found, so no halt fees could be applied.`);
    } else {
      if (halt.companyDays > 0 && !haltRates.companyRateSet)
        haltWarnings.push(`No Company Halt Fee is set for ${haltRates.sizeLabel} in ${truckBranch.name}.`);
      if (halt.partyDays > 0 && !haltRates.partyRateSet)
        haltWarnings.push(`No Customer Halt Fee is set for ${haltRates.sizeLabel} in ${truckBranch.name}.`);
    }
  }

  if (!trip) return null;

  return (
    <Dialog open={open} onClose={onClose} title="Close Trip" className="max-w-4xl" tour="close-trip">
      <form onSubmit={handleSubmit} className="flex flex-col gap-6">

        {/* 1. Shipment Information */}
        <section className="flex flex-col gap-5">
          <p className={sectionHeadingClass}>1. Shipment Information</p>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
            <Field label="Booking No">
              <input readOnly disabled value={form.bookingNo} className={readonlyClass} />
            </Field>
            {/* Container trips: checked in its own card below. Open Load: its Cargo Reference. */}
            {!hasContainer && (
              <Field label="Container No">
                <input readOnly disabled value={form.containerNo} className={readonlyClass} />
              </Field>
            )}
            <Field label="Release Order No">
              <input readOnly disabled value={form.releaseOrderNo} className={readonlyClass} />
            </Field>
            <Field label="Container Type">
              <input readOnly disabled value={form.containerType} className={readonlyClass} />
            </Field>
            <Field label="Line">
              <input readOnly disabled value={form.line} className={readonlyClass} />
            </Field>
            <Field label="Load Type">
              <input readOnly disabled value={form.loadType} className={readonlyClass} />
            </Field>
            <Field label="Movement Category">
              <input readOnly disabled value={form.movementCategory} className={readonlyClass} />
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

        {/* 2. Assignment */}
        <section className="flex flex-col gap-5">
          <p className={sectionHeadingClass}>2. Assignment</p>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-3">
            <Field label="Vehicle">
              <input
                readOnly
                disabled
                value={trip.truckRegistration ?? (truck ? `${truck.registrationNumber} (${form.vehicleId})` : form.vehicleId)}
                className={readonlyClass}
              />
            </Field>
            <Field label="Driver">
              <input
                readOnly
                disabled
                value={trip.driverName ?? driver?.name ?? form.driverId}
                className={readonlyClass}
              />
            </Field>
            <Field label="Date">
              <input
                readOnly
                disabled
                value={form.assignmentDate ? form.assignmentDate.split("-").reverse().join("-") : ""}
                className={readonlyClass}
              />
            </Field>
          </div>
        </section>

        {/* 3. Route */}
        <section className="flex flex-col gap-5">
          <p className={sectionHeadingClass}>3. Route</p>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-3">
            <Field label="From">
              <input readOnly disabled value={form.fromLocation} className={readonlyClass} />
            </Field>
            <Field label="To">
              <input readOnly disabled value={form.toLocation} className={readonlyClass} />
            </Field>
            <Field label="Approx Distance">
              <input
                readOnly
                disabled
                value={approxKmText(trip.approxKm, trip.approxTripDistance, trip.tripCategory)}
                className={readonlyClass}
              />
            </Field>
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

        {/* 4. Billing */}
        <section className="flex flex-col gap-5">
          <p className={sectionHeadingClass}>4. Billing</p>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
            {/* The advance first: what the office gave beside what the driver reported (user, 2026-12-20). */}
            <Field label="Driver Advance (₹)">
              <DecimalInput type="number"
                value={form.driverAdvance}
                readOnly
                disabled
                className={readonlyClass}
              />
            </Field>
            {/* What the driver typed in the driver app; shown only when he did. */}
            {(trip?.driverReceivedAdvance != null || trip?.driverEndAdvance != null) && (
              <Field label="Advance Reported by Driver (₹)">
                <DriverReportedAdvance
                  received={trip?.driverReceivedAdvance}
                  endAdvance={trip?.driverEndAdvance}
                  driverAdvance={form.driverAdvance}
                  additionalAdvance={form.additionalDriverAdvance}
                  inputClassName={readonlyClass}
                />
              </Field>
            )}
            <Field label="Hire Amount (₹)">
              <input readOnly disabled value={form.hireAmount} className={readonlyClass} />
            </Field>
            <Field label="Transport Amount (₹)">
              <input readOnly disabled value={form.transportAmount} className={readonlyClass} />
            </Field>
            <Field label="Customer Advance Amount (₹)">
              <input readOnly disabled value={form.advanceAmount} className={readonlyClass} />
            </Field>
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
            <Field label="Bill To">
              <input readOnly disabled value={form.billTo} className={readonlyClass} />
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
          </div>
        </section>

        {/* 5. Halt Information */}
        <section className="flex flex-col gap-5">
          <p className={sectionHeadingClass}>5. Halt Information</p>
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
            onClick={() => { clearFormDraft(draftKey); onClose(); }}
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
