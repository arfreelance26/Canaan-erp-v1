"use client";
import { approxKmText, cargoLabel } from "@/lib/trip-data";

import { useState, useEffect } from "react";
import dynamic from "next/dynamic";
import { Dialog } from "@/components/ui/Dialog";
import type { Trip } from "@/types/trip";
import type { TripClosureData } from "@/types/trip-closure";
import type { TripSheetData } from "@/types/trip-sheet";
import type { Customer } from "@/types/customer";
import { n, calcTripExpenses } from "@/types/trip-sheet";
import { haltPayFromClosure } from "@/lib/halt-pay";
import { BattaPricingPanel } from "@/components/trips/BattaPricingPanel";
import { TripRecordButton } from "@/components/trips/TripRecordButton";
import { SheetPhotosPanel, SheetPhotosToggle, useTripPapers, type SheetPage } from "@/components/trips/SheetPhotosPanel";
import { AddToCalculator } from "@/components/ui/AddToCalculator";
import { containerRef as containerRefOf } from "@/lib/trip-search";
import { maintenanceRequestsApi, tripsApi, type InTripRepairStatus, type InTripRepairSoFar, type TripPricingCheck } from "@/lib/api";
import { prompt, showError, showSuccess } from "@/lib/feedback";
import { useWebSocketEvent } from "@/hooks/useWebSocketEvent";
import { formatDate, formatDateTime } from "@/lib/format-date";

import { RiCheckLine as OkIcon, RiCloseLine as NoIcon, RiErrorWarningLine as WarnIcon } from "@remixicon/react";

const FileViewer = dynamic(() => import("@/components/ui/FileViewer").then((m) => m.FileViewer));
const DRIVER_BATTA = "Driver Batta";
export type InvoiceHint = { label: string; value: number };
export const INVOICE_HINTS_KEY = (tripId: string) => `erp_invoice_hints_${tripId}`;

type VerifyTripDialogProps = {
  open: boolean;
  trip: Trip | null;
  closure: TripClosureData | undefined;
  sheet: TripSheetData | undefined;
  customer?: Customer;
  readOnly?: boolean;
  onClose: () => void;
  onViewSheet: () => void;
  onEditSheet: () => void;
  onViewBookingSheet: () => void;
  onEditBookingSheet: () => void;
  /** inTripOk: the in-trip repairs (marked complete) were ticked — verify them with the trip. */
  onConfirm: (inTripOk: boolean) => void;
  onReject: (reason: string) => void;
  /** Driver Batta marked wrong: save the corrected amount on the trip sheet. True when saved. */
  onSaveDriverBatta?: (amount: string) => Promise<boolean>;
};

function SectionCard({ title, accent, children }: { title: string; accent: string; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border border-separator-border bg-background-primary-default shadow-sm overflow-hidden">
      <div className={`flex items-center gap-2.5 border-b border-separator-border px-4 py-2.5 ${accent}`}>
        <p className="text-caption-2-semibold text-current opacity-70 dark:opacity-100">{title}</p>
      </div>
      <div className="px-4 py-2">{children}</div>
    </section>
  );
}

function Row({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex items-start justify-between gap-6 py-1.5 text-sm border-b border-separator-border last:border-0">
      <span className="shrink-0 text-text-tertiary font-medium">{label}</span>
      <span className={`text-right text-text-primary ${mono ? "font-mono text-caption-1-semibold" : ""}`}>
        {value || <span className="text-text-tertiary font-normal">—</span>}
      </span>
    </div>
  );
}

export function VerifyTripDialog({
  open, trip, closure, sheet, customer, readOnly = false,
  onClose, onViewSheet, onEditSheet, onViewBookingSheet, onEditBookingSheet, onConfirm, onReject, onSaveDriverBatta,
}: VerifyTripDialogProps) {
  const [markedLabels, setMarkedLabels] = useState<Set<string>>(new Set());
  const [expenseMarks, setExpenseMarks] = useState<Record<string, "tick" | "untick">>({});
  const [rejectionReason, setRejectionReason] = useState("");
  const [directReject, setDirectReject] = useState(false);
  // Driver Batta marked wrong → corrected here instead of rejecting the trip.
  const [battaDraft, setBattaDraft] = useState("");
  const [battaSaving, setBattaSaving] = useState(false);
  // In-trip repairs Maintenance recorded on this trip: checked here, with the trip.
  const [inTrip, setInTrip] = useState<{ status: InTripRepairStatus | null; repairs: InTripRepairSoFar[] } | null>(null);
  const [inTripTicked, setInTripTicked] = useState(false);
  const [inTripSending, setInTripSending] = useState(false);
  const [inTripKey, setInTripKey] = useState(0);
  // New customer / new route / no Final Customer Pricing: a small alert at the top (information only).
  const [priceCheck, setPriceCheck] = useState<TripPricingCheck | null>(null);
  // The trip papers photographed with Snap To Fill, beside this window to check
  // the bills against the amounts (view only).
  const { pages: paperPages, loading: papersLoading } = useTripPapers(open, trip?.id);
  const [papersOpen, setPapersOpen] = useState(false);
  const [fullPage, setFullPage] = useState<SheetPage | null>(null);
  useEffect(() => { if (!open) setPapersOpen(false); }, [open]);

  useEffect(() => {
    if (!open || !trip) return;
    let live = true;
    setPriceCheck(null);
    tripsApi.pricingCheck(trip.id)
      .then((r) => { if (live) setPriceCheck(r); })
      .catch(() => {});   // Couldn't load: no alert; nothing else depends on it.
    return () => { live = false; };
  }, [open, trip?.id, trip?.customerId, trip?.customerDestinationId]);

  useEffect(() => {
    if (!open || !trip) return;
    let live = true;
    Promise.all([maintenanceRequestsApi.inTripStatus([trip.id]), maintenanceRequestsApi.tripRepairs(trip.id)])
      .then(([st, reps]) => {
        if (!live) return;
        const status = st[0] ?? null;
        setInTrip({ status, repairs: reps.filter((r) => r.status !== "Rejected") });
        if (status?.status !== "complete") setInTripTicked(false);
      })
      // Couldn't load: shown as unknown; the server still checks on Confirm.
      .catch(() => { if (live) setInTrip({ status: null, repairs: [] }); });
    return () => { live = false; };
  }, [open, trip?.id, inTripKey]);
  useWebSocketEvent("trip_updated", (p) => { if (open && trip && String(p.id) === trip.id) setInTripKey((k) => k + 1); });

  useEffect(() => {
    if (!trip) return;
    try {
      const saved = localStorage.getItem(INVOICE_HINTS_KEY(trip.id));
      if (saved) {
        const arr: InvoiceHint[] = JSON.parse(saved);
        setMarkedLabels(new Set(arr.map((e) => e.label)));
      } else {
        setMarkedLabels(new Set());
      }
    } catch {}
  }, [trip?.id, open]);

  useEffect(() => {
    if (!open) {
      setExpenseMarks({});
      setRejectionReason("");
      setDirectReject(false);
      setBattaDraft("");
      setInTrip(null);
      setInTripTicked(false);
    }
  }, [open]);

  function setExpenseMark(label: string, mark: "tick" | "untick") {
    setExpenseMarks((prev) => {
      if (prev[label] === mark) {
        const next = { ...prev };
        delete next[label];
        return next;
      }
      return { ...prev, [label]: mark };
    });
  }

  if (!trip) return null;

  const fmt = (v: number) =>
    `₹${v.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  // Hire comes from the live trip (source of truth). The trip-sheet snapshot can be
  // stale if the booking hire was edited after the sheet was saved, so only fall back
  // to it when the trip has no hire recorded.
  const hireAmount    = trip.transportHireAmount ? n(trip.transportHireAmount) : (sheet ? n(sheet.hireAmount) : 0);
  // Company halt pay only (a trip expense) — each part saved at its own rate.
  const haltSaved     = haltPayFromClosure(closure);
  const compHD        = haltSaved.companyDays;
  const haltPay       = haltSaved.companyPay;

  const majorRepairsTotal = sheet
    ? (sheet.majorRepairs || []).reduce((sum, r) => sum + n(r.cost), 0)
    : 0;

  const expenses: { label: string; value: number; note?: string }[] = sheet
    ? [
        { label: DRIVER_BATTA,             value: n(sheet.driverPay) },
        { label: "Halt Pay (Company)",      value: haltPay,                      note: compHD > 0 ? `${compHD} day${compHD > 1 ? "s" : ""}` : undefined },
        { label: "Port Pass Expense",       value: n(sheet.portPassExpense) },
        { label: "Weight Sheet Expense",    value: n(sheet.weightSheetExpense) },
        { label: "Mamol Expense",           value: n(sheet.mamolExpense) },
        { label: "Claimable Mamol Expense", value: n(sheet.claimableMamolExpense) },
        { label: "Traffic / RTO / Police",  value: n(sheet.trafficRtoExpense) },
        { label: "Lift On / Off",           value: n(sheet.liftOnOffExpense) },
        { label: "Crane Operator",          value: n(sheet.craneOperatorExpense) },
        { label: "Parking",                 value: n(sheet.parkingExpense) },
        { label: "Toll Charges",            value: n(sheet.tollCharges) },
        { label: "Other Expenses",          value: n(sheet.otherExpenses) },
      ]
    : [];

  const totalExpense  = calcTripExpenses(sheet ?? {} as TripSheetData) + haltPay;
  const markedCount   = markedLabels.size;

  // Verification logic — only non-zero expenses need to be ticked or unticked
  const nonZeroExpenses = expenses.filter((e) => e.value > 0);
  const verifiedCount   = nonZeroExpenses.filter((e) => expenseMarks[e.label] !== undefined).length;
  const allMarked       = nonZeroExpenses.length === 0 || nonZeroExpenses.every((e) => expenseMarks[e.label] !== undefined);
  // A Driver Batta marked wrong is corrected (Edit), not rejected: the decision waits for it.
  const battaWrong      = expenseMarks[DRIVER_BATTA] === "untick";
  const anyUnticked     = nonZeroExpenses.some((e) => e.label !== DRIVER_BATTA && expenseMarks[e.label] === "untick");
  // In-trip repairs: what holds up Confirm Verification (soft: "not checked" only warns).
  const inTripState = inTrip?.status?.status ?? null;
  const inTripHold: string | null =
    readOnly ? null
    : inTrip === null ? "Checking this trip's in-trip repairs…"
    : inTripState === "repairs" ? "Maintenance is still entering this trip's in-trip repairs. You can confirm once they mark them complete."
    : inTripState === "returned" ? "In-trip repairs sent back to Maintenance — waiting for the corrected version."
    : inTripState === "complete" && !inTripTicked ? "Check the In-Trip Repairs above (tick or cross) to continue."
    : null;
  const autoDecision: "approve" | "reject" | null =
    allMarked ? (anyUnticked ? "reject" : battaWrong || inTripHold ? null : "approve") : null;

  async function sendBackInTrip() {
    if (!trip || inTripSending) return;
    const reason = await prompt({
      title: `Send ${trip.tripId}'s in-trip repairs back?`,
      description: "They go back to Maintenance to fix. You can verify the trip once they send them again.",
      inputLabel: "Reason",
      required: true,
      confirmLabel: "Send Back",
      tone: "danger",
    });
    if (!reason?.trim()) return;
    setInTripSending(true);
    try {
      await maintenanceRequestsApi.returnInTripSet(trip.id, reason.trim());
      setInTripTicked(false);
      setInTripKey((k) => k + 1);
      showSuccess("In-trip repairs sent back to Maintenance.");
    } catch (err) {
      showError(err instanceof Error ? err.message : "Couldn't send the in-trip repairs back.");
    } finally {
      setInTripSending(false);
    }
  }

  async function saveBatta() {
    if (!onSaveDriverBatta || battaSaving) return;
    const amount = battaDraft.trim();
    if (amount === "" || Number.isNaN(Number(amount)) || Number(amount) < 0) return;
    setBattaSaving(true);
    try {
      if (await onSaveDriverBatta(amount)) {
        setExpenseMarks((prev) => ({ ...prev, [DRIVER_BATTA]: "tick" }));   // corrected = checked
        setBattaDraft("");
      }
    } finally {
      setBattaSaving(false);
    }
  }

  function toggleMark(label: string, value: number) {
    const next = new Set(markedLabels);
    if (next.has(label)) { next.delete(label); } else { next.add(label); }
    setMarkedLabels(next);
    const marked = expenses.filter((e) => next.has(e.label));
    localStorage.setItem(
      INVOICE_HINTS_KEY(trip!.id),
      JSON.stringify(marked.map(({ label: l, value: v }) => ({ label: l, value: v }))),
    );
  }

  // One expense row: amount, the tick / cross to verify it, its colour once marked.
  // Driver Batta is drawn in Driver Settlement; the rest in Trip Expenses.
  function expenseRow({ label, value, note }: { label: string; value: number; note?: string }, idx: number) {
      const invMarked  = markedLabels.has(label);
      const verifyMark = expenseMarks[label];
      const isZero     = value === 0;
      const rowBg = verifyMark === "tick"
        ? "!bg-success-surface/60"
        : verifyMark === "untick"
        ? "!bg-danger-surface/60"
        : invMarked
        ? "!bg-purple-surface/70"
        : idx % 2 === 0 ? "bg-background-primary-default" : "bg-fill-1";
      return (
        <div
          key={label}
          className={[
            "flex items-center justify-between px-3.5 py-2.5 text-sm transition-colors",
            rowBg,
            idx !== 0 ? "border-t border-separator-border" : "",
          ].join(" ")}
        >
          <span className={`flex items-center gap-1.5 min-w-0 ${isZero ? "text-text-tertiary " : "text-text-secondary "}`}>
            {invMarked && !verifyMark && (
              <span className="h-1.5 w-1.5 rounded-full bg-purple-solid shrink-0" />
            )}
            {verifyMark === "tick" && (
              <span className="h-1.5 w-1.5 rounded-full bg-success-solid shrink-0" />
            )}
            {verifyMark === "untick" && (
              <span className="h-1.5 w-1.5 rounded-full bg-danger-solid shrink-0" />
            )}
            {label}
            {note && <span className="text-caption-1-regular text-text-tertiary">({note})</span>}
          </span>
          <span className="flex items-center gap-2 shrink-0 ml-3">
            <AddToCalculator value={value} label={label} className={isZero ? "text-text-tertiary text-sm" : "text-text-primary text-body-semibold"}>
              {fmt(value)}
            </AddToCalculator>

            {/* Tick / cross verification buttons — only on non-zero expenses in edit mode */}
            {!isZero && !readOnly && (
              <span className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setExpenseMark(label, "tick")}
                  title="Mark as correct"
                  className={[
                    "flex h-6 w-6 items-center justify-center rounded-full border-2 text-caption-1-semibold transition",
                    verifyMark === "tick"
                      ? "border-success-solid bg-success-solid text-on-solid shadow-sm"
                      : "border-separator-border bg-background-primary-default text-text-tertiary hover:border-success-border-strong hover:text-success-text",
                  ].join(" ")}
                >
                  <OkIcon className="size-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setExpenseMark(label, "untick")}
                  title="Mark as incorrect"
                  className={[
                    "flex h-6 w-6 items-center justify-center rounded-full border-2 text-caption-1-semibold transition",
                    verifyMark === "untick"
                      ? "border-danger-solid bg-danger-solid text-on-solid shadow-sm"
                      : "border-separator-border bg-background-primary-default text-text-tertiary hover:border-danger-border-strong hover:text-danger-text",
                  ].join(" ")}
                >
                  <NoIcon className="size-3.5" />
                </button>
              </span>
            )}

          </span>
        </div>
      );
  }

  // Driver Batta marked wrong → the correction, shown under the Driver Batta row.
  let battaFix: React.ReactNode = null;
  if (battaWrong && !readOnly && onSaveDriverBatta && sheet) {
    const current = n(sheet.driverPay);
    const draft = battaDraft.trim();
    const valid = draft !== "" && !Number.isNaN(Number(draft)) && Number(draft) >= 0;
    const diff = valid ? Number(draft) - current : 0;
    battaFix = (
      <>
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
            <p className="text-caption-1-semibold text-danger-text">Correct the Driver Batta</p>
            <p className="text-caption-1-medium text-text-tertiary">
              Now on the sheet: <span className="font-semibold text-text-secondary">{fmt(current)}</span>
            </p>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <div className="flex h-9 min-w-[150px] flex-1 items-center overflow-hidden rounded-lg border border-border-button-default bg-background-primary-default focus-within:border-accent-border-strong focus-within:ring-2 focus-within:ring-accent-border">
              <span className="flex h-full items-center border-r border-separator-border bg-fill-1 px-2.5 text-body-semibold text-text-tertiary">₹</span>
              <input
                type="number"
                min={0}
                step="0.01"
                inputMode="decimal"
                autoFocus
                aria-label="Correct Driver Batta"
                value={battaDraft}
                placeholder={current.toFixed(2)}
                onChange={(e) => setBattaDraft(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); saveBatta(); } }}
                className="h-full w-full min-w-0 bg-transparent px-2.5 text-body-semibold tabular-nums text-text-primary outline-none"
              />
            </div>
            <button
              type="button"
              onClick={saveBatta}
              disabled={battaSaving || !valid || diff === 0}
              className="h-9 rounded-lg bg-accent-solid px-4 text-caption-1-semibold text-on-solid shadow-sm transition-colors hover:bg-accent-solid-hover disabled:opacity-40"
            >
              {battaSaving ? "Saving…" : "Save"}
            </button>
            <button
              type="button"
              onClick={() => { setBattaDraft(""); setExpenseMark(DRIVER_BATTA, "untick"); }}
              disabled={battaSaving}
              className="h-9 rounded-lg px-3 text-caption-1-semibold text-text-secondary transition-colors hover:bg-fill-2 disabled:opacity-40"
            >
              Cancel
            </button>
          </div>
          <p className="mt-2 text-caption-1-regular text-text-tertiary">
            {valid && diff !== 0 ? (
              <>
                {fmt(current)} → <span className="font-semibold text-text-primary">{fmt(Number(draft))}</span>{" "}
                <span className={diff > 0 ? "font-semibold text-danger-text" : "font-semibold text-success-text"}>
                  ({diff > 0 ? "+" : "−"}{fmt(Math.abs(diff))})
                </span>
              </>
            ) : valid && diff === 0 ? (
              "Same as now. Enter a different amount."
            ) : (
              "Saved on the trip sheet and logged in its Edit History."
            )}
          </p>
      </>
    );
  }

  // Driver Batta marked wrong → the route's pricing and the batta the usual rule
  // gives, in a panel to the right of this window (desktop only). "Use this" fills
  // the correction box.
  const battaPanel = battaWrong && !readOnly && sheet ? (
    <BattaPricingPanel
      trip={trip}
      customerName={customer?.name ?? trip.customCustomerName ?? ""}
      currentBatta={n(sheet.driverPay)}
      onUse={(amount) => setBattaDraft(String(amount))}
    />
  ) : undefined;

  const isShifting  = trip.tripCategory === "SHIFTING";
  const isToBePaid  = trip.paymentType === "To Be Paid";
  const autoWaives  = isShifting || isToBePaid;

  const containerRef = containerRefOf(trip);

  // The alert's lines: only the ones that apply.
  const priceAlerts: string[] = [];
  if (priceCheck?.oneOff) {
    priceAlerts.push("One-off customer (typed in, not from Our Customers): no route or Final Customer Pricing to check.");
  } else if (priceCheck) {
    if (priceCheck.customerNew) {
      priceAlerts.push(`New customer: ${priceCheck.customerName ?? "this customer"} was added on ${formatDate(priceCheck.customerAddedOn)}.`);
    }
    if (!priceCheck.routeLinked) {
      priceAlerts.push("Route not linked: this trip isn't tied to one of the customer's routes, so its pricing can't be matched for sure.");
    } else if (priceCheck.routeNew) {
      const route = priceCheck.routeName ?? trip.destination;
      priceAlerts.push(priceCheck.firstTripOnRoute
        ? `New route: this is the first trip on ${route} for this customer.`
        : `New route: ${route} was added on ${formatDate(priceCheck.routeAddedOn)}.`);
    }
    if (priceCheck.hasFinalPricing === false || (!priceCheck.routeLinked && !priceCheck.hasFinalPricing)) {
      priceAlerts.push("No Final Customer Pricing for this route. Add it in Our Customers → Final Customer Pricing (For Accounts).");
    }
  }

  return (
    <>
    <Dialog open={open} onClose={onClose} title={`Verify Trip — ${trip.tripId}`} className="max-w-4xl" tour={readOnly ? undefined : "verify-trip"} calculator
      headerRight={
        <div className="flex items-center gap-1">
          {open && <TripRecordButton tripDbId={trip.id} tripCode={trip.tripId} version={paperPages.map((p) => p.key + p.kind).join()} />}
          {paperPages.length > 0 && (
            <SheetPhotosToggle open={papersOpen} onOpenChange={setPapersOpen} count={paperPages.length}
              onSmallScreen={() => setFullPage(paperPages[0])} />
          )}
        </div>
      }
      sidePanel={papersOpen ? (
        <SheetPhotosPanel pages={paperPages} loading={papersLoading} readOnly onClose={() => setPapersOpen(false)} onFullScreen={setFullPage} />
      ) : battaPanel}>
      <div className="flex flex-col gap-4">

        {/* Status banner */}
        {readOnly ? (
          <div className="flex items-center gap-3 rounded-xl bg-success-surface border border-success-border px-4 py-3">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-success-surface-strong text-success-text">
              <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
            </span>
            <div>
              <p className="text-body-semibold text-text-primary">Trip Verified</p>
              <p className="text-xs text-text-secondary">This trip has been verified. All details are read-only.</p>
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-3 rounded-xl bg-accent-surface border border-accent-border px-4 py-3">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent-surface-strong text-accent-text">
              <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
              </svg>
            </span>
            <div>
              <p className="text-body-semibold text-text-primary">Trip sheet pending verification</p>
              <p className="text-xs text-text-secondary">Uploaded by Commercial Manager · Review all details before confirming.</p>
            </div>
          </div>
        )}

        {/* New customer / new route / no Final Customer Pricing — information only, never blocks. */}
        {priceAlerts.length > 0 && (
          <div role="status" className="flex gap-3 rounded-xl border border-warning-border bg-warning-surface px-4 py-3">
            <WarnIcon className="mt-0.5 size-4 shrink-0 text-warning-text" aria-hidden />
            <ul className="flex flex-col gap-1 text-caption-1-medium text-warning-text">
              {priceAlerts.map((line) => <li key={line}>{line}</li>)}
            </ul>
          </div>
        )}

        {/* Trip Identification */}
        <SectionCard title="Trip Identification" accent="bg-fill-1 text-text-secondary">
          <Row label="Trip ID"                value={trip.tripId} mono />
          <Row label="Booking Reference"      value={trip.bookingReferenceNo} mono />
          <Row label="Customer"               value={customer?.name ?? ""} />
          <Row label="Container Reference"    value={containerRef} />
          <Row label="Origin → Destination"   value={`${trip.origin} → ${trip.destination}`} />
          <Row label="Approx Distance"        value={approxKmText(trip.approxKm, trip.approxTripDistance, trip.tripCategory) === "—" ? "" : approxKmText(trip.approxKm, trip.approxTripDistance, trip.tripCategory)} />
          <Row label="Cargo Classification"   value={cargoLabel(trip.cargoClassification)} />
          <Row label="Container Specification" value={trip.containerSpecification} />
          <Row label="Driver Name"             value={trip.driverName ?? ""} />
          <Row label="Booking Date"            value={trip.bookingCreatedDate
            ? new Date(trip.bookingCreatedDate).toLocaleDateString("en-GB", { day: "2-digit", month: "2-digit", year: "numeric" }).replace(/\//g, "-")
            : ""} />
        </SectionCard>

        {/* Trip Closure */}
        <SectionCard title="Trip Closure" accent="bg-purple-surface text-purple-text">
          <Row label="Bill To"             value={closure?.billTo ?? ""} />
          <Row label="Trip Completed Date" value={closure?.tripCompletedDate ?? ""} />
          <Row label="Hire Amount"         value={closure ? fmt(Number(closure.hireAmount)) : ""} />
          <Row label="Transport Amount"    value={closure?.transportAmount ? fmt(Number(closure.transportAmount)) : ""} />
          <Row label="Advance Amount"      value={closure ? fmt(Number(closure.advanceAmount)) : ""} />
          <Row label="Payment Type"        value={trip.paymentType ?? ""} />
          <Row label="Company Halt Days"   value={closure?.companyHaltDays ?? ""} />
          <Row label="Party Halt Days"     value={closure?.partyHaltDays ?? ""} />
          <Row label="Halt Remarks"        value={closure?.haltRemarks ?? ""} />
        </SectionCard>

        {/* Trip Sheet */}
        <SectionCard title="Trip Sheet" accent="bg-accent-surface text-accent-text">
          <Row label="Trip Category"            value={sheet?.tripType ?? ""} />
          <Row label="Route"                    value={sheet ? `${sheet.from} → ${sheet.to}` : ""} />
          <Row label="Start km"                 value={sheet?.startKm ?? ""} />
          <Row label="End km"                   value={sheet?.endKm ?? ""} />
          <Row label="Total km"                 value={sheet?.totalKm ? `${sheet.totalKm} km` : ""} />
          {sheet?.kmVarianceRemark && (
            <div className="rounded-lg border border-warning-border bg-warning-surface px-3 py-2.5">
              <p className="text-caption-2-semibold text-warning-text">KM Variance Remark</p>
              <p className="mt-1 text-xs text-warning-text-strong">{sheet.kmVarianceRemark}</p>
            </div>
          )}
          <Row label="Driver Compensation Type" value={sheet?.driverCompensationType ?? ""} />
          <Row label="Driver Advance (Assigned)"   value={trip.driverAdvance ? fmt(Number(trip.driverAdvance)) : ""} />
          {trip.initialDisbursedAdvance && trip.initialDisbursedAdvance !== "0" && (
            <div className="flex items-start justify-between gap-6 py-1.5 text-sm border-b border-separator-border">
              <span className="shrink-0 text-text-tertiary font-medium">Initial Disbursed Advance</span>
              <div className="text-right">
                <span className="font-semibold text-text-primary">
                  {fmt(Number(trip.initialDisbursedAdvance))}
                </span>
                <p className="text-xs text-text-tertiary mt-0.5">
                  Actual amount given to driver (used for balance)
                </p>
              </div>
            </div>
          )}
          <Row label="Additional Driver Advance (₹)" value={sheet?.additionalDriverAdvance ? fmt(n(sheet.additionalDriverAdvance)) : ""} />
          <Row label="Advance Paid to Driver (Sheet)"   value={sheet ? fmt(n(sheet.driverAdvanceAmount)) : ""} />
          <Row label="Driver Balance"           value={sheet ? fmt(n(sheet.driverBalance)) : ""} />
          <div className="mt-2 mb-1 flex items-center justify-between rounded-lg bg-accent-solid px-4 py-2.5">
            <span className="text-body-semibold text-on-solid/80">Hire Amount</span>
            <span className="text-headline-semibold text-on-solid">{fmt(hireAmount)}</span>
          </div>
        </SectionCard>

        {/* Driver Settlement — what is settled with the driver for this trip. Driver Batta is
            verified here (it still counts in the Total Trip Expense below). */}
        <SectionCard title="Driver Settlement" accent="bg-teal-surface text-teal-text">
          {sheet ? (
            <div className="py-1">
              <div className="rounded-xl border border-separator-border overflow-hidden shadow-sm">
                {expenses.filter((e) => e.label === DRIVER_BATTA).map((e, idx) => expenseRow(e, idx))}
              </div>
              {/* Marked wrong → correct it here; the trip doesn't have to be rejected. */}
              {battaFix && <div className="mt-2 rounded-xl border border-danger-border bg-danger-surface/50 p-3">{battaFix}</div>}
            </div>
          ) : (
            <p className="py-4 text-center text-sm text-text-tertiary">No trip sheet available yet.</p>
          )}
        </SectionCard>

        {/* Trip Expenses */}
        <SectionCard
          title="Trip Expenses"
          accent="bg-success-surface text-success-text"
        >
          {sheet ? (
            <div className="flex flex-col gap-2 py-1">
              {/* Verification progress */}
              <div className="flex items-center justify-between mb-1">
                <div className="flex items-center gap-2">
                  {!allMarked && (
                    <p className="text-xs text-text-secondary">
                      Verify each expense below — <span className="font-semibold text-text-primary">{verifiedCount}/{nonZeroExpenses.length}</span> done
                    </p>
                  )}
                  {/* Only the Driver Batta is wrong: it's corrected in Driver Settlement, no rejection needed. */}
                  {allMarked && !anyUnticked && battaWrong && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-warning-surface-strong px-2.5 py-0.5 text-caption-2-semibold text-warning-text">
                      <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}><path strokeLinecap="round" strokeLinejoin="round" d="M12 9v4m0 4h.01" /></svg>
                      Driver Batta needs correcting — see Driver Settlement
                    </span>
                  )}
                  {allMarked && !anyUnticked && !battaWrong && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-success-surface-strong px-2.5 py-0.5 text-caption-2-semibold text-success-text">
                      <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}><path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" /></svg>
                      All expenses verified — ready to approve
                    </span>
                  )}
                  {anyUnticked && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-danger-surface-strong px-2.5 py-0.5 text-caption-2-semibold text-danger-text">
                      <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
                      Issues found — rejection required
                    </span>
                  )}
                </div>
                {markedCount > 0 && (
                  <p className="text-caption-1-medium text-purple-text">
                    {markedCount} flagged for invoice
                  </p>
                )}
              </div>

              {/* expense rows */}
              <div className="rounded-xl border border-separator-border overflow-hidden shadow-sm">
                {expenses.filter((e) => e.label !== DRIVER_BATTA).map((e, idx) => expenseRow(e, idx))}

                {/* Major repairs */}
                {majorRepairsTotal > 0 && (
                  <>
                    <div className="flex items-center justify-between border-t border-orange-border bg-orange-surface px-3.5 py-2.5">
                      <span className="flex items-center gap-1.5 text-sm text-orange-text">
                        Major Repairs
                        <span className="rounded-full bg-orange-surface-strong px-1.5 py-0.5 text-caption-2-semibold text-orange-text">not in trip cost</span>
                      </span>
                      <span className="text-body-semibold text-orange-text">{fmt(majorRepairsTotal)}</span>
                    </div>
                    {(sheet.majorRepairs || []).map((r, i) => (
                      <div key={i} className="flex justify-between border-t border-orange-border bg-orange-surface/40 px-3.5 py-1.5">
                        <span className="pl-3 text-xs text-text-tertiary">· {r.name}</span>
                        <span className="text-xs text-text-secondary">{fmt(n(r.cost))}</span>
                      </div>
                    ))}
                  </>
                )}
              </div>

              {/* Total */}
              <div className="mt-1 flex items-center justify-between rounded-xl bg-success-solid px-5 py-3.5 shadow-sm">
                <div>
                  <p className="text-caption-1-semibold text-on-solid/80">Total Trip Expense</p>
                </div>
                <span className="text-title-2-semibold text-on-solid tracking-tight">{fmt(totalExpense)}</span>
              </div>
            </div>
          ) : (
            <p className="py-4 text-center text-sm text-text-tertiary">No trip sheet available yet.</p>
          )}
        </SectionCard>

        {/* In-Trip Repairs — what Maintenance recorded on this trip, checked here as one set */}
        <SectionCard title="In-Trip Repairs" accent="bg-orange-surface text-orange-text">
          {(() => {
            if (inTrip === null) return <p className="py-3 text-center text-sm text-text-tertiary">Loading…</p>;
            const st = inTrip.status;
            const state = st?.status ?? null;
            const total = inTrip.repairs.reduce((sum, r) => sum + (r.cost ?? 0), 0);
            const chip: Record<string, [string, string]> = {
              unchecked: ["Not checked yet", "bg-warning-surface-strong text-warning-text"],
              none: ["No in-trip repair", "bg-fill-2 text-text-secondary"],
              repairs: ["Still being entered", "bg-warning-surface-strong text-warning-text"],
              complete: [st?.noExpenses ? "No expenses — ready to verify" : st?.resent ? "Sent again — ready to verify" : "Ready to verify", "bg-accent-surface-strong text-accent-text"],
              returned: ["Sent back", "bg-danger-surface-strong text-danger-text"],
              verified: ["Verified", "bg-success-surface-strong text-success-text"],
            };
            const [chipText, chipClass] = state ? chip[state] : ["Couldn't load", "bg-fill-2 text-text-tertiary"];
            return (
              <div className="flex flex-col gap-2 py-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-caption-2-semibold ${chipClass}`}>{chipText}</span>
                  <span className="text-caption-1-medium text-text-tertiary">
                    {state === "none" && st?.markedBy && <>Checked by {st.markedBy}{st.markedAt ? ` · ${formatDateTime(st.markedAt)}` : ""}</>}
                    {state === "complete" && st?.completedBy && <>Marked complete by {st.completedBy}{st.completedAt ? ` · ${formatDateTime(st.completedAt)}` : ""}</>}
                    {(state === "verified" || state === "returned") && st?.decidedBy && <>{state === "verified" ? "Verified" : "Sent back"} by {st.decidedBy}{st.decidedAt ? ` · ${formatDateTime(st.decidedAt)}` : ""}</>}
                  </span>
                </div>

                {state === "unchecked" && !readOnly && (
                  <p className="rounded-lg border border-warning-border bg-warning-surface px-3 py-2 text-caption-1-medium text-warning-text">
                    Maintenance hasn&apos;t checked this trip for in-trip repairs. You can still verify it.
                  </p>
                )}
                {state === "returned" && st?.returnReason && (
                  <p className="rounded-lg border border-danger-border bg-danger-surface px-3 py-2 text-caption-1-medium text-danger-text">
                    &ldquo;{st.returnReason}&rdquo; — waiting for Maintenance to send the corrected version.
                  </p>
                )}
                {state === "complete" && st?.resent && st.lastReturnReason && (
                  <p className="rounded-lg border border-accent-border bg-accent-surface px-3 py-2 text-caption-1-medium text-accent-text">
                    Sent back earlier{st.lastReturnedBy ? ` by ${st.lastReturnedBy}` : ""}: &ldquo;{st.lastReturnReason}&rdquo;. Check that it&apos;s fixed.
                  </p>
                )}

                {inTrip.repairs.length > 0 && (
                  <div className="overflow-hidden rounded-xl border border-separator-border shadow-sm">
                    {inTrip.repairs.map((r, i) => (
                      <div key={r.id} className={`flex items-center justify-between gap-3 px-3.5 py-2.5 text-sm ${i ? "border-t border-separator-border" : ""} ${i % 2 ? "bg-fill-1" : ""}`}>
                        <div className="min-w-0">
                          <p className="truncate text-text-primary">
                            {r.repairType || r.maintenanceType || "Repair"}
                            {r.repairType && r.maintenanceType && <span className="text-text-tertiary"> · {r.maintenanceType}</span>}
                          </p>
                          <p className="text-caption-1-regular text-text-tertiary">
                            {r.date ?? "—"}{r.enteredBy ? ` · ${r.enteredBy}` : ""}{r.status === "Scheduled" ? " · waiting for its cost" : ""}
                          </p>
                        </div>
                        <AddToCalculator value={r.cost ?? 0} label={r.repairType || r.maintenanceType || "Repair"} className="shrink-0 text-body-semibold tabular-nums text-text-primary">{r.cost != null ? fmt(r.cost) : "—"}</AddToCalculator>
                      </div>
                    ))}
                    <div className="flex items-center justify-between border-t border-orange-border bg-orange-surface px-3.5 py-2.5">
                      <span className="flex items-center gap-1.5 text-sm text-orange-text">
                        Total
                        <span className="rounded-full bg-orange-surface-strong px-1.5 py-0.5 text-caption-2-semibold text-orange-text">not in trip cost</span>
                      </span>
                      <span className="text-body-semibold tabular-nums text-orange-text">{fmt(total)}</span>
                    </div>
                  </div>
                )}

                {/* The set's tick / cross (marked complete by Maintenance) */}
                {state === "complete" && !readOnly && (
                  <div className={`flex items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 ${inTripTicked ? "border-success-border bg-success-surface/60" : "border-separator-border bg-fill-1"}`}>
                    <span className="text-sm text-text-secondary">
                      {st?.noExpenses
                        ? `No in-trip expenses were entered${st.completedBy ? ` (${st.completedBy})` : ""}. Is that right?`
                        : "Are these in-trip repairs correct?"}
                    </span>
                    <span className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => setInTripTicked((v) => !v)}
                        title="Mark as correct"
                        className={[
                          "flex h-6 w-6 items-center justify-center rounded-full border-2 transition",
                          inTripTicked
                            ? "border-success-solid bg-success-solid text-on-solid shadow-sm"
                            : "border-separator-border bg-background-primary-default text-text-tertiary hover:border-success-border-strong hover:text-success-text",
                        ].join(" ")}
                      >
                        <OkIcon className="size-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={sendBackInTrip}
                        disabled={inTripSending}
                        title="Mark as incorrect — send back to Maintenance"
                        className="flex h-6 w-6 items-center justify-center rounded-full border-2 border-separator-border bg-background-primary-default text-text-tertiary transition hover:border-danger-border-strong hover:text-danger-text disabled:opacity-40"
                      >
                        <NoIcon className="size-3.5" />
                      </button>
                    </span>
                  </div>
                )}
                {state === "none" && inTrip.repairs.length === 0 && (
                  <p className="py-1 text-caption-1-medium text-text-tertiary">Nothing was repaired on this trip.</p>
                )}
              </div>
            );
          })()}
        </SectionCard>

        {/* Action buttons */}
        <div className="flex flex-col gap-3 rounded-xl border border-separator-border bg-fill-1 px-4 py-3">
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={onViewSheet}
              className="rounded-lg border border-separator-border bg-background-primary-default px-3 py-1.5 text-caption-1-semibold text-text-secondary shadow-sm hover:bg-fill-2 hover:border-border-button-default transition-colors">
              View Trip Sheet
            </button>
            {!readOnly && (
              <button type="button" onClick={onEditSheet}
                className="rounded-lg border border-accent-border bg-background-primary-default px-3 py-1.5 text-caption-1-semibold text-accent-text shadow-sm hover:bg-accent-surface-strong transition-colors">
                Edit Trip Sheet
              </button>
            )}
            <button type="button" onClick={onViewBookingSheet}
              className="rounded-lg border border-separator-border bg-background-primary-default px-3 py-1.5 text-caption-1-semibold text-text-secondary shadow-sm hover:bg-fill-2 hover:border-border-button-default transition-colors">
              View Booking Sheet
            </button>
            {!readOnly && (
              <>
                <button type="button" onClick={onEditBookingSheet}
                  className="rounded-lg border border-accent-border bg-background-primary-default px-3 py-1.5 text-caption-1-semibold text-accent-text shadow-sm hover:bg-accent-surface-strong transition-colors">
                  Edit Booking Sheet
                </button>
                <button type="button" onClick={() => setDirectReject(true)}
                  className="ml-auto flex items-center gap-1.5 rounded-lg border border-danger-border bg-background-primary-default px-3 py-1.5 text-caption-1-semibold text-danger-text shadow-sm hover:bg-danger-surface-strong hover:border-danger-border-strong transition-colors">
                  <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                  </svg>
                  Reject Trip
                </button>
              </>
            )}
          </div>

          {/* Verification Decision — auto-derived from tick/untick marks — hidden in read-only mode */}
          {!readOnly && <div className="border-t border-separator-border pt-3">
            <p className="mb-2 text-caption-1-semibold text-text-secondary">Verification Decision</p>

            {/* SHIFTING trips are never billed to a customer, and "To Be Paid" trips are
                deliberately not being invoiced either — verifying either skips the invoice
                step entirely and goes straight to Waived Invoice. Only relevant when the
                trip could actually be approved right now, not while rejecting. */}
            {autoWaives && !directReject && autoDecision !== "reject" && (
              <div className="mb-3 flex items-center gap-2.5 rounded-xl border border-purple-border bg-purple-surface px-3.5 py-2.5">
                <svg className="h-4 w-4 shrink-0 text-purple-text" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
                <p className="text-caption-1-medium text-purple-text">
                  {isShifting
                    ? "This is a SHIFTING trip — it isn't billed to a customer, so confirming verification will"
                    : "This trip's payment type is \"To Be Paid\" — so confirming verification will"}{" "}
                  automatically mark it <span className="font-semibold">Waived Invoice</span> instead of Verified.
                </p>
              </div>
            )}

            {/* Direct reject — bypasses expense verification entirely */}
            {directReject && (
              <div className="flex flex-col gap-2 rounded-xl border border-danger-border bg-danger-surface p-3">
                <p className="text-caption-1-semibold text-danger-text">
                  Rejecting this trip sheet — it will be sent back to the Docs team.
                </p>
                <label className="text-caption-1-semibold text-danger-text">Rejection Reason (required)</label>
                <textarea
                  rows={3}
                  autoFocus
                  value={rejectionReason}
                  onChange={(e) => setRejectionReason(e.target.value)}
                  placeholder="Describe why this trip sheet is being rejected..."
                  className="w-full resize-none rounded-lg border border-danger-border bg-background-primary-default px-3 py-2 text-sm text-text-primary placeholder-text-placeholder focus:outline-none focus:ring-2 focus:ring-danger-border-strong"
                />
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => { setDirectReject(false); setRejectionReason(""); }}
                    className="flex-1 rounded-xl border border-separator-border bg-background-primary-default px-4 py-2.5 text-body-semibold text-text-secondary hover:bg-fill-2 transition-colors"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={!rejectionReason.trim()}
                    onClick={() => onReject(rejectionReason.trim())}
                    className="flex-1 flex items-center justify-center gap-2 rounded-xl bg-danger-solid px-4 py-2.5 text-body-semibold text-on-solid shadow-sm hover:bg-danger-solid-hover transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                    </svg>
                    Send Back to Docs
                  </button>
                </div>
              </div>
            )}

            {/* Driver Batta marked wrong — waits for the corrected amount, no rejection needed. */}
            {!directReject && autoDecision === null && allMarked && battaWrong && (
              <div className="flex items-center gap-2 rounded-xl border border-danger-border bg-danger-surface px-4 py-3">
                <p className="text-xs text-danger-text">
                  Correct the Driver Batta in Driver Settlement above to continue.
                </p>
              </div>
            )}

            {/* In-trip repairs not settled — Confirm waits for them. */}
            {!directReject && autoDecision === null && allMarked && !battaWrong && inTripHold && (
              <div className="flex items-center gap-2 rounded-xl border border-warning-border bg-warning-surface px-4 py-3">
                <p className="text-xs text-warning-text">{inTripHold}</p>
              </div>
            )}

            {/* Pending state */}
            {!directReject && autoDecision === null && !allMarked && (
              <div className="flex items-center gap-2 rounded-xl border border-separator-border bg-fill-1 px-4 py-3">
                <svg className="h-4 w-4 shrink-0 text-text-tertiary" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
                <p className="text-xs text-text-tertiary">
                  Tick or cross every expense above to unlock the decision.
                  <span className="ml-1 font-semibold text-text-secondary">
                    {verifiedCount}/{nonZeroExpenses.length} verified.
                  </span>
                </p>
              </div>
            )}

            {/* Rejection reason — auto-shown when any expense is unticked */}
            {!directReject && autoDecision === "reject" && (
              <div className="mb-3 flex flex-col gap-2 rounded-xl border border-danger-border bg-danger-surface p-3">
                <p className="text-caption-1-semibold text-danger-text">
                  One or more expenses were marked incorrect — rejection required.
                </p>
                <label className="text-caption-1-semibold text-danger-text">Rejection Reason (required — sent back to Docs team)</label>
                <textarea
                  rows={3}
                  value={rejectionReason}
                  onChange={(e) => setRejectionReason(e.target.value)}
                  placeholder="Describe what needs to be corrected..."
                  className="w-full resize-none rounded-lg border border-danger-border bg-background-primary-default px-3 py-2 text-sm text-text-primary placeholder-text-placeholder focus:outline-none focus:ring-2 focus:ring-danger-border-strong"
                />
              </div>
            )}

            {/* Confirm Verification — only when all are ticked */}
            {!directReject && autoDecision === "approve" && (
              <button
                type="button"
                onClick={() => onConfirm(inTripState === "complete" && inTripTicked)}
                className="w-full flex items-center justify-center gap-2 rounded-xl bg-success-solid px-5 py-3 text-body-semibold text-on-solid shadow-sm hover:bg-success-solid-hover transition-colors"
              >
                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
                Confirm Verification
              </button>
            )}

            {/* Send Back to Docs — only when any expense is unticked */}
            {!directReject && autoDecision === "reject" && (
              <button
                type="button"
                disabled={!rejectionReason.trim()}
                onClick={() => onReject(rejectionReason.trim())}
                className="w-full flex items-center justify-center gap-2 rounded-xl bg-danger-solid px-5 py-3 text-body-semibold text-on-solid shadow-sm hover:bg-danger-solid-hover transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
                Send Back to Docs
              </button>
            )}
          </div>}
        </div>

      </div>
    </Dialog>
    <FileViewer
      open={fullPage != null}
      onClose={() => setFullPage(null)}
      url={fullPage ? `trip-paper:${trip.id}:${fullPage.key}` : ""}
      title={fullPage ? `${fullPage.label} · ${trip.tripId}` : ""}
      kind="image"
      filename={`${trip.tripId}-${fullPage?.label.replace(/\s+/g, "-").toLowerCase() ?? ""}.jpg`}
      load={fullPage?.load}
    />
    </>
  );
}
