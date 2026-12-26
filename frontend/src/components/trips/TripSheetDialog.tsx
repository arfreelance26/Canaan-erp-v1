"use client";

import { useState, useEffect, useRef, useMemo, useCallback, type FormEvent } from "react";
import dynamic from "next/dynamic";
import { Dialog } from "@/components/ui/Dialog";
import { Field, inputClass } from "@/components/ui/Field";
import { DatePickerInput } from "@/components/ui/DatePickerInput";
import { type TripSheetData, type DieselEntry, emptyDieselEntry, n, calcTripExpenses, calcDriverExpenses } from "@/types/trip-sheet";
import type { Trip } from "@/types/trip";
import type { TripClosureData } from "@/types/trip-closure";
import type { Driver } from "@/types/driver";
import type { Truck } from "@/types/truck";
import { driverFuelApi, type DriverFuelFill, type DriverFuelPhoto, type PaperCorners, type PaperSource, type TripPaperKind } from "@/lib/api";
import { DriverFillPhotos, driverKmNote, driverFillRupees } from "@/components/maintenance/DriverFuelFillsDialog";
import { fuelLogsApi, tripsApi, tripExpenseRatesApi, maintenanceRequestsApi, type InTripRepairStatus, type InTripRepairSoFar, type TripExpenseRate, type SheetKmCheck, type SheetKmMissing, type SheetKmExpected } from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import type { FuelLog } from "@/types/fuel-log";
import { askMileageReason, FillMileageNote, calcFillMileage, mileageCheck, FUEL_KML_MIN, FUEL_KML_MAX, type FillPoint, type MileageCheck } from "@/components/fleet/FillMileageNote";
import { showError, showSuccess, confirmAction, confirm, prompt } from "@/lib/feedback";
import { todayIst, formatDate, formatDateTime } from "@/lib/format-date";
import { DecimalInput } from "@/components/ui/DecimalInput";
import { GlassCombobox } from "@/components/ui/GlassCombobox";
import { RiDeleteBinLine as Trash2, RiAddCircleLine as PlusCircle, RiErrorWarningLine as WarnIcon, RiMagicLine as AutoIcon, RiLinksLine as LinkIcon, RiTruckLine as TruckIcon, RiMapPin2Line as MapPin, RiToolsLine as RepairIcon, RiInformationLine as Info, RiSmartphoneLine as PhoneIcon, RiImageLine as ImageIcon, RiFileTextLine as SheetIcon, RiCheckLine as UseIcon, RiCameraLine as CameraIcon } from "@remixicon/react";
import { emptyKmNote } from "@/lib/approx-km";
import { cn } from "@/lib/utils";
import { TypedSoFarPanel, TypedSoFarToggle, type TypedRow, type TypedSection } from "@/components/trips/TypedSoFarPanel";
import type { EditSource } from "@/components/trips/PaperEditor";
import { TripRecordButton } from "@/components/trips/TripRecordButton";
import { PhoneLinkChip, usePhoneLink } from "@/components/trips/PhoneLink";
import { SheetPhotosPanel, SheetPhotosToggle, useTripPapers, type SheetPage } from "@/components/trips/SheetPhotosPanel";
import { haltPayFromClosure } from "@/lib/halt-pay";
import { GlassSelect } from "@/components/ui/GlassSelect";
import { withTripOwn } from "@/lib/with-own-option";
import type { SheetFill } from "@/components/ai-fill/SheetReader";
import type { AiSheet } from "@/types/ai-fill";

const SheetReader = dynamic(() => import("@/components/ai-fill/SheetReader").then((m) => m.SheetReader));
const FileViewer = dynamic(() => import("@/components/ui/FileViewer").then((m) => m.FileViewer));
const PaperEditor = dynamic(() => import("@/components/trips/PaperEditor").then((m) => m.PaperEditor));
const SheetCamera = dynamic(() => import("@/components/trips/SheetCamera").then((m) => m.SheetCamera));

/** The driver's typed km looked wrong and the driver said it was correct in the app. */
function DriverKmCheck({ check, refKm, against }: { check: "low" | "high" | null; refKm: number | null; against: string }) {
  if (!check || refKm == null) return null;
  return (
    <p className="mt-0.5 text-xs font-medium text-danger-text">
      {check === "low"
        ? `Below ${against} (${refKm.toLocaleString("en-IN")} km). The driver said it is correct: check the photo.`
        : `Far above ${against} (${refKm.toLocaleString("en-IN")} km). The driver said it is correct: check the photo.`}
    </p>
  );
}

/** The driver app's expenses and the Trip Sheet field each fills ("Use these").
 *  Other Expenses in the app (Food, Accommodation, Personal) are added up into
 *  the sheet's Other Expenses (2026-12-21). */
const DRIVER_EXPENSE_FIELDS = [
  { keys: ["port_pass"],      label: "Port Pass",      field: "portPassExpense" },
  { keys: ["weight_sheet"],   label: "Weight Sheet",   field: "weightSheetExpense" },
  { keys: ["mamol"],          label: "Mamol",          field: "mamolExpense" },
  { keys: ["traffic_rto"],    label: "Traffic, RTO / Police", field: "trafficRtoExpense" },
  { keys: ["lift_on_off"],    label: "Lift On / Off",  field: "liftOnOffExpense" },
  { keys: ["crane_operator"], label: "Crane Operator", field: "craneOperatorExpense" },
  { keys: ["parking"],        label: "Parking",        field: "parkingExpense" },
  { keys: ["other_food", "other_stay", "other_personal"], label: "Other Expenses", field: "otherExpenses" },
] as const;

/** Names of the app's Other Expenses, for the note under "Expenses from the driver app". */
const DRIVER_OTHER_LABELS: Record<string, string> = { other_food: "Food", other_stay: "Accommodation", other_personal: "Personal" };

/** What the driver recorded for one Trip Sheet field (several app expenses may share it). */
function driverFieldTotal(totals: Record<string, number>, keys: readonly string[]): number {
  return keys.reduce((sum, k) => sum + (totals[k] ?? 0), 0);
}
import { approxKmText, isOutstation, isRoundTrip, takesReturn } from "@/lib/trip-data";

const sh = "text-caption-1-semibold text-accent-text-strong bg-accent-surface px-3 py-2 rounded-lg";
const subsh = "text-caption-1-medium text-text-tertiary mt-3 mb-1";

function recalcDerived(s: TripSheetData, haltPay: number): TripSheetData {
  const out = { ...s };
  const startKm = n(out.startKm);
  const endKm   = n(out.endKm);
  out.totalKm           = startKm > 0 && endKm > startKm ? String(endKm - startKm) : "";
  out.driverExpensesTotal = String(calcDriverExpenses(out).toFixed(2));
  out.driverBalance       = String((n(out.driverExpensesTotal) - n(out.driverAdvanceAmount)).toFixed(2));
  const tripExp           = calcTripExpenses(out) + haltPay;
  out.tripExpensesTotal   = String(tripExp.toFixed(2));
  out.totalExpense        = String(tripExp.toFixed(2));
  return out;
}

// Single source of truth for every field the trip sheet *mirrors* from the Trip record.
// These are re-synced from the live trip every time the dialog opens — for BOTH new and
// existing sheets — so an edit made to the booking after a sheet was saved never leaves
// the sheet showing a stale value. Add any new "auto-fetched from trip" field here (and
// only here) so it can never drift out of sync in the future.
//
// NOTE: sheet-OWNED fields (start/end km, diesel, expenses, advances, remarks, computed
// batta/driverPay) are intentionally NOT listed — those belong to the sheet and must be
// preserved from the saved sheet, not overwritten by the trip.
const noRepairsYet = (tripId: string): InTripRepairStatus => ({
  tripId, repairCount: 0, status: "unchecked", markedBy: null, markedAt: null,
  completedBy: null, completedAt: null, decidedBy: null, decidedAt: null, returnReason: null, scheduledCount: 0,
  resent: false, noExpenses: false, tripCancelled: false, lastReturnReason: null, lastReturnedBy: null, lastReturnedAt: null,
});

function tripMirroredFields(trip: Trip): Partial<TripSheetData> {
  return {
    bookingReferenceNo:     trip.bookingReferenceNo ?? "",
    tripSheetNo:            (trip.bookingReferenceNo ?? "").replace(/^CGI/, "TS"),
    containerNumber:        trip.containerNumber ?? "",
    containerNumber1:       trip.containerNumber1 ?? "",
    containerNumber2:       trip.containerNumber2 ?? "",
    containerType:          trip.containerSpecification ?? "",
    line:                   trip.shippingLine ?? "",
    tripType:               trip.tripCategory ?? "",
    vehicleId:              trip.vehicleId ?? "",
    driverId:               trip.driverId ?? "",
    bookingDate:            trip.bookingCreatedDate ?? "",
    tripScheduledDate:      trip.scheduledDate ?? "",
    from:                   trip.origin ?? "",
    to:                     trip.destination ?? "",
    clearingAgent:          trip.chaName ?? "",
    // cargoWeight is intentionally NOT mirrored on re-open: trip.cargoWeight is a category
    // ("NORMAL", "Between 20-25 Tons") while the sheet's cargoWeight is numeric tons. It is
    // seeded once on new-sheet creation only (below), never re-synced from the trip.
    openLoadHireType:       trip.openLoadHireType ?? "",
    ratePerTon:             trip.ratePerTon ?? "",
    hireAmount:             trip.transportHireAmount ?? "",
    driverCompensationType: trip.driverCompensationType ?? "",
  };
}

const emptySheet = (tripId: string): TripSheetData => ({
  tripId,
  tripSheetNo: "",
  bookingReferenceNo: "",
  containerNumber: "",
  containerNumber1: "",
  containerNumber2: "",
  containerType: "",
  line: "",
  tripType: "",
  vehicleId: "",
  driverId: "",
  bookingDate: "",
  tripScheduledDate: "",
  tripCompletedDate: "",
  tripClosedDate: "",
  tripSheetDate: "",
  from: "",
  to: "",
  clearingAgent: "",
  hireAmount: "", openLoadHireType: "", ratePerTon: "",
  startKm: "", endKm: "", totalKm: "", cargoWeight: "", kmVarianceRemark: "",
  dieselEntries: [emptyDieselEntry()],
  dieselLitres: "", dieselRate: "", dieselTotal: "", dieselRemarks: "",
  driverCompensationType: "",
  driverPay: "",
  driverAdvance: "",
  additionalDriverAdvance: "",
  driverAdvanceAmount: "",
  driverBalance: "",
  totalHaltDays: "", haltRemarks: "", haltPay: "",
  portPassExpense: "", weightSheetExpense: "", mamolExpense: "", claimableMamolExpense: "",
  trafficRtoExpense: "",
  liftOnOffExpense: "", craneOperatorExpense: "", parkingExpense: "",
  majorRepairs: [],
  otherExpenses: "",
  tripExpensesTotal: "", driverExpensesTotal: "", totalExpense: "", fuelCostApprox: "",
  tollCharges: "",
  remarks: "",
});

type Props = {
  open: boolean;
  trip: Trip | null;
  closure: TripClosureData | undefined;
  existingSheet?: TripSheetData;
  /** Figures given to the assistant in its chat, to check and fill in. */
  given?: AiSheet | null;
  readOnly?: boolean;
  /** Auto-fetched trip fields become editable (Admin, or approved TripData edit request) */
  autoEditable?: boolean;
  /** Called when a non-admin wants to request edit access for the auto-fetched fields */
  onRequestAutoEdit?: () => void;
  drivers: Driver[];
  trucks: Truck[];
  onClose: () => void;
  onSubmit: (data: TripSheetData) => void;
};

// A single trip this long is almost certainly a typo (an extra digit). The
// checks against the truck's other trips (before/after this one, its highest
// other reading) come from the server — tripsApi.checkSheetKm — and work the
// same for new sheets and edits.
const TRIP_KM_WARN = 5000;

/** A fill goes to Fuel History only with litres > 0 (lib/api.ts fromSheet + the server). */
const fillRecorded = (e: DieselEntry) => n(e.litres) > 0;
const fillTouched = (e: DieselEntry) => !!(e.date || e.odometer || e.litres || e.costPerLitre || e.totalCost || e.fuelStation);

/** Diesel fills that won't save the way the user probably expects. */
function dieselWarnings(entries: DieselEntry[]): string[] {
  const out: string[] = [];
  entries.forEach((e, i) => {
    if (fillRecorded(e) && !(n(e.totalCost) > 0)) {
      out.push(`Fill #${i + 1} has ${e.litres} L but no Cost Per Litre / Total — it would go to Fuel History at ₹0.`);
    } else if (!fillRecorded(e) && fillTouched(e) && (e.odometer || e.costPerLitre || e.totalCost || e.fuelStation)) {
      out.push(`Fill #${i + 1} has no Quantity (Litres), so it won't be saved.`);
    }
  });
  return out;
}

function tripLengthWarning(startKm: string, endKm: string): string | undefined {
  const start = Number(startKm || 0);
  const end = Number(endKm || 0);
  return start > 0 && end - start > TRIP_KM_WARN
    ? `That makes this one trip ${(end - start).toLocaleString("en-IN")} km. Is End km correct?`
    : undefined;
}

/** "Enter the trip sheet for TRP-2 (03-10-2026) first…" — as the backend says it (trip_km.missing_message). */
/** Two place names for the same spot ("Tuticorin Port" / "TUTICORIN PORT", or one inside the other). */
function samePlace(a: string, b: string): boolean {
  const k = (x: string) => x.toUpperCase().replace(/[^A-Z0-9]+/g, "");
  const x = k(a), y = k(b);
  return !!x && !!y && (x === y || x.includes(y) || y.includes(x));
}

function missingMessage(missing: SheetKmMissing[]): string {
  const names = missing.slice(0, 3).map((m) => `${m.tripCode} (${formatDate(m.date)})`).join(", ");
  const more = missing.length > 3 ? ` and ${missing.length - 3} more` : "";
  const one = missing.length === 1;
  return `Enter the trip sheet for ${names}${more} first. ${one ? "It is" : "They are"} this truck's earlier trip${one ? "" : "s"} `
    + `with no trip sheet, so this trip's km would include ${one ? "its" : "their"} distance.`;
}

export function TripSheetDialog({ open, trip, closure, existingSheet, given, readOnly, autoEditable, onRequestAutoEdit, drivers, trucks, onClose, onSubmit }: Props) {
  const [form, setForm] = useState<TripSheetData>(emptySheet(""));
  // In-Trip Repairs: entered from Truck Maintenance; the sheet only shows the status.
  const [inTripStatus, setInTripStatus] = useState<InTripRepairStatus | null>(null);
  useEffect(() => {
    if (!open || !trip || !/^\d+$/.test(trip.id)) { setInTripStatus(null); return; }
    let stale = false;
    setInTripStatus(null);
    maintenanceRequestsApi.inTripStatus([trip.id])
      .then((r) => { if (!stale) setInTripStatus(r[0] ?? noRepairsYet(trip.id)); })
      .catch(() => { if (!stale) setInTripStatus(noRepairsYet(trip.id)); });
    return () => { stale = true; };
  }, [open, trip]);
  // ... and the repairs themselves, one short line each (rejected ones left out, as in the count).
  const [inTripRepairs, setInTripRepairs] = useState<InTripRepairSoFar[]>([]);
  useEffect(() => {
    const id = inTripStatus?.tripId;
    if (!id || !inTripStatus?.repairCount) { setInTripRepairs([]); return; }
    let stale = false;
    maintenanceRequestsApi.tripRepairs(id)
      .then((r) => { if (!stale) setInTripRepairs(r.filter((x) => x.status !== "Rejected")); })
      .catch(() => { if (!stale) setInTripRepairs([]); });
    return () => { stale = true; };
  }, [inTripStatus?.tripId, inTripStatus?.repairCount]);
  const [fuelStations, setFuelStations] = useState<string[]>([]);
  const [costPerKm, setCostPerKm] = useState<string>("");
  const [lastFuelLog, setLastFuelLog] = useState<FuelLog | null>(null);
  // The truck's other fills (not this sheet's own) and its average mileage (Fuel Log,
  // typos and odd gaps left out): the mileage line under each fill.
  const [otherFills, setOtherFills] = useState<FillPoint[]>([]);
  const [avgKmpl, setAvgKmpl] = useState(0);
  const [kmCheck, setKmCheck] = useState<SheetKmCheck | null>(null);
  // What Auto Calculate used, for the notes under Start / End KM (this session only).
  const [autoFrom, setAutoFrom] = useState<{
    /** Where Start KM came from: a trip's End KM, or (the truck's first sheet) the Our Fleet odometer. */
    tripCode: string; fromOdometer?: boolean;
    approxKm: number; emptyKm: number; emptyNote?: string; journey?: string;
    /** The trip before is the Import trip this one is linked after: its sheet already runs to this pickup. */
    coveredNote?: string;
    /** Where the run km came from when it wasn't the trip's own Approx KM. */
    runNote?: string;
    /** End KM was held at the next sheet's Start KM (an earlier trip entered late). */
    cappedBy?: string;
  } | null>(null);
  // What this trip should run (route history, else the route's road km): the End KM hint + the KM variance check.
  const [expected, setExpected] = useState<SheetKmExpected | null>(null);
  const { user } = useAuth();
  const isAdmin = user?.softwareDesignation === "Admin";
  const [saving, setSaving] = useState(false);
  const [invoiceRequired, setInvoiceRequired] = useState(true);
  // driverAdvance and additionalDriverAdvance live in form (TripSheetData) — not local state
  const [localInitialDisbursedAdvance, setLocalInitialDisbursedAdvance] = useState("");
  const [expenseConfig, setExpenseConfig] = useState<TripExpenseRate | null>(null);
  // Tracks which session has been initialized to prevent auto-refresh from resetting the form
  const initKeyRef = useRef<string>("");
  // Guards localInitialDisbursedAdvance so WS-triggered trip refreshes don't overwrite user edits
  const localInitDoneRef = useRef(false);

  useEffect(() => {
    fuelLogsApi.listFuelStations().then(setFuelStations).catch(() => setFuelStations([]));
    tripExpenseRatesApi.getConfig().then(setExpenseConfig).catch(() => {});
  }, []);

  const truckDbId = useMemo(
    () => trucks.find((t) => t.truckId === form.vehicleId)?.id ?? "",
    [trucks, form.vehicleId],
  );
  const sheetTripId = trip?.id ?? "";

  useEffect(() => {
    if (!truckDbId) { setCostPerKm(""); setLastFuelLog(null); setOtherFills([]); setAvgKmpl(0); return; }
    fuelLogsApi.getFuelStats(truckDbId)
      .then((stats) => { setCostPerKm(stats.costPerKm ?? ""); setAvgKmpl(Number(stats.averageMileage) || 0); })
      .catch(() => { setCostPerKm(""); setAvgKmpl(0); });
    // This sheet's own fills are already in the Fuel Log once saved: leave them out,
    // so a fill is never compared with itself.
    const own = sheetTripId ? `trip:${sheetTripId}:` : null;
    fuelLogsApi.listFuelLogs(truckDbId)
      .then((logs) => {
        const others = logs.filter((l) => !(own && l.loggedBy?.startsWith(own)));
        setOtherFills(others.map((l) => ({ odo: Number(l.odometer), litres: Number(l.litres) })).filter((f) => f.odo > 0));
        if (!others.length) { setLastFuelLog(null); return; }
        const sorted = [...others].sort((a, b) => Number(b.odometer) - Number(a.odometer));
        setLastFuelLog(sorted[0]);
      })
      .catch(() => { setLastFuelLog(null); setOtherFills([]); });
  }, [truckDbId, sheetTripId]);

  /** The fills a sheet fill is compared with: the truck's other fills and this
   *  sheet's other fills (skip: the one being looked at). */
  function fillPoints(skip: number | null): FillPoint[] {
    return [
      ...otherFills,
      ...form.dieselEntries.filter((_, i) => i !== skip).map((e) => ({ odo: n(e.odometer), litres: n(e.litres) })).filter((f) => f.odo > 0),
    ];
  }

  // Start/End KM against the truck's trips before/after this one — checked a
  // moment after typing stops, for new sheets and edits alike.
  const tripDbId = trip?.id;
  useEffect(() => {
    if (!open || !tripDbId || readOnly || !form.vehicleId || (!form.startKm && !form.endKm)) { setKmCheck(null); return; }
    let stale = false;
    const t = setTimeout(() => {
      tripsApi.checkSheetKm(tripDbId, {
        vehicleId: form.vehicleId, scheduledDate: form.tripScheduledDate, startKm: form.startKm, endKm: form.endKm,
      }).then((r) => { if (!stale) setKmCheck(r); }).catch(() => { if (!stale) setKmCheck(null); });
    }, 500);
    return () => { stale = true; clearTimeout(t); };
  }, [open, tripDbId, readOnly, form.vehicleId, form.tripScheduledDate, form.startKm, form.endKm]);

  /** The odometer the driver gave in the app when starting this trip (km and/or photo). */
  const [driverStart, setDriverStart] = useState<{ km: number | null; has_photo: boolean; driver_name: string | null; taken_at: string | null; km_check: "low" | "high" | null; ref_km: number | null } | null>(null);
  const [viewingOdometer, setViewingOdometer] = useState(false);
  useEffect(() => {
    if (!open || !tripDbId) { setDriverStart(null); return; }
    let live = true;
    tripsApi.driverStart(tripDbId).then((r) => { if (live) setDriverStart(r); }).catch(() => { if (live) setDriverStart(null); });
    return () => { live = false; };
  }, [open, tripDbId]);

  /** The driver's Update Expenses in the app, per expense; "Use these" copies them into the sheet. */
  const [driverExpenses, setDriverExpenses] = useState<{ totals: Record<string, number>; counts: Record<string, number>; total: number } | null>(null);
  useEffect(() => {
    if (!open || !tripDbId) { setDriverExpenses(null); return; }
    let live = true;
    tripsApi.driverExpenses(tripDbId).then((r) => { if (live) setDriverExpenses(r.total > 0 ? r : null); }).catch(() => { if (live) setDriverExpenses(null); });
    return () => { live = false; };
  }, [open, tripDbId]);

  /** Diesel fills the driver sent from the app on this trip; "Use these" adds them as fills below. */
  const [driverFills, setDriverFills] = useState<DriverFuelFill[]>([]);
  const [viewingFill, setViewingFill] = useState<{ fill: DriverFuelFill; which: DriverFuelPhoto } | null>(null);
  useEffect(() => {
    if (!open || !tripDbId) { setDriverFills([]); return; }
    let live = true;
    driverFuelApi.list({ status: "all", tripId: tripDbId })
      .then((rows) => { if (live) setDriverFills(rows.filter((f) => f.status !== "dismissed")); })
      .catch(() => { if (live) setDriverFills([]); });
    return () => { live = false; };
  }, [open, tripDbId]);

  /** What the driver sent with Mark as Trip Completed: end odometer and the Trip Sheet photo. */
  const [driverEnd, setDriverEnd] = useState<{ km: number | null; has_photo: boolean; has_sheet: boolean; driver_name: string | null; taken_at: string | null; km_check: "low" | "high" | null; ref_km: number | null } | null>(null);
  const [viewingEnd, setViewingEnd] = useState<"odometer" | "sheet" | null>(null);
  useEffect(() => {
    if (!open || !tripDbId) { setDriverEnd(null); return; }
    let live = true;
    tripsApi.driverEnd(tripDbId).then((r) => { if (live) setDriverEnd(r); }).catch(() => { if (live) setDriverEnd(null); });
    return () => { live = false; };
  }, [open, tripDbId]);

  // What this trip should run, from the same km check with no km yet.
  useEffect(() => {
    if (!open || !tripDbId || !form.vehicleId) { setExpected(null); return; }
    let stale = false;
    // The one check that may ask Geoapify for the expected km — only when the sheet can be edited.
    // (Answers are cached on the server, so re-asking when the Return Trip answer changes costs nothing.)
    tripsApi.checkSheetKm(tripDbId, {
      vehicleId: form.vehicleId, scheduledDate: form.tripScheduledDate, startKm: "", endKm: "",
      lookupDistance: !readOnly, kmBasis: form.kmBasis,
    })
      .then((r) => { if (!stale) setExpected(r.expected ?? null); })
      .catch(() => { if (!stale) setExpected(null); });
    return () => { stale = true; };
  }, [open, tripDbId, form.vehicleId, form.tripScheduledDate, readOnly, form.kmBasis]);

  useEffect(() => { if (!open) setAutoFrom(null); }, [open]);

  // A new sheet over an earlier trip with no sheet (trip_km.missing_sheets): checked
  // as it opens, shown at the top with the form blurred - its km can't be right
  // until that sheet is in. Admin may go on (saving still asks for a reason).
  const [missingFirst, setMissingFirst] = useState<SheetKmMissing[] | null>(null);
  const [missingOverride, setMissingOverride] = useState(false);
  // Beside the form (computer screens): "What you've typed" or the Trip Sheet
  // photos, one at a time (header buttons left of the Calculator).
  const [side, setSide] = useState<"typed" | "photos" | null>(null);
  const typedOpen = side === "typed";
  const photosOpen = side === "photos";
  const setTypedOpen = useCallback((o: boolean) => setSide((s) => (o ? "typed" : s === "typed" ? null : s)), []);
  const setPhotosOpen = useCallback((o: boolean) => setSide((s) => (o ? "photos" : s === "photos" ? null : s)), []);
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => { if (!open) setSide(null); }, [open]);
  // Snap To Fill (2026-12-25): photos of the trip papers (sheet, diesel and other bills), saved with the trip.
  const { papers, setPapers, pages: paperPages, loading: papersLoading } = useTripPapers(open, tripDbId);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [fullPage, setFullPage] = useState<SheetPage | null>(null);
  const [editPage, setEditPage] = useState<SheetPage | null>(null);
  useEffect(() => { if (!open) setEditPage(null); }, [open]);
  useEffect(() => { if (!open) setCameraOpen(false); }, [open]);
  // No webcam: a phone takes the photos (QR code). They come in while the form is typed.
  const phoneAdded = useRef(0);
  const phone = usePhoneLink(tripDbId, open && !readOnly, (rows, added) => {
    setPapers((list) => (list.length === rows.length && list.every((p, i) => p.id === rows[i].id && p.kind === rows[i].kind && p.editedAt === rows[i].editedAt) ? list : rows));
    if (added > phoneAdded.current && window.matchMedia("(min-width: 1024px)").matches) setPhotosOpen(true);
    phoneAdded.current = added;
  });
  // The photos are all taken (Done in the camera, or on the phone): a new sheet has them read at once (SheetReader).
  const [readNow, setReadNow] = useState(0);
  const phoneWas = useRef(phone.state);
  useEffect(() => {
    const was = phoneWas.current;
    phoneWas.current = phone.state;
    // Ended by the person, not by running out of time.
    if (was !== "connected" || phone.state !== "ended" || phone.added === 0 || !phone.until || Date.now() >= Date.parse(phone.until)) return;
    setCameraOpen(false);
    if (!existingSheet) setReadNow((n) => n + 1);
  }, [phone.state, phone.added, phone.until, existingSheet]);
  const PAPERS_LIMIT = 30;
  const paperCounts: Record<TripPaperKind, number> = {
    sheet: papers.filter((p) => p.kind === "sheet").length,
    diesel: papers.filter((p) => p.kind === "diesel").length,
    other: papers.filter((p) => p.kind === "other").length,
  };
  useEffect(() => {
    setMissingOverride(false);
    if (!open || !trip || readOnly || existingSheet || !/^\d+$/.test(trip.id)) { setMissingFirst(null); return; }
    let stale = false;
    tripsApi.checkSheetKm(trip.id, { vehicleId: trip.vehicleId ?? "", scheduledDate: trip.scheduledDate ?? "", startKm: "", endKm: "" })
      .then((r) => { if (!stale) setMissingFirst(r.missing?.length ? r.missing : null); })
      .catch(() => { if (!stale) setMissingFirst(null); });       // the save still checks
    return () => { stale = true; };
  }, [open, trip?.id, readOnly, existingSheet]);

  // An Outstation trip: what was linked after it on the Assign Trip form — its
  // Return Trip(s), or the next Outstation trip (booked as "no Return Trip").
  const [linkedAfter, setLinkedAfter] = useState<Awaited<ReturnType<typeof tripsApi.linked>> | null>(null);
  useEffect(() => {
    if (!open || !trip || (!takesReturn(trip.tripCategory) && trip.tripCategory !== "RETURN TRIP") || !/^\d+$/.test(trip.id)) { setLinkedAfter(null); return; }
    let stale = false;
    tripsApi.linked(trip.id).then((r) => { if (!stale) setLinkedAfter(r); }).catch(() => { if (!stale) setLinkedAfter(null); });
    return () => { stale = true; };
  }, [open, trip]);

  useEffect(() => {
    if (!open || !trip) {
      initKeyRef.current = "";
      localInitDoneRef.current = false;
      return;
    }

    // Key is stable per session: existing sheets key on their sheet number; new sheets
    // use a plain "::new" key. expenseConfig is deliberately excluded — it arrives async
    // and is applied via a functional setForm patch below so it never resets user edits.
    const key = existingSheet
      ? `${trip.id}::${existingSheet.tripSheetNo}`
      : `${trip.id}::new`;

    // If a new sheet is already initialised and expenseConfig just arrived, patch ONLY
    // the expense auto-populate fields (leave everything else — especially advance fields
    // — untouched).
    if (!existingSheet && initKeyRef.current === key && expenseConfig) {
      setForm((prev) => {
        const patch: Partial<typeof prev> = {};
        if (!prev.portPassExpense     && expenseConfig.portPassExpenseAuto     && expenseConfig.portPassExpense     > 0) patch.portPassExpense     = String(expenseConfig.portPassExpense);
        if (!prev.weightSheetExpense  && expenseConfig.weightSheetExpenseAuto  && expenseConfig.weightSheetExpense  > 0) patch.weightSheetExpense  = String(expenseConfig.weightSheetExpense);
        if (!prev.mamolExpense        && expenseConfig.mamolExpenseAuto        && expenseConfig.mamolExpense        > 0) patch.mamolExpense        = String(expenseConfig.mamolExpense);
        if (!prev.claimableMamolExpense && expenseConfig.claimableMamolExpenseAuto && expenseConfig.claimableMamolExpense > 0) patch.claimableMamolExpense = String(expenseConfig.claimableMamolExpense);
        if (!prev.trafficRtoExpense   && expenseConfig.trafficRtoExpenseAuto   && expenseConfig.trafficRtoExpense   > 0) patch.trafficRtoExpense   = String(expenseConfig.trafficRtoExpense);
        if (!prev.liftOnOffExpense    && expenseConfig.liftOnOffExpenseAuto    && expenseConfig.liftOnOffExpense    > 0) patch.liftOnOffExpense    = String(expenseConfig.liftOnOffExpense);
        if (!prev.craneOperatorExpense && expenseConfig.craneOperatorExpenseAuto && expenseConfig.craneOperatorExpense > 0) patch.craneOperatorExpense = String(expenseConfig.craneOperatorExpense);
        if (!prev.parkingExpense      && expenseConfig.parkingExpenseAuto      && expenseConfig.parkingExpense      > 0) patch.parkingExpense      = String(expenseConfig.parkingExpense);
        if (Object.keys(patch).length === 0) return prev;
        return recalcDerived({ ...prev, ...patch }, hp);
      });
      return;
    }

    if (initKeyRef.current === key) return;
    initKeyRef.current = key;
    setInvoiceRequired(trip.invoiceRequired ?? true);

    // Only the company-caused halt pay goes into trip expenses
    const hp = haltPayFromClosure(closure).companyPay;

    if (existingSheet) {
      setForm(recalcDerived({
        ...existingSheet,
        // Re-sync every trip-mirrored field from the live trip so a saved sheet can never
        // display a value that was changed on the booking afterwards (e.g. hire amount).
        ...tripMirroredFields(trip),
        dieselEntries: existingSheet.dieselEntries?.length
          ? existingSheet.dieselEntries
          : [emptyDieselEntry()],
        // Fallback to closure for old sheets saved before these columns existed
        driverAdvance:           existingSheet.driverAdvance           || String(closure?.driverAdvance           ?? ""),
        additionalDriverAdvance: existingSheet.additionalDriverAdvance || String(closure?.additionalDriverAdvance  ?? ""),
      }, hp));
    } else {
      const sheet = emptySheet(trip.id);
      // Pull every trip-mirrored field from the live trip (same list used on re-open).
      Object.assign(sheet, tripMirroredFields(trip));
      sheet.cargoWeight             = trip.cargoWeight ?? "";  // seed once (new sheet only)
      sheet.driverPay               = trip.driverAdvanceAmount ?? "";
      // Store the individual advance breakdown so each field is independently editable.
      sheet.driverAdvance           = String(closure?.driverAdvance           ?? "");
      sheet.additionalDriverAdvance = String(closure?.additionalDriverAdvance  ?? "");
      // Compute the total: if initialDisbursedAdvance is set it replaces driverAdvance
      // as the effective base (the actual cash handed to the driver).
      const effBase = trip.initialDisbursedAdvance
        ? Number(trip.initialDisbursedAdvance)
        : Number(closure?.driverAdvance || 0);
      sheet.driverAdvanceAmount = String(
        (effBase + Number(closure?.additionalDriverAdvance || 0)).toFixed(2)
      );
      if (closure) {
        sheet.tripCompletedDate = closure.tripCompletedDate ?? "";
      }
      // Auto-set entry date to today (non-editable once set)
      sheet.tripSheetDate = todayIst();
      // Pre-fill expense fields that the Admin has marked for auto-populate
      if (expenseConfig) {
        if (expenseConfig.portPassExpenseAuto && expenseConfig.portPassExpense > 0)
          sheet.portPassExpense = String(expenseConfig.portPassExpense);
        if (expenseConfig.weightSheetExpenseAuto && expenseConfig.weightSheetExpense > 0)
          sheet.weightSheetExpense = String(expenseConfig.weightSheetExpense);
        if (expenseConfig.mamolExpenseAuto && expenseConfig.mamolExpense > 0)
          sheet.mamolExpense = String(expenseConfig.mamolExpense);
        if (expenseConfig.claimableMamolExpenseAuto && expenseConfig.claimableMamolExpense > 0)
          sheet.claimableMamolExpense = String(expenseConfig.claimableMamolExpense);
        if (expenseConfig.trafficRtoExpenseAuto && expenseConfig.trafficRtoExpense > 0)
          sheet.trafficRtoExpense = String(expenseConfig.trafficRtoExpense);
        if (expenseConfig.liftOnOffExpenseAuto && expenseConfig.liftOnOffExpense > 0)
          sheet.liftOnOffExpense = String(expenseConfig.liftOnOffExpense);
        if (expenseConfig.craneOperatorExpenseAuto && expenseConfig.craneOperatorExpense > 0)
          sheet.craneOperatorExpense = String(expenseConfig.craneOperatorExpense);
        if (expenseConfig.parkingExpenseAuto && expenseConfig.parkingExpense > 0)
          sheet.parkingExpense = String(expenseConfig.parkingExpense);
      }
      setForm(recalcDerived(sheet, hp));
    }
  }, [open, trip, existingSheet, closure, expenseConfig]);

  // Sync initialDisbursedAdvance once per dialog open session.
  // Uses localInitDoneRef so WS-triggered trip prop updates never overwrite user edits mid-session.
  useEffect(() => {
    if (!open || !trip || localInitDoneRef.current) return;
    setLocalInitialDisbursedAdvance(trip.initialDisbursedAdvance ?? "");
    localInitDoneRef.current = true;
  }, [open, trip]);

  function set<K extends keyof TripSheetData>(key: K, value: TripSheetData[K]) {
    setForm((prev) => recalcDerived({ ...prev, [key]: value }, haltPay));
  }

  /** Start / End KM typed by hand: that field is no longer "auto calculated". */
  function typeKm(field: "start" | "end", value: string) {
    setForm((prev) => {
      const was = prev.kmAuto || "";
      const left = was === "both" ? (field === "start" ? "end" : "start") : was === field ? "" : was;
      return recalcDerived({ ...prev, [field === "start" ? "startKm" : "endKm"]: value, kmAuto: left }, haltPay);
    });
  }

  /** "Upload trip sheet": the ticked figures go in as if typed. Fills are added
   *  after the ones already there; empty fill rows are used up first. */
  function fillFromPhotos({ values, diesel }: SheetFill) {
    if (values.startKm) typeKm("start", values.startKm);
    if (values.endKm) typeKm("end", values.endKm);
    setForm((prev) => {
      const typed = prev.dieselEntries.filter((e) => [e.odometer, e.litres, e.costPerLitre, e.totalCost, e.fuelStation].some((v) => v?.trim()));
      return recalcDerived({
        ...prev, ...values, startKm: prev.startKm, endKm: prev.endKm,
        ...(diesel.length > 0 ? { dieselEntries: [...typed, ...diesel] } : {}),
      }, haltPay);
    });
  }

  function updateAdvanceField(field: "driver" | "additional", value: string) {
    setForm((prev) => {
      const newDriverAdv = field === "driver"     ? value : prev.driverAdvance;
      const newAddlAdv   = field === "additional" ? value : prev.additionalDriverAdvance;
      // initialDisbursedAdvance overrides driverAdvance as the effective cash-in-hand amount
      const effectiveBase = localInitialDisbursedAdvance.trim()
        ? (parseFloat(localInitialDisbursedAdvance) || 0)
        : (parseFloat(newDriverAdv) || 0);
      const total = effectiveBase + (parseFloat(newAddlAdv) || 0);
      return recalcDerived({
        ...prev,
        driverAdvance:           newDriverAdv,
        additionalDriverAdvance: newAddlAdv,
        driverAdvanceAmount:     total > 0 ? total.toFixed(2) : "",
      }, haltPay);
    });
  }

  function handleInitialDisbursedChange(value: string) {
    const sanitized = value.replace(/[^0-9.]/g, "").replace(/(\..*)\./g, "$1");
    // Must be strictly less than Driver Advance
    const driverAdv = parseFloat(form.driverAdvance) || 0;
    if (sanitized !== "" && parseFloat(sanitized) >= driverAdv) return;
    setLocalInitialDisbursedAdvance(sanitized);
    const effectiveBase = sanitized.trim()
      ? (parseFloat(sanitized) || 0)
      : driverAdv;
    const total = effectiveBase + (parseFloat(form.additionalDriverAdvance) || 0);
    set("driverAdvanceAmount", total > 0 ? total.toFixed(2) : "");
  }

  // Halt values — read directly from stored closure (set when trip was closed)
  // Each part at its own branch rate (saved at Close Trip — see lib/halt-pay).
  const haltSaved       = haltPayFromClosure(closure);
  const companyHaltDays = haltSaved.companyDays;
  const partyHaltDays   = haltSaved.partyDays;
  const haltTotalDays   = companyHaltDays + partyHaltDays;
  const companyHaltPay  = haltSaved.companyPay;
  const partyHaltPay    = haltSaved.partyPay;
  // Only company-caused halt goes into trip expenses
  const haltPay     = companyHaltPay;
  const haltRemarks = closure?.haltRemarks ?? "";

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    let skipReason = "";
    // A wrong Start/End KM would skew Total KM (profit) and could push the
    // truck's odometer up by lakhs of km — make the user confirm. Fresh check
    // on submit; if it can't be reached, only the trip-length check applies.
    if (!readOnly) {
      const fresh = trip ? await tripsApi.checkSheetKm(trip.id, {
        vehicleId: form.vehicleId, scheduledDate: form.tripScheduledDate, startKm: form.startKm, endKm: form.endKm,
      }).catch(() => null) : null;
      // A new sheet over a skipped trip: blocked (the server checks too); Admin may go on with a reason.
      if (!existingSheet && fresh?.missing?.length) {
        const message = missingMessage(fresh.missing);
        if (!isAdmin) {
          showError(message);
          return;
        }
        const reason = await prompt({
          title: "An earlier trip has no trip sheet",
          description: `${message} As Admin you can save this one anyway. Why?`,
          inputLabel: "Reason",
          placeholder: "e.g. that trip didn't run; its sheet was lost",
          required: true,
          confirmLabel: "Save anyway",
        });
        if (reason === null) return;
        skipReason = reason.trim();
      }
      const warnings = [
        ...(fresh?.warnings.map((w) => w.message) ?? []),
        ...[tripLengthWarning(form.startKm, form.endKm)].filter((w): w is string => !!w),
      ];
      const fuel = dieselWarnings(form.dieselEntries);
      if (warnings.length > 0 || fuel.length > 0) {
        const title = warnings.length && fuel.length ? "Check the KM readings and diesel" : warnings.length ? "Check the KM readings" : "Check the diesel entries";
        const res = await confirmAction(title, `${[...warnings, ...fuel].join(" ")} Save anyway?`, "Save anyway");
        if (!res.isConfirmed) return;
      }
    }
    if (trip) {
      setSaving(true);
      try {
        await tripsApi.update(trip.id, {
          ...trip,
          containerNumber: form.containerNumber,
          containerNumber1: form.containerNumber1,
          containerNumber2: form.containerNumber2,
          containerSpecification: form.containerType as Trip["containerSpecification"],
          shippingLine: form.line,
          tripCategory: form.tripType as Trip["tripCategory"],
          bookingCreatedDate: form.bookingDate,
          scheduledDate: form.tripScheduledDate,
          origin: form.from,
          destination: form.to,
          cargoWeight: form.cargoWeight,
          invoiceRequired: form.tripType === "RETURN TRIP" ? invoiceRequired : true,
          initialDisbursedAdvance: localInitialDisbursedAdvance || undefined,
          ...(autoEditable ? {
            vehicleId: form.vehicleId,
            driverId: form.driverId,
            transportHireAmount: form.hireAmount,
            driverCompensationType: form.driverCompensationType as Trip["driverCompensationType"],
          } : {}),
        });
      } catch (err: unknown) {
        showError(err instanceof Error ? err.message : "Failed to save trip details.");
        setSaving(false);
        return;
      }
      // The truck's current odometer moves to End KM on the server when the
      // sheet itself is saved (backend odometer.advance) — nothing to send here.
      setSaving(false);
    }
    // KM variance check: the trip's km against what it should run, one way (its
    // Approx KM, else its route's, else Geoapify). Beyond ±15%: a reason to go on.
    // A rough Geoapify figure (a place not found exactly) is only a hint, not a check.
    let kmRemark = form.kmVarianceRemark;
    const expectedKm = expected?.sure && !expected.pending ? expected.km : 0;
    const actualKm = n(form.totalKm);
    if (!ro && expectedKm > 0 && actualKm > 0 && !kmRemark) {
      const pct = Math.abs((actualKm - expectedKm) / expectedKm) * 100;
      if (pct > 15) {
        const remark = await prompt({
          title: "KM variance",
          description: `This trip ran ${actualKm.toLocaleString("en-IN")} km, but about ${expectedKm.toLocaleString("en-IN")} km is expected (${expected!.detail}). That's ${pct.toFixed(0)}% ${actualKm > expectedKm ? "more" : "less"}, outside the ±15% limit. Check the End KM, or enter a reason to proceed.`,
          inputLabel: "Reason",
          placeholder: "Reason for KM variance",
          required: true,
          confirmLabel: "Save with remark",
        });
        if (remark === null) { setSaving(false); return; }
        kmRemark = remark;
      }
    }

    // ±5% diesel variance check — disabled for now
    const dieselRemark = form.dieselRemarks;

    // Diesel fills worse than the truck's normal (backend fuel_check.py): say why,
    // or go back and fix the odometer / litres. Asked once for all of them; a
    // fill that already has its reason isn't asked again.
    let dieselEntries = form.dieselEntries;
    if (!ro) {
      const odd = form.dieselEntries
        .map((e, i) => ({ i, check: fillRecorded(e) && !e.mileageReason ? mileageCheck(fillPoints(i), n(e.odometer), n(e.litres), avgKmpl) : null }))
        .filter((x): x is { i: number; check: MileageCheck } => x.check !== null);
      if (odd.length > 0) {
        const why = await askMileageReason(odd.map((x) => ({ label: `Fill #${x.i + 1}`, check: x.check })));
        if (why === null) { setSaving(false); return; }
        const asked = new Set(odd.map((x) => x.i));
        dieselEntries = form.dieselEntries.map((e, i) => (asked.has(i) ? { ...e, mileageReason: why } : e));
      }
    }

    onSubmit({
      ...form,
      dieselEntries,
      kmVarianceRemark: kmRemark,
      dieselRemarks: dieselRemark,
      ...(skipReason ? { skipReason } : {}),
      tripClosedDate:  closure?.closedAt ?? "",
      totalHaltDays:   haltTotalDays > 0   ? String(haltTotalDays)               : "",
      haltPay:         companyHaltPay > 0  ? companyHaltPay.toFixed(2)           : "",
      haltRemarks,
    });
  }

  function updateDieselEntry(index: number, field: keyof DieselEntry, value: string) {
    setForm((prev) => {
      const entries = prev.dieselEntries.map((e, i) => {
        if (i !== index) return e;
        const updated = { ...e, [field]: value };
        // New readings: the mileage is judged again on Save, with a new reason.
        if (field === "odometer" || field === "litres") delete updated.mileageReason;
        const litres = n(field === "litres" ? value : updated.litres);
        const rate = n(field === "costPerLitre" ? value : updated.costPerLitre);
        if (litres > 0 && rate > 0) updated.totalCost = (litres * rate).toFixed(2);
        return updated;
      });
      return { ...prev, dieselEntries: entries };
    });
  }

  function addDieselEntry() {
    setForm((prev) => ({
      ...prev,
      dieselEntries: [...prev.dieselEntries, emptyDieselEntry()],
    }));
  }

  function clearDieselEntry(index: number) {
    setForm((prev) => ({
      ...prev,
      dieselEntries: prev.dieselEntries.map((e, i) => (i === index ? emptyDieselEntry() : e)),
    }));
  }

  function removeDieselEntry(index: number) {
    setForm((prev) => ({
      ...prev,
      dieselEntries: prev.dieselEntries.filter((_, i) => i !== index),
    }));
  }

  if (!trip) return null;

  const ro = readOnly;
  const fc = ro ? `${inputClass} bg-fill-1 cursor-default` : inputClass;
  const roClass = `w-full rounded-lg border border-separator-border bg-fill-1 px-3 py-2 text-sm text-text-primary cursor-not-allowed`;
  // Auto-fetched fields: editable only with autoEditable (Admin or approved request)
  const auto = !!autoEditable && !ro;
  const ac = auto ? inputClass : roClass;
  const fmt = (v: string) => v ? `₹${n(v).toLocaleString("en-IN", { minimumFractionDigits: 2 })}` : "₹0.00";

  const currentTruck   = trucks.find((t) => t.truckId === form.vehicleId);
  // Never the bare ID: the trip's own reg no / driver name when the lists
  // don't have them (e.g. the driver or truck was removed since).
  const tripTruckLabel  = trip.truckRegistration ? `${trip.truckRegistration} (${trip.vehicleId})` : trip.vehicleId;
  const tripDriverLabel = trip.driverName ? `${trip.driverName} (${trip.driverId})` : trip.driverId;
  const displayVehicle = currentTruck?.registrationNumber
    ?? (form.vehicleId === trip.vehicleId ? trip.truckRegistration : null) ?? form.vehicleId;
  const displayDriver  = drivers.find((d) => d.driverId === form.driverId)?.name
    ?? (form.driverId === trip.driverId ? trip.driverName : null) ?? form.driverId;
  // Only validate against the live odometer for a NEW sheet. When editing an existing
  // sheet, the truck's odometer was already advanced to this sheet's end km on save,
  // so comparing its start km against the odometer would always false-positive.
  // Only on the truck's latest trip: an earlier trip filled in late is below the odometer
  // by right (later sheets moved it on) — the km check against its neighbours covers it.
  const startKmTooLow  = !ro && !existingSheet && !!currentTruck && !!kmCheck && !kmCheck.next
    && n(form.startKm) > 0 && n(form.startKm) < Number(currentTruck.odometer);
  const endKmWarning = ro ? undefined : tripLengthWarning(form.startKm, form.endKm);
  const startKmChecks = ro ? [] : (kmCheck?.warnings ?? []).filter((w) => w.field === "start");
  const endKmChecks = ro ? [] : (kmCheck?.warnings ?? []).filter((w) => w.field === "end");


  const tripApproxKm = n(trip?.approxKm ?? "") || n(trip?.approxTripDistance ?? "");

  /** Trip Distance & Cargo → Auto Calculate.
   *  Start KM = the End KM of the truck's last trip sheet, plus the empty run to
   *  this pickup when the last trip ended somewhere else (a linked Return Trip's
   *  empty km; else asked, pre-filled with the way back when the truck returns to
   *  where the last trip started). The truck's first sheet starts at its Our
   *  Fleet odometer. End KM = Start KM + this trip's Approx KM (else the route's),
   *  or the whole journey on an Outstation sheet; never past the next sheet's
   *  Start KM (an earlier trip entered late). Not while an earlier trip has no
   *  sheet; asks before replacing km already typed. Marked "auto calculated". */
  async function autoCalculate() {
    if (!trip || kmOnHead) return;
    if (!form.vehicleId) {
      showError("Pick the truck first.", "Can't auto calculate");
      return;
    }
    const r = await tripsApi.checkSheetKm(trip.id, {
      vehicleId: form.vehicleId, scheduledDate: form.tripScheduledDate, startKm: "", endKm: "",
    }).catch(() => null);
    if (!r) {
      showError("Couldn't look up this truck's last trip. Try again.", "Can't auto calculate");
      return;
    }
    if (!existingSheet && r.missing?.length) {
      showError(missingMessage(r.missing), "Can't auto calculate yet");
      return;
    }
    // What this trip runs: an Outstation sheet covers the whole journey (its Return
    // Trips and empty runs, or there and back to base); else its Approx KM, else the route's.
    const plan = takesReturn(trip.tripCategory) ? linkedAfter?.planned ?? null : null;
    // An Export trip runs its (one-way) route there and back: x 2.
    const legs = isRoundTrip(trip.tripCategory) ? 2 : 1;
    const routeKm = r.expected && !r.expected.pending && r.expected.legs === legs && r.expected.source !== "map" ? r.expected.oneWayKm * legs : 0;
    const runKm = plan?.km || tripApproxKm * legs || routeKm;
    if (!(runKm > 0)) {
      showError("This trip has no Approx KM and its route has no distance. Add Approx KM on the Booking Sheet, or type Start KM and End KM from the odometer.", "Can't auto calculate");
      return;
    }
    const runNote = !plan?.km && !tripApproxKm ? r.expected?.detail : undefined;

    const fmtKm = (v: number) => `${v.toLocaleString("en-IN")} km`;
    const prev = r.previous;
    let base: number;
    let fromOdometer = false;
    let emptyKm = 0;
    let emptyNote: string | undefined;
    let coveredNote: string | undefined;
    if (prev && prev.endKm) {
      base = prev.endKm;
      const linkedReturn = trip.tripCategory === "RETURN TRIP" && !!trip.returnOfTripCode && trip.returnOfTripCode === prev.tripCode;
      // An Outstation trip linked after an Import trip ("Comes after"): that Import
      // sheet holds its whole journey, ending at THIS pickup (its empty run back is
      // in it), so its End KM is the reading here - no question, nothing added
      // (adding the empty run again would count it twice).
      // Also a trip closing a journey: linked after its last Return Load, whose km
      // are on the journey's Import sheet (prev here) - that sheet runs to this pickup.
      const linkedAfterImport = trip.tripCategory !== "RETURN TRIP" && !!trip.returnOfTripCode
        && (trip.returnOfTripCode === prev.tripCode || (!!r.linkedAfter?.headCode && r.linkedAfter.headCode === prev.tripCode));
      const here = form.from || trip.origin || "";
      if (linkedAfterImport) {
        const run = n(trip.emptyKmBefore ?? "");
        const dropAt = trip.returnOfTripCode === prev.tripCode ? prev.destination : trip.returnOfDestination || prev.destination;
        coveredNote = `its sheet covers the whole journey, ending at this pickup (${dropAt || "its drop"} → ${here || "here"}${run ? ` ${fmtKm(run)} empty` : ""} included)`;
      } else if (linkedReturn) {
        // The empty run to this pickup, from the Assign Trip link.
        emptyKm = n(trip.emptyKmBefore ?? "");
        if (emptyKm) emptyNote = `${fmtKm(emptyKm)} empty run to this pickup (Assign Trip)`;
      } else if (prev.endsAt && here && !samePlace(prev.endsAt, here)) {
        // The last trip ended somewhere else: the truck ran empty to this pickup.
        // Those km belong on the odometer (P&L charges them to the trip before).
        const backHome = !!prev.origin && samePlace(prev.origin, here) && prev.approxKm > 0;
        const answer = await prompt({
          title: "Empty run to this pickup?",
          description: `${prev.tripCode} ended ${prev.roundTrip ? "back " : ""}at ${prev.endsAt} (${fmtKm(prev.endKm)}${prev.roundTrip ? ", a round trip" : ""}), but this trip starts at ${here}. `
            + `How many km did the truck run empty to get here? `
            + (backHome ? `It went back to where ${prev.tripCode} started, so about ${fmtKm(prev.approxKm)} (that trip's Approx KM) is filled in. ` : "")
            + `Type 0 if it really started at ${prev.endsAt}, or Cancel and type the Start KM off the odometer.`,
          inputLabel: `Empty km from ${prev.endsAt} to ${here}`,
          placeholder: "e.g. 55",
          defaultValue: backHome ? String(prev.approxKm) : "",
          confirmLabel: "Fill KM",
          required: true,
        });
        if (answer === null) return;
        const v = Number(answer.replace(/,/g, ""));
        if (!Number.isFinite(v) || v < 0) {
          showError("Type the empty km as a number (0 or more).", "Can't auto calculate");
          return;
        }
        emptyKm = v;
        if (v > 0) emptyNote = `${fmtKm(v)} empty run from ${prev.endsAt}`;
      } else if (prev.roundTrip && prev.endsAt) {
        // An Export sheet holds the way back: its End KM is the reading back here.
        coveredNote = `a round trip, back at ${prev.endsAt}`;
      }
    } else if (!existingSheet && !r.next && currentTruck && Number(currentTruck.odometer) > 0) {
      // The truck's first trip sheet: start at its odometer in Our Fleet.
      base = Number(currentTruck.odometer);
      fromOdometer = true;
    } else {
      showError(r.next
        ? `This truck has no trip sheet before this one, and ${r.next.tripCode} starts at ${fmtKm(r.next.startKm)}. Type Start KM from the odometer.`
        : "This truck has no earlier trip sheet and no odometer in Our Fleet. Type Start KM from the odometer.", "Can't auto calculate");
      return;
    }
    const start = Math.round((base + emptyKm) * 100) / 100;
    let end = Math.round((start + runKm) * 100) / 100;
    // An earlier trip entered late: the truck's next sheet already started here.
    let cappedBy: string | undefined;
    if (r.next && r.next.startKm > start && end > r.next.startKm) {
      end = r.next.startKm;
      cappedBy = r.next.tripCode;
    }
    const replacing = [
      form.startKm.trim() && n(form.startKm) !== start ? `Start KM ${fmtKm(n(form.startKm))} → ${fmtKm(start)}` : "",
      form.endKm.trim() && n(form.endKm) !== end ? `End KM ${fmtKm(n(form.endKm))} → ${fmtKm(end)}` : "",
    ].filter(Boolean);
    if (replacing.length) {
      const res = await confirmAction("Replace the KM?", `${replacing.join(", ")}. Replace?`, "Replace");
      if (!res.isConfirmed) return;
    }
    setForm((p) => recalcDerived({ ...p, startKm: String(start), endKm: String(end), kmAuto: "both" }, haltPay));
    setAutoFrom({ tripCode: fromOdometer ? "" : prev!.tripCode, fromOdometer, approxKm: runKm, emptyKm, emptyNote, coveredNote,
      journey: plan ? plan.text : undefined, runNote, cappedBy });
  }
  // An Import sheet whose journey isn't closed yet: its plan ends on an assumed way
  // back to base (no next trip linked) - it can still change.
  const wayBackAssumed = !!trip && takesReturn(trip.tripCategory) && !!linkedAfter
    && (linkedAfter.after.length === 0 || (linkedAfter.after[0].category === "RETURN TRIP" && linkedAfter.planned?.home?.why === "home"));
  // A Return Trip in a journey: its km are on the Outstation trip's sheet.
  const kmOnHead = trip?.tripCategory === "RETURN TRIP" && !!linkedAfter?.km_on_head;
  const autoStart = form.kmAuto === "start" || form.kmAuto === "both";
  const autoEnd = form.kmAuto === "end" || form.kmAuto === "both";
  // The truck's odometer (Our Fleet) ahead of an auto-calculated Start KM: it may
  // have run empty to this pickup. Only for a new sheet (saving moves the odometer).
  const odometerAhead = !ro && !existingSheet && autoStart && !!currentTruck
    ? Number(currentTruck.odometer) - n(form.startKm) : 0;

  // "What you've typed": from Trip Distance & Cargo down, in the form's order.
  // Empty optional boxes are left out; empty required (*) ones say "Not filled".
  const typedSections: TypedSection[] = (() => {
    const money = (v: string) => `₹${n(v).toLocaleString("en-IN", { minimumFractionDigits: 2 })}`;
    const km = (v: string) => `${n(v).toLocaleString("en-IN")} km`;
    const need = (label: string, field: string, v: string, show: (v: string) => string): TypedRow =>
      v === "" || v == null ? { label, field, missing: true } : { label, field, value: show(v) };
    const has = (v: string) => v !== "" && v != null && n(v) !== 0;
    const distance: TypedRow[] = [
      ...(!kmOnHead ? [
        need("Start km", "Start km *", form.startKm, km),
        need("End km", "End km *", form.endKm, km),
        ...(form.totalKm ? [{ label: "Total km", field: "Total km *", value: km(form.totalKm), strong: true }] : []),
      ] : []),
      ...(form.cargoWeight ? [{ label: "Cargo Weight", field: "Cargo Weight (tons)", value: form.cargoWeight }] : []),
    ];
    const fills = form.dieselEntries
      .map((e, i) => ({ e, i }))
      .filter(({ e }) => has(e.litres) || has(e.totalCost));
    const litres = fills.reduce((sum, { e }) => sum + n(e.litres), 0);
    const diesel: TypedRow[] = fills.map(({ e, i }, k) => ({
      label: `Fill ${k + 1}${e.date ? ` · ${formatDate(e.date)}` : ""}${e.fuelStation ? ` · ${e.fuelStation}` : ""}`,
      value: `${n(e.litres).toLocaleString("en-IN")} L${has(e.costPerLitre) ? ` × ₹${e.costPerLitre}` : ""} = ${money(e.totalCost)}`,
      field: "Quantity (Litres)", nth: i,
    }));
    if (fills.length > 1) {
      diesel.push({ label: "Total diesel", value: `${litres.toLocaleString("en-IN")} L · ${money(String(fills.reduce((sum, { e }) => sum + n(e.totalCost), 0)))}`, strong: true });
    }
    const halt: TypedRow[] = [
      ...(companyHaltDays > 0 ? [{ label: `Company halt · ${companyHaltDays} day${companyHaltDays > 1 ? "s" : ""}`, value: money(String(companyHaltPay)) }] : []),
      ...(partyHaltDays > 0 ? [{ label: `Party halt · ${partyHaltDays} day${partyHaltDays > 1 ? "s" : ""} (customer)`, value: money(String(partyHaltPay)) }] : []),
    ];
    const expenseBoxes: [string, string, string][] = [
      ["Port Pass", "Port Pass Expense (பாஸ்) *", form.portPassExpense],
      ["Weight Sheet", "Weight Sheet Expense (எடை) *", form.weightSheetExpense],
      ["Mamol", "Mamol Expense (இறக்கு / ஏற்று மாமூல்) *", form.mamolExpense],
      ["Claimable Mamol", "Claimable Mamol Expense *", form.claimableMamolExpense],
      ["Traffic, RTO / Police", "Traffic, RTO / Police Expense *", form.trafficRtoExpense],
      ["Lift On / Off", "Lift On / Off (லிப்டான்) *", form.liftOnOffExpense],
      ["Crane Operator", "Crane Operator Expense *", form.craneOperatorExpense],
      ["Parking", "Parking Expenses *", form.parkingExpense],
      ["Other Expenses", "Other Expenses *", form.otherExpenses],
    ];
    // Required, but a 0 is fine: shown only when it has an amount, flagged when empty.
    const expenses: TypedRow[] = expenseBoxes
      .filter(([, , v]) => v === "" || v == null || n(v) !== 0)
      .map(([label, field, v]) => need(label, field, v, money));
    if (has(form.tripExpensesTotal)) expenses.push({ label: "Trip Expenses total", value: money(form.tripExpensesTotal), strong: true });
    const settlement: TypedRow[] = [
      ...(has(form.driverPay) ? [{ label: "Driver Batta", field: "Driver Batta Amount (₹)", value: money(form.driverPay) }] : []),
      ...(has(form.driverAdvance) ? [{ label: "Driver Advance", field: "Driver Advance (₹)", value: money(form.driverAdvance) }] : []),
      ...(has(form.additionalDriverAdvance) ? [{ label: "Additional Driver Advance", field: "Additional Driver Advance (₹)", value: money(form.additionalDriverAdvance) }] : []),
      ...(form.driverBalance !== "" && form.driverBalance != null ? [{ label: "Driver Balance", field: "Driver Balance", value: money(form.driverBalance), strong: true }] : []),
    ];
    const summary: TypedRow[] = [
      ...(has(form.driverExpensesTotal) ? [{ label: "Driver Expenses (out-of-pocket)", value: money(form.driverExpensesTotal) }] : []),
      ...(has(form.totalExpense) ? [{ label: "Total Expense", value: money(form.totalExpense), strong: true }] : []),
    ];
    return [
      { title: "Trip Distance & Cargo", rows: distance },
      { title: "Diesel", rows: diesel },
      { title: "Halt", rows: halt },
      { title: "Trip Expenses", rows: expenses },
      { title: "Toll", rows: [need("Toll Charges", "Toll Charges (டோல்) *", form.tollCharges, money)].filter((r) => r.missing || n(form.tollCharges) !== 0) },
      { title: "Driver Settlement", rows: settlement },
      { title: "Expense Summary", rows: summary },
      { title: "Remarks", rows: form.remarks?.trim() ? [{ label: "Remarks", field: "Remarks *", value: form.remarks.trim() }]
                                 : ro ? [] : [{ label: "Remarks", field: "Remarks *", missing: true }] },
    ];
  })();

  async function savePaper(photo: Blob, kind: TripPaperKind, source?: PaperSource) {
    if (!tripDbId) throw new Error("This trip isn't saved yet.");
    const saved = await tripsApi.addPaper(tripDbId, photo, kind, source);
    setPapers((list) => [...list, saved]);
    // Show it beside the form straight away (computer screens).
    if (window.matchMedia("(min-width: 1024px)").matches) setPhotosOpen(true);
    return saved.id;
  }

  /** Edit: the photo cut again by hand. */
  async function recutPaper(id: number, photo: Blob, corners: PaperCorners) {
    if (!tripDbId) return;
    const updated = await tripsApi.recutPaper(tripDbId, id, photo, corners);
    setPapers((list) => list.map((p) => (p.id === updated.id ? updated : p)));
  }

  /** From the camera: a photo just taken, not wanted after all. */
  async function takeBackPaper(id: number) {
    if (!tripDbId) return;
    await tripsApi.removePaper(tripDbId, id);
    setPapers((list) => list.filter((p) => p.id !== id));
  }

  async function changePaperKind(page: SheetPage, kind: TripPaperKind) {
    if (page.photoId == null || !tripDbId) return;
    try {
      const updated = await tripsApi.setPaperKind(tripDbId, page.photoId, kind);
      setPapers((list) => list.map((p) => (p.id === updated.id ? updated : p)));
    } catch (e) {
      showError(e instanceof Error ? e.message : "The type couldn't be changed.", "Not changed");
    }
  }

  async function removePaper(page: SheetPage) {
    if (page.photoId == null || !tripDbId) return;
    const ok = await confirm({
      title: `Remove ${page.label}?`,
      description: "This photo will be deleted from the trip. The form isn't changed.",
      confirmLabel: "Remove", tone: "danger",
    });
    if (!ok) return;
    try {
      await tripsApi.removePaper(tripDbId, page.photoId);
      setPapers((list) => list.filter((p) => p.id !== page.photoId));
      showSuccess("Photo removed");
    } catch (e) {
      showError(e instanceof Error ? e.message : "The photo couldn't be removed.", "Not removed");
    }
  }

  return (
    <>
    <Dialog open={open} onClose={onClose} title={ro ? `View Trip Sheet — ${trip.tripId}` : `Trip Sheet — ${trip.tripId}`} className="max-w-4xl" tour={ro ? undefined : "trip-sheet"} calculator
      headerRight={
        <div className="flex items-center gap-1">
          {!ro && (
            <button
              type="button"
              onClick={() => setCameraOpen(true)}
              disabled={!tripDbId || papers.length >= PAPERS_LIMIT}
              title={papers.length >= PAPERS_LIMIT ? `This trip already has ${PAPERS_LIMIT} papers. Remove one to add another.` : "Photograph the trip sheet, diesel bills and other bills"}
              data-tour="snap-to-fill"
              className="flex h-8 items-center gap-1.5 rounded-lg border border-border-button-default px-2.5 text-xs font-medium text-text-secondary outline-none transition-colors hover:border-border-button-hover hover:bg-fill-2 hover:text-text-primary focus-visible:ring-2 focus-visible:ring-border-focus-ring"
            >
              <CameraIcon className="size-4" />
              Snap To Fill
            </button>
          )}
          {!ro && <PhoneLinkChip phone={phone} onOpen={() => setCameraOpen(true)} />}
          {open && existingSheet && tripDbId && <TripRecordButton tripDbId={tripDbId} tripCode={trip.tripId} version={paperPages.map((p) => p.key + p.kind).join()} />}
          {paperPages.length > 0 && (
            <SheetPhotosToggle open={photosOpen} onOpenChange={setPhotosOpen} count={paperPages.length}
              onSmallScreen={() => setFullPage(paperPages[0])} />
          )}
          <TypedSoFarToggle open={typedOpen} onOpenChange={setTypedOpen} />
        </div>
      }
      sidePanel={typedOpen ? <TypedSoFarPanel sections={typedSections} formRoot={formRef} onClose={() => setTypedOpen(false)} />
        : photosOpen ? (
          <SheetPhotosPanel pages={paperPages} loading={papersLoading} readOnly={!!ro} onClose={() => setPhotosOpen(false)}
            onSnap={() => setCameraOpen(true)} onRemove={removePaper} onEdit={setEditPage} onChangeKind={changePaperKind} onFullScreen={setFullPage} />
        ) : undefined}>
      <form ref={formRef} onSubmit={handleSubmit} className="flex flex-col gap-5">
        {/* An earlier trip of this truck has no sheet: say so on top, blur the form. */}
        {missingFirst && !missingOverride && (
          <div role="alert" className="sticky top-0 z-10 flex flex-col gap-3 rounded-xl border border-warning-border bg-warning-surface px-4 py-3.5 shadow-sm">
            <div className="flex items-start gap-3">
              <WarnIcon className="mt-0.5 h-5 w-5 shrink-0 text-warning-text" />
              <div className="min-w-0">
                <p className="text-body-semibold text-text-primary">
                  Enter the trip sheet for {missingFirst.map((m) => m.tripCode).slice(0, 3).join(", ")}
                  {missingFirst.length > 3 ? ` and ${missingFirst.length - 3} more` : ""} first
                </p>
                <p className="mt-0.5 text-xs text-text-secondary">{missingMessage(missingFirst)}</p>
              </div>
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              {isAdmin && (
                <button type="button" onClick={() => setMissingOverride(true)}
                  className="rounded-lg border border-warning-border bg-background-primary-default px-3 py-1.5 text-caption-1-semibold text-warning-text hover:bg-warning-surface-strong">
                  Continue anyway (Admin)
                </button>
              )}
              <button type="button" onClick={onClose}
                className="rounded-lg bg-accent-solid px-4 py-1.5 text-caption-1-semibold text-on-solid hover:bg-accent-solid-hover">
                Close
              </button>
            </div>
          </div>
        )}
        <div
          inert={!!missingFirst && !missingOverride}
          aria-hidden={!!missingFirst && !missingOverride}
          className={cn("flex flex-col gap-5 transition-[filter]", missingFirst && !missingOverride && "pointer-events-none select-none blur-sm")}
        >
        {!ro && tripDbId && (
          <SheetReader key={`${tripDbId}-${given ? JSON.stringify(given) : ""}`} given={given} tripId={tripDbId} form={form} papers={papers} readNow={missingFirst && !missingOverride ? 0 : readNow} hasDriverPhotos={!!driverEnd?.has_sheet || driverFills.length > 0} onFill={fillFromPhotos} />
        )}
        {/* ── 1. Trip Information ── */}
        <p className={sh}>Trip Information</p>
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
          <Field label="Trip Sheet No">
            <input className={roClass} value={form.tripSheetNo} readOnly disabled placeholder="Auto-generated from booking reference" />
          </Field>
          <Field label="Booking Reference Number">
            <input className={roClass} value={form.bookingReferenceNo} readOnly disabled />
          </Field>
          {form.containerType === "2 X 20 FEET CONTAINERS" ? (
            <>
              <Field label="Container Number 1">
                <input className={ac} value={form.containerNumber1} readOnly={!auto} disabled={!auto} onChange={(e) => set("containerNumber1", e.target.value)} />
              </Field>
              <Field label="Container Number 2">
                <input className={ac} value={form.containerNumber2} readOnly={!auto} disabled={!auto} onChange={(e) => set("containerNumber2", e.target.value)} />
              </Field>
            </>
          ) : (
            <Field label="Container Number">
              <input className={ac} value={form.containerNumber} readOnly={!auto} disabled={!auto} onChange={(e) => set("containerNumber", e.target.value)} />
            </Field>
          )}
          <Field label="Container Specification">
            <input className={ac} value={form.containerType} readOnly={!auto} disabled={!auto} onChange={(e) => set("containerType", e.target.value)} />
          </Field>
          <Field label="Shipping Line">
            <input className={ac} value={form.line} readOnly={!auto} disabled={!auto} onChange={(e) => set("line", e.target.value)} />
          </Field>
          <Field label="Trip Category">
            <input className={ac} value={form.tripType} readOnly={!auto} disabled={!auto} onChange={(e) => set("tripType", e.target.value)} />
          </Field>
          <Field label="Assigned Vehicle">
            {auto ? (
              <GlassSelect
                aria-label="Assigned Vehicle"
                placeholder="Select truck"
                value={form.vehicleId}
                onChange={(v) => set("vehicleId", v)}
                options={withTripOwn(trucks.map((t) => ({ value: t.truckId, label: `${t.registrationNumber} (${t.truckId})` })), trip.vehicleId, tripTruckLabel)}
              />
            ) : (
              <input className={roClass} value={displayVehicle} readOnly disabled />
            )}
          </Field>
          <Field label="Assigned Driver">
            {auto ? (
              <GlassSelect
                aria-label="Assigned Driver"
                placeholder="Select driver"
                value={form.driverId}
                onChange={(v) => set("driverId", v)}
                options={withTripOwn(drivers.map((d) => ({ value: d.driverId, label: `${d.name} (${d.driverId})` })), trip.driverId, tripDriverLabel)}
              />
            ) : (
              <input className={roClass} value={displayDriver} readOnly disabled />
            )}
          </Field>
          <Field label="Booking Date">
            {auto ? (
              <DatePickerInput value={form.bookingDate} onChange={(v) => set("bookingDate", v)} clearable={false} />
            ) : (
              <input className={roClass} value={form.bookingDate ? form.bookingDate.split("-").reverse().join("-") : ""} readOnly disabled />
            )}
          </Field>
          <Field label="Trip Scheduled Date">
            {auto ? (
              <DatePickerInput value={form.tripScheduledDate} onChange={(v) => set("tripScheduledDate", v)} clearable={false} />
            ) : (
              <input className={roClass} value={form.tripScheduledDate ? form.tripScheduledDate.split("-").reverse().join("-") : ""} readOnly disabled />
            )}
          </Field>
          <Field label="Trip Completed Date">
            {auto ? (
              <DatePickerInput value={form.tripCompletedDate} onChange={(v) => set("tripCompletedDate", v)} clearable={false} />
            ) : (
              <input className={roClass} value={form.tripCompletedDate ? form.tripCompletedDate.split("-").reverse().join("-") : ""} readOnly disabled />
            )}
          </Field>
          <Field label="Trip Closed Date">
            <input className={roClass} value={closure?.closedAt ? closure.closedAt.split("-").reverse().join("-") : ""} readOnly disabled placeholder="Auto-fetched on close" />
          </Field>
          <Field label="Date of Trip Sheet Entry">
            <input
              type="text"
              readOnly
              disabled
              value={form.tripSheetDate ? form.tripSheetDate.split("-").reverse().join("-") : "—"}
              className={`${inputClass} cursor-not-allowed bg-fill-1 text-text-secondary`}
              title="Auto-set to today when first opened — cannot be changed"
            />
            <span className="mt-1 text-xs text-text-tertiary">Auto-set to today. Non-editable.</span>
          </Field>
        </div>

        {/* ── 2. Route Information ── */}
        <p className={sh}>Route Information</p>
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-3">
          <Field label="From">
            <input className={ac} value={form.from} readOnly={!auto} disabled={!auto} onChange={(e) => set("from", e.target.value)} />
          </Field>
          <Field label="To">
            <input className={ac} value={form.to} readOnly={!auto} disabled={!auto} onChange={(e) => set("to", e.target.value)} />
          </Field>
          <Field label="Approx Distance for this Trip">
            <input
              className={roClass}
              value={approxKmText(trip.approxKm, trip.approxTripDistance, trip.tripCategory)}
              readOnly
              disabled
            />
          </Field>
          <Field label="Clearing Agent">
            <input className={roClass} value={form.clearingAgent} readOnly disabled placeholder="Auto-fetched from trip" />
          </Field>
        </div>
        {/* An Outstation trip with something linked after it: the whole journey as
            cards — this trip, the empty run, its Return Load (and the chain) — or, when
            it was booked as "no Return Load", this trip and the empty run back. */}
        {takesReturn(trip.tripCategory) && linkedAfter && linkedAfter.after.length > 0 && (() => {
          const first = linkedAfter.after[0];
          const hasReturn = first.category === "RETURN TRIP";
          const chain = hasReturn ? linkedAfter.after : [first];
          const drop = form.to || trip.destination || "";
          const ownKm = n(trip.approxKm ?? "") || n(trip.approxTripDistance ?? "");
          type Leg = { kind: "trip" | "empty"; code?: string; label: string; from: string; to: string; km: number | null; note?: string };
          const legs: Leg[] = [{ kind: "trip", code: trip.tripId, label: "This trip \u00b7 Outstation", from: form.from || trip.origin || "?", to: drop || "?", km: ownKm || null }];
          let at = drop;
          for (const r of chain) {
            const emptyTo = hasReturn ? (r.origin || "?") : (r.empty_km_source === "back" ? (trip.origin || r.origin || "?") : (r.origin || "?"));
            legs.push({ kind: "empty", label: "Empty run", from: at || "?", to: emptyTo, km: r.empty_km_before,
              note: r.empty_km_source === "same" || r.empty_km_before === 0 ? "Same place" : emptyKmNote(r.empty_km_source, null) ?? undefined });
            if (hasReturn) {
              legs.push({ kind: "trip", code: r.trip_code, label: "Return Load", from: r.origin || "?", to: r.destination || "?", km: r.approx_km,
                note: r.has_sheet ? "Sheet entered" : "Sheet not entered yet" });
              at = r.destination || "";
            }
          }
          // The empty run that closes the journey (back to base, or to the next Outstation pickup).
          const home = hasReturn ? linkedAfter.planned?.home ?? null : null;
          if (home && home.km !== 0) {
            legs.push({ kind: "empty", label: home.why === "home" ? "Way back to base · assumed" : `Empty run to ${home.code}’s pickup`,
              from: home.from, to: home.to, km: home.km,
              note: home.km == null ? "Not measured yet" : home.why === "home" ? "No next trip linked yet · measured on the map" : "Measured on the map" });
          }
          const loaded = legs.filter((l) => l.kind === "trip").reduce((a, l) => a + (l.km ?? 0), 0);
          const empty = legs.filter((l) => l.kind === "empty").reduce((a, l) => a + (l.km ?? 0), 0);
          const unknown = legs.some((l) => l.km == null);
          const fmt = (v: number) => `${v.toLocaleString("en-IN")} km`;
          const when = linkedAfter.no_return_confirmed_at
            ? new Date(linkedAfter.no_return_confirmed_at + (linkedAfter.no_return_confirmed_at.endsWith("Z") ? "" : "Z")).toLocaleDateString("en-IN", { day: "numeric", month: "short" })
            : "";
          return (
            <div className={cn("flex flex-col gap-3 rounded-xl border px-4 py-3",
              hasReturn ? "border-success-border bg-success-surface" : "border-warning-border bg-warning-surface")}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className={cn("flex items-center gap-2 text-caption-1-semibold uppercase tracking-wide", hasReturn ? "text-success-text" : "text-warning-text")}>
                  <LinkIcon className="h-4 w-4" />
                  {hasReturn ? `Has a Return Load \u00b7 ${first.trip_code}` : "No Return Load \u00b7 came back empty"}
                </span>
                {!hasReturn && (
                  <span className="text-xs text-text-secondary">
                    Confirmed{linkedAfter.no_return_confirmed_by ? ` by ${linkedAfter.no_return_confirmed_by}` : ""}{when ? ` on ${when}` : ""} when {first.trip_code} was booked
                  </span>
                )}
              </div>

              {/* The journey, leg by leg. */}
              <div className="flex flex-wrap items-stretch gap-2">
                {legs.map((l, i) => (
                  <div key={i} className="flex min-w-[180px] flex-1 items-center gap-2">
                    {i > 0 && <span className="hidden shrink-0 text-text-tertiary sm:block">›</span>}
                    <div className={cn(
                      "flex min-w-0 flex-1 flex-col gap-1 rounded-lg border px-3 py-2",
                      l.kind === "empty"
                        ? "border-dashed border-separator-border bg-background-primary-default/60"
                        : i === 0 ? "border-accent-border bg-background-primary-default ring-2 ring-accent-solid/15" : "border-separator-border bg-background-primary-default",
                    )}>
                      <div className="flex items-center justify-between gap-2">
                        <span className={cn("truncate text-caption-1-semibold", l.kind === "empty" ? "text-text-tertiary" : "text-text-secondary")}>
                          {l.code ? <span className="tabular-nums text-text-primary">{l.code}</span> : null}{l.code ? " \u00b7 " : ""}{l.label}
                        </span>
                        <span className={cn("shrink-0 text-body-semibold tabular-nums", l.kind === "empty" ? "text-text-secondary" : "text-text-primary")}>
                          {l.km != null ? fmt(l.km) : "\u2014"}
                        </span>
                      </div>
                      <div className="flex min-w-0 items-center gap-1.5 text-caption-1-semibold text-text-primary">
                        <span className="min-w-0 truncate" title={l.from}>{l.from}</span>
                        <span className="flex min-w-4 flex-1 items-center">
                          <span className={cn("h-0 flex-1 border-t-2", l.kind === "empty" ? "border-dashed border-separator-border" : "border-dotted border-accent-border-strong")} />
                          <TruckIcon className={cn("mx-0.5 h-3.5 w-3.5 shrink-0", l.kind === "empty" ? "text-text-tertiary" : "text-accent-text")} />
                          <span className={cn("h-0 flex-1 border-t-2", l.kind === "empty" ? "border-dashed border-separator-border" : "border-dotted border-accent-border-strong")} />
                        </span>
                        <span className="min-w-0 truncate" title={l.to}>{l.to}</span>
                      </div>
                      {l.note && <span className="truncate text-xs text-text-tertiary">{l.note}</span>}
                    </div>
                  </div>
                ))}
              </div>

              <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
                <p className="flex items-start gap-1 text-xs text-text-secondary">
                  <WarnIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>
                    End KM here = the odometer at the end of the whole journey:{" "}
                    <b>{legs[legs.length - 1].to}</b>
                    {hasReturn
                      ? `${home && home.km !== 0 ? `, after ${chain[chain.length - 1].trip_code} and the empty run ${home.why === "home" ? "back to base" : "to the next pickup"}` : `, when ${chain[chain.length - 1].trip_code} ends`}. ${chain.map((r) => r.trip_code).join(" and ")} ${chain.length > 1 ? "have" : "has"} no km of ${chain.length > 1 ? "their" : "its"} own.`
                      : `, ${first.empty_km_source === "back" ? "back at base" : `where ${first.trip_code} picks up`}.`}
                  </span>
                </p>
                <p className="shrink-0 text-xs text-text-secondary">
                  {hasReturn ? "Whole journey" : "This trip + empty run"}:{" "}
                  <b className="tabular-nums text-text-primary">{unknown ? "\u2248 " : ""}{fmt(loaded + empty)}</b>{" "}
                  ({fmt(loaded)} loaded + {fmt(empty)} empty)
                </p>
              </div>
            </div>
          );
        })()}
        {/* An Import trip with nothing linked after it yet: the sheet counts a way back
            to base (that's where the km come from). Shown as an assumption - staff
            don't record where the truck went after the drop. */}
        {takesReturn(trip.tripCategory) && linkedAfter && linkedAfter.after.length === 0 && (() => {
          const fmt = (v: number) => `${v.toLocaleString("en-IN")} km`;
          const ownKm = n(trip.approxKm ?? "") || n(trip.approxTripDistance ?? "");
          const total = linkedAfter.planned?.km ?? 0;
          const there = ownKm || (total ? total / 2 : 0);
          const back = total ? total - there : there;
          const from = form.from || trip.origin || "?";
          const drop = form.to || trip.destination || "?";
          const line = (dashed: boolean) => (
            <span className="flex min-w-4 flex-1 items-center">
              <span className={cn("h-0 flex-1 border-t-2", dashed ? "border-dashed border-separator-border" : "border-dotted border-accent-border-strong")} />
              <TruckIcon className={cn("mx-0.5 h-3.5 w-3.5 shrink-0", dashed ? "text-text-tertiary" : "text-accent-text")} />
              <span className={cn("h-0 flex-1 border-t-2", dashed ? "border-dashed border-separator-border" : "border-dotted border-accent-border-strong")} />
            </span>
          );
          return (
            <div className="flex flex-col gap-3 rounded-xl border border-accent-border bg-accent-surface px-4 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-2 text-caption-1-semibold uppercase tracking-wide text-accent-text">
                  <LinkIcon className="h-4 w-4" />
                  Journey · {trip.tripId}
                </span>
                <span className="rounded-full border border-separator-border bg-background-primary-default px-2 py-0.5 text-xs text-text-secondary">
                  No Return Load booked
                </span>
              </div>
              <div className="grid grid-cols-[auto_1fr_auto] items-center gap-x-3 gap-y-2">
                <span className="text-caption-1-semibold uppercase tracking-wide text-text-secondary">This trip</span>
                <div className="flex min-w-0 items-center gap-1.5 text-caption-1-semibold text-text-primary">
                  <span className="min-w-0 truncate" title={from}>{from}</span>{line(false)}<span className="min-w-0 truncate" title={drop}>{drop}</span>
                </div>
                <span className="text-right text-body-semibold tabular-nums text-text-primary">{there ? fmt(there) : "—"}</span>

                <span className="text-caption-1-semibold uppercase tracking-wide text-text-tertiary">Way back</span>
                <div className="flex min-w-0 items-center gap-1.5 text-caption-1-semibold text-text-secondary opacity-80">
                  <span className="min-w-0 truncate" title={drop}>{drop}</span>{line(true)}<span className="min-w-0 truncate" title={from}>{from}</span>
                </div>
                <span className="flex items-center justify-end gap-1.5 text-body-semibold tabular-nums text-text-secondary">
                  <span className="rounded border border-dashed border-separator-border px-1.5 py-px text-[10px] font-semibold uppercase tracking-wide text-text-tertiary">Assumed</span>
                  {back ? fmt(back) : "—"}
                </span>
              </div>
              <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
                <p className="max-w-xl text-xs text-text-secondary">
                  The way back is counted because no Return Load is booked {"—"} it{"’"}s how this sheet{"’"}s km are worked out,
                  not a record of where the truck went. If it brought a load back, book a Return Load (After Import) for {trip.tripId}.
                </p>
                <p className="shrink-0 text-xs text-text-secondary">
                  Whole journey: <b className="tabular-nums text-text-primary">{total || there ? fmt(total || there * 2) : "—"}</b>
                </p>
              </div>
            </div>
          );
        })()}
        {/* Linked on the Assign Trip form: a Return Trip attached to the trip it comes
            back after, or an Outstation trip after one with no Return Load. */}
        {trip.returnOfTripId && (() => {
          const isReturn = trip.tripCategory === "RETURN TRIP";
          // After a Return Load that left its journey open: this trip closed it.
          const closes = !isReturn && trip.returnOfCategory === "RETURN TRIP";
          const km = trip.emptyKmBefore !== "" && trip.emptyKmBefore != null ? Number(trip.emptyKmBefore) : null;
          const note = emptyKmNote(trip.emptyKmSource, trip.emptyKmBy);
          return (
            <div className="flex items-start gap-4 rounded-xl border border-accent-border bg-accent-surface px-4 py-3">
              <span className="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-accent-border bg-background-primary-default">
                <LinkIcon className="h-5 w-5 text-accent-text" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-caption-1-semibold uppercase tracking-wide text-accent-text">
                    {isReturn ? "Return Load attached to" : closes ? "Closes the journey after" : "Comes after"}
                  </span>
                  <span className="rounded-md border border-accent-border bg-background-primary-default px-2 py-0.5 text-caption-1-semibold tabular-nums text-text-primary">
                    {trip.returnOfTripCode || "the last trip"}
                  </span>
                  <span className="rounded-full bg-background-primary-default px-2 py-0.5 text-caption-1-medium text-text-secondary">
                    {trip.returnOfCategory === "RETURN TRIP" ? "Return Load" : "Import trip"}
                    {!isReturn && !closes ? " · no Return Load" : ""}
                  </span>
                </div>
                {/* That trip's own run: done, on its own sheet - small and faded. */}
                {(trip.returnOfOrigin || trip.returnOfDestination) && (
                  <div className="mt-2 flex items-center gap-2 text-xs text-text-tertiary">
                    <span className="w-24 shrink-0">Its trip (done)</span>
                    <span className="min-w-0 max-w-[35%] truncate" title={trip.returnOfOrigin || undefined}>{trip.returnOfOrigin || "?"}</span>
                    <span className="h-0 min-w-6 flex-1 border-t border-separator-border" />
                    <span className="min-w-0 max-w-[35%] truncate" title={trip.returnOfDestination || undefined}>{trip.returnOfDestination || "?"}</span>
                  </div>
                )}
                {/* The empty run this link adds: that trip's drop (-> base) -> this pickup. */}
                <div className="mt-2 flex items-center gap-2">
                  <span className="w-24 shrink-0 text-caption-1-semibold uppercase tracking-wide text-accent-text">Empty run</span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center">
                      <span className="h-2.5 w-2.5 shrink-0 rounded-full border-2 border-accent-text bg-background-primary-default" />
                      <span className="mx-1 h-0 flex-1 border-t-2 border-dashed border-accent-border-strong" />
                      <span className="shrink-0 rounded-full border border-accent-border bg-background-primary-default px-2.5 py-0.5 text-caption-1-semibold tabular-nums text-accent-text shadow-sm">
                        {km != null && Number.isFinite(km) ? (Math.round(km) === 0 ? "0 km · same place" : `${Math.round(km).toLocaleString("en-IN")} km`) : "No km saved"}
                      </span>
                      <span className="mx-1 h-0 flex-1 border-t-2 border-dashed border-accent-border-strong" />
                      <MapPin className="h-4 w-4 shrink-0 text-accent-text" />
                    </div>
                    <div className="mt-1 flex items-baseline justify-between gap-4 text-body-semibold text-text-primary">
                      <span className="min-w-0 truncate" title={trip.returnOfDestination || undefined}>{trip.returnOfDestination || "?"}</span>
                      {trip.emptyKmSource === "via_base" && (closes || trip.returnOfOrigin) && (
                        <span className="min-w-0 truncate text-caption-1-medium text-text-secondary" title={closes ? undefined : trip.returnOfOrigin || undefined}>via {closes ? "base" : trip.returnOfOrigin}</span>
                      )}
                      <span className="min-w-0 truncate text-right" title={trip.origin || undefined}>{trip.origin || "this pickup"}</span>
                    </div>
                  </div>
                </div>
                <p className="mt-1.5 text-xs text-text-tertiary">
                  Empty running (no load, no customer) from where {trip.returnOfTripCode || "that trip"} dropped to this trip&apos;s pickup.{note ? ` ${note}.` : ""}
                  {closes && " It closed that Return Load's journey: these km are on its Import trip's sheet, not this one's."}
                </p>
              </div>
            </div>
          );
        })()}

        {/* ── 3. Hire ── */}
        <p className={sh}>Hire</p>
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
          <Field label="Hire Amount *">
            <DecimalInput allowSums type="number" min="0" className={ac} value={form.hireAmount} readOnly={!auto} disabled={!auto} onChange={(e) => set("hireAmount", e.target.value)} />
          </Field>

          {/* Driver Settlement Preview card */}
          <div className="rounded-xl border border-teal-border bg-teal-surface px-4 py-3.5 flex flex-col gap-2">
            <p className="text-caption-2-semibold text-teal-text">Driver Settlement</p>
            <div className="flex items-center justify-between">
              <span className="text-xs text-teal-text">Driver Batta</span>
              <span className="text-body-semibold text-teal-text-strong">{fmt(form.driverPay)}</span>
            </div>
            <div className="h-px bg-teal-surface-strong" />
            <div className="flex items-center justify-between">
              <span className="text-xs text-teal-text">Driver Advance</span>
              <span className="text-body-semibold text-teal-text-strong">
                {form.driverAdvance ? `₹${Number(form.driverAdvance).toLocaleString("en-IN", { minimumFractionDigits: 2 })}` : "₹0.00"}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-xs text-teal-text">Additional Advance</span>
              <span className="text-body-semibold text-teal-text-strong">
                {form.additionalDriverAdvance ? `₹${Number(form.additionalDriverAdvance).toLocaleString("en-IN", { minimumFractionDigits: 2 })}` : "₹0.00"}
              </span>
            </div>
          </div>
        </div>

        {/* ── 4. Trip Distance & Cargo ── (Auto Calculate on the right; what it fills in comes next) */}
        <div className="flex items-center justify-between gap-3 rounded-lg bg-accent-surface px-3 py-1.5">
          <p className="text-caption-1-semibold text-accent-text-strong">Trip Distance & Cargo</p>
          {!ro && !kmOnHead && (
            <button
              type="button"
              onClick={autoCalculate}
              className="flex h-7 items-center gap-1.5 whitespace-nowrap rounded-lg border border-accent-border bg-background-primary-default px-2.5 text-caption-1-semibold text-accent-text transition-colors hover:bg-accent-surface-strong"
            >
              <AutoIcon className="h-3.5 w-3.5" />
              Auto Calculate
            </button>
          )}
        </div>
        {takesReturn(trip.tripCategory) && linkedAfter?.journey_changed && (
          <p className="flex items-start gap-1.5 rounded-lg border border-warning-border bg-warning-surface px-3 py-2 text-xs text-warning-text">
            <WarnIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              The journey changed after this sheet was saved (a Return Load was attached, or a linked trip was detached, cancelled or deleted). This sheet has{" "}
              <b>{linkedAfter.journey_changed.saved_km.toLocaleString("en-IN")} km</b>; the journey now plans{" "}
              <b>{linkedAfter.journey_changed.planned_km.toLocaleString("en-IN")} km</b>. Check End KM.
            </span>
            {!ro && n(form.startKm) > 0 && (() => {
              const planned = linkedAfter.journey_changed.planned_km;
              const end = Math.round((n(form.startKm) + planned) * 100) / 100;
              if (n(form.endKm) === end) return null;
              return (
                <button type="button"
                  onClick={() => {
                    setForm((p) => recalcDerived({ ...p, endKm: String(end), kmAuto: p.kmAuto === "start" || p.kmAuto === "both" ? "both" : "end" }, haltPay));
                    setAutoFrom((a) => ({ ...(a ?? { tripCode: "", fromOdometer: false, emptyKm: 0 }), approxKm: planned,
                      journey: linkedAfter.planned?.text ?? undefined, runNote: undefined, cappedBy: undefined }));
                  }}
                  className="ml-auto shrink-0 self-center rounded-lg border border-warning-border bg-background-primary-default px-3 py-1 text-caption-1-semibold text-warning-text hover:bg-warning-surface-strong">
                  Update End KM to {end.toLocaleString("en-IN")}
                </button>
              );
            })()}
          </p>
        )}
        {trip.tripCategory === "RETURN TRIP" && !kmOnHead && !!existingSheet && !(n(form.startKm) > 0) && !(n(form.endKm) > 0) && !ro && (
          <p className="flex items-start gap-1.5 rounded-lg border border-warning-border bg-warning-surface px-3 py-2 text-xs text-warning-text">
            <WarnIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>This Return Load&apos;s sheet has no km. If its km are on its Outstation trip&apos;s sheet, attach it to that trip on the Assign Trip form; otherwise enter its Start KM and End KM.</span>
          </p>
        )}
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
          {kmOnHead ? (() => {
            const head = linkedAfter?.journey_head;
            const own = linkedAfter?.own_km;
            const code = head?.trip_code ?? "the Outstation trip";
            const fmt = (v: number) => `${v.toLocaleString("en-IN")} km`;
            const box = "flex min-w-[150px] flex-1 flex-col gap-0.5 rounded-lg border bg-background-primary-default px-3 py-2";
            return (
              <div className="flex flex-col gap-3 rounded-xl border border-accent-border bg-accent-surface px-4 py-3 sm:col-span-2">
                <div className="flex items-start gap-3">
                  <LinkIcon className="mt-0.5 h-5 w-5 shrink-0 text-accent-text" />
                  <div className="min-w-0 text-xs text-text-secondary">
                    <p className="text-body-semibold text-text-primary">The km are on {code}&apos;s sheet</p>
                    <p className="mt-0.5">
                      This Return Load is part of {code}&apos;s journey. That sheet&apos;s End KM is the odometer at the end of the whole journey
                      {head?.planned ? ` (${head.planned.text} = ${fmt(head.planned.km)})` : ""}, so no Start / End KM here.
                    </p>
                  </div>
                </div>
                {own && (
                  <div className="flex flex-wrap items-stretch gap-2">
                    {own.empty_km > 0 && (
                      <div className={cn(box, "border-dashed border-separator-border")}>
                        <span className="text-caption-1-semibold text-text-tertiary">Empty run before</span>
                        <span className="truncate text-xs text-text-secondary">{trip.returnOfDestination || "?"} → {form.from || trip.origin || "?"}</span>
                        <span className="text-body-semibold tabular-nums text-text-primary">{fmt(own.empty_km)}</span>
                      </div>
                    )}
                    <div className={cn(box, "border-separator-border")}>
                      <span className="text-caption-1-semibold text-text-tertiary">This trip</span>
                      <span className="truncate text-xs text-text-secondary">{form.from || trip.origin || "?"} → {form.to || trip.destination || "?"}</span>
                      <span className="text-body-semibold tabular-nums text-text-primary">{own.trip_km ? fmt(own.trip_km) : "—"}</span>
                    </div>
                    {own.home_km > 0 && (
                      <div className={cn(box, "border-dashed border-separator-border")}>
                        <span className="text-caption-1-semibold text-text-tertiary">Empty run back to base</span>
                        <span className="truncate text-xs text-text-secondary">from {form.to || trip.destination || "?"}</span>
                        <span className="text-body-semibold tabular-nums text-text-primary">{fmt(own.home_km)}</span>
                      </div>
                    )}
                    <div className={cn(box, "border-accent-border ring-2 ring-accent-solid/15")}>
                      <span className="text-caption-1-semibold text-accent-text">This trip&apos;s km</span>
                      <span className="text-body-semibold tabular-nums text-text-primary">{fmt(own.planned_km)} planned</span>
                      {own.share_km != null ? (
                        <span className="text-xs text-text-secondary">
                          <b className="tabular-nums text-text-primary">{fmt(own.share_km)}</b> used in P&amp;L (its Approx KM). The rest of the journey&apos;s {fmt(own.journey_km ?? 0)} km is Empty running, a line of its own.
                        </span>
                      ) : (
                        <span className="text-xs text-text-tertiary">The real km show once {code}&apos;s sheet is entered.</span>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })() : (
            <>
            {driverStart && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-accent-border bg-accent-surface px-4 py-3 sm:col-span-2">
                <div className="flex min-w-0 items-start gap-3">
                  <PhoneIcon className="mt-0.5 h-5 w-5 shrink-0 text-accent-text" />
                  <div className="min-w-0">
                    <p className="text-caption-1-semibold text-text-tertiary">Start odometer from the driver app</p>
                    <p className="text-body-semibold tabular-nums text-text-primary">
                      {driverStart.km != null ? `${driverStart.km.toLocaleString("en-IN")} km` : "No km typed, photo only"}
                    </p>
                    <p className="text-xs text-text-secondary">
                      {[driverStart.driver_name, driverStart.taken_at ? formatDateTime(driverStart.taken_at) : null].filter(Boolean).join(" · ")}
                    </p>
                    <DriverKmCheck check={driverStart.km_check} refKm={driverStart.ref_km} against="the truck’s last reading" />
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  {driverStart.has_photo && (
                    <button type="button" onClick={() => setViewingOdometer(true)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-accent-border bg-background-primary-default px-3 py-1.5 text-xs font-semibold text-accent-text hover:bg-accent-surface">
                      <ImageIcon className="h-4 w-4" /> View Image
                    </button>
                  )}
                  {driverStart.km != null && !ro && (
                    <button type="button" disabled={form.startKm === String(driverStart.km)}
                      title="Put this reading in Start km"
                      onClick={() => typeKm("start", String(driverStart.km))}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-accent-solid px-3 py-1.5 text-xs font-semibold text-on-solid hover:bg-accent-solid-hover disabled:cursor-default disabled:opacity-60">
                      <UseIcon className="h-4 w-4" /> {form.startKm === String(driverStart.km) ? "In use" : "Use this"}
                    </button>
                  )}
                </div>
              </div>
            )}
            {driverEnd && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-accent-border bg-accent-surface px-4 py-3 sm:col-span-2">
                <div className="flex min-w-0 items-start gap-3">
                  <PhoneIcon className="mt-0.5 h-5 w-5 shrink-0 text-accent-text" />
                  <div className="min-w-0">
                    <p className="text-caption-1-semibold text-text-tertiary">End odometer from the driver app</p>
                    <p className="text-body-semibold tabular-nums text-text-primary">
                      {driverEnd.km != null ? `${driverEnd.km.toLocaleString("en-IN")} km` : "No km typed, photo only"}
                    </p>
                    <p className="text-xs text-text-secondary">
                      {[driverEnd.driver_name, driverEnd.taken_at ? formatDateTime(driverEnd.taken_at) : null].filter(Boolean).join(" · ")}
                    </p>
                    <DriverKmCheck check={driverEnd.km_check} refKm={driverEnd.ref_km} against={driverStart?.km != null ? "the start reading" : "the truck\u2019s odometer in Our Fleet"} />
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  {driverEnd.has_photo && (
                    <button type="button" onClick={() => setViewingEnd("odometer")}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-accent-border bg-background-primary-default px-3 py-1.5 text-xs font-semibold text-accent-text hover:bg-accent-surface">
                      <ImageIcon className="h-4 w-4" /> View Image
                    </button>
                  )}
                  {driverEnd.has_sheet && (
                    <button type="button" onClick={() => setViewingEnd("sheet")}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-accent-border bg-background-primary-default px-3 py-1.5 text-xs font-semibold text-accent-text hover:bg-accent-surface">
                      <SheetIcon className="h-4 w-4" /> View Trip Sheet
                    </button>
                  )}
                  {driverEnd.km != null && !ro && (
                    <button type="button" disabled={form.endKm === String(driverEnd.km)}
                      title="Put this reading in End km"
                      onClick={() => typeKm("end", String(driverEnd.km))}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-accent-solid px-3 py-1.5 text-xs font-semibold text-on-solid hover:bg-accent-solid-hover disabled:cursor-default disabled:opacity-60">
                      <UseIcon className="h-4 w-4" /> {form.endKm === String(driverEnd.km) ? "In use" : "Use this"}
                    </button>
                  )}
                </div>
              </div>
            )}
            <Field label="Start km *">
              <DecimalInput type="number" min="0" className={fc} value={form.startKm} readOnly={ro} disabled={ro} onChange={(e) => typeKm("start", e.target.value)} placeholder="e.g. 84000" />
              {autoStart && (
                <p className="mt-1 flex items-center gap-1 text-xs text-accent-text">
                  <AutoIcon className="h-3.5 w-3.5 shrink-0" />
                  {autoFrom?.fromOdometer
                    ? "Auto calculated: the truck\u2019s odometer in Our Fleet (its first trip sheet), not read off the meter."
                    : <>Auto calculated: the End KM of {autoFrom ? autoFrom.tripCode : "the truck\u2019s last trip"}{autoFrom?.coveredNote ? `, ${autoFrom.coveredNote}` : ""}{autoFrom?.emptyNote ? ` + ${autoFrom.emptyNote}` : ""}, not read off the odometer.</>}
                </p>
              )}
              {odometerAhead > 0 && (
                <p className="mt-1 text-xs text-warning-text">
                  Our Fleet odometer is {Number(currentTruck!.odometer).toLocaleString("en-IN")} km, {odometerAhead.toLocaleString("en-IN")} km ahead of this. The truck may have run empty to this pickup. If so, type the real Start KM.
                </p>
              )}
              {startKmTooLow && (
                <p className="mt-1 text-xs text-danger-text">
                  Below current odometer ({Number(currentTruck!.odometer).toLocaleString()} km). Please Check the Value.
                </p>
              )}
              {startKmChecks.map((w) => <p key={w.message} className="mt-1 text-xs text-warning-text">{w.message}</p>)}
            </Field>
            <Field label="End km *">
              <DecimalInput type="number" min="0" className={fc} value={form.endKm} readOnly={ro} disabled={ro} onChange={(e) => typeKm("end", e.target.value)} placeholder="e.g. 84500" />
              {autoEnd && (
                <p className="mt-1 flex items-center gap-1 text-xs text-accent-text">
                  <AutoIcon className="h-3.5 w-3.5 shrink-0" />
                  {autoFrom?.journey
                    ? `Auto calculated: Start KM + the whole journey (${autoFrom.journey} = ${autoFrom.approxKm.toLocaleString("en-IN")} km), not read off the odometer.`
                    : autoFrom?.runNote
                      ? `Auto calculated: Start KM + ${autoFrom.approxKm.toLocaleString("en-IN")} km (${autoFrom.runNote}: the trip has no Approx KM), not read off the odometer.`
                      : isRoundTrip(trip.tripCategory)
                        ? <>Auto calculated: Start KM + the trip&apos;s Approx KM, the round trip there and back{autoFrom ? ` (${autoFrom.approxKm.toLocaleString("en-IN")} km)` : ""}, not read off the odometer.</>
                        : <>Auto calculated: Start KM + the trip&apos;s Approx KM{autoFrom ? ` (${autoFrom.approxKm.toLocaleString("en-IN")} km)` : ""}, not read off the odometer.</>}
                  {autoFrom?.cappedBy && ` Held at ${autoFrom.cappedBy}\u2019s Start KM: that trip came next.`}
                </p>
              )}
              {autoEnd && !ro && (
                <p className="mt-1 flex items-start gap-1 text-xs text-text-secondary">
                  <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>
                    This is an estimate. If you have the real odometer reading at the end (driver or fuel log), type it instead: it&apos;s always right, detours included.
                    {wayBackAssumed && " The way back is assumed until this truck\u2019s next trip is booked."}
                  </span>
                </p>
              )}
              {n(form.endKm) > 0 && n(form.startKm) > 0 && n(form.endKm) <= n(form.startKm) && (
                <p className="mt-1 text-xs text-danger-text">End Km must be greater than Start Km.</p>
              )}
              {/* Expected End KM: Start KM + what this trip should run. A guide to check against — never filled in. */}
              {!ro && expected && !expected.pending && n(form.startKm) > 0 && (() => {
                const start = n(form.startKm);
                const ran = n(form.endKm) > start ? n(form.endKm) - start : 0;
                const off = ran > 0 ? Math.abs(ran - expected.km) / expected.km : 0;
                return (
                  <p className={`mt-1 text-xs ${off > 0.15 && expected.sure ? "text-warning-text" : "text-text-tertiary"}`}>
                    Expected about <b>{(start + expected.km).toLocaleString("en-IN")} km</b>{" "}
                    (Start + {expected.km.toLocaleString("en-IN")} km one way: {expected.detail})
                    {ran > 0 && off > 0.15 && <>. This trip ran {ran.toLocaleString("en-IN")} km, {Math.round(off * 100)}% {ran > expected.km ? "more" : "less"}{expected.sure ? ": check the reading." : "."}</>}
                  </p>
                );
              })()}
              {endKmWarning && <p className="mt-1 text-xs text-warning-text">{endKmWarning}</p>}
              {endKmChecks.map((w) => <p key={w.message} className="mt-1 text-xs text-warning-text">{w.message}</p>)}
              {!ro && kmCheck?.odometerNote && <p className="mt-1 text-xs text-accent-text">{kmCheck.odometerNote}</p>}
            </Field>
            <Field label="Total km *">
              <DecimalInput type="number" className={`${fc} bg-fill-1`} value={form.totalKm} readOnly placeholder="Auto-calculated" />
            </Field>
            </>
          )}
          <Field label="Cargo Weight (tons)">
            <input className={ac} value={form.cargoWeight} readOnly={!auto} disabled={!auto} onChange={(e) => set("cargoWeight", e.target.value)} placeholder="Auto-fetched from trip" />
          </Field>
          {form.containerType === "OPEN LOAD CARGO" && (
            <Field label="Open Load Hire Type">
              <input className={roClass} value={form.openLoadHireType || "Ton Based"} readOnly disabled placeholder="Auto-fetched from trip" />
            </Field>
          )}
          {form.containerType === "OPEN LOAD CARGO" && (form.openLoadHireType === "Ton Based" || !form.openLoadHireType) && (
            <Field label="Rate per Ton (₹)">
              <input className={roClass} value={form.ratePerTon} readOnly disabled placeholder="Auto-fetched from trip" />
              {form.ratePerTon && form.cargoWeight && (
                <p className="mt-1 text-xs text-text-tertiary">
                  {form.cargoWeight} tons × ₹{form.ratePerTon}/ton = ₹{(parseFloat(form.cargoWeight) * parseFloat(form.ratePerTon)).toLocaleString("en-IN")}
                </p>
              )}
            </Field>
          )}
        </div>

        {/* ── 4b. Diesel Entry ── */}
        <div className="flex items-center justify-between">
          <p className={sh}>Diesel Entry</p>
          {!ro && (
            <button
              type="button"
              onClick={addDieselEntry}
              className="inline-flex items-center gap-1.5 rounded-lg border border-accent-border-strong bg-accent-surface px-3 py-1.5 text-caption-1-semibold text-accent-text hover:bg-accent-surface-strong transition-colors"
            >
              <PlusCircle className="h-3.5 w-3.5" /> Add Fill
            </button>
          )}
        </div>
        {/* Last recorded fill for this truck — reference for spotting odometer gaps */}
        {lastFuelLog && (() => {
          const lastOdo  = Number(lastFuelLog.odometer);
          const startOdo = Number(form.startKm);
          const gap      = startOdo > 0 ? startOdo - lastOdo : null;
          const hugeGap  = gap !== null && Math.abs(gap) > 5000;
          return (
            <div className={`rounded-xl border px-4 py-3 text-sm ${hugeGap ? "border-warning-border-strong bg-warning-surface" : "border-purple-border bg-purple-surface"}`}>
              <p className={`text-caption-2-semibold mb-2 ${hugeGap ? "text-warning-text" : "text-purple-text"}`}>
                Last Recorded Fill for this Truck
              </p>
              <div className="grid grid-cols-2 gap-x-6 gap-y-1 sm:grid-cols-4">
                <div>
                  <span className="text-[10px] text-text-tertiary">Date</span>
                  <p className="font-semibold text-text-primary">{formatDate(lastFuelLog.date)}</p>
                </div>
                <div>
                  <span className="text-[10px] text-text-tertiary">Odometer</span>
                  <p className="font-semibold text-text-primary">{lastOdo.toLocaleString("en-IN")} km</p>
                </div>
                <div>
                  <span className="text-[10px] text-text-tertiary">Fuel Filled</span>
                  <p className="font-semibold text-text-primary">{Number(lastFuelLog.litres).toFixed(1)} L</p>
                </div>
                {lastFuelLog.fuelStation && (
                  <div>
                    <span className="text-[10px] text-text-tertiary">Station</span>
                    <p className="font-semibold text-text-primary">{lastFuelLog.fuelStation}</p>
                  </div>
                )}
              </div>
              {gap !== null && (
                <p className={`mt-2 text-caption-1-medium ${hugeGap ? "text-warning-text-strong" : "text-purple-text"}`}>
                  Distance since last fill: <span className="font-semibold">{gap.toLocaleString("en-IN")} km</span>
                  {(() => {
                    const m = calcFillMileage(fillPoints(-1), lastOdo, Number(lastFuelLog.litres));
                    return m?.kmpl && m.kmpl >= FUEL_KML_MIN && m.kmpl <= FUEL_KML_MAX
                      ? <> · Mileage at that fill: <span className="font-semibold">{m.kmpl.toFixed(2)} km/L</span></> : null;
                  })()}
                  {hugeGap && (
                    <span className="ml-2 inline-flex items-center gap-1 rounded-full bg-warning-surface-strong px-2 py-0.5 text-caption-2-semibold text-warning-text-strong">
                      <WarnIcon className="size-3.5" />Unusually large gap — please verify the Start KM
                    </span>
                  )}
                </p>
              )}
            </div>
          );
        })()}

        {driverFills.length > 0 && (() => {
          const inSheet = new Set(form.dieselEntries.map((e) => e.driverFillId).filter((v): v is number => v != null));
          const usable = driverFills.filter((f) => f.status === "pending" && !inSheet.has(f.id));
          const useThese = () => {
            setForm((prev) => {
              const kept = prev.dieselEntries.filter(fillTouched);
              const added = usable.map((f) => ({
                ...emptyDieselEntry(new Date(f.sentAt).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" })),
                odometer: String(f.odometer),
                litres: String(f.litres),
                // The bill total the driver typed; the rate follows from it.
                ...(f.amount != null && f.litres > 0
                  ? { costPerLitre: (f.rate ?? f.amount / f.litres).toFixed(2), totalCost: String(f.amount) }
                  : {}),
                driverFillId: f.id,
              }));
              return { ...prev, dieselEntries: [...kept, ...added] };
            });
            void showSuccess(`${usable.length} fill${usable.length === 1 ? "" : "s"} from the driver app added below. Check them against the bill photos, then save.`);
          };
          return (
            <div className="flex flex-col gap-3 rounded-xl border border-accent-border bg-accent-surface px-4 py-3">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex min-w-0 items-start gap-3">
                  <PhoneIcon className="mt-0.5 h-5 w-5 shrink-0 text-accent-text" />
                  <div className="min-w-0">
                    <p className="text-caption-1-semibold text-text-tertiary">Diesel fills from the driver app</p>
                    <p className="text-xs text-text-secondary">Odometer, litres, bill amount and photos sent by the driver.</p>
                  </div>
                </div>
                {!ro && (
                  <button type="button" disabled={usable.length === 0} onClick={useThese}
                    title="Add these as fills below; the fills already entered stay as they are"
                    className="inline-flex items-center gap-1.5 rounded-lg bg-accent-solid px-3 py-1.5 text-xs font-semibold text-on-solid hover:bg-accent-solid-hover disabled:cursor-default disabled:opacity-60">
                    <UseIcon className="h-4 w-4" /> {usable.length === 0 ? "In use" : "Use these"}
                  </button>
                )}
              </div>
              <div className="divide-y divide-accent-border">
                {driverFills.map((f) => (
                  <div key={f.id} className="flex flex-wrap items-center gap-x-5 gap-y-2 py-2">
                    <p className="min-w-[200px] flex-1 text-sm text-text-primary">
                      <span className="font-semibold tabular-nums">{f.odometer.toLocaleString("en-IN")} km · {f.litres} L{f.amount != null ? ` · ${driverFillRupees(f.amount)}` : ""}</span>
                      <span className="text-text-secondary"> · {f.driverName ?? "Driver"} · {formatDateTime(f.sentAt)}</span>
                      {driverKmNote(f) && <span className="ml-1 text-caption-2-semibold text-warning-text">({driverKmNote(f)})</span>}
                    </p>
                    <DriverFillPhotos fill={f} onOpen={(fill, which) => setViewingFill({ fill, which })} />
                    <span className="text-caption-2-semibold text-text-tertiary">
                      {inSheet.has(f.id) ? "In this sheet" : f.status === "added" ? "Already in Fuel History" : "Not used yet"}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          );
        })()}

        <div className="flex flex-col gap-5">
          {form.dieselEntries.map((entry, idx) => (
            <div key={idx} className="rounded-xl border border-separator-border bg-fill-1 p-4">
              <div className="flex items-center justify-between mb-3">
                <span className="text-caption-1-semibold text-text-secondary">
                  Fill #{idx + 1}{entry.driverFillId != null && " · from the driver app"}
                </span>
                {!ro && form.dieselEntries.length > 1 && (
                  <button
                    type="button"
                    onClick={() => removeDieselEntry(idx)}
                    className="inline-flex items-center gap-1 text-xs text-danger-text hover:text-danger-text"
                  >
                    <Trash2 className="h-3.5 w-3.5" /> Remove
                  </button>
                )}
                {!ro && form.dieselEntries.length === 1 && fillTouched(entry) && (
                  <button
                    type="button"
                    onClick={() => clearDieselEntry(idx)}
                    className="inline-flex items-center gap-1 text-xs text-danger-text hover:text-danger-text"
                  >
                    <Trash2 className="h-3.5 w-3.5" /> Clear
                  </button>
                )}
              </div>
              {(() => {
                const fill = entry.driverFillId != null ? driverFills.find((f) => f.id === entry.driverFillId) : undefined;
                return fill ? (
                  <div className="mb-3">
                    <DriverFillPhotos fill={fill} onOpen={(f, which) => setViewingFill({ fill: f, which })} />
                  </div>
                ) : null;
              })()}
              {/* Whether this fill will reach Fuel History (litres > 0) */}
              {!ro && (
                fillRecorded(entry) ? (
                  <p className={`mb-3 text-xs ${n(entry.totalCost) > 0 ? "text-success-text" : "text-warning-text"}`}>
                    {n(entry.totalCost) > 0
                      ? "Will be added to Fuel History when you save."
                      : "Will be added to Fuel History — but enter Cost Per Litre, or it's recorded at ₹0."}
                  </p>
                ) : (
                  <p className="mb-3 text-xs text-text-tertiary">
                    Not recorded — enter Quantity (Litres) to add this fill to Fuel History.
                  </p>
                )
              )}
              <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3">
                <Field label="Date">
                  <DatePickerInput
                    value={entry.date}
                    onChange={(v) => updateDieselEntry(idx, "date", v)}
                    disabled={ro}
                  />
                </Field>
                <Field label="Odometer Reading">
                  <DecimalInput
                    type="number" min="0"
                    className={fc}
                    value={entry.odometer}
                    readOnly={ro} disabled={ro}
                    onChange={(e) => updateDieselEntry(idx, "odometer", e.target.value)}
                    placeholder="e.g. 102500"
                  />
                </Field>
                <Field label="Quantity (Litres)">
                  <DecimalInput allowSums
                    type="number" min="0" step="0.01"
                    className={fc}
                    value={entry.litres}
                    readOnly={ro} disabled={ro}
                    onChange={(e) => updateDieselEntry(idx, "litres", e.target.value)}
                    placeholder="e.g. 80.00"
                  />
                </Field>
                <Field label="Cost Per Litre (₹)">
                  <DecimalInput allowSums
                    type="number" min="0" step="0.01"
                    className={fc}
                    value={entry.costPerLitre}
                    readOnly={ro} disabled={ro}
                    onChange={(e) => updateDieselEntry(idx, "costPerLitre", e.target.value)}
                    placeholder="e.g. 96.50"
                  />
                </Field>
                <Field label="Total Fuel Cost (₹)">
                  <DecimalInput allowSums
                    type="number" min="0"
                    className={`${fc} bg-background-primary-default`}
                    value={entry.totalCost}
                    readOnly={!!(entry.litres && entry.costPerLitre) || ro}
                    onChange={(e) => updateDieselEntry(idx, "totalCost", e.target.value)}
                    placeholder="Auto-calculated"
                  />
                  {n(entry.litres) > 0 && n(entry.costPerLitre) > 0 && (
                    <p className="mt-1 text-xs text-text-tertiary">
                      {entry.litres} L × ₹{entry.costPerLitre}/L = ₹{n(entry.totalCost).toLocaleString("en-IN", { minimumFractionDigits: 2 })}
                    </p>
                  )}
                </Field>
                <Field label="Fuel Station">
                  {ro ? (
                    <input className={fc} value={entry.fuelStation} readOnly />
                  ) : (
                    <GlassCombobox
                      value={entry.fuelStation}
                      onChange={(v) => updateDieselEntry(idx, "fuelStation", v)}
                      options={fuelStations.map((s) => ({ value: s, label: s }))}
                      placeholder="Pick a station, or type a new one"
                      allowCustom
                    />
                  )}
                </Field>
              </div>
              <FillMileageNote odo={n(entry.odometer)} litres={n(entry.litres)} avg={avgKmpl} points={fillPoints(idx)} />
            </div>
          ))}
          {form.dieselEntries.length > 1 && (
            <div className="rounded-lg border border-accent-border bg-accent-surface px-4 py-2 text-body-semibold text-accent-text-strong">
              Total Diesel Cost: ₹{form.dieselEntries.reduce((sum, e) => sum + n(e.totalCost), 0).toLocaleString("en-IN", { minimumFractionDigits: 2 })}
            </div>
          )}
        </div>

        {/* ── 5. Halt Information ── */}
        <p className={sh}>Halt Information</p>
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
          <Field label="Company Halt Days (Driver)">
            <input className={roClass} value={companyHaltDays > 0 ? String(companyHaltDays) : ""} readOnly disabled placeholder="Auto-fetched" />
            <p className="mt-1 text-xs text-text-tertiary">Included in trip expenses</p>
          </Field>
          <Field label="Company Halt Pay (₹)">
            <input className={roClass} value={companyHaltPay > 0 ? companyHaltPay.toFixed(2) : ""} readOnly disabled placeholder="Auto-calculated" />
          </Field>
          <Field label="Party Halt Days (Customer)">
            <input className={`${roClass} ${partyHaltDays > 0 ? "border-warning-border bg-warning-surface text-warning-text" : ""}`} value={partyHaltDays > 0 ? String(partyHaltDays) : ""} readOnly disabled placeholder="Auto-fetched" />
            <p className="mt-1 text-xs text-warning-text">Not included in trip expenses — recoverable from customer</p>
          </Field>
          <Field label="Party Halt Pay (₹)">
            <input className={`${roClass} ${partyHaltPay > 0 ? "border-warning-border bg-warning-surface text-warning-text" : ""}`} value={partyHaltPay > 0 ? partyHaltPay.toFixed(2) : ""} readOnly disabled placeholder="Auto-calculated" />
          </Field>
          <Field label="Halt Remarks" className="sm:col-span-2">
            <input className={roClass} value={haltRemarks} readOnly disabled placeholder="Auto-fetched" />
          </Field>
        </div>

        {/* ── 7. Trip Expenses ── */}
        <p className={sh}>Trip Expenses</p>

        {driverExpenses && (() => {
          const amount = (f: (typeof DRIVER_EXPENSE_FIELDS)[number]) => driverFieldTotal(driverExpenses.totals, f.keys);
          const rows = DRIVER_EXPENSE_FIELDS.filter((f) => amount(f) > 0);
          const inUse = rows.every((f) => form[f.field] === String(amount(f)));
          const otherParts = Object.keys(DRIVER_OTHER_LABELS)
            .filter((k) => (driverExpenses.totals[k] ?? 0) > 0)
            .map((k) => `${DRIVER_OTHER_LABELS[k]} ₹${driverExpenses.totals[k].toLocaleString("en-IN")}`);
          const useThese = () => {
            setForm((prev) => {
              const next = { ...prev };
              for (const f of rows) next[f.field] = String(amount(f));
              return recalcDerived(next, haltPay);
            });
            void showSuccess(`${rows.length} expense${rows.length === 1 ? "" : "s"} from the driver app filled in. Check them, then save.`);
          };
          return (
            <div className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-accent-border bg-accent-surface px-4 py-3">
              <div className="flex min-w-0 items-start gap-3">
                <PhoneIcon className="mt-0.5 h-5 w-5 shrink-0 text-accent-text" />
                <div className="min-w-0">
                  <p className="text-caption-1-semibold text-text-tertiary">Expenses from the driver app</p>
                  <p className="text-body-semibold tabular-nums text-text-primary">₹{driverExpenses.total.toLocaleString("en-IN")}</p>
                  <p className="text-xs text-text-secondary">
                    {rows.map((f) => `${f.label} ₹${amount(f).toLocaleString("en-IN")}`
                      + (f.field === "otherExpenses" ? ` (${otherParts.join(", ")})` : "")).join(" · ")}
                  </p>
                </div>
              </div>
              {!ro && (
                <button type="button" disabled={inUse} onClick={useThese}
                  title="Fill these into the expense fields below; the fields the driver didn't use stay as they are"
                  className="inline-flex items-center gap-1.5 rounded-lg bg-accent-solid px-3 py-1.5 text-xs font-semibold text-on-solid hover:bg-accent-solid-hover disabled:cursor-default disabled:opacity-60">
                  <UseIcon className="h-4 w-4" /> {inUse ? "In use" : "Use these"}
                </button>
              )}
            </div>
          );
        })()}

        <p className={subsh}>Port & Operational Charges</p>
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
          <Field label="Port Pass Expense (பாஸ்) *">
            <DecimalInput allowSums type="number" min="0" className={fc} value={form.portPassExpense} readOnly={ro} disabled={ro} onChange={(e) => set("portPassExpense", e.target.value)} placeholder="e.g. 500" />
          </Field>
          <Field label="Weight Sheet Expense (எடை) *">
            <DecimalInput allowSums type="number" min="0" className={fc} value={form.weightSheetExpense} readOnly={ro} disabled={ro} onChange={(e) => set("weightSheetExpense", e.target.value)} placeholder="e.g. 200" />
          </Field>
          <Field label="Mamol Expense (இறக்கு / ஏற்று மாமூல்) *">
            <DecimalInput allowSums type="number" min="0" className={fc} value={form.mamolExpense} readOnly={ro} disabled={ro} onChange={(e) => set("mamolExpense", e.target.value)} placeholder="e.g. 300" />
          </Field>
          <Field label="Claimable Mamol Expense *">
            <DecimalInput allowSums type="number" min="0" className={fc} value={form.claimableMamolExpense} readOnly={ro} disabled={ro} onChange={(e) => set("claimableMamolExpense", e.target.value)} placeholder="e.g. 0" />
          </Field>
        </div>

        <p className={subsh}>Government & Compliance</p>
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
          <Field label="Traffic, RTO / Police Expense *">
            <DecimalInput allowSums type="number" min="0" className={fc} value={form.trafficRtoExpense} readOnly={ro} disabled={ro} onChange={(e) => set("trafficRtoExpense", e.target.value)} placeholder="e.g. 0" />
          </Field>
        </div>

        <p className={subsh}>Loading & Handling</p>
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-3">
          <Field label="Lift On / Off (லிப்டான்) *">
            <DecimalInput allowSums type="number" min="0" className={fc} value={form.liftOnOffExpense} readOnly={ro} disabled={ro} onChange={(e) => set("liftOnOffExpense", e.target.value)} placeholder="e.g. 0" />
          </Field>
          <Field label="Crane Operator Expense *">
            <DecimalInput allowSums type="number" min="0" className={fc} value={form.craneOperatorExpense} readOnly={ro} disabled={ro} onChange={(e) => set("craneOperatorExpense", e.target.value)} placeholder="e.g. 0" />
          </Field>
          <Field label="Parking Expenses *">
            <DecimalInput allowSums type="number" min="0" className={fc} value={form.parkingExpense} readOnly={ro} disabled={ro} onChange={(e) => set("parkingExpense", e.target.value)} placeholder="e.g. 0" />
          </Field>
        </div>

        {/* In-trip repairs are entered from Truck Maintenance → Update In-Trip Repair Record; here only their status. */}
        <p className={subsh}>In-Trip Repairs</p>
        {(() => {
          const st = inTripStatus;
          const tone = st?.status === "repairs" || st?.status === "complete" ? "border-orange-border bg-orange-surface text-orange-text-strong"
            : st?.status === "returned" ? "border-danger-border bg-danger-surface text-danger-text"
            : st?.status === "none" || st?.status === "verified" ? "border-success-border bg-success-surface text-success-text"
            : "border-separator-border bg-fill-1 text-text-secondary";
          const nRep = st ? `${st.repairCount} in-trip repair${st.repairCount === 1 ? "" : "s"}` : "";
          const total = inTripRepairs.reduce((a, r) => a + (r.cost ?? 0), 0);
          const rupees = (v: number) => `₹${v.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
          return (
            <div className={`overflow-hidden rounded-xl border ${tone}`}>
            <div className="flex items-center gap-3 px-4 py-3">
              <RepairIcon className="h-4 w-4 shrink-0" />
              <div className="min-w-0 flex-1 text-xs">
                {!st ? "Loading…"
                  : st.status === "repairs" ? <><span className="text-body-semibold">{nRep} recorded so far</span> · not marked complete yet.</>
                  : st.status === "complete" ? <><span className="text-body-semibold">{nRep} · Complete</span>, waiting for verification{st.completedBy ? <> · marked by {st.completedBy}</> : null}</>
                  : st.status === "verified" ? <><span className="text-body-semibold">{nRep} · Verified</span>{st.decidedBy ? <> by {st.decidedBy}</> : null}{st.decidedAt ? <> on {formatDate(st.decidedAt)}</> : null}</>
                  : st.status === "returned" ? <><span className="text-body-semibold">{nRep} · Sent back</span>{st.decidedBy ? <> by {st.decidedBy}</> : null}{st.returnReason ? <>: &ldquo;{st.returnReason}&rdquo;</> : null}</>
                  : st.status === "none" ? <><span className="text-body-semibold">No in-trip repair</span>{st.markedBy ? <> · checked by {st.markedBy}</> : null}{st.markedAt ? <> on {formatDate(st.markedAt)}</> : null}</>
                  : <><span className="text-body-semibold">Not checked yet</span> · entered from Truck Maintenance → Update In-Trip Repair Record.</>}
              </div>
              {inTripRepairs.length > 0 && (
                <span className="shrink-0 text-xs font-semibold tabular-nums">{rupees(total)}</span>
              )}
            </div>
            {/* One short line per repair: what, when, cost (and a tag when it isn't simply recorded). */}
            {inTripRepairs.length > 0 && (
              <ul className="max-h-32 divide-y divide-separator-border overflow-y-auto border-t border-separator-border bg-background-primary-default text-xs text-text-secondary">
                {inTripRepairs.map((r) => (
                  <li key={r.id} className="flex items-center gap-2 px-4 py-1.5">
                    <span className="min-w-0 flex-1 truncate">
                      <span className="font-semibold text-text-primary">{r.repairType || r.maintenanceType || "Repair"}</span>
                      {[r.date ? formatDate(r.date) : "", r.enteredBy ? `by ${r.enteredBy}` : ""].filter(Boolean).map((x) => ` · ${x}`).join("")}
                    </span>
                    {r.status === "Scheduled" && <span className="shrink-0 rounded-full bg-teal-surface px-1.5 py-px text-[10px] font-semibold text-teal-text">waiting for cost</span>}
                    {r.status === "Pending" && <span className="shrink-0 rounded-full bg-warning-surface px-1.5 py-px text-[10px] font-semibold text-warning-text">waiting for approval</span>}
                    <span className="w-20 shrink-0 text-right font-semibold tabular-nums text-text-primary">{r.cost != null ? rupees(r.cost) : "—"}</span>
                  </li>
                ))}
              </ul>
            )}
            </div>
          );
        })()}

        <p className={subsh}>Miscellaneous</p>
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
          <Field label="Other Expenses *">
            <DecimalInput allowSums type="number" min="0" className={fc} value={form.otherExpenses} readOnly={ro} disabled={ro} onChange={(e) => set("otherExpenses", e.target.value)} placeholder="e.g. 0" />
            <p className="mt-1 text-xs text-warning-text">Note: Please don&apos;t add maintenance charges here.</p>
          </Field>
        </div>

        {/* ── 8. Toll Details ── */}
        <p className={sh}>Toll Details</p>
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
          <Field label="Toll Charges (டோல்) *">
            <DecimalInput allowSums type="number" min="0" className={fc} value={form.tollCharges} readOnly={ro} disabled={ro} onChange={(e) => set("tollCharges", e.target.value)} placeholder="e.g. 1200" />
          </Field>
        </div>

        {/* ── 8. Driver Settlement ── */}
        <p className={sh}>Driver Settlement</p>
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
          {(() => {
            if (!trip?.advanceCorrectedAmount || trip?.advanceVerified !== false) return null;
            const corrected   = parseFloat(String(trip.advanceCorrectedAmount)) || 0;
            const recorded    = parseFloat(String(closure?.driverAdvance || 0)) || 0;
            if (Math.abs(corrected - recorded) < 0.01) return null;
            const current   = (parseFloat(form.driverAdvance) || 0) + (parseFloat(form.additionalDriverAdvance) || 0);
            if (corrected > 0 && Math.abs(current - corrected) < 0.01) return null;
            return (
              <div className="sm:col-span-3 flex items-start gap-2 rounded-lg border border-warning-border bg-warning-surface px-4 py-3">
                <WarnIcon className="mt-0.5 size-4 shrink-0 text-warning-text" />
                <div className="text-sm text-warning-text-strong">
                  <p className="font-semibold">Advance Mismatch Recorded by Yard Supervisor</p>
                  <p className="mt-0.5">
                    Advance paid to driver was recorded as{" "}
                    <span className="font-semibold">₹{Number(closure?.driverAdvance || 0).toLocaleString("en-IN")}</span>,
                    but the correct amount noted is{" "}
                    <span className="font-semibold text-warning-text-strong">₹{corrected.toLocaleString("en-IN")}</span>.
                    Update the advance fields below to match.
                    {trip.advanceVerificationRemark && (
                      <span className="block mt-0.5 text-warning-text">Remark: {trip.advanceVerificationRemark}</span>
                    )}
                  </p>
                </div>
              </div>
            );
          })()}
          <Field label="Driver Batta Amount (₹)">
            <DecimalInput allowSums
              type="number"
              min="0"
              className={fc}
              value={form.driverPay}
              readOnly={ro}
              onChange={(e) => set("driverPay", e.target.value)}
              placeholder="e.g. 1000"
            />
            {(() => {
              if (form.driverCompensationType === "CUSTOM") return <p className="mt-1 text-xs text-text-tertiary">Custom batta amount based on compensation type.</p>;
              if (form.driverCompensationType === "PER KM" && n(form.totalKm) > 0) return <p className="mt-1 text-xs text-text-tertiary">Per-km rate × {n(form.totalKm).toLocaleString()} km. Edit to set amount.</p>;
              return <p className="mt-1 text-xs text-text-tertiary">Batta paid to driver for this trip.</p>;
            })()}
          </Field>
          <Field label="Driver Advance (₹)">
            <DecimalInput allowSums
              type="number"
              min="0"
              className={fc}
              value={form.driverAdvance}
              readOnly={ro} disabled={ro}
              onChange={(e) => updateAdvanceField("driver", e.target.value)}
              placeholder="e.g. 2000"
            />
            <p className="mt-1 text-xs text-text-tertiary">Advance paid at trip assignment.</p>
          </Field>
          <Field label="Initial Disbursed Advance (₹)">
            <input
              type="text"
              inputMode="decimal"
              className={fc}
              value={localInitialDisbursedAdvance}
              readOnly={ro} disabled={ro}
              onChange={(e) => handleInitialDisbursedChange(e.target.value)}
              onKeyDown={(e) => { if (["-", "+", "e", "E"].includes(e.key)) e.preventDefault(); }}
              placeholder="e.g. 500"
            />
            <p className="mt-1 text-xs text-text-tertiary">
              Actual amount disbursed to driver — must be less than Driver Advance
              {form.driverAdvance ? ` (₹${parseFloat(form.driverAdvance).toLocaleString("en-IN")})` : ""}.
              Leave blank if the full advance was sent.
              {localInitialDisbursedAdvance && (
                <span className="ml-1 font-semibold text-accent-text">
                  Balance uses ₹{parseFloat(localInitialDisbursedAdvance).toLocaleString("en-IN", { minimumFractionDigits: 2 })} as advance.
                </span>
              )}
            </p>
          </Field>
          <Field label="Additional Driver Advance (₹)">
            <DecimalInput allowSums
              type="number"
              min="0"
              className={fc}
              value={form.additionalDriverAdvance}
              readOnly={ro} disabled={ro}
              onChange={(e) => updateAdvanceField("additional", e.target.value)}
              placeholder="e.g. 500"
            />
            <p className="mt-1 text-xs text-text-tertiary">Extra advance paid during the trip.</p>
          </Field>
          <Field label="Driver Balance">
            <DecimalInput type="number" className={`${fc} bg-fill-1 font-semibold`} value={form.driverBalance} readOnly placeholder="Auto-calculated" />
            {(() => {
              const bal = n(form.driverBalance);
              const amt = `₹${Math.abs(bal).toLocaleString("en-IN", { minimumFractionDigits: 2 })}`;
              if (bal > 0)  return <p className="mt-1 text-caption-1-medium text-success-text">Company owes {amt} to the driver.</p>;
              if (bal < 0)  return <p className="mt-1 text-caption-1-medium text-warning-text">Driver owes {amt} to the company.</p>;
              if (n(form.driverAdvanceAmount) > 0) return <p className="mt-1 text-xs text-text-tertiary">Settled — expenses equal advance.</p>;
              return null;
            })()}
          </Field>
        </div>

        {/* ── 9. Expense Summary ── */}
        <p className={sh}>Expense Summary</p>
        <div className="rounded-xl border border-separator-border overflow-hidden text-sm">
          {[
            { label: "Driver Batta",              value: form.driverPay },
            { label: "Halt Pay",                  value: String(haltPay) },
            { label: "Port Pass Expense",          value: form.portPassExpense },
            { label: "Weight Sheet Expense",       value: form.weightSheetExpense },
            { label: "Mamol Expense",              value: form.mamolExpense },
            { label: "Claimable Mamol Expense",    value: form.claimableMamolExpense },
            { label: "Traffic / RTO / Police",     value: form.trafficRtoExpense },
            { label: "Lift On / Off",              value: form.liftOnOffExpense },
            { label: "Crane Operator",             value: form.craneOperatorExpense },
            { label: "Parking",                    value: form.parkingExpense },
            { label: "Toll Charges",               value: form.tollCharges },
            { label: "Other Expenses",             value: form.otherExpenses },
          ].map(({ label, value }) => {
            const amt = n(value);
            return (
              <div key={label} className={`flex justify-between items-center px-4 py-2.5 border-b border-separator-border ${amt === 0 ? "text-text-tertiary" : "text-text-primary"}`}>
                <span>{label}</span>
                <span className={amt > 0 ? "font-semibold" : ""}>{fmt(value)}</span>
              </div>
            );
          })}
          <div className="bg-fill-1 px-4 py-3 flex flex-col gap-2">
            <div className="flex justify-between">
              <span className="font-semibold text-accent-text">Trip Expenses</span>
              <span className="font-semibold text-accent-text">{fmt(form.tripExpensesTotal)}</span>
            </div>
            <div className="flex justify-between text-text-secondary">
              <span className="font-medium">Driver Expenses <span className="text-caption-1-regular text-text-tertiary">(out-of-pocket)</span></span>
              <span className="font-medium">{fmt(form.driverExpensesTotal)}</span>
            </div>
            <div className="flex justify-between border-t border-separator-border pt-2 mt-0.5">
              <span className="text-success-text text-headline-semibold">Total Expense</span>
              <span className="text-success-text text-headline-semibold">{fmt(form.totalExpense)}</span>
            </div>
          </div>
        </div>

        {partyHaltPay > 0 && (
          <div className="flex items-start gap-2 rounded-xl border border-warning-border-strong bg-warning-surface px-4 py-3">
            <WarnIcon className="mt-0.5 size-4 shrink-0 text-warning-text" />
            <p className="text-sm text-warning-text-strong">
              <span className="font-semibold">Party Halt has been mentioned</span> — make sure to pay{" "}
              <span className="font-semibold">₹{partyHaltPay.toLocaleString("en-IN", { minimumFractionDigits: 2 })}</span>{" "}
              to the Driver for {partyHaltDays} party halt {partyHaltDays === 1 ? "day" : "days"} (this amount is recoverable from the customer).
            </p>
          </div>
        )}

        {/* ── 10. Invoicing (RETURN TRIP only) ── */}
        {form.tripType === "RETURN TRIP" && !ro && (
          <>
            <p className={sh}>Invoicing</p>
            <div className="flex flex-col gap-3">
              <div className="flex items-center gap-4">
                <span className="text-body-medium text-text-primary">Is this trip to be Invoiced?</span>
                <div className="inline-flex rounded-lg border border-separator-border overflow-hidden shadow-sm">
                  <button
                    type="button"
                    onClick={() => setInvoiceRequired(true)}
                    className={`px-6 py-2 text-body-semibold transition-colors ${invoiceRequired ? "bg-accent-solid text-on-solid" : "bg-background-primary-default text-text-secondary hover:bg-fill-2"}`}
                  >
                    Yes
                  </button>
                  <button
                    type="button"
                    onClick={() => setInvoiceRequired(false)}
                    className={`px-6 py-2 text-body-semibold transition-colors border-l border-separator-border ${!invoiceRequired ? "bg-warning-solid text-on-solid" : "bg-background-primary-default text-text-secondary hover:bg-fill-2"}`}
                  >
                    No
                  </button>
                </div>
              </div>
              {invoiceRequired ? (
                <div className="flex items-start gap-2 rounded-lg border border-accent-border bg-accent-surface px-4 py-3">
                  <span className="mt-0.5 text-accent-text text-sm">ℹ</span>
                  <p className="text-sm text-accent-text-strong">
                    <span className="font-semibold">Invoice Required — </span>
                    After verification this trip will be available for invoicing on the <span className="font-semibold">Verification &amp; Invoicing</span> page before going to Trip History.
                  </p>
                </div>
              ) : (
                <div className="flex items-start gap-2 rounded-lg border border-warning-border bg-warning-surface px-4 py-3">
                  <WarnIcon className="mt-0.5 size-4 shrink-0 text-warning-text" />
                  <p className="text-sm text-warning-text-strong">
                    <span className="font-semibold">No Invoice — </span>
                    This trip will be verified on the <span className="font-semibold">Verification &amp; Invoicing</span> page but will <span className="font-semibold">skip invoicing</span> and go directly to <span className="font-semibold">Trip History</span>.
                  </p>
                </div>
              )}
            </div>
          </>
        )}

        {/* ── 11. Remarks ── */}
        <p className={sh}>Remarks</p>
        <Field label="Remarks *">
          <textarea rows={3} className={fc} value={form.remarks} readOnly={ro} disabled={ro}
            onChange={(e) => set("remarks", e.target.value)}
            placeholder="Any additional notes…" />
        </Field>

        </div>

        <div className="flex justify-end gap-3 border-t border-separator-border pt-4">
          <button type="button" onClick={onClose}
            className="rounded-lg border border-separator-border px-4 py-2 text-body-medium text-text-secondary hover:bg-fill-2">
            {ro ? "Close" : "Cancel"}
          </button>
          {!ro && !(missingFirst && !missingOverride) && (
            <button type="submit" disabled={saving}
              className="rounded-lg bg-accent-solid px-5 py-2 text-body-semibold text-on-solid hover:bg-accent-solid-hover disabled:cursor-not-allowed disabled:opacity-60">
              {saving ? "Saving…" : "Save Trip Sheet"}
            </button>
          )}
        </div>
      </form>
    </Dialog>
    <FileViewer
      open={viewingFill != null}
      onClose={() => setViewingFill(null)}
      url={viewingFill ? `driver-fuel:${viewingFill.fill.id}:${viewingFill.which}` : ""}
      title={viewingFill ? `Diesel fill ${viewingFill.which} photo · ${trip.tripId}` : ""}
      kind="image"
      filename={viewingFill ? `${trip.tripId}-diesel-${viewingFill.which}.jpg` : "photo.jpg"}
      load={() => driverFuelApi.photo(viewingFill!.fill.id, viewingFill!.which)}
    />
    <FileViewer
      open={viewingOdometer && !!driverStart?.has_photo}
      onClose={() => setViewingOdometer(false)}
      url={tripDbId ? `driver-odometer:${tripDbId}:${driverStart?.taken_at ?? ""}` : ""}
      title={`Odometer photo · ${trip.tripId}`}
      kind="image"
      filename={`${trip.tripId}-odometer.jpg`}
      load={() => tripsApi.driverStartPhoto(tripDbId!)}
    />
    <FileViewer
      open={viewingEnd != null && !!driverEnd}
      onClose={() => setViewingEnd(null)}
      url={tripDbId ? `driver-end-${viewingEnd ?? ""}:${tripDbId}:${driverEnd?.taken_at ?? ""}` : ""}
      title={viewingEnd === "sheet" ? `Trip Sheet photo · ${trip.tripId}` : `End odometer photo · ${trip.tripId}`}
      kind="image"
      filename={viewingEnd === "sheet" ? `${trip.tripId}-trip-sheet.jpg` : `${trip.tripId}-odometer-end.jpg`}
      load={() => (viewingEnd === "sheet" ? tripsApi.driverEndSheet(tripDbId!) : tripsApi.driverEndPhoto(tripDbId!))}
    />
    <FileViewer
      open={fullPage != null}
      onClose={() => setFullPage(null)}
      url={fullPage ? `trip-sheet-photo:${tripDbId}:${fullPage.key}` : ""}
      title={fullPage ? `${fullPage.label} · ${trip.tripId}` : ""}
      kind="image"
      filename={`${trip.tripId}-${fullPage?.label.replace(/\s+/g, "-").toLowerCase() ?? ""}.jpg`}
      load={fullPage?.load}
    />
    {!ro && editPage?.editFrom && editPage.photoId != null && (
      <PaperEditor key={editPage.key} title={editPage.label} kind={editPage.kind} load={editPage.editFrom as () => Promise<EditSource>}
        onSave={(photo, corners) => recutPaper(editPage.photoId!, photo, corners)} onClose={() => setEditPage(null)} />
    )}
    {!ro && (
      <SheetCamera open={cameraOpen} onClose={() => setCameraOpen(false)} onPhoto={savePaper} onRemove={takeBackPaper} onEdit={recutPaper}
        onDone={() => { if (phone.state === "waiting" || phone.state === "starting") phone.stop(); setCameraOpen(false); if (!existingSheet) setReadNow((n) => n + 1); }}
        counts={paperCounts} room={PAPERS_LIMIT - papers.length} phone={phone} />
    )}
    </>
  );
}
