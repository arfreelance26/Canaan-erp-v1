import type {
  BillTo,
  CargoClassification,
  ContainerSpecification,
  DriverAdvancePaymentMethod,
  DriverCompensationType,
  MovementCategory,
  PaymentType,
  Trip,
  TripCategory,
} from "@/types/trip";

const TRIP_ID_PREFIX = "TRP-";
const TRIP_ID_START = 1050;

export function generateTripId(existing: Trip[]): string {
  const maxNumber = existing.reduce((max, trip) => {
    const match = trip.tripId.match(/(\d+)$/);
    const value = match ? parseInt(match[1], 10) : TRIP_ID_START - 1;
    return Math.max(max, value);
  }, TRIP_ID_START - 1);

  return `${TRIP_ID_PREFIX}${maxNumber + 1}`;
}

export function generateBookingReferenceNo(existing: Trip[], bookingDate: string): string {
  if (!bookingDate) return "";

  const [year, month, day] = bookingDate.split("-");
  const ddmmyy = `${day}${month}${year.slice(2)}`;

  // The next number after the HIGHEST already used for this date (2026-12-12),
  // never a count: a deleted trip, or one whose date was edited later, keeps
  // its number. The server has the final say (GET /trips/next-booking-ref and
  // when saving), since this list may not hold every trip.
  const prefix = `CGI/${ddmmyy}/`;
  const top = existing.reduce((max, trip) => {
    const ref = trip.bookingReferenceNo ?? "";
    if (!ref.startsWith(prefix)) return max;
    const n = parseInt(ref.slice(prefix.length).split("/")[0], 10);
    return Number.isFinite(n) ? Math.max(max, n) : max;
  }, 0);
  const sequence = String(top + 1).padStart(3, "0");

  const yearNum = parseInt(year, 10);
  const monthNum = parseInt(month, 10);
  const fiscalStartYear = monthNum >= 4 ? yearNum : yearNum - 1;
  const fiscalYearLabel = `${String(fiscalStartYear).slice(2)}-${String(fiscalStartYear + 1).slice(2)}`;

  return `CGI/${ddmmyy}/${sequence}/${fiscalYearLabel}`;
}

/** The trip's customer as people should see it: the Our Customers account,
 *  else the name typed with "Use Custom Input", else the Shipper / Consignee.
 *  A custom customer has no customerId, so a lookup by id alone shows "—". */
export function tripCustomerName(
  trip: Pick<Trip, "useCustomCustomer" | "customCustomerName" | "shipperConsignee">,
  customer?: { name?: string | null } | null,
): string {
  return (customer?.name || (trip.useCustomCustomer ? trip.customCustomerName : "") || trip.shipperConsignee || "").trim();
}

export const TRIP_PROGRESS_STATUSES: Trip["status"][] = [
  "Assigned",
  "Started",
  "Loaded",
  "On-Transit",
  "Reached",
  "Unloaded",
  "Completed",
];

export const TRIP_STATUS_OPTIONS: Trip["status"][] = [
  ...TRIP_PROGRESS_STATUSES,
  "Cancelled",
];

/** The categories offered for a trip. Outstation is split into Import / Export
 *  trips (2026-12-07); both work exactly like Outstation for now. Old trips keep
 *  "OUTSTATION" - shown, not offered (see categoryOptions). */
export const TRIP_CATEGORY_OPTIONS: TripCategory[] = ["LOCAL", "LOCAL CFS", "IMPORT TRIP (OUTSTATION)", "EXPORT TRIP (OUTSTATION)", "SHIFTING", "RETURN TRIP"];

/** The picker's options; an old trip's "OUTSTATION" stays listed so it still shows. */
export function categoryOptions(current?: string | null): TripCategory[] {
  return current === "OUTSTATION" ? ["LOCAL", "LOCAL CFS", "OUTSTATION", ...TRIP_CATEGORY_OPTIONS.slice(2)] : TRIP_CATEGORY_OPTIONS;
}

/** What the trip category picker shows: RETURN TRIP is shown as "RETURN LOAD (AFTER IMPORT)" (2026-12-07; the stored value stays RETURN TRIP). */
export function categoryLabel(category: string): string {
  return category === "RETURN TRIP" ? "RETURN LOAD (AFTER IMPORT)" : category;
}

/** Cargo Classification as shown: the RETURN TRIP cargo reads "RETURN LOAD (AFTER IMPORT)" too (stored value unchanged). */
export function cargoLabel(cargo: string | null | undefined): string {
  return cargo ? categoryLabel(cargo) : "";
}

/** OUTSTATION, or one of its Import / Export trips (they work the same). */
export function isOutstation(category?: string | null): boolean {
  return category === "OUTSTATION" || category === "IMPORT TRIP (OUTSTATION)" || category === "EXPORT TRIP (OUTSTATION)";
}

/** Import (and an old Outstation trip): one way loaded; a Return Trip may come
 *  back after it (the journey rules). Export never takes one. (backend categories.py) */
export function takesReturn(category?: string | null): boolean {
  return category === "OUTSTATION" || category === "IMPORT TRIP (OUTSTATION)";
}

/** Export (an empty container out, the same one back loaded), Local and Local CFS
 *  (Tuticorin out and back, 2026-12-08): one trip there and back, so its one-way
 *  route / Approx KM count x 2, and the truck's next trip starts back at base. */
export function isRoundTrip(category?: string | null): boolean {
  return category === "EXPORT TRIP (OUTSTATION)" || category === "LOCAL" || category === "LOCAL CFS";
}

/** Approx KM as people see it (2026-12-07): the trip saves its route km one way,
 *  an Export trip runs it there and back, so it shows × 2 - the round trip. */
export function shownApproxKm(oneWay: number | string | null | undefined, category?: string | null): number | null {
  const n = Number(oneWay);
  if (oneWay == null || oneWay === "" || !Number.isFinite(n) || n <= 0) return null;
  return n * (isRoundTrip(category) ? 2 : 1);
}

/** "692 KM · Round trip (346 each way)" for an Export trip, "346 KM" otherwise, "—" when there's none. */
export function approxKmText(km: number | string | null | undefined, fallback: number | string | null | undefined, category?: string | null): string {
  const raw = km || fallback;
  const v = shownApproxKm(raw, category);
  if (v == null) return raw ? `${raw} KM` : "—";
  const text = `${v.toLocaleString("en-IN")} KM`;
  return isRoundTrip(category) ? `${text} · Round trip (${(v / 2).toLocaleString("en-IN")} each way)` : text;
}

/** The Default Batta row a trip reads: Import / Export trips use OUTSTATION's. */
export function battaTripType(category?: string | null): string | null | undefined {
  return isOutstation(category) ? "OUTSTATION" : category;
}

export const MOVEMENT_CATEGORY_OPTIONS: MovementCategory[] = ["Own Fleet", "Third-Party Transporter"];

export const CARGO_WEIGHT_OPTIONS = [
  "NORMAL",
  "Up to 20 Tons",
  "Between 20 - 25 Tons",
  "Between 25-28 Tons",
  "Between 28-30 Tons",
];

export const CARGO_CLASSIFICATION_OPTIONS: CargoClassification[] = [
  "IMPORT",
  "EXPORT",
  "EMPTY",
  "CFS LADEN",
  "OPEN LOAD",
  "COASTAL",
  "RETURN TRIP",
];

export const CONTAINER_SPECIFICATION_OPTIONS: ContainerSpecification[] = [
  "20 FT CONTAINER",
  "40 FT CONTAINER",
  "2 X 20 FEET CONTAINERS",
  "OPEN LOAD CARGO",
];

/** Too big for a 20 FT truck (they need a 40 FT bed). Mirrors backend TOO_BIG_FOR_20FT. */
export const TOO_BIG_FOR_20FT: string[] = ["40 FT CONTAINER", "2 X 20 FEET CONTAINERS"];

export const BILL_TO_OPTIONS = ["CUSTOMER", "SELF/CGI"];

export const PAYMENT_TYPE_OPTIONS: PaymentType[] = ["Credit", "Cash", "Fuel", "To Be Paid"];

export const DRIVER_ADVANCE_PAYMENT_METHOD_OPTIONS: DriverAdvancePaymentMethod[] = [
  "None",
  "CASH",
  "NEFT/IMPS/UPI",
  "Both",
];

export const DRIVER_COMPENSATION_TYPE_OPTIONS: DriverCompensationType[] = [
  "Normal",
  "DEFAULT",
  "CUSTOM",
];

export const initialTrips: Trip[] = [
  {
    id: "1",
    tripId: "TRP-1050",
    status: "Started",
    assignedDate: "2026-06-24",
    bookingReferenceNo: "CGI/010626/001/26-27",
    bookingCreatedDate: "2026-06-01",
    tripCategory: "LOCAL",
    movementCategory: "Own Fleet",
    customerId: "2",
    shipperConsignee: "Blue Wave Shipping Pvt Ltd",
    cargoClassification: "IMPORT",
    containerSpecification: "20 FT CONTAINER",
    containerNumber: "CONT-554821",
    containerNumber1: "",
    containerNumber2: "",
    cargoReference: "",
    releaseOrderReference: "RO-99231",
    cargoWeight: "14",
    origin: "Coimbatore",
    destination: "Bengaluru",
    shippingLine: "—",
    vesselName: "—",
    scheduledDate: "2026-06-13",
    driverId: "CGI-D001",
    vehicleId: "CGI-T001",
    billTo: "CUSTOMER",
    paymentType: "Credit",
    customerCashAdvance: "5000",
    customerFuelAdvanceAmount: "8000",
    customerFuelAdvanceLitres: "85",
    driverAdvanceAmount: "2000",
    driverAdvancePaymentMethod: "CASH",
    driverCompensationType: "Normal",
    isBattaApplicable: false,
    isBillingApplicable: true,
    transportHireAmount: "32000",
    transportCrossingAmount: "0",
    driverChangeRemark: "",
    internalRemarks: "Handle with care - fragile textile goods",
    bookingInstructions: "Deliver to warehouse gate B before 6 PM",
    driverAdvance: "",
    hasClosure: false,
    hasSheet: false,
    tripSheetCollected: false,
    tripSheetCollectedAt: null,
    tripSheetReceived: false,
    tripSheetReceivedAt: null,
    tripSheetDate: null,
    verificationStatus: "pending",
    verificationRejectionReason: null,
    isInvoiced: false,
    invoiceRequired: true,
    useYardCfs: false,
    useCustomRoute: false,
    invoiceWaived: false,
    isCombinedInvoice: false,
    driverName: null,
    truckRegistration: null,
  },
  {
    id: "2",
    tripId: "TRP-1049",
    status: "On-Transit",
    assignedDate: "2026-06-23",
    bookingReferenceNo: "CGI/310526/001/26-27",
    bookingCreatedDate: "2026-05-31",
    tripCategory: "LOCAL",
    movementCategory: "Own Fleet",
    customerId: "1",
    shipperConsignee: "Sri Lakshmi Traders",
    cargoClassification: "IMPORT",
    containerSpecification: "20 FT CONTAINER",
    containerNumber: "CONT-554790",
    containerNumber1: "",
    containerNumber2: "",
    cargoReference: "",
    releaseOrderReference: "RO-99187",
    cargoWeight: "12",
    origin: "Coimbatore",
    destination: "Chennai",
    shippingLine: "—",
    vesselName: "—",
    scheduledDate: "2026-06-12",
    driverId: "CGI-D001",
    vehicleId: "CGI-T001",
    billTo: "CONSIGNEE",
    paymentType: "Cash",
    customerCashAdvance: "3000",
    customerFuelAdvanceAmount: "6000",
    customerFuelAdvanceLitres: "65",
    driverAdvanceAmount: "1500",
    driverAdvancePaymentMethod: "NEFT/IMPS/UPI",
    driverCompensationType: "Normal",
    isBattaApplicable: false,
    isBillingApplicable: true,
    transportHireAmount: "28000",
    transportCrossingAmount: "0",
    driverChangeRemark: "",
    internalRemarks: "",
    bookingInstructions:"Contact consignee before arrival",
    driverAdvance: "",
    hasClosure: false,
    hasSheet: false,
    tripSheetCollected: false,
    tripSheetCollectedAt: null,
    tripSheetReceived: false,
    tripSheetReceivedAt: null,
    tripSheetDate: null,
    verificationStatus: "pending",
    verificationRejectionReason: null,
    isInvoiced: false,
    invoiceRequired: true,
    useYardCfs: false,
    useCustomRoute: false,
    invoiceWaived: false,
    isCombinedInvoice: false,
    driverName: null,
    truckRegistration: null,
  },
  {
    id: "3",
    tripId: "TRP-1048",
    status: "Completed",
    assignedDate: "2026-06-20",
    bookingReferenceNo: "CGI/280526/001/26-27",
    bookingCreatedDate: "2026-05-28",
    tripCategory: "OUTSTATION",
    movementCategory: "Third-Party Transporter",
    customerId: "2",
    shipperConsignee: "Blue Wave Shipping Pvt Ltd",
    cargoClassification: "EXPORT",
    containerSpecification: "40 FT CONTAINER",
    containerNumber: "CONT-554712",
    containerNumber1: "",
    containerNumber2: "",
    cargoReference: "",
    releaseOrderReference: "RO-99102",
    cargoWeight: "18",
    origin: "Kochi",
    destination: "Coimbatore",
    shippingLine: "Cochin Shipyard Lines",
    vesselName: "MV Malabar Star",
    scheduledDate: "2026-06-10",
    driverId: "CGI-D001",
    vehicleId: "CGI-T001",
    billTo: "CUSTOMER",
    paymentType: "Fuel",
    customerCashAdvance: "4000",
    customerFuelAdvanceAmount: "7000",
    customerFuelAdvanceLitres: "75",
    driverAdvanceAmount: "1800",
    driverAdvancePaymentMethod: "Both",
    driverCompensationType: "CUSTOM",
    isBattaApplicable: false,
    isBillingApplicable: true,
    transportHireAmount: "35000",
    transportCrossingAmount: "0",
    driverChangeRemark: "",
    internalRemarks: "",
    bookingInstructions:"",
    driverAdvance: "",
    hasClosure: false,
    hasSheet: false,
    tripSheetCollected: false,
    tripSheetCollectedAt: null,
    tripSheetReceived: false,
    tripSheetReceivedAt: null,
    tripSheetDate: null,
    verificationStatus: "pending",
    verificationRejectionReason: null,
    isInvoiced: false,
    invoiceRequired: true,
    useYardCfs: false,
    useCustomRoute: false,
    invoiceWaived: false,
    isCombinedInvoice: false,
    driverName: null,
    truckRegistration: null,
  },
];

/** The cargo each trip category usually carries (2026-12-07). Import / Export /
 *  Return Load by what they mean; Local, Local CFS and Shifting by what the
 *  trips so far used - so the picker always offers "Show all" too. */
const CARGO_FITS: Record<string, string[]> = {
  "IMPORT TRIP (OUTSTATION)": ["IMPORT", "OPEN LOAD"],
  "EXPORT TRIP (OUTSTATION)": ["EXPORT", "COASTAL"],
  "LOCAL": ["EXPORT", "COASTAL"],
  "LOCAL CFS": ["EXPORT"],
  "SHIFTING": ["CFS LADEN", "EMPTY"],
  "RETURN TRIP": ["RETURN TRIP"],
};
/** Categories whose cargo is locked to these (2026-12-09): an Import trip
 *  carries IMPORT or OPEN LOAD only - no "Show all". */
const CARGO_ONLY: Record<string, string[]> = {
  "IMPORT TRIP (OUTSTATION)": ["IMPORT", "OPEN LOAD"],
};
/** Whether this cargo may go on a trip of this category. */
export function cargoAllowed(category: string | null | undefined, cargo: string | null | undefined): boolean {
  const only = category ? CARGO_ONLY[category] : undefined;
  return !only || only.includes(cargo ?? "");
}
/** The Trip Category a customer route's cargo needs (2026-12-09), or null when
 *  the trip's category already fits it: an Import / Open Load route makes it an
 *  Import trip; an Export / Coastal route an Export trip - unless it's a Local /
 *  Local CFS trip, which carry export cargo too. A Return Load keeps its category. */
export function categoryForCargo(category: string | null | undefined, cargo: string | null | undefined): TripCategory | null {
  const cat = category ?? "";
  if (cat === "RETURN TRIP" || cat === "OUTSTATION") return null;
  if ((cargo === "IMPORT" || cargo === "OPEN LOAD") && cat !== "IMPORT TRIP (OUTSTATION)") return "IMPORT TRIP (OUTSTATION)";
  if ((cargo === "EXPORT" || cargo === "COASTAL") && !["EXPORT TRIP (OUTSTATION)", "LOCAL", "LOCAL CFS"].includes(cat)) return "EXPORT TRIP (OUTSTATION)";
  return null;
}
/** Value of the picker's "Show all cargo types" row (never saved). */
export const SHOW_ALL_CARGO = "__show_all_cargo__";

/** The cargo picker's choices for this category: the ones that fit, plus the
 *  current value (an old trip keeps its cargo), and whether there are more
 *  (then a "Show all" row is added). Show all: every cargo, but RETURN LOAD only
 *  on a Return Load. */
export function cargoChoices(category: string | null | undefined, current: string | null | undefined, showAll: boolean):
  { options: string[]; more: boolean } {
  const all = CARGO_CLASSIFICATION_OPTIONS.filter((o) => o !== "RETURN TRIP" || category === "RETURN TRIP" || current === "RETURN TRIP");
  const only = category ? CARGO_ONLY[category] : undefined;
  if (only) return { options: all.filter((o) => only.includes(o)), more: false };
  const fits = category ? CARGO_FITS[category] : undefined;
  if (showAll || !fits) return { options: all, more: false };
  const options = all.filter((o) => fits.includes(o) || o === current);
  return { options, more: options.length < all.length };
}

/** A Return Load's cargo is always RETURN LOAD (AFTER IMPORT): filled in and locked. */
export function cargoLocked(category: string | null | undefined): string | null {
  return category === "RETURN TRIP" ? "RETURN TRIP" : null;
}

