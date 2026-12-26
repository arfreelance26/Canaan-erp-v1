"use client";

import { RiLoader4Line as Loader2, RiCloseLine as X, RiInformationLine as Info, RiStarLine as Sparkles, RiMapPin2Line as MapPin, RiTruckLine as TruckIcon, RiUserLine as User, RiCheckLine as Check, RiCheckboxCircleLine as CheckCircle2, RiAlertLine as AlertTriangle, RiBuilding2Line as Building2, RiStore2Line as Warehouse } from "@remixicon/react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { CONTAINER_REGEX, enforceContainerFormat, handleContainerKeyDown } from "@/lib/container-number";
import { useAuth } from "@/context/AuthContext";
import { Dialog } from "@/components/ui/Dialog";
import { CustomerInsightsPanel } from "./CustomerInsightsPanel";
import { Field, inputClass } from "@/components/ui/Field";
import { DatePickerInput } from "@/components/ui/DatePickerInput";
import { GlassSelect } from "@/components/ui/GlassSelect";
import { GlassCombobox } from "@/components/ui/GlassCombobox";
import { withTripOwn } from "@/lib/with-own-option";
import {
  BILL_TO_OPTIONS,
  PAYMENT_TYPE_OPTIONS,
  CARGO_CLASSIFICATION_OPTIONS,
  CONTAINER_SPECIFICATION_OPTIONS,
  TOO_BIG_FOR_20FT,
  DRIVER_ADVANCE_PAYMENT_METHOD_OPTIONS,
  MOVEMENT_CATEGORY_OPTIONS,
  TRIP_CATEGORY_OPTIONS,
  CARGO_WEIGHT_OPTIONS,
  generateBookingReferenceNo,
  generateTripId,
} from "@/lib/trip-data";
import type { Trip } from "@/types/trip";
import type { Driver } from "@/types/driver";
import type { Truck } from "@/types/truck";
import type { Customer } from "@/types/customer";
import type { CustomerDestination } from "@/types/customer-destination";
import type { CustomerPricing } from "@/types/customer-pricing";
import type { FinalCustomerPricing } from "@/types/final-customer-pricing";
import type { Branch } from "@/types/branch";
import { matchFinalPricing, toDefaultBattaCargoType } from "@/lib/trip-pricing";
import { branchesApi, customersApi, defaultBattaApi, tripsApi, trucksApi, cfsYardApi, type DefaultBattaRate, type ReturnOption } from "@/lib/api";
import type { CfsYardEntry } from "@/types/cfs-yard";
import { confirm, confirmAction, notify, showError, showSuccess } from "@/lib/feedback";
import { confirmJourneyBreak } from "@/lib/journey";
import { todayIst } from "@/lib/format-date";
import { useFormDraft, clearFormDraft } from "@/hooks/useFormDraft";
import { useWebSocketEvent } from "@/hooks/useWebSocketEvent";
import { setLiveRefresh } from "@/lib/live-refresh";
import { onRevalidated } from "@/lib/api-cache";
import { DecimalInput } from "@/components/ui/DecimalInput";
import { cn } from "@/lib/utils";
import { approxKmNote, emptyKmNote } from "@/lib/approx-km";
import { STATE_OPTIONS } from "@/lib/states";
import { PlaceSearchInput } from "./PlaceSearchInput";
import type { ListPlace } from "@/lib/api";
import dynamic from "next/dynamic";
import { hasRole } from "@/lib/roles";
import { battaTripType, cargoAllowed, cargoChoices, categoryForCargo, cargoLabel, cargoLocked, categoryLabel, categoryOptions, isOutstation, isRoundTrip, SHOW_ALL_CARGO, takesReturn } from "@/lib/trip-data";
import { ReceivedAdvanceNote } from "@/components/trips/ReceivedAdvanceNote";

// Dialogs load on demand, after the page has drawn (next/dynamic).
const BranchChangeNoteDialog = dynamic(() => import("@/components/fleet/BranchChangeNoteDialog").then((m) => m.BranchChangeNoteDialog));

export const TRIP_DRAFT_KEY = "erp_trip_form_draft";
const TRIP_VEHICLE_DRAFT_KEY = "erp_trip_form_draft_vehicle";

export function clearTripDraft() {
  clearFormDraft(TRIP_DRAFT_KEY);
  try { sessionStorage.removeItem(TRIP_VEHICLE_DRAFT_KEY); } catch {}
}

// Driver Compensation Type "DEFAULT" reads from Default Batta Management,
// which keys its cells as "20FT CONTAINER" / "2X20 FEET CONTAINERS" (no
// spaces before FT/X) while the trip form's containerSpecification keeps the
// spaced form — this maps one to the other.
const COMPENSATION_TYPE_OPTIONS = ["Normal", "DEFAULT", "CUSTOM"] as const;

// A plausibility guardrail, not a hard limit — Approximate KM is free-text
// (auto-fetched from the destination, but editable), so nothing stops a
// stray keystroke landing a hire-amount-sized number in a KM field. Longest
// realistic single road trip within India is roughly this order of
// magnitude, so anything past it is far more likely a typo than a real trip.
const IMPLAUSIBLE_APPROX_KM = 4000;

// "View All CFS" / "View All Yard" — pick a CFS or yard as the origin or
// destination. Pick-only: adding, renaming and deleting live on Our Facilities
// (resources/facilities), Admin / Commercial Managers, with approvals.
const FACILITY_ROLES = ["Admin", "Commercial Manager", "Assistant Commercial Manager"];

function CfsYardListDialog({
  open, onClose, title, icon: Icon, kind, onSetOrigin, onSetDestination,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  icon: typeof Building2;
  kind: CfsYardEntry["kind"];
  onSetOrigin: (entry: CfsYardEntry) => void;
  onSetDestination: (entry: CfsYardEntry) => void;
}) {
  const [entries, setEntries] = useState<CfsYardEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState("");
  const noun = kind === "CFS" ? "CFS" : "yards";
  const { user } = useAuth();
  const canManage = hasRole(user?.softwareDesignation, FACILITY_ROLES);

  useEffect(() => {
    if (!open) { setSearch(""); return; }
    setLoading(true);
    cfsYardApi.list(kind).then(setEntries).catch(() => {}).finally(() => setLoading(false));
  }, [open, kind]);

  const q = search.trim().toLowerCase();
  const shown = q ? entries.filter((e) => `${e.name} ${e.address ?? ""}`.toLowerCase().includes(q)) : entries;

  return (
    <Dialog open={open} onClose={onClose} title={title}>
      {entries.length > 6 && (
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={`Search ${noun}…`}
          aria-label={`Search ${noun}`}
          className="mb-2 w-full rounded-lg border border-border-button-default px-3 py-2 text-sm"
        />
      )}
      <div className="flex max-h-[55vh] flex-col gap-2 overflow-y-auto py-1 pr-1">
        {loading ? (
          <p className="py-6 text-center text-sm text-text-tertiary">Loading…</p>
        ) : shown.length === 0 ? (
          <p className="py-6 text-center text-sm text-text-tertiary">{entries.length === 0 ? `No ${noun} yet.` : "Nothing matches this search."}</p>
        ) : (
          shown.map((entry, i) => (
            <div key={entry.id} className="flex flex-col gap-2.5 rounded-xl border border-separator-border bg-fill-1 px-4 py-3">
              <div className="flex items-center gap-3">
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-background-primary-default text-caption-1-semibold text-text-secondary shadow-sm ring-1 ring-separator-border">
                  {i + 1}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-body-medium text-text-primary">{entry.name}</span>
                  {entry.address && <span className="block truncate text-caption-1-regular text-text-tertiary" title={entry.address}>{entry.address}</span>}
                </span>
                {entry.lat != null && entry.lon != null ? (
                  <span title="Pinned on Our Facilities: the km is worked out automatically" className="flex shrink-0 items-center gap-1 rounded-full bg-success-surface px-2 py-0.5 text-caption-2-semibold text-success-text">
                    <MapPin className="h-3 w-3" /> Pinned
                  </span>
                ) : (
                  <span title="No map pin on Our Facilities: type the km yourself" className="shrink-0 rounded-full bg-fill-2 px-2 py-0.5 text-caption-2-semibold text-text-tertiary">
                    No pin
                  </span>
                )}
                <Icon className="h-4 w-4 shrink-0 text-text-tertiary" />
              </div>
              <div className="flex items-center gap-2 pl-10">
                <button
                  type="button"
                  onClick={() => onSetOrigin(entry)}
                  className="flex items-center gap-1.5 rounded-lg border border-success-border bg-success-surface px-2.5 py-1 text-caption-1-medium text-success-text transition-colors hover:bg-success-surface-strong"
                >
                  Set as Origin
                </button>
                <button
                  type="button"
                  onClick={() => onSetDestination(entry)}
                  className="flex items-center gap-1.5 rounded-lg border border-accent-border bg-accent-surface px-2.5 py-1 text-caption-1-medium text-accent-text transition-colors hover:bg-accent-surface-strong"
                >
                  Set as Destination
                </button>
              </div>
            </div>
          ))
        )}
      </div>
      <p className="mt-3 border-t border-separator-border pt-3 text-center text-caption-1-regular text-text-tertiary">
        {canManage ? (
          <>Missing one or spelt wrong? Add or edit CFS and yards on{" "}
            <a href="/resources/facilities" target="_blank" rel="noopener" className="font-semibold text-accent-text underline-offset-2 hover:underline">Our Facilities</a>.</>
        ) : (
          <>Missing one? Ask Admin or the Commercial Manager to add it on Our Facilities.</>
        )}
      </p>
    </Dialog>
  );
}

const sectionHeadingClass =
  "text-caption-1-semibold text-accent-text-strong bg-accent-surface px-3 py-2 rounded-lg";

// Container number typing rules: lib/container-number.ts (shared with Close Trip).

type AssignableDriver = {
  driver: Driver;
  truck: Truck;
  isActive?: boolean;
};

type TripFormDialogProps = {
  open: boolean;
  onClose: () => void;
  // Resolves to whether the trip was actually persisted — TripFormDialog needs
  // this to know it's safe to commit a pending branch change (see handleSubmit).
  onSave: (trip: Trip) => Promise<boolean>;
  initialData?: Trip | null;
  /** A new trip's values read from a booking message (Paste booking details).
   *  Keep the same object while the form is open. The draft is left alone. */
  prefill?: Partial<Trip> | null;
  existingTrips: Trip[];
  customers: Customer[];
  assignableDrivers: AssignableDriver[];
  drivers: Driver[];
  /** Trucks with no driver assigned — listed under Assigned Vehicle so they're
   *  visible, but can't be picked until a driver is assigned to them. */
  unassignedTrucks?: Truck[];
};

const emptyForm: Omit<Trip, "id" | "tripId" | "status" | "vehicleId" | "assignedDate"> = {
  bookingReferenceNo: "",
  bookingCreatedDate: "",
  tripCategory: "",
  movementCategory: "",
  customerId: "",
  shipperConsignee: "",
  cargoClassification: "",
  containerSpecification: "",
  containerNumber: "",
  containerNumber1: "",
  containerNumber2: "",
  cargoReference: "",
  releaseOrderReference: "",
  cargoWeight: "",
  origin: "",
  destination: "",
  originState: "",
  destinationState: "",
  originLat: "",
  originLon: "",
  destinationLat: "",
  destinationLon: "",
  originTyped: null,
  destinationTyped: null,
  shippingLine: "",
  vesselName: "",
  scheduledDate: "",
  driverId: "",
  billTo: "",
  paymentType: "",
  customerCashAdvance: "",
  customerFuelAdvanceAmount: "",
  customerFuelAdvanceLitres: "",
  driverAdvanceAmount: "",
  driverAdvancePaymentMethod: "",
  driverAdvance: "",
  driverCompensationType: "",
  isBattaApplicable: false,
  isBillingApplicable: true,
  openLoadHireType: "",
  ratePerTon: "",
  transportHireAmount: "",
  transportCrossingAmount: "",
  transportCommissionAmount: "",
  approxKm: "",
  approxKmSource: "",
  approxKmBy: "",
  returnOfTripId: null,
  returnOfTripCode: "",
  returnOfDestination: "",
  emptyKmBefore: "",
  emptyKmSource: "",
  emptyKmBy: "",
  approxTripDistance: "",
  liftOnAmount: "",
  liftOnRemarks: "",
  chaName: "CGSS",
  internalRemarks: "",
  driverChangeRemark: "",
  bookingInstructions: "",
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
  useCustomCustomer: false,
  customCustomerName: "",
  invoiceWaived: false,
  isCombinedInvoice: false,
  driverName: null,
  truckRegistration: null,
};

/** Trips whose Export cargo starts at TUTICORIN by default (old Outstation too). */
function isExportOutstation(category: string | null | undefined): boolean {
  return category === "EXPORT TRIP (OUTSTATION)" || category === "OUTSTATION";
}

export function TripFormDialog({
  open,
  onClose,
  onSave,
  initialData,
  prefill,
  existingTrips,
  customers,
  assignableDrivers,
  drivers,
  unassignedTrucks = [],
}: TripFormDialogProps) {
  const [form, setForm] = useState(emptyForm);
  const { user } = useAuth();
  // Admin / CM / ACM may also update a route's km in Our Customers.
  const canManage = hasRole(user?.softwareDesignation, FACILITY_ROLES);
  // The route the user clicked, by its CustomerDestination id. Route cards are
  // compared by this id, never by their origin/destination labels, because two
  // routes can share both labels and differ only by cargo, container or weight.
  const [selectedRouteId, setSelectedRouteId] = useState<string | null>(null);
  // Origin Location: the value the form filled in by itself (a route's origin, or
  // TUTICORIN when Export is picked on an empty origin). A different origin was
  // typed or picked from View All CFS / Yard — picking another route keeps it,
  // and `originKept` shows a note with a button to use the route's origin instead.
  const [autoOrigin, setAutoOrigin] = useState<string | null>(null);
  const [originKept, setOriginKept] = useState<{ kept: string; routeOrigin: string } | null>(null);
  // What the route list is filtered by. Only the Cargo/Container dropdowns change
  // it, so picking a route (which fills those fields) never narrows the list.
  const [routeListFilter, setRouteListFilter] = useState<{ cargo: string; spec: string }>({ cargo: "", spec: "" });
  const [vehicleAssignmentId, setVehicleAssignmentId] = useState<string>("");
  const [branches, setBranches] = useState<Branch[]>([]);
  // Optimistic branch reassignment from the quick-change pills below the
  // Assigned Vehicle card — keyed by truck.id so it applies instantly without
  // waiting on assignableDrivers (a prop owned by the parent list) to refetch.
  const [branchOverrides, setBranchOverrides] = useState<Record<string, string>>({});
  // A pill click applies instantly (branchOverrides above + a recalculated
  // Driver Compensation) with no dialog — this is what "This Trip Only" vs
  // "Permanently" needs to know about later. branchDraft.truck is always the
  // ORIGINAL truck object, so truck.branchRegisteredTo stays the true "from"
  // branch even after the override is applied.
  const [branchDraft, setBranchDraft] = useState<{ truck: Truck; branchName: string } | null>(null);
  // Every branch change made from this dialog is "This Trip Only" — the note
  // (the user's reason for the change) is deferred to Assign/Save time (see
  // handleSubmit) and shown only if branchDraft is set. pendingTripPayload
  // holds the trip built by handleSubmit while the note is being collected;
  // cancelling the dialog aborts the submit entirely (nothing is saved,
  // nothing sent to the backend), so a cancelled trip never leaves an
  // orphaned branch reassignment.
  const [branchChangeNoteRequest, setBranchChangeNoteRequest] = useState<{ truck: Truck; branchName: string } | null>(null);
  const [pendingTripPayload, setPendingTripPayload] = useState<Trip | null>(null);
  // "View All CFS" / "View All Yard" — LOCAL / LOCAL CFS trips only, see CfsYardListDialog.
  const [cfsYardDialog, setCfsYardDialog] = useState<"cfs" | "yard" | null>(null);
  // The CFS / yards picked as origin and destination there. When both are pinned
  // on Our Facilities, Approximate KM is the road distance between the pins.
  const [facilityEnds, setFacilityEnds] = useState<{ origin: CfsYardEntry | null; destination: CfsYardEntry | null }>({ origin: null, destination: null });
  const [facilityKm, setFacilityKm] = useState<
    { status: "loading" } | { status: "ok"; km: number; from: string; to: string; rough?: boolean; source: "route" | "recalculated" | "facility"; saved?: boolean } | { status: "note"; text: string } | null
  >(null);
  const autoKm = useRef<string | null>(null);   // the km this filled in last (only that gets replaced)
  // Approx KM is saved one way (the route's km). An Export trip runs it there and
  // back, so the box shows and takes the round trip (× 2) and saves half of it.
  // kmDraft keeps exactly what's being typed ("69." etc.) while the box has focus.
  const [kmDraft, setKmDraft] = useState<string | null>(null);
  // Cargo Classification lists what fits the trip category; "Show all" opens the rest.
  const [showAllCargo, setShowAllCargo] = useState(false);
  useEffect(() => { setShowAllCargo(false); }, [open, form.tripCategory]);

  // Every CFS / yard (loaded once "Use Yard/CFS" is on), to recognise the ends of
  // a trip reopened for editing, or a restored draft, whose ends weren't picked now.
  const [facilities, setFacilities] = useState<CfsYardEntry[] | null>(null);
  const wantFacilities = open && !!form.useYardCfs && facilities === null;
  useEffect(() => { if (!open) setFacilities(null); }, [open]);   // fresh pins on each opening
  useEffect(() => {
    if (!wantFacilities) return;
    cfsYardApi.listAll().then(setFacilities).catch(() => setFacilities([]));
  }, [wantFacilities]);
  const originFacility = useMemo(() => {
    if (!form.useYardCfs || !form.origin) return null;
    if (facilityEnds.origin?.name === form.origin) return facilityEnds.origin;
    return facilities?.find((f) => f.name === form.origin) ?? null;
  }, [form.useYardCfs, form.origin, facilityEnds.origin, facilities]);
  const destinationFacility = useMemo(() => {
    if (!form.useYardCfs || !form.destination) return null;
    if (facilityEnds.destination?.name === form.destination) return facilityEnds.destination;
    return facilities?.find((f) => f.name === form.destination) ?? null;
  }, [form.useYardCfs, form.destination, facilityEnds.destination, facilities]);

  useEffect(() => {
    if (!form.useYardCfs) return;
    const o = originFacility, d = destinationFacility;
    if (!o && !d) {
      setFacilityKm(null);
      return;
    }
    if (!o || !d) {
      // One end picked: say what's still needed (the km comes once both are in).
      setFacilityKm({ status: "note", text: `Pick the ${o ? "destination" : "origin"} too to get the road km.` });
      return;
    }
    if (o.id === d.id) {
      setFacilityKm({ status: "note", text: "Origin and destination are the same place." });
      return;
    }
    const unpinned = [o, d].filter((e) => e.lat == null || e.lon == null).map((e) => e.name);
    if (unpinned.length) {
      setFacilityKm({ status: "note", text: `No map pin for ${unpinned.join(" or ")} — type the km, or pin it on Our Facilities.` });
      return;
    }
    let cancelled = false;
    setFacilityKm({ status: "loading" });
    cfsYardApi.distance(o.id, d.id)
      .then((r) => {
        if (cancelled) return;
        const km = String(Math.round(r.km));
        setFacilityKm({ status: "ok", km: r.km, from: r.from, to: r.to, source: "facility" });
        // Fill it only when the box is empty or still holds what this filled in before.
        setForm((prev) => {
          if (prev.approxKm && prev.approxKm !== autoKm.current) return prev;
          autoKm.current = km;
          return { ...prev, approxKm: km, approxKmSource: "facility" };
        });
      })
      .catch((e) => { if (!cancelled) setFacilityKm({ status: "note", text: e instanceof Error ? e.message : "Couldn't work out the km between these two." }); });
    return () => { cancelled = true; };
  }, [originFacility, destinationFacility, form.useYardCfs]);
  // Default Batta Management rates for the assigned truck's current branch —
  // refetched whenever the effective branch changes. Compensation Type
  // "DEFAULT" looks amounts up from here by trip category + container type.
  const [defaultBattaRates, setDefaultBattaRates] = useState<DefaultBattaRate[]>([]);
  const [customerDestinations, setCustomerDestinations] = useState<CustomerDestination[]>([]);
  const [customerPricing, setCustomerPricing] = useState<CustomerPricing[]>([]);
  // Every Final Customer Pricing entry for the current customer, one per
  // route — NOT a single value. Matched to the trip's selected route (below)
  // rather than blindly using index 0, which used to apply whichever final
  // price happened to be created first to every route on this customer.
  const [finalCustomerPricingList, setFinalCustomerPricingList] = useState<FinalCustomerPricing[]>([]);
  // Matched by the route's id (customerDestinationId), like customer pricing —
  // two routes can share a name (e.g. DINDIGUL 20 FT vs 40 FT) and each has
  // its own final price. The name is only a fallback: for legacy entries with
  // no route link, or when no route is selected — and then only if exactly
  // one entry has that name, so a shared name never picks the wrong price.
  function getFinalPricingForRoute(
    routeId: string | null | undefined,
    destLabel: string | null | undefined,
    list: FinalCustomerPricing[] = finalCustomerPricingList,
  ): FinalCustomerPricing | null {
    return matchFinalPricing(list, routeId, destLabel);   // lib/trip-pricing.ts (Verify Trip uses it too)
  }
  const [shippingLines, setShippingLines] = useState<string[]>([]);
  const [cargoReferences, setCargoReferences] = useState<string[]>([]);
  // Commission Amount confirmation — the value is usually auto-fetched from
  // customer pricing, so the user must explicitly confirm it before the trip
  // can be assigned. commissionConfirmedValue is a snapshot of the amount at
  // the moment they clicked Correct/Wrong: if the field's value moves away
  // from that snapshot afterwards (a re-fetch, or the user typing a new
  // number), the confirmation is stale and must be redone — except clicking
  // "Wrong" specifically asks for a *different* number, so once the value no
  // longer matches the snapshot it's treated as corrected.
  const [commissionConfirmed, setCommissionConfirmed] = useState<"correct" | "wrong" | null>(null);
  const [commissionConfirmedValue, setCommissionConfirmedValue] = useState<string | null>(null);
  const wasOpenRef = useRef(false);
  const vehicleRestoredRef = useRef(false);

  useEffect(() => {
    branchesApi.list().then(setBranches).catch(() => setBranches([]));
    tripsApi.listShippingLines().then(setShippingLines).catch(() => {});
    tripsApi.listCargoReferences().then(setCargoReferences).catch(() => {});
  }, []);

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (justOpened) {
      setBranchOverrides({});
      setBranchDraft(null);
      setBranchChangeNoteRequest(null);
      setPendingTripPayload(null);
      setCommissionConfirmed(null);
      setCommissionConfirmedValue(null);
      setSelectedRouteId(null);
      setRouteListFilter({ cargo: "", spec: "" });
      setAutoOrigin(null);
      setOriginKept(null);
      if (initialData) {
        const { id: _id, tripId: _tripId, status: _status, vehicleId: _vehicleId, ...rest } = initialData;
        setForm(rest);
        const vehicleAssignment = assignableDrivers.find((a) => a.truck.truckId === initialData.vehicleId);
        setVehicleAssignmentId(vehicleAssignment?.driver.driverId ?? "");
        if (initialData.customerId) {
          customersApi.listDestinations(initialData.customerId).then(setCustomerDestinations).catch(() => {});
          customersApi.listPricing(initialData.customerId).then(setCustomerPricing).catch(() => {});
          customersApi.listFinalPricing(initialData.customerId).then(setFinalCustomerPricingList).catch(() => {});
        }
      } else {
        const todayStr = todayIst();
        const [y, m, d] = todayStr.split("-").map(Number);
        // Booking Created Date defaults to yesterday
        const yest = new Date(y, m - 1, d - 1);
        const yesterdayStr = [
          yest.getFullYear(),
          String(yest.getMonth() + 1).padStart(2, "0"),
          String(yest.getDate()).padStart(2, "0"),
        ].join("-");
        // Read from a message: the truck always comes with its own assigned driver.
        const pair = prefill?.vehicleId ? assignableDrivers.find((a) => a.truck.truckId === prefill.vehicleId && !a.isActive) : undefined;
        setVehicleAssignmentId(pair?.driver.driverId ?? "");
        setCustomerDestinations([]);
        setCustomerPricing([]);
        setFinalCustomerPricingList([]);
        const { vehicleId: _vehicleId, ...given } = prefill ?? {};
        setForm({
          ...emptyForm,
          bookingCreatedDate: yesterdayStr,
          scheduledDate: todayStr,
          bookingReferenceNo: generateBookingReferenceNo(existingTrips, yesterdayStr),
          ...(prefill ? { movementCategory: "Own Fleet" as const, ...given, driverId: pair?.driver.driverId ?? "" } : {}),
        });
        if (prefill?.origin) setAutoOrigin(prefill.origin);
        if (prefill?.customerId) {
          customersApi.listDestinations(prefill.customerId).then(setCustomerDestinations).catch(() => {});
          customersApi.listPricing(prefill.customerId).then(setCustomerPricing).catch(() => {});
          customersApi.listFinalPricing(prefill.customerId).then(setFinalCustomerPricingList).catch(() => {});
        }
      }
    }
  }, [open, initialData]);

  // Preserve unsaved "Add Trip" input across close/reopen — only for a genuinely new trip,
  // never when editing (editing always loads real data from initialData above).
  // A new trip's Booking Reference No from the server (2026-12-12): it sees every
  // trip, deleted and date-edited ones too, so the number shown is the one saved.
  // The local guess stays if the server can't be reached; saving still settles it.
  const bookingDate = form.bookingCreatedDate;
  useEffect(() => {
    if (!open || initialData || !bookingDate) return;
    let live = true;
    tripsApi.nextBookingRef(bookingDate)
      .then(({ booking_reference_no }) => {
        if (live) setForm((prev) => (prev.bookingCreatedDate === bookingDate ? { ...prev, bookingReferenceNo: booking_reference_no } : prev));
      })
      .catch(() => { /* keep the local guess */ });
    return () => { live = false; };
  }, [open, initialData, bookingDate]);

  useFormDraft(TRIP_DRAFT_KEY, open && !initialData && !prefill, form, (draft) => {
    // Always re-derive date defaults so a stale draft doesn't restore old values
    const todayStr = todayIst();
    const [ty, tm, td] = todayStr.split("-").map(Number);
    const yest = new Date(ty, tm - 1, td - 1);
    const yesterdayStr = [
      yest.getFullYear(),
      String(yest.getMonth() + 1).padStart(2, "0"),
      String(yest.getDate()).padStart(2, "0"),
    ].join("-");
    setForm({
      ...emptyForm,
      ...draft,
      chaName: draft.chaName || "CGSS",
      bookingCreatedDate: yesterdayStr,
      scheduledDate: todayStr,
      bookingReferenceNo: generateBookingReferenceNo(existingTrips, yesterdayStr),
    });
    // Re-fetch customer-specific data when draft restores a customerId.
    // The [open, initialData] effect already cleared customerDestinations, so we
    // must reload them here or "Available Routes" will show empty on reopen.
    if (draft.customerId) {
      customersApi.listDestinations(draft.customerId).then(setCustomerDestinations).catch(() => {});
      customersApi.listPricing(draft.customerId).then(setCustomerPricing).catch(() => {});
      customersApi.listFinalPricing(draft.customerId).then(setFinalCustomerPricingList).catch(() => {});
    }
  });

  // vehicleAssignmentId is not part of `form`, so useFormDraft can't save/restore it.
  // We persist it in a separate sessionStorage key using the same restoredRef pattern.
  const draftActive = open && !initialData && !prefill;

  // Restore: runs when the form opens and assignableDrivers are available.
  // Defined after the [open, initialData] effect so both fire in the same flush —
  // React 18 batches the two setVehicleAssignmentId calls; restore wins as it runs last.
  useEffect(() => {
    if (!draftActive) {
      vehicleRestoredRef.current = false;
      return;
    }
    if (vehicleRestoredRef.current || assignableDrivers.length === 0) return;
    vehicleRestoredRef.current = true;
    try {
      // Only restore the truck if there's a genuine in-progress booking draft
      // (a customer was chosen). Otherwise a lone truck selection — e.g. the user
      // opened the dialog just to glance at a truck, then closed it via the X —
      // would resurrect only the truck and auto-fetch its data on reopen, leaving
      // an otherwise-blank form. Clear the stale key so it can't linger.
      let draftHasBooking = false;
      const rawForm = sessionStorage.getItem(TRIP_DRAFT_KEY);
      if (rawForm) {
        try { draftHasBooking = Boolean(JSON.parse(rawForm)?.customerId); } catch {}
      }
      if (!draftHasBooking) {
        sessionStorage.removeItem(TRIP_VEHICLE_DRAFT_KEY);
        return;
      }
      const stored = sessionStorage.getItem(TRIP_VEHICLE_DRAFT_KEY);
      if (stored && assignableDrivers.some((a) => a.driver.driverId === stored)) {
        setVehicleAssignmentId(stored);
      }
    } catch {}
  }, [draftActive, assignableDrivers]);

  // Save: persist the truck only alongside a real in-progress booking (a customer
  // chosen) and only after restore has run. A lone truck selection is never stored,
  // so it can't reappear by itself on the next open. Clearing the customer removes it.
  useEffect(() => {
    if (!draftActive || !vehicleRestoredRef.current) return;
    try {
      if (vehicleAssignmentId && form.customerId) {
        sessionStorage.setItem(TRIP_VEHICLE_DRAFT_KEY, vehicleAssignmentId);
      } else {
        sessionStorage.removeItem(TRIP_VEHICLE_DRAFT_KEY);
      }
    } catch {}
  }, [draftActive, vehicleAssignmentId, form.customerId]);

  // Auto-zero lift-on for Coastal trips
  useEffect(() => {
    if (form.cargoClassification === "COASTAL") {
      setForm((prev) => ({ ...prev, liftOnAmount: "0" }));
    }
  }, [form.cargoClassification]);

  const getTruckBranch = (truck: Truck): string => branchOverrides[truck.id] ?? truck.branchRegisteredTo;

  function setBranchOverride(truckId: string, branchName: string | null) {
    setBranchOverrides((prev) => {
      const next = { ...prev };
      if (branchName === null) delete next[truckId];
      else next[truckId] = branchName;
      return next;
    });
  }

  // Recompute Normal-type Driver Compensation against a branch's percentage.
  // Nothing else triggers this on a branch-pill click (the other recalcs only
  // fire from vehicle/hire-amount/compensation-type changes), so without this
  // the badge showing "% Comp." updates but the actual driverAdvanceAmount
  // field silently stays stale.
  function recalcCompensationForBranch(branchName: string) {
    setForm((prev) => {
      if (prev.tripCategory === "RETURN TRIP" || prev.driverCompensationType !== "Normal") return prev;
      const branch = branches.find((b) => b.name === branchName);
      const pct = branch ? parseFloat(branch.driverHaltDayPercentage || "0") : null;
      const battaBase = getFinalPricingForRoute(activeRouteId, prev.destination)?.accountsHireAmount ?? prev.transportHireAmount;
      return { ...prev, driverAdvanceAmount: calcCompensation(battaBase, pct) };
    });
  }

  // A pill click applies instantly — no dialog, no backend call. Picking the
  // truck's own actual registered branch (undoing a pending change) clears the
  // override; anything else records it as branchDraft so handleSubmit knows to
  // ask for a reason once the user is ready to save. Every change made here is
  // scoped to this trip only — the truck reverts to its original branch
  // automatically once the trip is invoiced or waived. A permanent branch
  // change is made from the Fleet page instead.
  function handleChangeVehicleBranch(truck: Truck, branchName: string) {
    if (getTruckBranch(truck) === branchName) return;
    const isRevert = branchName === truck.branchRegisteredTo;
    setBranchOverride(truck.id, isRevert ? null : branchName);
    setBranchDraft(isRevert ? null : { truck, branchName });
    recalcCompensationForBranch(branchName);
  }

  // Called once the user submits the note dialog shown at Assign/Save time
  // (see handleSubmit, which set branchChangeNoteRequest + pendingTripPayload).
  async function submitVehicleBranchChange(note: string) {
    if (!branchChangeNoteRequest || !pendingTripPayload) return;
    const { truck, branchName } = branchChangeNoteRequest;
    setBranchChangeNoteRequest(null);
    const payload = pendingTripPayload;
    setPendingTripPayload(null);
    await finalizeSubmit(payload, { truck, branchName, note });
  }

  // Cancelling the dialog aborts the submit — the trip is not saved and no
  // branch-change call is made. The instant local branch pick made via the
  // pills is left as-is; clicking Assign again re-opens the same dialog.
  function cancelBranchChangeNoteRequest() {
    setBranchChangeNoteRequest(null);
    setPendingTripPayload(null);
  }

  // Persists the trip via the parent-owned onSave, then — only if that actually
  // succeeded — commits the deferred branch change. A failed trip save leaves
  // branchDraft/pendingTripPayload untouched by the caller so nothing here needs
  // to retry; the user just resubmits the form.
  async function finalizeSubmit(
    tripPayload: Trip,
    branchChange: { truck: Truck; branchName: string; note: string } | null
  ) {
    const saved = await onSave(tripPayload);
    if (saved && branchChange) {
      try {
        await trucksApi.changeBranchTripOnly(branchChange.truck.id, branchChange.branchName, tripPayload.tripId, branchChange.note);
        showSuccess(`Branch updated to ${branchChange.branchName} for this trip only.`);
        setBranchDraft(null);
      } catch (err: unknown) {
        // The trip itself is already saved — this is a separate, non-blocking
        // failure. Leave the local override in place (it still reflects what
        // was used for this trip's compensation) but surface the problem.
        showError(
          err instanceof Error
            ? `Trip saved, but the branch change failed: ${err.message}`
            : "Trip saved, but the branch change failed."
        );
      }
    }
  }

  const selectedAssignment = assignableDrivers.find((a) => a.driver.driverId === vehicleAssignmentId);
  const selectedTruckBranch = selectedAssignment ? getTruckBranch(selectedAssignment.truck) : "";
  // A 20 FT truck (Truck Type in Our Fleet) carries a 20 FT container or open load only (2026-12-08).
  const truck20 = /^\s*20/.test(selectedAssignment?.truck.truckType ?? "");
  const tooBig = (spec: string) => truck20 && TOO_BIG_FOR_20FT.includes(spec);
  const selectedBranch = branches.find((b) => b.name === selectedTruckBranch);
  const compensationPct = selectedBranch ? parseFloat(selectedBranch.driverHaltDayPercentage || "0") : null;
  const isNormalComp = form.driverCompensationType === "Normal";
  // "Use Custom Input" on (customer or route): typed, with no saved route hire.
  const customInput = !!form.useCustomCustomer || !!form.useCustomRoute;
  const isDefaultComp = form.driverCompensationType === "DEFAULT";
  const isShifting = form.tripCategory === "SHIFTING";
  const isReturnTrip = form.tripCategory === "RETURN TRIP";
  const isExport = form.cargoClassification === "EXPORT";
  // Which ends are typed (searched in the place list) rather than set by a route card.
  const originTypedMode = isShifting || isExport || !!form.useCustomRoute;
  const destTypedMode = isShifting || !!form.useCustomRoute;
  const isAdmin = user?.softwareDesignation === "Admin";
  // An end picked from the place list: its name, state and pin. Typed: no pin.
  function pickPlace(end: "origin" | "destination", h: ListPlace) {
    setForm((prev) => ({
      ...prev, [end]: h.name, [`${end}State`]: h.state,
      [`${end}Lat`]: h.lat != null ? String(h.lat) : "", [`${end}Lon`]: h.lon != null ? String(h.lon) : "",
      [`${end}Typed`]: false,
    }));
  }
  function typePlace(end: "origin" | "destination", text: string) {
    setForm((prev) => ({ ...prev, [end]: text, [`${end}Lat`]: "", [`${end}Lon`]: "", [`${end}Typed`]: text.trim() ? true : null }));
  }
  function setPlaceState(end: "origin" | "destination", st: string) {
    // Another state: the place was found in the old one, so it's picked again.
    setForm((prev) => prev[`${end}State`] === st ? prev
      : { ...prev, [`${end}State`]: st, [end]: "", [`${end}Lat`]: "", [`${end}Lon`]: "", [`${end}Typed`]: null });
  }
  const isOpenLoad = form.cargoClassification === "OPEN LOAD" || form.containerSpecification === "OPEN LOAD CARGO";
  const isCoastal = form.cargoClassification === "COASTAL";
  const isTonBased = isOpenLoad && (form.openLoadHireType === "Ton Based" || form.openLoadHireType === "");
  const isFixedHire = isOpenLoad && form.openLoadHireType === "Fixed";
  // DEFAULT compensation: looked up from Default Batta Management by the
  // assigned truck's branch (defaultBattaRates is already scoped to it — see
  // the fetch effect above) + trip category + container type.
  const defaultBattaAmount = ((): number | null => {
    if (!form.tripCategory || !form.containerSpecification) return null;
    const cargoType = toDefaultBattaCargoType(form.containerSpecification);
    const row = defaultBattaRates.find((r) => r.tripType === battaTripType(form.tripCategory) && r.cargoType === cargoType);
    return row?.amount ?? null;
  })();
  // "Self" customer: CGI is the shipper — billing, advances, and CHA are locked
  // No customer route card in use (custom customer or custom route) means no
  // customer pricing to fill the Hire Amount — so it's typed instead.
  const hireIsManual = !!form.useCustomCustomer || !!form.useCustomRoute || !!form.useYardCfs;

  const isSelf = (() => {
    // A typed customer is never treated as the Self/CGI account.
    if (form.useCustomCustomer) return false;
    const c = customers.find((c) => c.id === form.customerId);
    const name = (c?.name ?? form.shipperConsignee ?? "").trim().toLowerCase();
    return name === "self" || name === "cgi";
  })();
  // Lift-on: manual entry for Shifting/Empty/Open, locked at 0 for Coastal, editable for others
  const isLiftOnLocked = isCoastal;
  const isLiftOnManual = isShifting || form.cargoClassification === "EMPTY" || isOpenLoad;
  // Hire Amount (excluding Commission Amount) — purely derived, never persisted.
  const hireExcludingCommission = (() => {
    const hire = parseFloat(form.transportHireAmount || "");
    const commission = parseFloat(form.transportCommissionAmount || "");
    if (isNaN(hire) && isNaN(commission)) return "";
    return String((isNaN(hire) ? 0 : hire) - (isNaN(commission) ? 0 : commission));
  })();

  // Commission Amount confirmation gate — see state declarations above.
  const hasCommissionValue = form.transportCommissionAmount !== "" && form.transportCommissionAmount != null;
  const commissionStillFlaggedWrong = commissionConfirmed === "wrong" && form.transportCommissionAmount === commissionConfirmedValue;
  const commissionConfirmedAndCurrent = commissionConfirmed === "correct" && form.transportCommissionAmount === commissionConfirmedValue;
  const commissionResolved = !hasCommissionValue || commissionConfirmedAndCurrent || (commissionConfirmed === "wrong" && !commissionStillFlaggedWrong);

  // Refetch Default Batta Management rates whenever the assigned truck's
  // effective branch changes (branch pill click, vehicle switch, dialog open).
  useEffect(() => {
    if (!selectedBranch) {
      setDefaultBattaRates([]);
      return;
    }
    defaultBattaApi.list(String(selectedBranch.id)).then(setDefaultBattaRates).catch(() => setDefaultBattaRates([]));
  }, [selectedBranch?.id]);

  // Keep driverAdvanceAmount in sync while "DEFAULT" is selected — branch,
  // trip category, or container type changing all flow through here since
  // defaultBattaAmount is recomputed every render from those same inputs.
  useEffect(() => {
    if (!isDefaultComp || isReturnTrip) return;
    setForm((prev) => {
      if (prev.driverCompensationType !== "DEFAULT") return prev;
      const next = defaultBattaAmount !== null ? String(defaultBattaAmount) : "";
      return prev.driverAdvanceAmount === next ? prev : { ...prev, driverAdvanceAmount: next };
    });
  }, [isDefaultComp, isReturnTrip, defaultBattaAmount]);

  type RouteOption = {
    id: string;
    originState: string;
    originAddress: string;
    destinationState: string;
    destLabel: string;
    hireAmount: string;
    commissionAmount: string;
    approxDistanceKm: string;
    cargoClassification: string;
    containerType: string;
    cargoWeight: string;
  };

  // Match a CustomerPricing row to a specific CustomerDestination by identity
  // (customerDestinationId === d.id), NOT by the destination's display label —
  // two destinations for the same customer can share an identical name/address
  // while being genuinely different routes (e.g. "MK Printecs" 20 FEET vs
  // "MK Printecs" 40 FEET), each with its own pricing. Matching by label alone
  // collapses them onto whichever pricing row happens to match first, silently
  // applying the wrong rate to every destination but one. Falls back to a
  // label match only for legacy pricing rows the backend couldn't
  // unambiguously backfill a customerDestinationId for (see CustomerPricing's
  // own type comment) — those still need re-saving via the edit form to relink.
  function findPricingForDestination(d: CustomerDestination): CustomerPricing | undefined {
    const destLabel = d.destinationName ?? d.destinationAddress ?? "";
    return customerPricing.find((p) => {
      if (p.customerDestinationId) return p.customerDestinationId === d.id;
      const pDest =
        typeof p.customerDestination === "object" && p.customerDestination !== null
          ? ((p.customerDestination as any).destinationName ?? (p.customerDestination as any).destinationAddress ?? "")
          : String(p.customerDestination || "");
      return pDest === destLabel;
    });
  }

  // Build one route entry per destination that has both originState and destinationState.
  // Cargo/container/weight now live on the destination itself; the rate still
  // comes from the matching pricing row for that destination (see
  // findPricingForDestination above for how that match is made).
  // All routes show first. Each choice made in Cargo Classification or Container
  // Specification narrows the list to routes that match it; a field left blank
  // doesn't filter anything. Filtering uses routeListFilter, not the form, so the
  // values a picked route fills in don't shrink the list.
  const availableRoutes: RouteOption[] = customerDestinations
    .filter((d) => d.originState && d.destinationState)
    .filter((d) =>
      !routeListFilter.cargo || !d.cargoClassification || d.cargoClassification === routeListFilter.cargo
    )
    .filter((d) =>
      !routeListFilter.spec || containerTypeToSpec(d.containerType ?? "") === routeListFilter.spec
    )
    .map((d) => {
      const destLabel = d.destinationName ?? d.destinationAddress ?? "";
      const matchedPricing = findPricingForDestination(d);
      return {
        id: d.id,
        originState: d.originState!,
        originAddress: d.originAddress ?? "",
        destinationState: d.destinationState,
        destLabel,
        hireAmount: matchedPricing?.rate ?? "",
        commissionAmount: matchedPricing?.commissionAmount ?? "",
        approxDistanceKm: d.approxDistanceKm ?? "",
        cargoClassification: d.cargoClassification ?? "",
        containerType: d.containerType ?? "",
        cargoWeight: d.weightInTons ?? "",
      };
    });

  // Clicked route wins. Then the route this trip was saved with (by id — a
  // rename or a same-named route can't confuse it). Text matching is only for
  // older trips saved before the link existed.
  const savedRouteId =
    form.customerDestinationId && form.destination && availableRoutes.some((r) => r.id === form.customerDestinationId)
      ? form.customerDestinationId
      : null;
  // "Use Yard/CFS" on: the ends come from Our Facilities, no customer route is in play.
  const activeRouteId = form.useYardCfs ? null : selectedRouteId ?? savedRouteId ?? availableRoutes.find((r) =>
    (r.originAddress || r.originState) === form.origin &&
    (r.destLabel || r.destinationState) === form.destination &&
    (!r.cargoClassification || r.cargoClassification === form.cargoClassification) &&
    (!r.containerType || containerTypeToSpec(r.containerType) === form.containerSpecification) &&
    (!r.cargoWeight || r.cargoWeight === form.cargoWeight)
  )?.id ?? null;

  // A customer route picked: the km saved on it in Our Customers ("Fetched from
  // the Customers table") — no lookup. Calculate / Recalculate measures it from
  // the map for this trip, and also updates Our Customers when ticked.
  const activeRoute = activeRouteId ? availableRoutes.find((r) => r.id === activeRouteId) ?? null : null;
  const routeFrom = activeRoute ? activeRoute.originAddress || activeRoute.originState || "" : "";
  const routeTo = activeRoute ? activeRoute.destLabel || activeRoute.destinationState || "" : "";
  const routeKmOff = !!form.useYardCfs || !!form.useCustomRoute || isShifting;
  const routeKmOn = open && !!activeRoute && !routeKmOff;
  const savedRouteKm = activeRoute?.approxDistanceKm ? Number(activeRoute.approxDistanceKm) : 0;
  useEffect(() => {
    if (form.useYardCfs) return;                 // the CFS / Yard km owns the card then
    if (!routeKmOn || !(savedRouteKm > 0)) {
      setFacilityKm(null);
      return;
    }
    setFacilityKm({ status: "ok", km: savedRouteKm, from: routeFrom || "Origin", to: routeTo || "Destination", source: "route" });
  }, [routeKmOn, savedRouteKm, form.useYardCfs, routeFrom, routeTo]);

  // "Also update Our Customers": ticked by default only when the route has no km
  // (nothing to overwrite).
  const [saveRouteKm, setSaveRouteKm] = useState(false);
  useEffect(() => { setSaveRouteKm(!(savedRouteKm > 0)); }, [activeRouteId, savedRouteKm]);

  // ── Return Trip: attached to the truck's last Outstation trip (or the Return
  // Trip before it), and the empty run from that trip's drop to this pickup. ──
  const linkTruckId = assignableDrivers.find((a) => a.driver.driverId === vehicleAssignmentId)?.truck.truckId ?? "";
  // A 20 FT truck picked with a 40 FT / 2 x 20 FT container already chosen: the
  // container is cleared, with a note. Old trips keep theirs unless the truck changes.
  const [specCleared, setSpecCleared] = useState("");
  useEffect(() => {
    if (!open || !linkTruckId || !tooBig(form.containerSpecification)) return;
    if (initialData && linkTruckId === initialData.vehicleId) return;
    setSpecCleared(`${selectedAssignment?.truck.registrationNumber ?? "This truck"} is a 20 FT truck: it can't carry ${form.containerSpecification === "40 FT CONTAINER" ? "a 40 FT container" : "two 20 FT containers"}. Pick the container again.`);
    setForm((p) => ({ ...p, containerSpecification: "" as Trip["containerSpecification"] }));
  }, [open, linkTruckId, form.containerSpecification]);
  useEffect(() => { if (!open) setSpecCleared(""); }, [open]);
  // The truck list is Our Fleet only: a picked truck makes it an Own Fleet trip,
  // locked (2026-12-08 - two trips were marked Third-Party on our own trucks).
  useEffect(() => {
    if (open && linkTruckId && form.movementCategory !== "Own Fleet") {
      setForm((p) => ({ ...p, movementCategory: "Own Fleet" }));
    }
  }, [open, linkTruckId, form.movementCategory]);
  type ReturnCand = ReturnOption;
  // An Outstation trip (Import, Export or an old one) after an Import trip with no
  // Return Load: linked to it ("no Return Load"), and the empty run from its drop to
  // this pickup is measured. Nothing is ever linked AFTER an Export trip (it comes
  // back on its own) - that's takesReturn, not this.
  const isOutstationTrip = isOutstation(form.tripCategory);
  // Any other trip after a Return Load that left its journey open (ended away from
  // where the journey started): linked after it, closing the journey (2026-12-07).
  const closesJourney = !isReturnTrip && !!form.returnOfTripId && form.returnOfCategory === "RETURN TRIP";
  // Any trip (Local / Local CFS / Shifting too, 2026-12-08) after an Import trip with
  // no Return Load: linked after it, "no Return Load" confirmed, the way back measured.
  const afterImport = !isReturnTrip && !!form.returnOfTripId && takesReturn(form.returnOfCategory);
  // A Return Load, an Outstation trip, or a trip linked after an Import / closing a journey.
  const linkable = isReturnTrip || isOutstationTrip || closesJourney || afterImport;
  // After an Outstation trip: back to base, or (elsewhere) how the truck reached this pickup.
  const [afterOut, setAfterOut] = useState<
    | { status: "loading" }
    | { status: "note"; text: string }
    | { status: "ok"; kind: "back" | "same" | "choose"; code: string; start: string; drop: string; pickup: string;
        km: number; direct: number; back: number; onward: number; via: number; sure: boolean }
    | null
  >(null);
  const [returnCand, setReturnCand] = useState<ReturnCand | null>(null);
  // The picked truck's latest trip, shown on its card: from, to, driver, km.
  const [truckLast, setTruckLast] = useState<Awaited<ReturnType<typeof tripsApi.lastTrip>> | "loading">(null);
  useEffect(() => {
    if (!open || !linkTruckId) { setTruckLast(null); return; }
    let stale = false;
    setTruckLast("loading");
    tripsApi.lastTrip(linkTruckId, initialData?.id)
      .then((t) => { if (!stale) setTruckLast(t); })
      .catch(() => { if (!stale) setTruckLast(null); });
    return () => { stale = true; };
  }, [open, linkTruckId, initialData?.id]);
  // A Return Trip: the truck's other trips it may come back after (booked out of order).
  const [returnOpts, setReturnOpts] = useState<ReturnCand[]>([]);
  const askedReturn = useRef<Set<string>>(new Set());
  const [emptyRun, setEmptyRun] = useState<
    | { status: "loading" }
    | { status: "ok"; km: number; same: boolean; sure: boolean; warnings: string[]; from: string; to: string }
    | { status: "note"; text: string }
    | null
  >(null);
  const measuredFor = useRef("");
  useEffect(() => {
    if (!open) { setReturnCand(null); setReturnOpts([]); setEmptyRun(null); setAfterOut(null); askedReturn.current.clear(); measuredFor.current = ""; return; }
    // An edit opens on what was saved: no measuring until the place changes.
    if (initialData?.returnOfTripId) measuredFor.current = `${initialData.tripCategory}|${initialData.returnOfTripId}|${(initialData.origin || "").trim().toLowerCase()}`;
  }, [open, initialData]);

  function attachReturn(c: ReturnCand) {
    setForm((prev) => ({ ...prev, returnOfTripId: c.tripDbId, returnOfTripCode: c.tripCode, returnOfDestination: c.destination,
      returnOfOrigin: c.origin, returnOfCategory: c.category, emptyKmBefore: "", emptyKmSource: "", emptyKmBy: "" }));
  }
  // Outstation after Outstation: "did the truck come back empty?" Yes links them (the
  // server records "no Return Trip" on the old trip); No leaves this booking blocked.
  async function askNoReturn(c: ReturnCand) {
    const yes = await confirm({
      title: `${c.tripCode} has no Return Load?`,
      description: `${c.tripCode} (${c.origin || "?"} \u2192 ${c.destination || "?"}) is this truck's last trip, and it has no Return Load. Did the truck come back empty? Not known yet (booked ahead)? Say yes for now: a Return Load booked for it later can still be attached.`,
      confirmLabel: "Yes, no Return Load",
      cancelLabel: "No, book the Return Load first",
    });
    if (yes) attachReturn(c);
    else notify.info(`Book the Return Load for ${c.tripCode} first (pick Return Load as the category), then this trip.`);
  }
  // The truck's last trip is a Return Load that left its journey open: this trip
  // must close it (the empty run back goes on that journey). Saving is blocked until then.
  async function askCloseJourney(c: ReturnCand) {
    const head = c.journeyHead || "its Import trip";
    const yes = await confirm({
      title: `${head}'s journey is still open`,
      description: `Its Return Load ${c.tripCode} (${c.origin || "?"} \u2192 ${c.destination || "?"}) ended at ${c.destination || "?"}, not back at ${c.journeyBase || "base"}. `
        + `This trip closes it: the empty run from ${c.destination || "there"} to this trip's pickup is counted on ${head}'s journey. `
        + `Did the truck carry another load back instead? Book that Return Load first.`,
      confirmLabel: "Close it with this trip",
      cancelLabel: "Not now",
    });
    if (yes) attachReturn(c);
    else notify.info(`This trip can't be saved until ${head}'s journey is closed (Booking Information).`);
  }
  /** A Return Trip picked to come back after c (from the list or the suggestion). */
  async function pickReturn(c: ReturnCand) {
    if (c.tripDbId === form.returnOfTripId) return;
    if (c.adminOnly && !isAdmin) {
      await showError(`${c.tripCode} was marked "no Return Load" when ${c.replacesCode} was booked, and its trip sheet is already in. Only an Admin can attach a Return Load to it now.`, "Admin only");
      return;
    }
    if (c.replacesCode || c.warning) {
      const res = await confirmAction(
        `Attach this Return Load to ${c.tripCode}?`,
        [c.replacesCode && `${c.tripCode} was marked "no Return Load" when ${c.replacesCode} was booked. This replaces that: ${c.replacesCode} simply becomes the truck's next trip.`,
          c.adminOnly && `${c.tripCode}'s trip sheet is already in: fix its End KM so it covers this Return Load.`,
          c.warning].filter(Boolean).join(" "),
        "Attach",
      );
      if (!res.isConfirmed) return;
    }
    if (initialData?.returnOfTripId && initialData.returnOfTripId === form.returnOfTripId
        && !(await confirmJourneyBreak(initialData.id, "Detach"))) return;
    measuredFor.current = "";
    setEmptyRun(null);
    attachReturn(c);
  }
  // The Detach button: a saved trip whose journey's Outstation sheet holds the km asks first.
  async function askDetach() {
    if (initialData?.returnOfTripId && initialData.returnOfTripId === form.returnOfTripId
        && !(await confirmJourneyBreak(initialData.id, "Detach"))) return;
    detachReturn();
  }
  function detachReturn() {
    measuredFor.current = "";
    setEmptyRun(null);
    setAfterOut(null);
    setForm((prev) => ({ ...prev, returnOfTripId: null, returnOfTripCode: "", returnOfDestination: "", returnOfOrigin: "", returnOfCategory: "",
      emptyKmBefore: "", emptyKmSource: "", emptyKmBy: "" }));
  }

  // The link no longer fits the category (Outstation links only after an Outstation trip).
  useEffect(() => {
    if (!open || !form.returnOfTripId) return;
    if (!linkable || (isOutstationTrip && form.returnOfCategory && !takesReturn(form.returnOfCategory) && form.returnOfCategory !== "RETURN TRIP")) detachReturn();
  }, [open, linkable, isOutstationTrip, form.returnOfTripId, form.returnOfCategory]);

  // A Return Trip on a truck: find the trip it may come back after, and ask once (new trips).
  useEffect(() => {
    if (!open || !form.tripCategory || !linkTruckId) { setReturnCand(null); return; }
    let stale = false;
    const at = { tripDbId: initialData?.id, scheduledDate: form.scheduledDate || undefined };
    if (isReturnTrip) {
      tripsApi.returnOptions(linkTruckId, at).then((rows) => { if (!stale) setReturnOpts(rows); })
        .catch(() => { if (!stale) setReturnOpts([]); });
    } else setReturnOpts([]);
    tripsApi.returnCandidate(linkTruckId, at)
      .then(async (found) => {
        if (stale) return;
        // An Outstation trip links only after an Outstation trip with nothing after it.
        // Any other trip closes a journey its last Return Load left open.
        const c = found && (isReturnTrip || found.journeyOpen
          || (!isReturnTrip && takesReturn(found.category) && !found.replacesCode)) ? found : null;
        setReturnCand(c);
        // An edit is asked only when the trip was moved to another truck.
        if (!c || (initialData && linkTruckId === initialData.vehicleId) || form.returnOfTripId === c.tripDbId) return;
        const key = `${form.tripCategory}|${linkTruckId}|${c.tripDbId}`;
        if (askedReturn.current.has(key)) return;
        askedReturn.current.add(key);
        if (!isReturnTrip && c.journeyOpen) { await askCloseJourney(c); return; }
        if (!isReturnTrip && takesReturn(c.category)) { await askNoReturn(c); return; }
        if (c.adminOnly && !isAdmin) return;          // the card says why
        const res = await confirmAction(
          `Is this Return Load after ${c.tripCode}?`,
          c.replacesCode
            ? `${c.tripCode} (${c.origin || "?"} \u2192 ${c.destination || "?"}) is this truck's trip just before this date. It was marked "no Return Load" when ${c.replacesCode} was booked; attaching replaces that, and ${c.replacesCode} simply becomes the truck's next trip.${c.adminOnly ? ` Its trip sheet is already in: fix its End KM so it covers this Return Load.` : ""}`
            : `${c.tripCode} (${c.origin || "?"} \u2192 ${c.destination || "?"}) is this truck's last trip. Attach this Return Load to it, and the empty run from ${c.destination || "its drop"} to this pickup is measured.`,
          "Attach",
        );
        if (!stale && res.isConfirmed) attachReturn(c);
      })
      .catch(() => { if (!stale) setReturnCand(null); });
    return () => { stale = true; };
  }, [open, form.tripCategory, isReturnTrip, linkTruckId, form.scheduledDate]);

  // Another truck picked: the old link goes.
  const linkTruckRef = useRef<string | null>(null);
  useEffect(() => {
    if (!open) { linkTruckRef.current = null; return; }
    if (linkTruckRef.current !== null && linkTruckId && linkTruckRef.current !== linkTruckId && form.returnOfTripId) detachReturn();
    if (linkTruckId) linkTruckRef.current = linkTruckId;
  }, [open, linkTruckId]);

  async function measureAfterOutstation(force = false) {
    const fromId = form.returnOfTripId;
    const origin = (form.origin || "").trim();
    if (!fromId) return;
    if (!origin) {
      measuredFor.current = "";
      setAfterOut({ status: "note", text: "Fill in the Origin Location to work out the empty run." });
      setForm((prev) => prev.emptyKmSource === "typed" ? prev : { ...prev, emptyKmBefore: "", emptyKmSource: "", emptyKmBy: "" });
      return;
    }
    const key = `${form.tripCategory}|${fromId}|${origin.toLowerCase()}`;
    if (!force && (measuredFor.current === key || form.emptyKmSource === "typed")) return;
    measuredFor.current = key;
    setAfterOut({ status: "loading" });
    try {
      const r = await tripsApi.afterOutstationKm(fromId, origin, activeRouteId,
        { state: form.originState, lat: form.originLat, lon: form.originLon });
      const n = (v?: number) => Math.round(v ?? 0);
      setAfterOut({ status: "ok", kind: r.case, code: r.from_trip_code, start: r.start, drop: r.drop, pickup: r.pickup,
        km: n(r.km), direct: n(r.direct_km), back: n(r.back_km), onward: n(r.onward_km), via: n(r.via_km), sure: r.sure });
      setForm((prev) => prev.returnOfTripId !== fromId ? prev
        : r.case === "choose"
          // Elsewhere: they pick how the truck came (until then, no km).
          ? { ...prev, emptyKmBefore: "", emptyKmSource: "", emptyKmBy: "" }
          : { ...prev, emptyKmBefore: String(n(r.km)), emptyKmSource: r.case === "same" ? "same" : "back", emptyKmBy: "" });
    } catch (e) {
      setAfterOut({ status: "note", text: e instanceof Error ? e.message : "Couldn't work out the empty run. Type it." });
      setForm((prev) => prev.returnOfTripId !== fromId || prev.emptyKmSource === "typed" ? prev
        : { ...prev, emptyKmBefore: "", emptyKmSource: "", emptyKmBy: "" });
    }
  }

  async function measureEmptyRun(force = false) {
    if (!isReturnTrip) { await measureAfterOutstation(force); return; }
    const fromId = form.returnOfTripId;
    const origin = (form.origin || "").trim();
    if (!fromId) return;
    if (!origin) {
      measuredFor.current = "";
      setEmptyRun({ status: "note", text: "Fill in the Origin Location to measure the empty run." });
      // A measured km belonged to the old pickup; a typed one stays.
      setForm((prev) => prev.emptyKmSource === "typed" ? prev : { ...prev, emptyKmBefore: "", emptyKmSource: "", emptyKmBy: "" });
      return;
    }
    const key = `${form.tripCategory}|${fromId}|${origin.toLowerCase()}`;
    if (!force && (measuredFor.current === key || form.emptyKmSource === "typed")) return;
    measuredFor.current = key;
    setEmptyRun({ status: "loading" });
    try {
      const r = await tripsApi.emptyRunKm(fromId, origin, activeRouteId,
        { state: form.originState, lat: form.originLat, lon: form.originLon });
      setEmptyRun({ status: "ok", km: r.km, same: r.same, sure: r.sure, warnings: r.warnings, from: r.from, to: r.to });
      setForm((prev) => prev.returnOfTripId !== fromId ? prev
        : { ...prev, emptyKmBefore: String(Math.round(r.km)), emptyKmSource: r.same ? "same" : "map", emptyKmBy: "" });
    } catch (e) {
      setEmptyRun({ status: "note", text: e instanceof Error ? e.message : "Couldn't measure the empty run. Type it." });
      setForm((prev) => prev.returnOfTripId !== fromId || prev.emptyKmSource === "typed" ? prev
        : { ...prev, emptyKmBefore: "", emptyKmSource: "", emptyKmBy: "" });
    }
  }
  // Measured when attached and whenever the Origin changes (a short pause for typing).
  useEffect(() => {
    if (!open || !form.returnOfTripId) return;
    const t = setTimeout(() => { void measureEmptyRun(); }, 600);
    return () => clearTimeout(t);
  }, [open, form.returnOfTripId, form.origin]);

  // No route card (Custom Input, Shifting, a typed Return Trip): Calculate measures
  // the typed Origin → Destination on the map, for this trip only.
  const typedFrom = (form.origin || "").trim();
  const typedTo = (form.destination || "").trim();
  const typedKmOn = open && !routeKmOn && !form.useYardCfs && !!typedFrom && !!typedTo;
  useEffect(() => {
    // The places changed: an old measurement no longer applies.
    if (routeKmOn || form.useYardCfs) return;
    setFacilityKm((prev) => prev?.status === "ok" && (prev.from !== typedFrom || prev.to !== typedTo) ? null : prev);
  }, [routeKmOn, form.useYardCfs, typedFrom, typedTo]);
  async function recalcTypedKm() {
    if (!typedFrom || !typedTo) return;
    setFacilityKm({ status: "loading" });
    try {
      const pinOf = (lat?: string, lon?: string) => lat && lon ? { lat: parseFloat(lat), lon: parseFloat(lon) } : null;
      const r = await customersApi.routeDistance({
        originAddress: typedFrom, originState: form.originState ?? "",
        destinationAddress: typedTo, destinationState: form.destinationState ?? "",
        originPin: pinOf(form.originLat, form.originLon), destinationPin: pinOf(form.destinationLat, form.destinationLon),
      });
      const km = String(Math.round(r.km));
      setFacilityKm({ status: "ok", km: r.km, from: typedFrom, to: typedTo, rough: !r.sure, source: "recalculated" });
      autoKm.current = km;
      setForm((prev) => ({ ...prev, approxKm: km, approxKmSource: "recalculated" }));
    } catch (e) {
      setFacilityKm({ status: "note", text: e instanceof Error ? e.message : "Couldn't work out the km. Type it." });
    }
  }

  async function recalcRouteKm() {
    if (!activeRouteId) return;
    setFacilityKm({ status: "loading" });
    try {
      const r = await customersApi.routeKm(activeRouteId, saveRouteKm && canManage);
      const km = String(Math.round(r.km));
      setFacilityKm({ status: "ok", km: r.km, from: routeFrom || "Origin", to: routeTo || "Destination", rough: !r.sure, source: "recalculated", saved: r.saved });
      autoKm.current = km;
      setForm((prev) => ({ ...prev, approxKm: km, approxKmSource: "recalculated" }));
    } catch (e) {
      setFacilityKm({ status: "note", text: e instanceof Error ? e.message : "Couldn't work out this route's km. Type it." });
    }
  }

  // Keep this customer's routes / pricing / final pricing live while the form
  // is open — an edit on Our Customers otherwise never reached a form that had
  // already loaded them. Refetches on the customer_updated push, on the cache's
  // background revalidation, and every 60s (production has no WebSockets). If
  // the selected route's Accounts Hire Amount changed, Normal driver
  // compensation is recalculated from the new amount.
  const refreshPricingRef = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    refreshPricingRef.current = () => {
      const customerId = form.customerId;
      if (!open || !customerId) return;
      const routeId = activeRouteId;
      const dest = form.destination;
      const before = getFinalPricingForRoute(routeId, dest)?.accountsHireAmount ?? null;
      customersApi.listDestinations(customerId).then(setCustomerDestinations).catch(() => {});
      customersApi.listPricing(customerId).then(setCustomerPricing).catch(() => {});
      customersApi.listFinalPricing(customerId).then((list) => {
        setFinalCustomerPricingList(list);
        const after = getFinalPricingForRoute(routeId, dest, list)?.accountsHireAmount ?? null;
        if (after === before) return;
        setForm((prev) => {
          if (
            prev.customerId !== customerId ||
            prev.destination !== dest ||
            prev.tripCategory === "RETURN TRIP" ||
            prev.driverCompensationType !== "Normal"
          ) return prev;
          const assignment = assignableDrivers.find((a) => a.driver.driverId === vehicleAssignmentId);
          const branch = branches.find((b) => b.name === (assignment ? getTruckBranch(assignment.truck) : ""));
          const pct = branch ? parseFloat(branch.driverHaltDayPercentage || "0") : null;
          return { ...prev, driverAdvanceAmount: calcCompensation(after ?? prev.transportHireAmount, pct) };
        });
      }).catch(() => {});
    };
  });
  useWebSocketEvent("customer_updated", () => refreshPricingRef.current());
  const hasCustomer = !!form.customerId;
  useEffect(() => {
    if (!open || !hasCustomer) return;
    const unsubscribe = onRevalidated(() => refreshPricingRef.current());
    const stop = setLiveRefresh(() => refreshPricingRef.current(), 60_000, { only: ["customers"] });
    return () => {
      unsubscribe();
      stop();
    };
  }, [open, hasCustomer]);

  function containerTypeToSpec(ct: string): Trip["containerSpecification"] | "" {
    const map: Record<string, Trip["containerSpecification"]> = {
      "20 FEET": "20 FT CONTAINER",
      "40 FEET": "40 FT CONTAINER",
      "2 X 20 FEET": "2 X 20 FEET CONTAINERS",
      "OPEN LOAD": "OPEN LOAD CARGO",
    };
    return map[ct] ?? "";
  }

  // A picked route belongs to one cargo classification + container spec. When
  // either changes, the route is dropped rather than left mismatched.
  function routeStillMatches(cargo: string, spec: string): boolean {
    if (!activeRouteId) return true;
    const route = customerDestinations.find((d) => d.id === activeRouteId);
    return !!route && routeFitsChoice(route, cargo, spec, form.cargoWeight);
  }
  const clearedRoute = {
    customerDestinationId: null,
    origin: "",
    destination: "",
    originLat: "",
    originLon: "",
    destinationLat: "",
    destinationLon: "",
    originTyped: null,
    destinationTyped: null,
    transportHireAmount: "",
    transportCommissionAmount: "",
    approxTripDistance: "",
  } as Partial<typeof form>;

  function calcCompensation(hireAmount: string, pct: number | null): string {
    if (pct === null || !hireAmount) return "";
    const hire = parseFloat(hireAmount);
    if (isNaN(hire) || hire <= 0) return "";
    return String(Math.round(hire * (pct / 100)));
  }

  // "Use Yard/CFS" hides Available Routes. Either way round, the route (or the
  // picked CFS / yards) and what came with it are cleared, so neither leaks into
  // the other: the ends, hire, commission and km start fresh.
  function toggleYardCfs() {
    const on = !form.useYardCfs;
    setSelectedRouteId(null);
    setOriginKept(null);
    setFacilityEnds({ origin: null, destination: null });
    autoKm.current = null;
    setFacilityKm(null);
    setForm((prev) => ({ ...prev, ...clearedRoute, approxKm: "", approxKmSource: "", useYardCfs: on }));
  }

  // "Use Custom Input" (Route Information): the same — the route's hire,
  // commission and km never carry over into typed places, or back.
  function toggleCustomRoute() {
    const on = !form.useCustomRoute;
    setSelectedRouteId(null);
    setRouteListFilter({ cargo: "", spec: "" });
    setAutoOrigin(null);
    setOriginKept(null);
    autoKm.current = null;
    setFacilityKm(null);
    setForm((prev) => ({
      ...prev, ...clearedRoute, approxKm: "", approxKmSource: "", useCustomRoute: on,
      ...(prev.driverCompensationType === "Normal" ? { driverAdvanceAmount: "" } : {}),
      // A typed route has no saved batta: Driver Compensation Type goes to CUSTOM.
      ...(on ? { driverCompensationType: "CUSTOM" as Trip["driverCompensationType"] } : {}),
    }));
  }

  function update<K extends keyof typeof emptyForm>(key: K, value: (typeof emptyForm)[K]) {
    setForm((prev) => ({ ...prev, [key]: value }));
  }

  function handleBookingDateChange(value: string) {
    let nextScheduledDate = "";
    if (value) {
      const [y, m, d] = value.split("-").map(Number);
      const next = new Date(y, m - 1, d + 1);
      nextScheduledDate = [
        next.getFullYear(),
        String(next.getMonth() + 1).padStart(2, "0"),
        String(next.getDate()).padStart(2, "0"),
      ].join("-");
    }
    setForm((prev) => ({
      ...prev,
      bookingCreatedDate: value,
      ...(nextScheduledDate ? { scheduledDate: nextScheduledDate } : {}),
      ...(initialData ? {} : { bookingReferenceNo: generateBookingReferenceNo(existingTrips, value) }),
    }));
  }

  function handleCustomerChange(customerId: string) {
    const selectedCustomer = customers.find((c) => c.id === customerId);
    const name = (selectedCustomer?.name ?? "").trim().toLowerCase();
    const selfCustomer = name === "self" || name === "cgi";
    setForm((prev) => ({
      ...prev,
      customerId,
      customerDestinationId: null,
      shipperConsignee: selectedCustomer?.name ?? prev.shipperConsignee,
      origin: "",
      destination: "",
      cargoClassification: "",
      containerSpecification: "",
      cargoWeight: "",
      transportHireAmount: "",
      // Self/CGI customer — lock billing and CHA
      ...(selfCustomer ? {
        paymentType: "Credit",
        customerCashAdvance: "",
        customerFuelAdvanceAmount: "",
        customerFuelAdvanceLitres: "",
        chaName: "CGI",
      } : {}),
    }));
    setCustomerDestinations([]);
    setCustomerPricing([]);
    setFinalCustomerPricingList([]);
    setRouteListFilter({ cargo: "", spec: "" });
    if (customerId) {
      customersApi.listFinalPricing(customerId).then(setFinalCustomerPricingList).catch(() => {});
      customersApi.listDestinations(customerId).then(setCustomerDestinations).catch(() => {});
      customersApi.listPricing(customerId).then((pricing) => {
        setCustomerPricing(pricing);
        // Don't auto-apply pricing[0] — there may be multiple rows for the same customer
        // with different container specs. Wait for user to pick a route below.
      }).catch(() => {});
    }
  }

  // Customer Information → "Use Custom Input". On: the customer is typed, so
  // the trip isn't linked to an Our Customers record — and with no saved
  // routes/pricing for it, the route switches to custom input too. Off: back
  // to picking a customer (the typed name is dropped).
  function handleCustomCustomerToggle() {
    const on = !form.useCustomCustomer;
    setSelectedRouteId(null);
    setRouteListFilter({ cargo: "", spec: "" });
    setCustomerDestinations([]);
    setCustomerPricing([]);
    setFinalCustomerPricingList([]);
    setForm((prev) => ({
      ...prev,
      useCustomCustomer: on,
      customCustomerName: "",
      customerId: "",
      customerDestinationId: null,
      // A typed customer has no saved routes or batta: route goes custom and
      // Driver Compensation Type goes to CUSTOM.
      ...(on ? { useCustomRoute: true, driverCompensationType: "CUSTOM" as Trip["driverCompensationType"],
        ...(prev.driverCompensationType === "Normal" ? { driverAdvanceAmount: "" } : {}) } : {}),
    }));
  }

  function handleRouteSelect(route: RouteOption) {
    if (isShifting) return;
    const routeOrigin = route.originAddress || route.originState;
    const routeDestination = route.destLabel || route.destinationState;
    const alreadySelected = activeRouteId === route.id;
    setSelectedRouteId(alreadySelected ? null : route.id);
    if (alreadySelected) {
      setRouteListFilter({ cargo: "", spec: "" });
      setForm((prev) => ({
        ...prev,
        customerDestinationId: null,
        origin: "",
        destination: "",
        transportHireAmount: "",
        transportCommissionAmount: "",
        cargoClassification: "",
        containerSpecification: "",
        cargoWeight: "",
        approxTripDistance: "",
        approxKm: "",
        approxKmSource: "",
        ...(prev.driverCompensationType === "Normal" ? { driverAdvanceAmount: "" } : {}),
      }));
      setAutoOrigin(null);
      setOriginKept(null);
      return;
    }
    // Origin: the route's own origin (Export routes too — no built-in TUTICORIN),
    // unless someone typed or picked a different one (View All CFS / Yard): that's
    // kept, with a note offering the route's origin. An origin counts as "filled in
    // by the form" when it's empty, the one the form last filled in, or the
    // previously picked route's own origin (also when editing a saved trip).
    const prevRoute = availableRoutes.find((r) => r.id === activeRouteId);
    const prevRouteOrigin = prevRoute ? prevRoute.originAddress || prevRoute.originState : "";
    const currentOrigin = (form.origin ?? "").trim();
    const chosenOrigin = currentOrigin !== "" && currentOrigin !== autoOrigin && currentOrigin !== prevRouteOrigin;
    const nextOrigin = chosenOrigin ? currentOrigin : routeOrigin;
    setAutoOrigin(chosenOrigin ? autoOrigin : routeOrigin);
    setOriginKept(chosenOrigin && routeOrigin && currentOrigin !== routeOrigin ? { kept: currentOrigin, routeOrigin } : null);
    // Values the previous route filled in and the new route doesn't set are cleared
    // (they'd belong to the old route); values someone chose themselves stay.
    const prevSpec = prevRoute?.containerType ? containerTypeToSpec(prevRoute.containerType) : "";
    const fromPrev = <V,>(current: V, prevValue: string | undefined) => (prevValue ? current === prevValue : false);
    const assignment = assignableDrivers.find((a) => a.driver.driverId === vehicleAssignmentId);
    const branch = branches.find((b) => b.name === (assignment ? getTruckBranch(assignment.truck) : ""));
    const pct = branch ? parseFloat(branch.driverHaltDayPercentage || "0") : null;
    const hireBase = getFinalPricingForRoute(route.id, routeDestination)?.accountsHireAmount ?? route.hireAmount;
    const destination = route.destLabel || route.destinationState;
    const containerSpec = route.containerType ? containerTypeToSpec(route.containerType) : "";
    // The route's cargo decides the trip category when the category doesn't fit it
    // (an Export route on an Import trip makes it an Export trip), as picking the
    // category by hand would.
    const nextCategory = categoryForCargo(form.tripCategory, route.cargoClassification);
    if (nextCategory) {
      notify.info(`Trip Category changed to ${categoryLabel(nextCategory)}`, { description: `This route carries ${cargoLabel(route.cargoClassification)} cargo.` });
    }
    setForm((prev) => ({
      ...prev,
      ...(nextCategory ? { tripCategory: nextCategory, isBattaApplicable: false, isBillingApplicable: true } : {}),
      customerDestinationId: route.id,
      origin: nextOrigin,
      // The route's origin brings its state (the Origin State field is shown only with Use Custom Input).
      ...(chosenOrigin ? {} : { originState: route.originState || prev.originState }),
      destination,
      // Each value: the new route's, else cleared when it was the old route's, else kept.
      ...(route.hireAmount
        ? { transportHireAmount: route.hireAmount }
        : fromPrev(prev.transportHireAmount, prevRoute?.hireAmount) ? { transportHireAmount: "" } : {}),
      transportCommissionAmount: route.commissionAmount || "",
      // An Import trip keeps IMPORT / OPEN LOAD even if the route says otherwise.
      ...(route.cargoClassification && cargoAllowed(nextCategory ?? prev.tripCategory, route.cargoClassification)
        ? { cargoClassification: route.cargoClassification as Trip["cargoClassification"] }
        : fromPrev(prev.cargoClassification, prevRoute?.cargoClassification) ? { cargoClassification: "" as Trip["cargoClassification"] } : {}),
      ...(containerSpec
        ? { containerSpecification: containerSpec as Trip["containerSpecification"] }
        : fromPrev(prev.containerSpecification, prevSpec) ? { containerSpecification: "" as Trip["containerSpecification"] } : {}),
      ...(route.cargoWeight
        ? { cargoWeight: route.cargoWeight }
        : fromPrev(prev.cargoWeight, prevRoute?.cargoWeight) ? { cargoWeight: "" } : {}),
      ...(prev.driverCompensationType === "Normal"
        ? { driverAdvanceAmount: calcCompensation(hireBase, pct) }
        : {}),
      approxTripDistance: route.approxDistanceKm,
      // Always follow the newly-selected destination's own distance, even
      // when it's blank — falling back to `prev.approxKm` here used to let a
      // stray value entered before picking this destination (or leftover
      // from a previous destination) silently survive onto a route that has
      // no configured distance at all, with nothing to show it was stale.
      approxKm: route.approxDistanceKm,
      approxKmSource: route.approxDistanceKm ? "route" : "",
    }));
  }

  // Does a specific route (by id) still fit the chosen cargo, container and weight?
  // A blank choice filters nothing, same as the route list.
  function routeFitsChoice(d: CustomerDestination, cargo: string, spec: string, weight: string): boolean {
    if (cargo && d.cargoClassification && d.cargoClassification !== cargo) return false;
    if (spec && containerTypeToSpec(d.containerType ?? "") !== spec) return false;
    if (weight && d.weightInTons && d.weightInTons !== weight) return false;
    return true;
  }

  async function handleVehicleChange(assignmentDriverId: string) {
    const assignment = assignableDrivers.find((a) => a.driver.driverId === assignmentDriverId);
    if (assignment) {
      const truckId = assignment.truck.truckId;
      const today = todayIst();
      const sameDayTrips = existingTrips.filter(
        (t) => t.vehicleId === truckId && t.assignedDate === today && (!initialData || t.id !== initialData.id)
      );
      if (sameDayTrips.length > 0) {
        const refs = sameDayTrips.map((t) => t.bookingReferenceNo || t.tripId).join(", ");
        const proceed = await confirmAction(
          `${assignment.truck.registrationNumber} already has ${sameDayTrips.length} trip(s) assigned today`,
          `Trips: ${refs}\n\nThis truck is being assigned sequentially. Do you want to continue?`,
          "Yes, Continue"
        );
        if (!proceed) return;
      }
    }
    // A pending branch change belongs to whichever truck was selected when it
    // was made — switching to a different vehicle leaves that truck behind, so
    // drop the pending change and its local override rather than carry it over.
    setBranchDraft((prev) => {
      if (prev && prev.truck.truckId !== assignment?.truck.truckId) {
        setBranchOverride(prev.truck.id, null);
        return null;
      }
      return prev;
    });

    setVehicleAssignmentId(assignmentDriverId);
    setForm((prev) => {
      if (prev.tripCategory === "RETURN TRIP") return { ...prev, driverId: assignmentDriverId };
      const branch = branches.find((b) => b.name === (assignment ? getTruckBranch(assignment.truck) : ""));
      const pct = branch ? parseFloat(branch.driverHaltDayPercentage || "0") : null;
      const battaBase = getFinalPricingForRoute(activeRouteId, prev.destination)?.accountsHireAmount ?? prev.transportHireAmount;
      const driverAdvanceAmount =
        prev.driverCompensationType === "Normal"
          ? calcCompensation(battaBase, pct)
          : prev.driverAdvanceAmount;
      return { ...prev, driverId: assignmentDriverId, driverAdvanceAmount };
    });
  }

  function handleHireAmountChange(value: string) {
    setForm((prev) => {
      if (prev.tripCategory === "RETURN TRIP" || prev.tripCategory === "SHIFTING") return { ...prev, transportHireAmount: value };
      const assignment = assignableDrivers.find((a) => a.driver.driverId === vehicleAssignmentId);
      const branch = branches.find((b) => b.name === (assignment ? getTruckBranch(assignment.truck) : ""));
      const pct = branch ? parseFloat(branch.driverHaltDayPercentage || "0") : null;
      // Batta percentage base: accounts hire amount if set, else fall back to the new hire amount
      const battaBase = getFinalPricingForRoute(activeRouteId, prev.destination)?.accountsHireAmount ?? value;
      const driverAdvanceAmount =
        prev.driverCompensationType === "Normal"
          ? calcCompensation(battaBase, pct)
          : prev.driverAdvanceAmount;
      return { ...prev, transportHireAmount: value, driverAdvanceAmount };
    });
  }

  function handleCompensationTypeChange(val: string) {
    setForm((prev) => {
      if (prev.tripCategory === "RETURN TRIP") {
        return { ...prev, driverCompensationType: val as Trip["driverCompensationType"] };
      }
      let driverAdvanceAmount: string;
      if (val === "Normal") {
        const assignment = assignableDrivers.find((a) => a.driver.driverId === vehicleAssignmentId);
        const branch = branches.find((b) => b.name === (assignment ? getTruckBranch(assignment.truck) : ""));
        const pct = branch ? parseFloat(branch.driverHaltDayPercentage || "0") : null;
        const battaBase = getFinalPricingForRoute(activeRouteId, prev.destination)?.accountsHireAmount ?? prev.transportHireAmount;
        driverAdvanceAmount = calcCompensation(battaBase, pct);
      } else if (val === "DEFAULT") {
        const cargoType = toDefaultBattaCargoType(prev.containerSpecification);
        const row = defaultBattaRates.find((r) => r.tripType === prev.tripCategory && r.cargoType === cargoType);
        driverAdvanceAmount = row?.amount != null ? String(row.amount) : "";
      } else {
        // CUSTOM — leave whatever is already there for manual editing
        driverAdvanceAmount = prev.driverAdvanceAmount;
      }
      return { ...prev, driverCompensationType: val as Trip["driverCompensationType"], driverAdvanceAmount };
    });
  }

  function calcOpenLoadHire(weight: string, rate: string): string {
    const w = parseFloat(weight);
    const r = parseFloat(rate);
    return !isNaN(w) && !isNaN(r) && w > 0 && r > 0 ? String(w * r) : "";
  }

  function handleOpenLoadWeightChange(value: string) {
    setForm((prev) => ({
      ...prev,
      cargoWeight: value,
      transportHireAmount: prev.openLoadHireType === "Fixed"
        ? prev.transportHireAmount
        : calcOpenLoadHire(value, prev.ratePerTon ?? ""),
    }));
  }

  function handleRatePerTonChange(value: string) {
    setForm((prev) => ({
      ...prev,
      ratePerTon: value,
      transportHireAmount: calcOpenLoadHire(prev.cargoWeight, value),
    }));
  }

  function handleOpenLoadHireTypeChange(value: string) {
    setForm((prev) => ({
      ...prev,
      openLoadHireType: value as Trip["openLoadHireType"],
      // Reset calculated fields when switching modes
      ratePerTon: value === "Fixed" ? "" : prev.ratePerTon,
      transportHireAmount: value === "Fixed" ? "" : calcOpenLoadHire(prev.cargoWeight, prev.ratePerTon ?? ""),
    }));
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const assigned = assignableDrivers.find((a) => a.driver.driverId === vehicleAssignmentId);
    if (!assigned) {
      await showError("Please select a vehicle before assigning the trip.", "Vehicle Required");
      return;
    }
    if (vehicleAssignmentId && form.driverId !== vehicleAssignmentId && !form.driverChangeRemark.trim()) {
      await showError("Please provide a reason for changing the driver.", "Reason Required");
      return;
    }

    // The dropdown's * isn't enforced by the browser (it's not a native select):
    // TRP-2928 was saved with none after a 20 FT truck cleared a 40 FT pick.
    if (!form.containerSpecification) {
      await showError(
        specCleared || "Pick the Container Specification: 20 FT, 40 FT, 2 x 20 FT or Open Load.",
        "Container Specification Required"
      );
      return;
    }

    // Container number validation: must be 4 uppercase letters + 7 digits (e.g. ABCD1234567)
    const containersToValidate: { label: string; value: string }[] = [];
    if (form.containerSpecification === "2 X 20 FEET CONTAINERS") {
      containersToValidate.push({ label: "Container 1", value: form.containerNumber1 ?? "" });
      containersToValidate.push({ label: "Container 2", value: form.containerNumber2 ?? "" });
    } else if (
      form.containerSpecification === "20 FT CONTAINER" ||
      form.containerSpecification === "40 FT CONTAINER"
    ) {
      containersToValidate.push({ label: "Container Number", value: form.containerNumber ?? "" });
    }
    for (const c of containersToValidate) {
      const normalized = c.value.trim().toUpperCase().replace(/\s/g, "");
      if (normalized && !CONTAINER_REGEX.test(normalized)) {
        await showError(
          `Container numbers must be exactly 4 letters followed by 7 digits.\nExample: ABCD1234567\n\nGot: "${c.value}"`,
          `Invalid ${c.label}`
        );
        return;
      }
    }

    // Duplicate detection: same truck or same container on any active trip
    const ACTIVE = new Set(["Assigned", "Started", "Loaded", "On-Transit", "Reached", "Unloaded"]);
    const targetVehicleId = assigned.truck.truckId;
    const editingId = initialData?.id;

    const truckConflicts = existingTrips.filter(
      (t) => t.vehicleId === targetVehicleId && ACTIVE.has(t.status) && t.id !== editingId
    );

    const formContainers = [form.containerNumber, form.containerNumber1, form.containerNumber2]
      .map((c) => (c ?? "").trim().toUpperCase())
      .filter(Boolean);
    const containerConflicts = formContainers.length > 0
      ? existingTrips.filter((t) => {
          if (!ACTIVE.has(t.status) || t.id === editingId) return false;
          const existing = [t.containerNumber, t.containerNumber1, t.containerNumber2]
            .map((c) => (c ?? "").trim().toUpperCase())
            .filter(Boolean);
          return formContainers.some((c) => existing.includes(c));
        })
      : [];

    if (truckConflicts.length > 0 || containerConflicts.length > 0) {
      const lines: string[] = [];
      if (truckConflicts.length > 0) {
        const refs = truckConflicts.map((t) => t.bookingReferenceNo || t.tripId).join(", ");
        lines.push(`Truck ${assigned.truck.registrationNumber} is already on active trip(s): ${refs}`);
      }
      if (containerConflicts.length > 0) {
        const refs = containerConflicts.map((t) => t.bookingReferenceNo || t.tripId).join(", ");
        const dupeContainers = formContainers.filter((c) =>
          containerConflicts.some((t) =>
            [t.containerNumber, t.containerNumber1, t.containerNumber2]
              .map((x) => (x ?? "").trim().toUpperCase())
              .includes(c)
          )
        );
        lines.push(`Container ${dupeContainers.join(", ")} already exists in active trip(s): ${refs}`);
      }
      const result = await confirmAction(
        "Duplicate Warning",
        lines.join("\n\n") + "\n\nDo you want to assign this trip anyway?",
        "Yes, Continue"
      );
      if (!result.isConfirmed) return;
    }

    if (!isShifting && (!form.origin || !form.destination)) {
      await showError(
        form.useCustomRoute
          ? "Please enter both Origin and Destination Location."
          : form.useYardCfs
          ? "Please pick the Origin and Destination from View All CFS / View All Yard."
          : "Please select a route from Available Routes.",
        "Route Required"
      );
      return;
    }

    // Saved by the id of the route card in use, not its text. While the
    // customer's routes haven't loaded yet, keep whatever link the trip had.
    const customerDestinationId =
      form.useCustomRoute || form.useYardCfs || isShifting || isReturnTrip
        ? null
        : activeRouteId ?? (customerDestinations.length === 0 ? form.customerDestinationId ?? null : null);

    // New trips, and trips moved to another truck: that truck's last journey must be settled.
    const checkTruck = !initialData || linkTruckId !== initialData.vehicleId;
    // A route card can set the container: it must still fit a 20 FT truck.
    if (tooBig(form.containerSpecification) && (checkTruck || form.containerSpecification !== initialData?.containerSpecification)) {
      showError(`${selectedAssignment?.truck.registrationNumber ?? "This truck"} is a 20 FT truck: it carries a 20 FT container or open load only. Pick a 40 FT truck, or change the container.`, "Container doesn't fit the truck");
      return;
    }
    if (checkTruck && !isReturnTrip && returnCand && takesReturn(returnCand.category) && !form.returnOfTripId) {
      await showError(`${returnCand.tripCode} (this truck's last trip) has no Return Load. Book its Return Load first, or confirm the truck came back empty (Booking Information).`, "Return Load?");
      return;
    }
    if (checkTruck && !isReturnTrip && returnCand?.journeyOpen && form.returnOfTripId !== returnCand.tripDbId) {
      await showError(`${returnCand.journeyHead || "This truck's last journey"}'s journey is still open: its Return Load ${returnCand.tripCode} ended at ${returnCand.destination || "?"}, not back at ${returnCand.journeyBase || "base"}. Close it with this trip (Booking Information).`, "Journey still open");
      return;
    }
    if (!isReturnTrip && form.returnOfTripId && afterOut?.status === "ok" && afterOut.kind === "choose"
        && !["direct", "via_base", "typed"].includes(form.emptyKmSource ?? "")) {
      await showError(`Pick how the truck reached ${afterOut.pickup} after ${afterOut.code} (Route Information).`, "Empty run");
      return;
    }

    const noOrigin = !originTypedMode && !form.useYardCfs;
    const noDest = !destTypedMode && !form.useYardCfs;
    const placeFields: Partial<Trip> = {
      ...(noOrigin ? { originState: "", originLat: "", originLon: "", originTyped: null } : {}),
      ...(noDest ? { destinationState: "", destinationLat: "", destinationLon: "", destinationTyped: null } : {}),
    };

    const tripPayload: Trip = initialData
      ? {
          id: initialData.id,
          tripId: initialData.tripId,
          status: initialData.status,
          assignedDate: initialData.assignedDate,
          vehicleId: assigned.truck.truckId,
          ...form,
          ...placeFields,
          customerDestinationId,
        }
      : {
          id: crypto.randomUUID(),
          tripId: generateTripId(existingTrips),
          status: "Assigned",
          assignedDate: todayIst(),
          vehicleId: assigned.truck.truckId,
          ...form,
          ...placeFields,
          customerDestinationId,
        };

    // Only ask for a reason if the branch was actually changed via the pills.
    // The trip itself isn't saved yet — finalizeSubmit (called either below or
    // once the note dialog resolves) does that.
    if (branchDraft) {
      setPendingTripPayload(tripPayload);
      setBranchChangeNoteRequest({ truck: branchDraft.truck, branchName: branchDraft.branchName });
      return;
    }

    await finalizeSubmit(tripPayload, null);
  }

  const selectedCustomer = customers.find((c) => c.id === form.customerId);

  /** Cargo Classification picked (by hand, or by the trip category below): the
   *  route still has to match, and an Export Trip (Outstation) starts at TUTICORIN
   *  when no origin is set. `category`: the trip category it's for (the one just
   *  picked, when the category dropdown calls this). */
  function pickCargo(val: string, category: string = form.tripCategory ?? "") {
    const spec = val === "OPEN LOAD" ? "OPEN LOAD CARGO" : form.containerSpecification === "OPEN LOAD CARGO" ? "" : form.containerSpecification;
    const wasExport = form.cargoClassification === "EXPORT";
    const keepRoute = routeStillMatches(val, spec);
    if (!keepRoute) setSelectedRouteId(null);
    setRouteListFilter({ cargo: val, spec });
    // An Export Trip (Outstation) on an empty origin starts at TUTICORIN (most
    // exports leave from there); it never overwrites an origin that's already
    // filled in. Local / Local CFS / Shifting export cargo starts wherever the
    // container is, so it's left empty (2026-12-14: a Local trip got TUTICORIN).
    const originAfter = keepRoute ? (form.origin ?? "").trim() : "";
    const fillExport = val === "EXPORT" && isExportOutstation(category) && !originAfter;
    if (fillExport) setAutoOrigin("TUTICORIN");
    if (!keepRoute || wasExport) setOriginKept(null);
    setForm((prev) => ({
      ...prev,
      cargoClassification: val as Trip["cargoClassification"],
      containerSpecification: spec as Trip["containerSpecification"],
      ...(keepRoute ? {} : clearedRoute),
      ...(fillExport ? { origin: "TUTICORIN", originState: "TAMIL NADU", originLat: "", originLon: "", originTyped: null } : {}),
    }));
  }
  /** Import / Export Trip (Outstation) fill in their cargo (IMPORT / EXPORT) unless
   *  the cargo already fits (Open Load on an Import trip, Coastal on an Export trip).
   *  Staff can still change it. */
  function cargoForCategory(cat: string) {
    const fits = cat === "IMPORT TRIP (OUTSTATION)" ? ["IMPORT", "OPEN LOAD"]
      : cat === "EXPORT TRIP (OUTSTATION)" ? ["EXPORT", "COASTAL"] : null;
    if (fits && !fits.includes(form.cargoClassification ?? "")) pickCargo(fits[0], cat);
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={initialData ? "Edit Trip" : "Assign Trip"}
      className="max-w-4xl"
      tour="assign-trip"
      sidePanel={
        form.customerId && form.destination
          ? <CustomerInsightsPanel customerId={form.customerId} route={form.destination} routeId={activeRouteId} />
          : undefined
      }
    >
      <form onSubmit={handleSubmit} className="flex flex-col gap-6">
        {/* Booking Information */}
        <section className="flex flex-col gap-5">
          <p className={sectionHeadingClass}>Booking Information</p>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
            <Field label="Booking Reference No" required>
              <input
                type="text"
                readOnly
                disabled
                value={form.bookingReferenceNo}
                className={`${inputClass} cursor-not-allowed bg-fill-1 text-text-secondary`}
              />
            </Field>

            <Field label="Booking Created Date" required>
              <DatePickerInput
                required
                value={form.bookingCreatedDate}
                onChange={(v) => handleBookingDateChange(v)}
              />
            </Field>

            <Field label="Trip Category" required>
              <GlassSelect
                value={form.tripCategory}
                onChange={(val) => {
                  if (val === "SHIFTING") {
                    setForm((prev) => ({
                      ...prev,
                      tripCategory: val as Trip["tripCategory"],
                      billTo: "",
                      paymentType: "",
                      customerCashAdvance: "",
                      customerFuelAdvanceAmount: "",
                      customerFuelAdvanceLitres: "",
                      origin: "",
                      destination: "",
                      transportHireAmount: "",
                      isBattaApplicable: false,
                      isBillingApplicable: false,
                      // Local / Local CFS / Shifting: the branch's Default Batta (can be changed).
                      driverCompensationType: "DEFAULT",
                    }));
                  } else if (val === "RETURN TRIP") {
                    setForm((prev) => ({
                      ...prev,
                      tripCategory: val as Trip["tripCategory"],
                      driverCompensationType: "CUSTOM",
                      isBattaApplicable: false,
                      isBillingApplicable: true,
                    }));
                    // A Return Load's cargo is always RETURN LOAD (AFTER IMPORT): filled in, locked.
                    if (form.cargoClassification !== "RETURN TRIP") pickCargo("RETURN TRIP");
                  } else {
                    // Leaving an Export Trip (Outstation): the TUTICORIN it filled in by itself goes.
                    const dropAutoOrigin = !isExportOutstation(val) && autoOrigin === "TUTICORIN"
                      && form.origin === "TUTICORIN" && !selectedRouteId;
                    if (dropAutoOrigin) setAutoOrigin(null);
                    setForm((prev) => ({ ...prev, tripCategory: val as Trip["tripCategory"], isBattaApplicable: false, isBillingApplicable: true,
                      ...(dropAutoOrigin ? { origin: "", originLat: "", originLon: "", originTyped: null } : {}),
                      // Local / Local CFS: the branch's Default Batta (can be changed).
                      ...(val === "LOCAL" || val === "LOCAL CFS" ? { driverCompensationType: "DEFAULT" as Trip["driverCompensationType"] } : {}) }));
                    // Leaving Return Load: its cargo fits nothing else.
                    if (form.cargoClassification === "RETURN TRIP") pickCargo("");
                    cargoForCategory(val);
                  }
                }}
                options={[
                  { value: "", label: "Select trip category" },
                  ...categoryOptions(form.tripCategory).map(o => ({ value: o, label: categoryLabel(o) }))
                ]}
              />
            </Field>

            <Field label="Movement Category" required>
              <GlassSelect
                value={form.movementCategory}
                onChange={(val) => update("movementCategory", val as Trip["movementCategory"])}
                disabled={!!linkTruckId}
                options={[
                  { value: "", label: "Select movement category" },
                  ...MOVEMENT_CATEGORY_OPTIONS.map(o => ({ value: o, label: o }))
                ]}
              />
              {linkTruckId && (
                <p className="mt-1 text-caption-1-medium text-text-tertiary">Set by the truck: it&apos;s one of ours.</p>
              )}
            </Field>
          </div>
        </section>

        {/* Customer Information */}
        <section className="flex flex-col gap-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className={sectionHeadingClass}>Customer Information</p>
            <label className="flex items-center gap-2 text-caption-1-medium text-text-secondary">
              Use Custom Input
              <button
                type="button"
                role="switch"
                aria-checked={!!form.useCustomCustomer}
                onClick={handleCustomCustomerToggle}
                className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                  form.useCustomCustomer ? "bg-accent-solid" : "bg-fill-4"
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-background-primary-default shadow transition-transform ${
                    form.useCustomCustomer ? "translate-x-4" : "translate-x-0.5"
                  }`}
                />
              </button>
            </label>
          </div>
          {form.useCustomCustomer && (
            <div className="flex items-start gap-2 rounded-lg border border-accent-border bg-accent-surface px-4 py-3">
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-accent-text" />
              <p className="text-sm text-accent-text-strong">
                Custom customer — not linked to Our Customers, so there are no saved routes or pricing. Enter the route and hire amount yourself.
              </p>
            </div>
          )}
          {isSelf && (
            <div className="flex items-start gap-2 rounded-lg border border-accent-border bg-accent-surface px-4 py-3">
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-accent-text" />
              <p className="text-sm text-accent-text-strong">
                <span className="font-semibold">Self / CGI customer</span> — billing to customer is not applicable. Payment type is locked to Credit, advances are disabled, and CHA is auto-set to CGI.
              </p>
            </div>
          )}
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
            <Field label="Customer Account" required>
              {form.useCustomCustomer ? (
                <input
                  type="text"
                  required
                  value={form.customCustomerName ?? ""}
                  onChange={(e) => update("customCustomerName", e.target.value)}
                  className={inputClass}
                  placeholder="Enter customer name"
                />
              ) : isReturnTrip ? (
                <GlassCombobox
                  value={form.shipperConsignee}
                  onChange={(val) => {
                    const matched = customers.find((c) => c.name.toLowerCase() === val.toLowerCase());
                    // A real customer picked: load its routes / pricing, like any trip.
                    if (matched && matched.id !== form.customerId) { handleCustomerChange(matched.id); return; }
                    if (!matched && form.customerId) {
                      // Typed away from that customer: its routes no longer apply.
                      setSelectedRouteId(null);
                      setCustomerDestinations([]);
                      setCustomerPricing([]);
                      setFinalCustomerPricingList([]);
                    }
                    setForm((prev) => ({
                      ...prev,
                      shipperConsignee: val,
                      // Linked by id only when the text is an actual customer;
                      // otherwise unlinked — keeping the previous customer's id
                      // used to save the trip under the wrong customer.
                      customerId: matched?.id ?? "",
                    }));
                  }}
                  options={customers.map((c) => ({ value: c.name, label: c.name }))}
                  placeholder="Type or select customer"
                />
              ) : (
                <GlassCombobox
                  value={form.customerId}
                  onChange={(val) => {
                    const byId = customers.find((c) => c.id === val);
                    if (byId) { handleCustomerChange(byId.id); return; }
                    const byName = customers.find((c) => c.name.toLowerCase() === val.toLowerCase());
                    if (byName) handleCustomerChange(byName.id);
                  }}
                  options={customers.map((c) => ({ value: c.id, label: c.name }))}
                  placeholder="Select a customer"
                />
              )}
            </Field>

            <Field label="Shipper / Consignee" required>
              <input
                type="text"
                required
                value={form.shipperConsignee}
                onChange={(e) => update("shipperConsignee", e.target.value)}
                className={inputClass}
                placeholder="Enter shipper / consignee name"
              />
            </Field>

            <Field label="CHA Name">
              <input
                type="text"
                value={form.chaName ?? ""}
                onChange={(e) => update("chaName", e.target.value)}
                readOnly={isSelf}
                className={`${inputClass} ${isSelf ? "cursor-not-allowed bg-fill-1 text-text-secondary" : ""}`}
                placeholder={isSelf ? "CGI (auto-filled)" : "Enter CHA name"}
              />
              {isSelf && (
                <span className="mt-1 text-xs text-accent-text">Auto-set to CGI for Self customer</span>
              )}
            </Field>
          </div>

          {/* {selectedCustomer && (
            <div className="rounded-lg border border-accent-border bg-accent-surface p-4">
              <h4 className="mb-3 text-body-semibold text-accent-text-strong">Customer Details</h4>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {selectedCustomer.contactPersonnelName && (
                  <div>
                    <p className="text-caption-1-medium text-accent-text">Contact Person</p>
                    <p className="mt-1 text-sm text-accent-text-strong">{selectedCustomer.contactPersonnelName}</p>
                  </div>
                )}
                {selectedCustomer.phone && (
                  <div>
                    <p className="text-caption-1-medium text-accent-text">Phone</p>
                    <p className="mt-1 text-sm text-accent-text-strong">{selectedCustomer.phone}</p>
                  </div>
                )}
                {selectedCustomer.email && (
                  <div className="sm:col-span-2">
                    <p className="text-caption-1-medium text-accent-text">Email</p>
                    <p className="mt-1 text-sm text-accent-text-strong">{selectedCustomer.email}</p>
                  </div>
                )}
              </div>
            </div>
          )} */}
        </section>

        {/* Cargo Information */}
        <section className="flex flex-col gap-5">
          <p className={sectionHeadingClass}>Cargo Information</p>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
            {form.containerSpecification === "2 X 20 FEET CONTAINERS" ? (
              <>
                {/* Optional here since 2026-12-23: checked, corrected and required at Close Trip. */}
                <Field label="Container Number for the First Container">
                  <input
                    type="text"
                    value={form.containerNumber1}
                    onKeyDown={handleContainerKeyDown}
                    onChange={(e) => update("containerNumber1", enforceContainerFormat(e.target.value))}
                    maxLength={11}
                    className={inputClass}
                    placeholder="Enter container number"
                  />
                </Field>
                <Field label="Container Number for the Second Container">
                  <input
                    type="text"
                    value={form.containerNumber2}
                    onKeyDown={handleContainerKeyDown}
                    onChange={(e) => update("containerNumber2", enforceContainerFormat(e.target.value))}
                    maxLength={11}
                    className={inputClass}
                    placeholder="Enter container number"
                  />
                </Field>
              </>
            ) : form.containerSpecification === "20 FT CONTAINER" || form.containerSpecification === "40 FT CONTAINER" ? (
              <Field label="Container Number">
                <input
                  type="text"
                  value={form.containerNumber}
                  onKeyDown={handleContainerKeyDown}
                  onChange={(e) => update("containerNumber", enforceContainerFormat(e.target.value))}
                  maxLength={11}
                  className={inputClass}
                  placeholder="e.g. TWCU2081370"
                />
              </Field>
            ) : form.containerSpecification === "OPEN LOAD CARGO" ? (
              <Field label="Cargo Reference" required>
                <GlassCombobox
                  required
                  value={form.cargoReference}
                  onChange={(val) => update("cargoReference", val)}
                  options={cargoReferences.map((r) => ({ value: r, label: r }))}
                  placeholder="Enter or select cargo reference"
                />
              </Field>
            ) : null}

            <Field label="Cargo Classification" required>
              {cargoLocked(form.tripCategory) ? (
                <>
                  <input readOnly disabled value={cargoLabel(cargoLocked(form.tripCategory))} className={`${inputClass} cursor-not-allowed bg-fill-1 text-text-secondary`} />
                  <span className="mt-1 text-xs text-text-tertiary">Always this for a Return Load.</span>
                </>
              ) : (() => {
                const { options, more } = cargoChoices(form.tripCategory, form.cargoClassification, showAllCargo);
                return (
                  <GlassSelect
                    value={form.cargoClassification}
                    onChange={(val) => { if (val === SHOW_ALL_CARGO) setShowAllCargo(true); else pickCargo(val); }}
                    options={[
                      { value: "", label: "Select cargo classification" },
                      ...options.map(o => ({ value: o, label: cargoLabel(o) })),
                      ...(more ? [{ value: SHOW_ALL_CARGO, label: "Show all cargo types\u2026" }] : []),
                    ]}
                  />
                );
              })()}
            </Field>

            <Field label="Container Specification" required>
              <GlassSelect
                value={form.containerSpecification}
                onChange={(val) => {
                  const cls = val === "OPEN LOAD CARGO" ? "OPEN LOAD" : form.cargoClassification === "OPEN LOAD" ? "" : form.cargoClassification;
                  const keepRoute = routeStillMatches(cls, val);
                  // Re-fetch the hire amount for the same route, by its id, if it still fits
                  const matchedDest = keepRoute && activeRouteId
                    ? customerDestinations.find((d) => d.id === activeRouteId)
                    : undefined;
                  if (!keepRoute) setSelectedRouteId(null);
                  setRouteListFilter({ cargo: cls, spec: val });
                  setForm((prev) => ({
                    ...prev,
                    containerSpecification: val as Trip["containerSpecification"],
                    cargoClassification: cls as Trip["cargoClassification"],
                    ...(keepRoute ? {} : clearedRoute),
                    ...(matchedDest ? {
                      transportHireAmount: findPricingForDestination(matchedDest)?.rate ?? "",
                      cargoWeight: matchedDest.weightInTons || prev.cargoWeight,
                    } : {}),
                  }));
                }}
                options={[
                  { value: "", label: "Select container specification" },
                  // A 20 FT truck: 20 FT container or open load (an old trip keeps what it has).
                  ...CONTAINER_SPECIFICATION_OPTIONS
                    .filter(o => !tooBig(o) || o === initialData?.containerSpecification)
                    .map(o => ({ value: o, label: o }))
                ]}
              />
              {specCleared && !form.containerSpecification ? (
                <p className="mt-1 text-caption-1-medium text-warning-text">{specCleared}</p>
              ) : truck20 ? (
                <p className="mt-1 text-caption-1-medium text-text-tertiary">A 20 FT truck: 20 FT container or open load only.</p>
              ) : null}
            </Field>

            {isOpenLoad && (
              <Field label="Open Load Hire Type" required>
                <GlassSelect
                  value={form.openLoadHireType ?? ""}
                  onChange={handleOpenLoadHireTypeChange}
                  options={[
                    { value: "", label: "Select hire type" },
                    { value: "Ton Based", label: "Ton Based — Cargo Weight × Rate per Ton" },
                    { value: "Fixed", label: "Fixed — Enter Hire Amount Directly" },
                  ]}
                />
              </Field>
            )}

            <Field label="Cargo Weight (tons)" required={isOpenLoad && isTonBased}>
              {isOpenLoad ? (
                <DecimalInput
                  type="number"
                  min="0"
                  step="0.01"
                  value={form.cargoWeight}
                  onChange={(e) => handleOpenLoadWeightChange(e.target.value)}
                  onWheel={(e) => e.currentTarget.blur()}
                  className={inputClass}
                  placeholder="Enter weight in tons"
                />
              ) : (
                <GlassSelect
                  value={form.cargoWeight}
                  onChange={(val) => update("cargoWeight", val)}
                  options={[
                    { value: "", label: "Select cargo weight" },
                    ...CARGO_WEIGHT_OPTIONS.map(o => ({ value: o, label: o }))
                  ]}
                />
              )}
            </Field>

            {isTonBased && (
              <Field label="Rate Per Ton (₹)" required>
                <DecimalInput
                  type="number"
                  min="0"
                  step="0.01"
                  value={form.ratePerTon}
                  onChange={(e) => handleRatePerTonChange(e.target.value)}
                  onWheel={(e) => e.currentTarget.blur()}
                  className={inputClass}
                  placeholder="Enter rate per ton"
                />
                {form.cargoWeight && form.ratePerTon && (
                  <span className="mt-1 flex items-center gap-1 text-xs text-success-text">
                    <Sparkles className="h-3 w-3" />
                    Hire Amount auto-calculated: ₹{(parseFloat(form.cargoWeight) * parseFloat(form.ratePerTon)).toLocaleString("en-IN")}
                  </span>
                )}
              </Field>
            )}
          </div>
        </section>

        {/* Vehicle Information — just above the route (2026-12-08) */}
        <section className="flex flex-col gap-5">
          <p className={sectionHeadingClass}>Vehicle Information</p>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
            <Field label="Assigned Vehicle" className="sm:col-span-2">
              <GlassCombobox
                value={vehicleAssignmentId}
                onChange={(val) => {
                  if (assignableDrivers.some((a) => a.driver.driverId === val)) handleVehicleChange(val);
                }}
                options={[
                  ...assignableDrivers.map(a => ({
                    value: a.driver.driverId,
                    label: `${a.truck.registrationNumber} — ${a.driver.name} (${a.truck.truckId})`,
                    disabled: a.isActive,
                  })),
                  // Shown for visibility only; onChange above ignores them.
                  ...unassignedTrucks.map(t => ({
                    value: `no-driver:${t.truckId}`,
                    label: `${t.registrationNumber} (${t.truckId})`,
                    disabled: true,
                    badge: "Driver Not Assigned",
                    badgeTone: "red" as const,
                  })),
                ]}
                placeholder={assignableDrivers.length === 0 ? "No vehicles available" : "Select a vehicle"}
              />
              {selectedAssignment && (
                <div className="mt-2 flex flex-col gap-3 rounded-xl border border-separator-border bg-fill-1 px-4 py-3.5 shadow-sm">
                  <div className="flex items-center gap-3">
                    <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-inverse text-on-solid shadow-sm">
                      <TruckIcon className="h-5 w-5" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-body-semibold text-text-primary">
                        {selectedAssignment.truck.registrationNumber}
                        <span className="ml-1.5 font-normal text-text-tertiary">({selectedAssignment.truck.truckId})</span>
                      </p>
                      <p className="mt-0.5 flex items-center gap-1 truncate text-xs text-text-secondary">
                        <User className="h-3 w-3 shrink-0 text-text-tertiary" />
                        {selectedAssignment.driver.name}
                      </p>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                      {selectedTruckBranch && (
                        <span className="rounded-full border border-accent-border bg-accent-surface px-2 py-0.5 text-caption-2-semibold text-accent-text">
                          {selectedTruckBranch}
                        </span>
                      )}
                      {compensationPct !== null && (
                        <span className="rounded-full border border-success-border bg-success-surface px-2 py-0.5 text-caption-2-semibold text-success-text">
                          {compensationPct}% Comp.
                        </span>
                      )}
                    </div>
                  </div>

                  {/* The truck's last trip: where it went, who drove, how far. */}
                  {truckLast === "loading" ? (
                    <div className="flex items-center gap-1.5 border-t border-separator-border pt-3 text-xs text-text-tertiary">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" /> Finding this truck&apos;s last trip…
                    </div>
                  ) : truckLast ? (
                    <div className="flex flex-col gap-1.5 border-t border-separator-border pt-3">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="text-caption-2-semibold text-text-tertiary">Last trip</span>
                        <span className="truncate text-caption-2-semibold text-text-tertiary">
                          {truckLast.trip_code} · {new Date(truckLast.date).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" })}
                          {truckLast.category ? ` · ${categoryLabel(truckLast.category)}` : ""}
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
                  ) : linkTruckId ? (
                    <p className="border-t border-separator-border pt-3 text-xs text-text-tertiary">No trips yet for this truck.</p>
                  ) : null}

                  {/* Quick branch change — same pattern as Our Fleet's truck cards */}
                  {branches.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 border-t border-separator-border pt-3">
                      <span className="mr-0.5 shrink-0 text-caption-2-semibold text-text-tertiary">
                        Branch
                      </span>
                      {branches.map((branch) => {
                        const active = selectedTruckBranch === branch.name;
                        return (
                          <button
                            key={branch.id}
                            type="button"
                            onClick={() => handleChangeVehicleBranch(selectedAssignment.truck, branch.name)}
                            className={cn(
                              "rounded-full border px-2.5 py-1 text-caption-2-semibold transition-colors",
                              active
                                ? "border-border-button-hover bg-inverse text-on-solid"
                                : "border-separator-border bg-fill-1 text-text-secondary hover:border-border-button-default hover:bg-fill-3"
                            )}
                          >
                            {branch.name}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </Field>

            {vehicleAssignmentId && (
              <Field label="Vehicle Registration Number">
                <input
                  type="text"
                  readOnly
                  disabled
                  value={selectedAssignment?.truck.registrationNumber ?? ""}
                  className={`${inputClass} cursor-not-allowed bg-fill-1 text-text-secondary`}
                />
              </Field>
            )}

            {/* The truck's own driver comes with it; picking someone else asks for a reason. */}
            <Field label="Assigned Driver" required>
              <GlassCombobox
                value={vehicleAssignmentId ? form.driverId : ""}
                onChange={(val) => {
                  update("driverId", val);
                  if (val === vehicleAssignmentId) update("driverChangeRemark", "");
                }}
                options={withTripOwn(drivers.map(d => ({ value: d.driverId, label: d.name })), initialData?.driverId, initialData?.driverName)}
                placeholder={vehicleAssignmentId ? "Select driver" : "Pick a vehicle first"}
                disabled={!vehicleAssignmentId}
              />
            </Field>

            {vehicleAssignmentId && form.driverId && form.driverId !== vehicleAssignmentId && (
              <Field label="Reason for Driver Change" required className="sm:col-span-2">
                <textarea
                  required
                  rows={3}
                  value={form.driverChangeRemark}
                  onChange={(e) => update("driverChangeRemark", e.target.value)}
                  placeholder="Enter reason for driver change"
                  className={`${inputClass} resize-none`}
                />
              </Field>
            )}

            <Field label="Scheduled Trip Date" required>
              <DatePickerInput
                required
                value={form.scheduledDate}
                onChange={(v) => update("scheduledDate", v)}
              />
            </Field>
          </div>
        </section>

        {/* Route Information */}
        <section className="flex flex-col gap-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className={sectionHeadingClass}>Route Information</p>
            <div className="flex flex-wrap items-center gap-3">
              <label className="flex items-center gap-2 text-caption-1-medium text-text-secondary">
                Use Yard/CFS instead of Routes
                <button
                  type="button"
                  role="switch"
                  aria-checked={form.useYardCfs}
                  onClick={toggleYardCfs}
                  className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                    form.useYardCfs ? "bg-accent-solid" : "bg-fill-4"
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 transform rounded-full bg-background-primary-default shadow transition-transform ${
                      form.useYardCfs ? "translate-x-4" : "translate-x-0.5"
                    }`}
                  />
                </button>
              </label>
              <label className="flex items-center gap-2 text-caption-1-medium text-text-secondary">
                Use Custom Input
                <button
                  type="button"
                  role="switch"
                  aria-checked={form.useCustomRoute}
                  onClick={toggleCustomRoute}
                  className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                    form.useCustomRoute ? "bg-accent-solid" : "bg-fill-4"
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 transform rounded-full bg-background-primary-default shadow transition-transform ${
                      form.useCustomRoute ? "translate-x-4" : "translate-x-0.5"
                    }`}
                  />
                </button>
              </label>
              {form.useYardCfs && (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setCfsYardDialog("cfs")}
                    className="flex items-center gap-1.5 rounded-lg border border-accent-border bg-accent-surface px-3 py-1.5 text-caption-1-medium text-accent-text transition-colors hover:bg-accent-surface-strong"
                  >
                    <Building2 className="h-3.5 w-3.5" />
                    View All CFS
                  </button>
                  <button
                    type="button"
                    onClick={() => setCfsYardDialog("yard")}
                    className="flex items-center gap-1.5 rounded-lg border border-purple-border bg-purple-surface px-3 py-1.5 text-caption-1-medium text-purple-text transition-colors hover:bg-purple-surface-strong"
                  >
                    <Warehouse className="h-3.5 w-3.5" />
                    View All Yard
                  </button>
                </div>
              )}
            </div>
          </div>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">

            {/* Available Routes — hidden for Shifting trips or when Custom Input is on */}
            {!isShifting && !form.useCustomRoute && !form.useYardCfs && (
              <div className="sm:col-span-2">
                <Field label="Available Routes" group>
                  {availableRoutes.length === 0 ? (
                    <div className="flex items-start gap-3 rounded-xl border border-dashed border-separator-border bg-fill-1 px-4 py-3.5">
                      <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-background-primary-default shadow-sm ring-1 ring-separator-border">
                        <MapPin className="h-4 w-4 text-text-tertiary" />
                      </div>
                      <div>
                        <p className="text-body-semibold text-text-secondary">
                          {customerDestinations.length === 0 ? "No Available Routes" : "No Matching Routes"}
                        </p>
                        <p className="mt-0.5 text-xs leading-relaxed text-text-tertiary">
                          {customerDestinations.length === 0
                            ? "This customer has no routes configured yet. Add one under Customer Destinations, then it will appear here to select."
                            : "No route for this customer matches the selected cargo classification and container specification."}
                        </p>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="flex flex-wrap gap-2.5 pt-0.5">
                        {availableRoutes.map((route) => {
                          const originLabel = route.originAddress || route.originState;
                          const destLabel = route.destLabel || route.destinationState;
                          const isSelected = route.id === activeRouteId;
                          return (
                            <button
                              key={route.id}
                              type="button"
                              onClick={() => handleRouteSelect(route)}
                              className={[
                                "flex flex-col items-start gap-1.5 rounded-xl border px-3.5 py-2.5 text-left transition duration-150",
                                isSelected
                                  ? "border-accent-border-strong bg-accent-solid text-on-solid shadow-md"
                                  : "border-separator-border bg-background-primary-default text-text-primary shadow-sm hover:border-accent-border-strong hover:bg-accent-surface-strong hover:text-accent-text",
                              ].join(" ")}
                            >
                              {/* Route line */}
                              <div className="flex items-center gap-1.5 text-body-semibold leading-tight">
                                <span>{originLabel}</span>
                                <span className={`text-xs ${isSelected ? "text-on-solid/80" : "text-text-tertiary"}`}>→</span>
                                <span>{destLabel}</span>
                              </div>
                              {/* Badges */}
                              <div className="flex flex-wrap items-center gap-1.5">
                                {route.cargoClassification && (
                                  <span className={[
                                    "rounded-md px-2 py-0.5 text-caption-1-medium",
                                    isSelected
                                      ? "bg-accent-solid text-on-solid/80"
                                      : "border border-accent-border bg-accent-surface text-accent-text",
                                  ].join(" ")}>
                                    {cargoLabel(route.cargoClassification)}
                                  </span>
                                )}
                                {route.containerType && (
                                  <span className={[
                                    "rounded-md px-2 py-0.5 text-caption-1-medium",
                                    isSelected
                                      ? "bg-accent-solid text-on-solid/80"
                                      : "border border-purple-border bg-purple-surface text-purple-text",
                                  ].join(" ")}>
                                    {route.containerType}
                                  </span>
                                )}
                                {route.hireAmount && (
                                  <span className={[
                                    "rounded-md px-2 py-0.5 text-caption-1-semibold",
                                    isSelected
                                      ? "bg-accent-solid text-on-solid/80"
                                      : "border border-success-border bg-success-surface text-success-text",
                                  ].join(" ")}>
                                    ₹{Number(route.hireAmount).toLocaleString("en-IN")}
                                  </span>
                                )}
                              </div>
                            </button>
                          );
                        })}
                      </div>
                      <p className="mt-1.5 text-xs text-text-tertiary">
                        Select a route to auto-fill trip details
                      </p>
                    </>
                  )}
                </Field>
              </div>
            )}

            {/* The states only with Use Custom Input (or Shifting). An Export trip's origin can be
                typed without it, but its state then comes from the picked route. */}
            {(isShifting || !!form.useCustomRoute) && (
              <>
                {originTypedMode ? (
                  <Field label="Origin State">
                    <GlassCombobox
                      value={form.originState ?? ""}
                      onChange={(v) => setPlaceState("origin", v)}
                      options={STATE_OPTIONS}
                      strictSelect
                      placeholder="Select the state"
                    />
                  </Field>
                ) : <div className="hidden sm:block" />}
                {destTypedMode ? (
                  <Field label="Destination State">
                    <GlassCombobox
                      value={form.destinationState ?? ""}
                      onChange={(v) => setPlaceState("destination", v)}
                      options={STATE_OPTIONS}
                      strictSelect
                      placeholder="Select the state"
                    />
                  </Field>
                ) : <div className="hidden sm:block" />}
              </>
            )}

            <Field label="Origin Location" required group>
              {isShifting || isExport ? (
                <>
                  <PlaceSearchInput
                    state={form.originState ?? ""}
                    value={form.origin ?? ""}
                    picked={form.originTyped == null ? null : !form.originTyped}
                    onPick={(h) => pickPlace("origin", h)}
                    onType={(t) => typePlace("origin", t)}
                    required
                    canAdd={isAdmin}
                    placeholder={isExport ? "e.g. TUTICORIN, or a PIN code" : "Type a place or a 6-digit PIN code"}
                  />
                  <span className={`mt-1 text-xs ${isShifting ? "text-warning-text" : "text-accent-text"}`}>
                    {isShifting ? "Shifting trips" : "Export trips"} — enter origin manually or pick one from View All CFS / Yard
                  </span>
                </>
              ) : form.useCustomRoute ? (
                <>
                  <PlaceSearchInput
                    state={form.originState ?? ""}
                    value={form.origin ?? ""}
                    picked={form.originTyped == null ? null : !form.originTyped}
                    onPick={(h) => pickPlace("origin", h)}
                    onType={(t) => typePlace("origin", t)}
                    required
                    canAdd={isAdmin}
                  />
                  <span className="mt-1 text-xs text-accent-text">Custom Input — enter origin manually, no auto-fill from customer</span>
                </>
              ) : (
                <>
                  <div className={`${inputClass} flex cursor-not-allowed items-center bg-fill-1 text-text-primary`}>
                    <span className={form.origin ? "" : "text-text-tertiary"}>
                      {form.origin || (form.useYardCfs ? "Pick from View All CFS / Yard" : "Select a route above")}
                    </span>
                  </div>
                  <span className="mt-1 text-xs text-text-tertiary">
                    {form.useYardCfs ? "Set with \u201cSet as Origin\u201d in View All CFS / View All Yard" : "Set automatically when you select a route from Available Routes above"}
                  </span>
                </>
              )}
              {originTypedMode && form.originTyped && form.origin && (
                <span className="mt-1 text-xs text-warning-text">Not from the place list (typed). The km may be rough.</span>
              )}
              {/* A route was picked but the origin someone chose was kept: say so, and offer the route's. */}
              {originKept && form.origin === originKept.kept && (
                <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-accent-text">
                  Origin kept: {originKept.kept} (you chose it).
                  <button
                    type="button"
                    onClick={() => {
                      update("origin", originKept.routeOrigin);
                      setAutoOrigin(originKept.routeOrigin);
                      setOriginKept(null);
                    }}
                    className="rounded-md border border-accent-border px-1.5 py-0.5 font-semibold hover:bg-accent-surface-strong"
                  >
                    Use the route&apos;s origin ({originKept.routeOrigin})
                  </button>
                </span>
              )}
            </Field>

            <Field label="Destination Location" required group>
              {isShifting ? (
                <>
                  <PlaceSearchInput
                    state={form.destinationState ?? ""}
                    value={form.destination ?? ""}
                    picked={form.destinationTyped == null ? null : !form.destinationTyped}
                    onPick={(h) => pickPlace("destination", h)}
                    onType={(t) => typePlace("destination", t)}
                    required
                    canAdd={isAdmin}
                  />
                  <span className="mt-1 text-xs text-warning-text">Shifting trips — enter destination manually, no auto-fill from customer</span>
                </>
              ) : form.useCustomRoute ? (
                <>
                  <PlaceSearchInput
                    state={form.destinationState ?? ""}
                    value={form.destination ?? ""}
                    picked={form.destinationTyped == null ? null : !form.destinationTyped}
                    onPick={(h) => pickPlace("destination", h)}
                    onType={(t) => typePlace("destination", t)}
                    required
                    canAdd={isAdmin}
                  />
                  <span className="mt-1 text-xs text-accent-text">Custom Input — enter destination manually, no auto-fill from customer</span>
                </>
              ) : (
                <>
                  <div className={`${inputClass} flex cursor-not-allowed items-center bg-fill-1 text-text-primary`}>
                    <span className={form.destination ? "" : "text-text-tertiary"}>
                      {form.destination || (form.useYardCfs ? "Pick from View All CFS / Yard" : "Select a route above")}
                    </span>
                  </div>
                  <span className="mt-1 text-xs text-text-tertiary">
                    {form.useYardCfs ? "Set with \u201cSet as Destination\u201d in View All CFS / View All Yard" : "Set automatically when you select a route from Available Routes above"}
                  </span>
                </>
              )}
              {destTypedMode && form.destinationTyped && form.destination && (
                <span className="mt-1 text-xs text-warning-text">Not from the place list (typed). The km may be rough.</span>
              )}
            </Field>

            <Field label="Approximate KM">
              {(() => {
                const roundTrip = isRoundTrip(form.tripCategory);
                const kmLegs = roundTrip ? 2 : 1;
                const oneWay = form.approxKm === "" || form.approxKm == null ? null : Number(form.approxKm);
                const shown = oneWay == null || !Number.isFinite(oneWay) ? "" : String(Math.round(oneWay * kmLegs * 100) / 100);
                return (
                  <>
                    <div className="relative">
                      <DecimalInput
                        type="number"
                        min="0"
                        step="1"
                        value={kmDraft ?? shown}
                        onChange={(e) => {
                          const v = e.target.value;
                          setKmDraft(v);
                          const n = Number(v);
                          const saved = v === "" ? "" : Number.isFinite(n) ? String(Math.round((n / kmLegs) * 100) / 100) : v;
                          setForm((prev) => ({ ...prev, approxKm: saved, approxKmSource: "typed", approxKmBy: user?.name ?? "" }));
                        }}
                        onBlur={() => setKmDraft(null)}
                        onWheel={(e) => e.currentTarget.blur()}
                        className={`${inputClass} ${roundTrip ? "pr-36" : "pr-12"}`}
                        placeholder="0"
                      />
                      <span className="pointer-events-none absolute inset-y-0 right-4 flex items-center gap-2 text-body-medium text-text-tertiary">
                        {roundTrip && (
                          <span className="rounded-full border border-accent-border bg-accent-surface px-2 py-0.5 text-caption-1-semibold text-accent-text">Round trip</span>
                        )}
                        km
                      </span>
                    </div>
                    {roundTrip && oneWay != null && oneWay > 0 && facilityKm?.status !== "ok" && (
                      <span className="mt-1.5 flex items-center gap-1.5 text-xs text-text-secondary">
                        <Info className="h-3.5 w-3.5 shrink-0" />
                        {form.origin || "Origin"} → {form.destination || "Destination"} {oneWay.toLocaleString("en-IN")} km + {form.destination || "Destination"} → {form.origin || "Origin"} {oneWay.toLocaleString("en-IN")} km (Export: there and back)
                      </span>
                    )}
                  </>
                );
              })()}
              {/* Where the number comes from: one line, never a paragraph. */}
              {facilityKm?.status === "loading" ? (
                <span className="mt-1.5 flex items-center gap-1.5 text-xs text-text-tertiary">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> Measuring the road distance…
                </span>
              ) : facilityKm?.status === "ok" ? (() => {
                const km = String(Math.round(facilityKm.km));
                // "21.00" in the box is the same as 21: compare numbers, not text.
                const inBox = form.approxKm === "" || form.approxKm == null ? null : Number(form.approxKm);
                const matches = inBox !== null && Math.round(inBox) === Number(km);
                const kmText = `${facilityKm.km.toLocaleString("en-IN")} km`;
                return (
                  <>
                    {/* A → B, boarding-pass style: the route line on top, the two names under its ends.
                        An Export trip runs it there and back: a second card, B → A, same km. */}
                    {(isRoundTrip(form.tripCategory)
                      ? [[facilityKm.from, facilityKm.to], [facilityKm.to, facilityKm.from]]
                      : [[facilityKm.from, facilityKm.to]]
                    ).map(([from, to], leg) => (
                      <div
                        key={leg}
                        className={cn(
                          "mt-2 flex flex-col justify-center gap-1.5 rounded-xl border px-3.5 py-2.5",
                          facilityKm.rough ? "border-warning-border bg-warning-surface" : "border-success-border bg-success-surface",
                        )}
                        title={`${from} → ${to}: ${kmText} by road, one way${facilityKm.rough ? " (rough)" : ""}`}
                      >
                        <div className="flex items-center">
                          <span className={cn("h-2.5 w-2.5 shrink-0 rounded-full border-2 bg-background-primary-default", facilityKm.rough ? "border-warning-text" : "border-success-text")} />
                          <span className={cn("mx-1 h-0 flex-1 border-t-2 border-dotted", facilityKm.rough ? "border-warning-border-strong" : "border-success-border-strong")} />
                          <span className={cn(
                            "shrink-0 rounded-full border bg-background-primary-default px-2.5 py-0.5 text-caption-1-semibold tabular-nums shadow-sm",
                            facilityKm.rough ? "border-warning-border text-warning-text" : "border-success-border text-success-text",
                          )}>
                            {facilityKm.rough ? `≈ ${kmText}` : kmText}
                          </span>
                          <span className={cn("mx-1 h-0 flex-1 border-t-2 border-dotted", facilityKm.rough ? "border-warning-border-strong" : "border-success-border-strong")} />
                          <MapPin className={cn("h-4 w-4 shrink-0", facilityKm.rough ? "text-warning-text" : "text-success-text")} />
                        </div>
                        <div className="flex items-baseline justify-between gap-4 text-caption-1-semibold text-text-primary">
                          <span className="min-w-0 truncate" title={from}>{from}</span>
                          <span className="min-w-0 truncate text-right" title={to}>{to}</span>
                        </div>
                      </div>
                    ))}
                    {!isRoundTrip(form.tripCategory) && (
                      <span className="mt-1.5 flex items-center gap-1.5 text-xs text-text-secondary">
                        <Info className="h-3.5 w-3.5 shrink-0" /> Distance is calculated one way.
                      </span>
                    )}
                    {facilityKm.rough && (
                      <span className="mt-1.5 flex items-center gap-1.5 text-xs text-warning-text">
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0" /> Rough: a place on this route wasn&apos;t found exactly. Check the km, or pin the route on Our Customers{facilityKm.source === "recalculated" && saveRouteKm ? " (so Our Customers wasn’t updated)" : ""}.
                      </span>
                    )}
                    {facilityKm.saved && (
                      <span className="mt-1.5 flex items-center gap-1.5 text-xs text-success-text">
                        <Check className="h-3.5 w-3.5 shrink-0" /> Saved to this route in Our Customers.
                      </span>
                    )}
                    {!matches && (
                      <button
                        type="button"
                        onClick={() => { autoKm.current = km; setForm((prev) => ({ ...prev, approxKm: km, approxKmSource: facilityKm.source })); }}
                        className={cn("mt-1.5 self-start text-xs font-semibold underline-offset-2 hover:underline", facilityKm.rough ? "text-warning-text" : "text-success-text")}
                      >
                        Use {(Number(km) * (isRoundTrip(form.tripCategory) ? 2 : 1)).toLocaleString("en-IN")} km{inBox !== null ? ` instead of ${(inBox * (isRoundTrip(form.tripCategory) ? 2 : 1)).toLocaleString("en-IN")}` : ""}
                      </button>
                    )}
                  </>
                );
              })() : facilityKm?.status === "note" ? (
                <span className="mt-1.5 flex items-center gap-1.5 text-xs text-text-tertiary">
                  <Info className="h-3.5 w-3.5 shrink-0" /> {facilityKm.text}
                </span>
              ) : routeKmOn && !form.useYardCfs ? null : (
                <span className="mt-1.5 text-xs text-text-tertiary">
                  {form.useYardCfs
                    ? "Fills in from the CFS / yard map pins."
                    : form.useCustomRoute || isShifting || isReturnTrip
                      ? "Type it, or Calculate it from the Origin and Destination."
                      : "Fills in from the customer\u2019s route."} Baseline for the ±10% km check.
                </span>
              )}
              {/* No route card: Calculate from the typed places, for this trip only. */}
              {typedKmOn && (
                <button
                  type="button"
                  onClick={recalcTypedKm}
                  disabled={facilityKm?.status === "loading"}
                  className="mt-2 flex h-8 items-center gap-1.5 self-start rounded-lg border border-accent-border bg-accent-surface px-3 text-caption-1-semibold text-accent-text transition-colors hover:bg-accent-surface-strong disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {facilityKm?.status === "loading" ? <Loader2 className="h-4 w-4 animate-spin" /> : <MapPin className="h-4 w-4" />}
                  {form.approxKm ? "Recalculate" : "Calculate"}
                </button>
              )}
              {/* Where this trip's km came from — saved with the trip, shown on the Booking Sheet. */}
              {form.approxKm
                ? approxKmNote(form.approxKmSource, form.approxKmBy || user?.name) && (
                  <span className="mt-1.5 flex items-center gap-1.5 text-xs text-text-secondary">
                    <Info className="h-3.5 w-3.5 shrink-0" /> {approxKmNote(form.approxKmSource, form.approxKmBy || user?.name)}
                  </span>
                )
                : routeKmOn && !form.useYardCfs && !(savedRouteKm > 0) && facilityKm?.status !== "loading" && (
                  <span className="mt-1.5 flex items-center gap-1.5 text-xs text-warning-text">
                    <Info className="h-3.5 w-3.5 shrink-0" /> No km saved for this route in Our Customers.
                  </span>
                )}
              {/* Calculate / Recalculate from the map, for this trip — and Our Customers when ticked. */}
              {routeKmOn && !form.useYardCfs && (
                <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2">
                  <button
                    type="button"
                    onClick={recalcRouteKm}
                    disabled={facilityKm?.status === "loading"}
                    className="flex h-8 items-center gap-1.5 rounded-lg border border-accent-border bg-accent-surface px-3 text-caption-1-semibold text-accent-text transition-colors hover:bg-accent-surface-strong disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {facilityKm?.status === "loading" ? <Loader2 className="h-4 w-4 animate-spin" /> : <MapPin className="h-4 w-4" />}
                    {savedRouteKm > 0 || form.approxKm ? "Recalculate" : "Calculate"}
                  </button>
                  {canManage && (
                    <label className="flex cursor-pointer items-center gap-2 text-xs text-text-secondary">
                      <input
                        type="checkbox"
                        checked={saveRouteKm}
                        onChange={(e) => setSaveRouteKm(e.target.checked)}
                        className="h-4 w-4 rounded border-border-button-default accent-accent-solid"
                      />
                      Also update Our Customers
                    </label>
                  )}
                </div>
              )}
              {Number(form.approxKm) > IMPLAUSIBLE_APPROX_KM && (
                <p className="mt-1 text-xs text-danger-text">
                  {Number(form.approxKm).toLocaleString("en-IN")} km looks unusually high for a single trip — please double-check this wasn&apos;t entered by mistake.
                </p>
              )}
            </Field>


            {/* The trip this one comes after. The EMPTY RUN (that trip's drop -> this pickup) is
                the big line: it's what this link adds. That trip's own run is small and faded -
                it's done and on its own sheet (2026-12-07: the old card showed it big, and read
                as if Tuticorin -> Salem were being counted again). Choices stay in Route Information. */}
            {linkable && form.returnOfTripId ? (
              (() => {
                const outOrigin = form.returnOfOrigin || (returnCand?.tripDbId === form.returnOfTripId ? returnCand.origin : "");
                const outDest = form.returnOfDestination || (returnCand?.tripDbId === form.returnOfTripId ? returnCand.destination : "");
                const code = form.returnOfTripCode || "Last trip";
                const pickup = (form.origin || "").trim();
                // Via base: the journey's start when closing one (not the Return Load's own origin).
                const via = form.emptyKmSource !== "via_base" ? ""
                  : closesJourney ? (afterOut?.status === "ok" ? afterOut.start : returnCand?.journeyBase || "base") : outOrigin;
                const km = form.emptyKmBefore !== "" && form.emptyKmBefore != null && Number.isFinite(Number(form.emptyKmBefore))
                  ? Math.round(Number(form.emptyKmBefore)) : null;
                const measuring = (!isReturnTrip ? afterOut : emptyRun)?.status === "loading";
                const headCode = closesJourney && returnCand?.tripDbId === form.returnOfTripId ? returnCand.journeyHead : null;
                const kmText = !pickup ? "Fill in the Origin Location"
                  : measuring ? "Measuring…"
                    : km != null ? (km === 0 ? "0 km · same place" : `${km.toLocaleString("en-IN")} km`)
                      : !isReturnTrip && afterOut?.status === "ok" && afterOut.kind === "choose" ? "Pick the way in Route Information"
                        : "Type the km in Route Information";
                const prevKind = form.returnOfCategory === "RETURN TRIP" ? "Return Load" : "Import trip";
                return (
                  <div className="flex items-start gap-4 rounded-xl border border-success-border bg-success-surface px-4 py-3 sm:col-span-2">
                    <span className="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-success-border bg-background-primary-default">
                      <CheckCircle2 className="h-5 w-5 text-success-text" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-caption-1-semibold uppercase tracking-wide text-success-text">
                          {closesJourney ? "Closes the journey after" : isOutstationTrip || afterImport ? "Comes after" : "Return Load attached to"}
                        </span>
                        <span className="rounded-md border border-success-border bg-background-primary-default px-2 py-0.5 text-caption-1-semibold tabular-nums text-text-primary">
                          {code}
                        </span>
                        <span className="rounded-full bg-background-primary-default px-2 py-0.5 text-caption-1-medium text-text-secondary">
                          {closesJourney ? `Return Load · ${headCode ? `${headCode}'s journey` : "journey"} still open` : `${prevKind}${isOutstationTrip || afterImport ? " · no Return Load" : ""}`}
                        </span>
                      </div>
                      {/* That trip's own run: done, on its own sheet - small and faded. */}
                      {(outOrigin || outDest) && (
                        <div className="mt-2 flex items-center gap-2 text-xs text-text-tertiary">
                          <span className="w-24 shrink-0">Its trip (done)</span>
                          <span className="min-w-0 max-w-[35%] truncate" title={outOrigin}>{outOrigin || "?"}</span>
                          <span className="h-0 min-w-6 flex-1 border-t border-separator-border" />
                          <span className="min-w-0 max-w-[35%] truncate" title={outDest}>{outDest || "?"}</span>
                        </div>
                      )}
                      {/* The empty run this link adds: its drop -> (base ->) this pickup. */}
                      <div className="mt-2 flex items-center gap-2">
                        <span className="w-24 shrink-0 text-caption-1-semibold uppercase tracking-wide text-success-text">Empty run</span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center">
                            <span className="h-2.5 w-2.5 shrink-0 rounded-full border-2 border-success-text bg-background-primary-default" />
                            <span className="mx-1 h-0 flex-1 border-t-2 border-dashed border-success-border-strong" />
                            <span className={cn(
                              "shrink-0 rounded-full border bg-background-primary-default px-2.5 py-0.5 text-caption-1-semibold tabular-nums shadow-sm",
                              km != null && pickup && !measuring ? "border-success-border text-success-text" : "border-separator-border text-text-tertiary",
                            )}>
                              {kmText}
                            </span>
                            <span className="mx-1 h-0 flex-1 border-t-2 border-dashed border-success-border-strong" />
                            <MapPin className="h-4 w-4 shrink-0 text-success-text" />
                          </div>
                          <div className="mt-1 flex items-baseline justify-between gap-4 text-body-semibold text-text-primary">
                            <span className="min-w-0 truncate" title={outDest}>{outDest || "?"}</span>
                            {via && <span className="min-w-0 truncate text-caption-1-medium text-text-secondary" title={via}>via {via}</span>}
                            <span className="min-w-0 truncate text-right" title={pickup || undefined}>
                              {pickup || <span className="text-text-tertiary">this pickup</span>}
                            </span>
                          </div>
                        </div>
                      </div>
                      {/* The km: measured / picked / typed (was the "Empty run before this trip" field). */}
                      <div className="mt-3 flex flex-col rounded-lg border border-success-border bg-background-primary-default/70 p-3">
                        {!isReturnTrip ? (
                          <>
                {afterOut?.status === "loading" ? (
                  <span className="mb-2 flex items-center gap-1.5 text-xs text-text-tertiary">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" /> Working out the empty run…
                  </span>
                ) : afterOut?.status === "note" ? (
                  <span className="mb-2 flex items-center gap-1.5 text-xs text-text-tertiary">
                    <Info className="h-3.5 w-3.5 shrink-0" /> {afterOut.text}
                  </span>
                ) : afterOut?.status === "ok" && afterOut.kind === "choose" ? (
                  <div className="mb-2 flex flex-col gap-2">
                    <p className="text-xs text-text-secondary">
                      {afterOut.code} ended at <b>{afterOut.drop}</b>. How did the truck reach <b>{afterOut.pickup}</b>?
                    </p>
                    {([
                      { src: "direct" as const, km: afterOut.direct, title: `Straight from ${afterOut.drop}`, sub: `${afterOut.drop} \u2192 ${afterOut.pickup}` },
                      { src: "via_base" as const, km: afterOut.via, title: `Back to ${afterOut.start} first, then to ${afterOut.pickup}`,
                        sub: `${afterOut.back.toLocaleString("en-IN")} + ${afterOut.onward.toLocaleString("en-IN")} km` },
                    ]).map((o) => {
                      const on = form.emptyKmSource === o.src;
                      return (
                        <button
                          key={o.src}
                          type="button"
                          onClick={() => setForm((prev) => ({ ...prev, emptyKmBefore: String(o.km), emptyKmSource: o.src, emptyKmBy: "" }))}
                          className={cn(
                            "flex items-center gap-3 rounded-lg border px-3 py-2 text-left transition-colors",
                            on ? "border-accent-border-strong bg-accent-surface" : "border-separator-border bg-background-primary-default hover:bg-fill-2",
                          )}
                        >
                          <span className={cn("flex h-4 w-4 shrink-0 items-center justify-center rounded-full border-2", on ? "border-accent-solid" : "border-border-button-default")}>
                            {on && <span className="h-2 w-2 rounded-full bg-accent-solid" />}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block text-caption-1-semibold text-text-primary">{o.title}</span>
                            <span className="block text-xs text-text-tertiary">{o.sub}</span>
                          </span>
                          <span className="shrink-0 text-caption-1-semibold tabular-nums text-text-primary">{afterOut.sure ? "" : "\u2248 "}{o.km.toLocaleString("en-IN")} km</span>
                        </button>
                      );
                    })}
                  </div>
                ) : afterOut?.status === "ok" ? (
                  <span className="mb-2 flex items-center gap-1.5 text-xs text-success-text">
                    <MapPin className="h-3.5 w-3.5 shrink-0" />
                    {afterOut.kind === "same"
                      ? `0 km, picks up where ${afterOut.code} dropped.`
                      : `Back to ${afterOut.start} empty after ${afterOut.code}: ${afterOut.km.toLocaleString("en-IN")} km (${afterOut.drop} \u2192 ${afterOut.start}).`}
                  </span>
                ) : null}
                <div className="relative max-w-[220px]">
                  <DecimalInput
                    type="number"
                    min="0"
                    step="1"
                    value={form.emptyKmBefore ?? ""}
                    onChange={(e) => setForm((prev) => ({ ...prev, emptyKmBefore: e.target.value, emptyKmSource: "typed", emptyKmBy: user?.name ?? "" }))}
                    onWheel={(e) => e.currentTarget.blur()}
                    className={`${inputClass} pr-12`}
                    placeholder="0"
                  />
                  <span className="pointer-events-none absolute inset-y-0 right-4 flex items-center text-body-medium text-text-tertiary">km</span>
                </div>
                {form.emptyKmBefore !== "" && form.emptyKmBefore != null && emptyKmNote(form.emptyKmSource, form.emptyKmBy || user?.name) && (
                  <span className="mt-1.5 flex items-center gap-1.5 text-xs text-text-secondary">
                    <Info className="h-3.5 w-3.5 shrink-0" /> {emptyKmNote(form.emptyKmSource, form.emptyKmBy || user?.name)}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => { void measureAfterOutstation(true); }}
                  disabled={afterOut?.status === "loading"}
                  className="mt-2 flex h-8 items-center gap-1.5 self-start rounded-lg border border-accent-border bg-accent-surface px-3 text-caption-1-semibold text-accent-text transition-colors hover:bg-accent-surface-strong disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {afterOut?.status === "loading" ? <Loader2 className="h-4 w-4 animate-spin" /> : <MapPin className="h-4 w-4" />}
                  Recalculate
                </button>
                          </>
                        ) : (
                          <>
                <div className="relative max-w-[220px]">
                  <DecimalInput
                    type="number"
                    min="0"
                    step="1"
                    value={form.emptyKmBefore ?? ""}
                    onChange={(e) => setForm((prev) => ({ ...prev, emptyKmBefore: e.target.value, emptyKmSource: "typed", emptyKmBy: user?.name ?? "" }))}
                    onWheel={(e) => e.currentTarget.blur()}
                    className={`${inputClass} pr-12`}
                    placeholder="0"
                  />
                  <span className="pointer-events-none absolute inset-y-0 right-4 flex items-center text-body-medium text-text-tertiary">km</span>
                </div>
                {emptyRun?.status === "loading" ? (
                  <span className="mt-1.5 flex items-center gap-1.5 text-xs text-text-tertiary">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" /> Measuring the empty run…
                  </span>
                ) : emptyRun?.status === "ok" ? (
                  <span className={cn("mt-1.5 flex items-center gap-1.5 text-xs", emptyRun.sure ? "text-success-text" : "text-warning-text")}>
                    <MapPin className="h-3.5 w-3.5 shrink-0" />
                    {emptyRun.same
                      ? `0 km, picks up where ${form.returnOfTripCode || "that trip"} dropped.`
                      : `Empty run from ${form.returnOfTripCode || "that trip"}\u2019s drop (${emptyRun.from}) to this pickup (${emptyRun.to}): ${emptyRun.sure ? "" : "\u2248 "}${Math.round(emptyRun.km).toLocaleString("en-IN")} km.`}
                  </span>
                ) : emptyRun?.status === "note" ? (
                  <span className="mt-1.5 flex items-center gap-1.5 text-xs text-text-tertiary">
                    <Info className="h-3.5 w-3.5 shrink-0" /> {emptyRun.text}
                  </span>
                ) : null}
                {emptyRun?.status === "ok" && !emptyRun.sure && (
                  <span className="mt-1 flex items-center gap-1.5 text-xs text-warning-text">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" /> Rough: a place wasn&apos;t found exactly. Check the km.
                  </span>
                )}
                {form.emptyKmBefore !== "" && form.emptyKmBefore != null && emptyKmNote(form.emptyKmSource, form.emptyKmBy || user?.name) && (
                  <span className="mt-1.5 flex items-center gap-1.5 text-xs text-text-secondary">
                    <Info className="h-3.5 w-3.5 shrink-0" /> {emptyKmNote(form.emptyKmSource, form.emptyKmBy || user?.name)}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => { void measureEmptyRun(true); }}
                  disabled={emptyRun?.status === "loading"}
                  className="mt-2 flex h-8 items-center gap-1.5 self-start rounded-lg border border-accent-border bg-accent-surface px-3 text-caption-1-semibold text-accent-text transition-colors hover:bg-accent-surface-strong disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {emptyRun?.status === "loading" ? <Loader2 className="h-4 w-4 animate-spin" /> : <MapPin className="h-4 w-4" />}
                  {form.emptyKmBefore !== "" && form.emptyKmBefore != null ? "Recalculate" : "Calculate"}
                </button>
                          </>
                        )}
                      </div>
                      <p className="mt-1.5 text-xs text-text-tertiary">
                        Empty running (no load, no customer) from where {code}{" "}dropped to this trip&apos;s pickup.
                        {closesJourney && <> It closes {headCode ? <b>{headCode}</b> : "that"}&apos;s journey: these km go on {headCode ?? "its Import trip"}&apos;s trip sheet, not this trip&apos;s.</>}
                      </p>
                      {(() => {
                        const sel = returnOpts.find((o) => o.tripDbId === form.returnOfTripId)
                          ?? (returnCand?.tripDbId === form.returnOfTripId ? returnCand : null);
                        if (!sel || !isReturnTrip) return null;
                        return (
                          <>
                            {sel.replacesCode && (
                              <p className="mt-1 text-xs text-text-secondary">
                                Replaces the &quot;no Return Load&quot; saved when <b>{sel.replacesCode}</b> was booked; {sel.replacesCode} becomes the truck&apos;s next trip.
                                {sel.adminOnly && <> {sel.tripCode}&apos;s trip sheet is already in: fix its End KM so it covers this Return Load.</>}
                              </p>
                            )}
                            {sel.warning && (
                              <p className="mt-1 flex items-start gap-1 text-xs text-warning-text">
                                <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0" /> {sel.warning}
                              </p>
                            )}
                          </>
                        );
                      })()}
                    </div>
                    <button
                      type="button"
                      onClick={() => { void askDetach(); }}
                      className="flex h-8 shrink-0 items-center gap-1 rounded-lg border border-separator-border bg-background-primary-default px-3 text-caption-1-semibold text-text-secondary transition-colors hover:border-danger-border hover:text-danger-text"
                    >
                      <X className="h-3.5 w-3.5" /> Detach
                    </button>
                  </div>
                );
              })()
            ) : !isReturnTrip && returnCand?.journeyOpen ? (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warning-border bg-warning-surface px-4 py-3 sm:col-span-2">
                <div className="flex min-w-0 items-start gap-2.5">
                  <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-warning-text" />
                  <p className="text-xs text-text-secondary">
                    <b>{returnCand.journeyHead || "The last"}&apos;s journey is still open.</b> Its Return Load <b>{returnCand.tripCode}</b> ({returnCand.origin || "?"} → {returnCand.destination || "?"})
                    ended at {returnCand.destination || "?"}, not back at {returnCand.journeyBase || "base"}. This trip can&apos;t be saved until it closes that journey.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => { void askCloseJourney(returnCand); }}
                  className="flex h-8 items-center gap-1.5 rounded-lg border border-warning-border bg-background-primary-default px-3 text-caption-1-semibold text-warning-text transition-colors hover:bg-warning-surface-strong"
                >
                  <Check className="h-4 w-4" /> Close it with this trip
                </button>
              </div>
            ) : !isReturnTrip && returnCand && takesReturn(returnCand.category) ? (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warning-border bg-warning-surface px-4 py-3 sm:col-span-2">
                <div className="flex min-w-0 items-start gap-2.5">
                  <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-warning-text" />
                  <p className="text-xs text-text-secondary">
                    This truck&apos;s last trip <b>{returnCand.tripCode}</b> ({returnCand.origin || "?"} → {returnCand.destination || "?"}) has no Return Load.
                    Book its Return Load first, or confirm the truck came back empty.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => { void askNoReturn(returnCand); }}
                  className="flex h-8 items-center gap-1.5 rounded-lg border border-warning-border bg-background-primary-default px-3 text-caption-1-semibold text-warning-text transition-colors hover:bg-warning-surface-strong"
                >
                  <Check className="h-4 w-4" /> Confirm no Return Load
                </button>
              </div>
            ) : isReturnTrip && returnCand ? (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-separator-border bg-fill-1 px-4 py-3 sm:col-span-2">
                <div className="flex min-w-0 items-start gap-2.5">
                  <Info className="mt-0.5 h-5 w-5 shrink-0 text-text-tertiary" />
                  <p className="text-xs text-text-secondary">
                    Not attached. {returnCand.replacesCode ? <>This truck&apos;s trip just before this date is</> : <>This truck&apos;s last trip is</>} <b>{returnCand.tripCode}</b> ({returnCand.origin || "?"} → {returnCand.destination || "?"}).
                    {returnCand.replacesCode && <> It was marked &quot;no Return Load&quot; when {returnCand.replacesCode} was booked.</>}
                    {returnCand.adminOnly && !isAdmin && <> Its trip sheet is already in: only an Admin can attach a Return Load to it now.</>}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={returnCand.adminOnly && !isAdmin}
                  onClick={() => { void pickReturn(returnCand); }}
                  className="flex h-8 items-center gap-1.5 rounded-lg border border-accent-border bg-accent-surface px-3 text-caption-1-semibold text-accent-text transition-colors hover:bg-accent-surface-strong"
                >
                  <TruckIcon className="h-4 w-4" /> Attach
                </button>
              </div>
            ) : null}
            {isReturnTrip && returnOpts.length > 0 && (returnOpts.length > 1 || !form.returnOfTripId) && (
              <Field label={form.returnOfTripId ? "Or pick another trip of this truck" : "Comes back after"} className="sm:col-span-2">
                <GlassSelect
                  value={form.returnOfTripId ?? ""}
                  onChange={(val) => {
                    const c = returnOpts.find((o) => o.tripDbId === val);
                    if (c) void pickReturn(c);
                  }}
                  placeholder="Pick the trip this Return Load comes back after"
                  options={returnOpts.map((o) => ({
                    value: o.tripDbId,
                    label: `${o.tripCode} · ${o.origin || "?"} → ${o.destination || "?"}${o.date ? ` · ${o.date.split("-").reverse().join("/")}` : ""}`
                      + (o.replacesCode ? ` · marked no Return Load` : "")
                      + (o.adminOnly ? " · sheet in (Admin)" : "")
                      + (o.suggested ? " · just before this date" : "")
                      + (o.warning ? " · check the dates" : ""),
                  }))}
                />
              </Field>
            )}

          </div>
        </section>

        {/* Shipping Information */}
        <section className="flex flex-col gap-5">
          <p className={sectionHeadingClass}>Shipping Information</p>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
            <Field label="Shipping Line">
              <GlassCombobox
                value={form.shippingLine}
                onChange={(val) => update("shippingLine", val)}
                options={shippingLines.map((s) => ({ value: s, label: s }))}
                placeholder="Enter or select shipping line"
              />
            </Field>

            <Field label="Vessel Name">
              <input
                type="text"
                value={form.vesselName}
                onChange={(e) => update("vesselName", e.target.value)}
                className={inputClass}
                placeholder="Enter vessel name"
              />
            </Field>

            <Field label="Release Order Reference">
              <input
                type="text"
                value={form.releaseOrderReference}
                onChange={(e) => update("releaseOrderReference", e.target.value)}
                className={inputClass}
                placeholder="Enter release order reference"
              />
            </Field>
          </div>
        </section>

        {/* Payment & Advances */}
        <section className="flex flex-col gap-5">
          <p className={sectionHeadingClass}>Payment &amp; Advances</p>
          {isShifting && (
            <Field label="Is Billing Applicable?" group>
              <div className="relative flex w-fit rounded-full border border-separator-border bg-fill-2 p-1">
                <span
                  className={`absolute top-1 bottom-1 left-1 w-20 rounded-full bg-background-primary-default shadow-sm transition-transform duration-200 ease-out ${
                    form.isBillingApplicable ? "translate-x-20" : "translate-x-0"
                  }`}
                />
                {(["No", "Yes"] as const).map((label) => {
                  const value = label === "Yes";
                  const active = form.isBillingApplicable === value;
                  return (
                    <button
                      key={label}
                      type="button"
                      onClick={() => update("isBillingApplicable", value)}
                      className={`relative z-10 w-20 rounded-full py-1.5 text-body-semibold transition-colors focus:outline-none ${
                        active ? "text-accent-text" : "text-text-secondary"
                      }`}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
              <span className="mt-1 text-xs text-text-secondary">
                Shifting trips are internal vehicle relocations and aren&rsquo;t billed to a customer or
                consignee by default — set to &ldquo;Yes&rdquo; only if this specific shifting trip should be billed.
              </span>
            </Field>
          )}
          {isShifting && !form.isBillingApplicable && (
            <div className="flex items-start gap-2 rounded-lg border border-warning-border bg-warning-surface px-4 py-3">
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-warning-text" />
              <p className="text-sm text-warning-text-strong">
                <span className="font-semibold">Billing not applicable for this Shifting trip</span> — all billing fields are locked. Set &ldquo;Is Billing Applicable?&rdquo; above to &ldquo;Yes&rdquo; to unlock them.
              </p>
            </div>
          )}
          {(() => {
            const locked = (isShifting && !form.isBillingApplicable) || isSelf;
            return (
              <div className={`grid grid-cols-1 gap-5 sm:grid-cols-2 ${locked ? "pointer-events-none opacity-50" : ""}`}>
                <Field label="Bill To" required={!locked}>
                  <GlassSelect
                    value={form.billTo}
                    onChange={(val) => {
                      const newBillTo = val as Trip["billTo"];
                      setForm((prev) => ({
                        ...prev,
                        billTo: newBillTo,
                        ...(newBillTo === "SELF/CGI" ? { paymentType: "Credit" } : {}),
                      }));
                    }}
                    disabled={locked}
                    options={[
                      { value: "", label: isSelf ? "Not applicable (Self customer)" : "Select bill to" },
                      ...BILL_TO_OPTIONS.map(o => ({ value: o, label: o }))
                    ]}
                  />
                </Field>

                <Field label="Customer Cash Advance (₹)" required={!locked}>
                  <DecimalInput type="number"
                    min="0"
                    value={form.customerCashAdvance}
                    onChange={(e) => update("customerCashAdvance", e.target.value)}
                    onWheel={(e) => e.currentTarget.blur()}
                    readOnly={locked}
                    className={`${inputClass} ${locked ? "cursor-not-allowed bg-fill-1 text-text-tertiary" : ""}`}
                    placeholder="Enter cash advance amount"
                  />
                </Field>

                <Field label="Customer Fuel Advance (₹)" required={!locked}>
                  <DecimalInput type="number"
                    min="0"
                    value={form.customerFuelAdvanceAmount}
                    onChange={(e) => update("customerFuelAdvanceAmount", e.target.value)}
                    onWheel={(e) => e.currentTarget.blur()}
                    readOnly={locked}
                    className={`${inputClass} ${locked ? "cursor-not-allowed bg-fill-1 text-text-tertiary" : ""}`}
                    placeholder="Enter fuel advance amount"
                  />
                </Field>

                <Field label="Customer Fuel Advance (Litres)" required={!locked}>
                  <DecimalInput type="number"
                    min="0"
                    value={form.customerFuelAdvanceLitres}
                    onChange={(e) => update("customerFuelAdvanceLitres", e.target.value)}
                    onWheel={(e) => e.currentTarget.blur()}
                    readOnly={locked}
                    className={`${inputClass} ${locked ? "cursor-not-allowed bg-fill-1 text-text-tertiary" : ""}`}
                    placeholder="Enter fuel advance litres"
                  />
                </Field>
              </div>
            );
          })()}
        </section>

        {/* Driver Compensation */}
        <section className="flex flex-col gap-5">
          <p className={sectionHeadingClass}>Driver Compensation</p>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
            <Field label="Driver Compensation Type" required>
              <GlassSelect
                value={form.driverCompensationType}
                onChange={handleCompensationTypeChange}
                disabled={isReturnTrip}
                options={[
                  { value: "", label: "Select compensation type" },
                  // Custom Input: no saved route hire for Normal's % to work from, so
                  // Normal is hidden (an old trip already on Normal still shows it).
                  ...COMPENSATION_TYPE_OPTIONS
                    .filter(opt => !(customInput && opt === "Normal" && form.driverCompensationType !== "Normal"))
                    .map(opt => ({ value: opt, label: opt })),
                ]}
              />
              {isReturnTrip ? (
                <span className="mt-1 text-xs text-accent-text">Fixed for Return Load</span>
              ) : customInput ? (
                <span className="mt-1 text-xs text-text-tertiary">Normal isn{"’"}t available with Custom Input (no saved route hire).</span>
              ) : null}
            </Field>

            {isReturnTrip && (
              <Field label="Is Batta Applicable" group>
                <div className="relative flex w-fit rounded-full border border-separator-border bg-fill-2 p-1">
                  <span
                    className={`absolute top-1 bottom-1 left-1 w-20 rounded-full bg-background-primary-default shadow-sm transition-transform duration-200 ease-out ${
                      form.isBattaApplicable ? "translate-x-20" : "translate-x-0"
                    }`}
                  />
                  {(["No", "Yes"] as const).map((label) => {
                    const value = label === "Yes";
                    const active = form.isBattaApplicable === value;
                    return (
                      <button
                        key={label}
                        type="button"
                        onClick={() => update("isBattaApplicable", value)}
                        className={`relative z-10 w-20 rounded-full py-1.5 text-body-semibold transition-colors focus:outline-none ${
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

            <Field label="Driver Advance Payment Method" required>
              <GlassCombobox
                required
                value={form.driverAdvancePaymentMethod}
                onChange={(val) => update("driverAdvancePaymentMethod", val as Trip["driverAdvancePaymentMethod"])}
                placeholder="Select or type payment method"
                options={DRIVER_ADVANCE_PAYMENT_METHOD_OPTIONS.map(opt => ({ value: opt, label: opt }))}
              />
            </Field>

            <Field label="Driver Advance (₹)">
              <DecimalInput type="number"
                min="0"
                value={form.driverAdvance}
                onChange={(e) => update("driverAdvance", e.target.value)}
                onWheel={(e) => e.currentTarget.blur()}
                className={inputClass}
                placeholder="Enter driver advance"
              />
              {/* What the driver typed on Start Trip in the driver app; red when it differs. */}
              <ReceivedAdvanceNote
                received={initialData?.driverReceivedAdvance}
                endAdvance={initialData?.driverEndAdvance}
                driverAdvance={form.driverAdvance}
                className="mt-1"
              />
            </Field>


            <Field label="Driver Batta Amount (₹)" required>
              <DecimalInput type="number"
                min="0"
                value={form.driverAdvanceAmount}
                onChange={(e) => update("driverAdvanceAmount", e.target.value)}
                onWheel={(e) => e.currentTarget.blur()}
                readOnly={isNormalComp || isDefaultComp}
                className={`${inputClass} ${(isNormalComp || isDefaultComp) ? "cursor-not-allowed bg-success-surface text-success-text-strong" : ""}`}
                placeholder={isNormalComp ? "Auto-calculated" : isDefaultComp ? "Fetched from Default Batta Management" : "Enter custom batta amount"}
              />
              {isReturnTrip && (
                <span className="mt-1 flex items-center gap-1 text-xs text-text-secondary">
                  <Info className="h-3 w-3 shrink-0" />
                  {form.isBattaApplicable
                    ? "Paid in salary: added to the driver’s Net Payable."
                    : "Already paid beforehand: recorded only, not added to Net Payable."}
                </span>
              )}
              {!isReturnTrip && isNormalComp && form.driverAdvanceAmount && (
                <span className="mt-1 flex items-center gap-1 text-xs text-success-text">
                  <Sparkles className="h-3 w-3" />
                  Auto-calculated: ₹{Number(form.driverAdvanceAmount).toLocaleString("en-IN")}
                  {compensationPct !== null && selectedTruckBranch
                    ? ` (${compensationPct}% of hire amount — ${selectedTruckBranch} branch)`
                    : " — assign a vehicle with a configured branch to auto-calculate"}
                </span>
              )}
              {!isReturnTrip && isNormalComp && !form.driverAdvanceAmount && (
                <span className="mt-1 flex items-center gap-1 text-xs text-warning-text">
                  <Info className="h-3 w-3" />
                  {!form.driverId
                    ? "Select a vehicle first"
                    : !selectedTruckBranch || compensationPct === null
                    ? `Branch "${selectedTruckBranch || "unknown"}" has no compensation % configured`
                    : "Enter hire amount below to auto-calculate"}
                </span>
              )}
              {!isReturnTrip && isDefaultComp && defaultBattaAmount !== null && (
                <span className="mt-1 flex items-center gap-1 text-xs text-accent-text">
                  <Sparkles className="h-3 w-3" />
                  Default rate — {selectedTruckBranch || "unknown branch"} / {form.tripCategory} / {form.containerSpecification}: ₹{Number(defaultBattaAmount).toLocaleString("en-IN")}
                </span>
              )}
              {!isReturnTrip && isDefaultComp && defaultBattaAmount === null && (
                <span className="mt-1 flex items-center gap-1 text-xs text-warning-text">
                  <Info className="h-3 w-3" />
                  {!form.driverId
                    ? "Select a vehicle first"
                    : !form.tripCategory || !form.containerSpecification
                    ? "Select a trip category and container type to look up the default rate"
                    : `No default batta configured for ${selectedTruckBranch || "this branch"} / ${form.tripCategory} / ${form.containerSpecification} — set one in Default Batta Management, or switch to Custom.`}
                </span>
              )}
            </Field>
          </div>
        </section>

        {/* Transport Cost Details */}
        <section className="flex flex-col gap-5">
          <p className={sectionHeadingClass}>Transport Cost Details</p>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
            <Field label="Hire Amount (₹)" required>
              <DecimalInput type="number"
                min="0"
                value={form.transportHireAmount}
                onChange={(e) => handleHireAmountChange(e.target.value)}
                onWheel={(e) => e.currentTarget.blur()}
                readOnly={
                  (!isReturnTrip && !isOpenLoad && !isShifting && !hireIsManual) ||
                  (isTonBased && !!(form.cargoWeight && form.ratePerTon))
                }
                className={`${inputClass} ${
                  (!isReturnTrip && !isOpenLoad && !isShifting && !hireIsManual) || (isTonBased && form.cargoWeight && form.ratePerTon)
                    ? "cursor-not-allowed bg-fill-1 text-text-secondary"
                    : ""
                }`}
                placeholder="Enter hire amount"
              />
              {!isReturnTrip && !isOpenLoad && !isShifting && !hireIsManual && (
                <span className="mt-1 flex items-center gap-1 text-xs text-text-tertiary">
                  <Info className="h-3 w-3" />
                  Hire amount is set from customer pricing and is locked. Only editable for Return, Shifting, and Open Load trips.
                </span>
              )}
              {hireIsManual && !isReturnTrip && !isOpenLoad && !isShifting && (
                <span className="mt-1 text-xs text-warning-text">
                  {form.useYardCfs && !form.useCustomRoute && !form.useCustomCustomer
                    ? "CFS / Yard trip — enter the hire amount"
                    : "Custom input — enter the hire amount manually"}
                </span>
              )}
              {isShifting && (
                <span className="mt-1 text-xs text-warning-text">Shifting trips — enter hire amount manually</span>
              )}
              {isTonBased && form.cargoWeight && form.ratePerTon && (
                <span className="mt-1 flex items-center gap-1 text-xs text-success-text">
                  <Sparkles className="h-3 w-3" />
                  Auto-calculated from Cargo Weight × Rate Per Ton
                </span>
              )}
              {isFixedHire && (
                <span className="mt-1 text-xs text-text-secondary">Fixed hire — enter the agreed amount directly</span>
              )}
            </Field>

            <Field label="Commission Amount (₹)">
              <div className="flex items-center gap-2">
                <DecimalInput type="number"
                  min="0"
                  value={form.transportCommissionAmount ?? ""}
                  onChange={(e) => update("transportCommissionAmount", e.target.value)}
                  onWheel={(e) => e.currentTarget.blur()}
                  className={inputClass}
                  placeholder="Enter commission amount"
                />
                {hasCommissionValue && (
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      title="This amount is correct"
                      onClick={() => {
                        setCommissionConfirmed("correct");
                        setCommissionConfirmedValue(form.transportCommissionAmount ?? "");
                      }}
                      className={`flex h-9 w-9 items-center justify-center rounded-lg border transition-colors ${
                        commissionConfirmedAndCurrent
                          ? "border-success-solid bg-success-solid text-on-solid"
                          : "border-separator-border bg-background-primary-default text-text-tertiary hover:border-success-border-strong hover:text-success-text"
                      }`}
                    >
                      <Check className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      title="This amount is wrong"
                      onClick={() => {
                        setCommissionConfirmed("wrong");
                        setCommissionConfirmedValue(form.transportCommissionAmount ?? "");
                      }}
                      className={`flex h-9 w-9 items-center justify-center rounded-lg border transition-colors ${
                        commissionStillFlaggedWrong
                          ? "border-danger-solid bg-danger-solid text-on-solid"
                          : "border-separator-border bg-background-primary-default text-text-tertiary hover:border-danger-border-strong hover:text-danger-text"
                      }`}
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                )}
              </div>
              {!hasCommissionValue ? (
                <span className="mt-1 flex items-center gap-1 text-xs text-text-tertiary">
                  <Info className="h-3 w-3" />
                  Fetched from customer pricing when a route is selected above. Edit to override.
                </span>
              ) : commissionConfirmedAndCurrent ? (
                <span className="mt-1 flex items-center gap-1 text-xs text-success-text">
                  <CheckCircle2 className="h-3 w-3" />
                  Confirmed correct.
                </span>
              ) : commissionStillFlaggedWrong ? (
                <span className="mt-1 flex items-center gap-1 text-xs text-danger-text">
                  <AlertTriangle className="h-3 w-3" />
                  Marked wrong — enter the correct amount to continue. The trip can&rsquo;t be assigned until this is fixed.
                </span>
              ) : commissionConfirmed === "wrong" ? (
                <span className="mt-1 flex items-center gap-1 text-xs text-success-text">
                  <CheckCircle2 className="h-3 w-3" />
                  Updated — thanks for correcting it.
                </span>
              ) : (
                <span className="mt-1 flex items-center gap-1 text-xs text-warning-text">
                  <AlertTriangle className="h-3 w-3" />
                  Confirm this amount is correct or flag it as wrong before assigning the trip.
                </span>
              )}
            </Field>

            <Field label="Hire Amount (excluding Commission Amount) (₹)">
              <input
                type="text"
                readOnly
                disabled
                value={hireExcludingCommission ? `₹${Number(hireExcludingCommission).toLocaleString("en-IN")}` : ""}
                placeholder="Auto-calculated"
                className={`${inputClass} cursor-not-allowed bg-fill-1 text-text-secondary`}
              />
              <span className="mt-1 flex items-center gap-1 text-xs text-text-tertiary">
                <Info className="h-3 w-3" />
                Hire Amount − Commission Amount
              </span>
            </Field>
          </div>
        </section>

        {/* Operational Notes */}
        <section className="flex flex-col gap-5">
          <p className={sectionHeadingClass}>Operational Notes</p>
          <div className="grid grid-cols-1 gap-5">
            <Field label="Internal Remarks">
              <textarea
                value={form.internalRemarks}
                onChange={(e) => update("internalRemarks", e.target.value)}
                className={`${inputClass} min-h-20 resize-y`}
                placeholder="Enter internal remarks"
              />
            </Field>

            <Field label="Booking Instructions">
              <textarea
                value={form.bookingInstructions}
                onChange={(e) => update("bookingInstructions", e.target.value)}
                className={`${inputClass} min-h-20 resize-y`}
                placeholder="Enter booking instructions"
              />
            </Field>
          </div>
        </section>

        <div className="mt-2 flex justify-end gap-3">
          <button
            type="button"
            onClick={() => { clearTripDraft(); onClose(); }}
            className="btn-interactive rounded-lg border border-separator-border px-4 py-2 text-body-medium text-text-primary transition duration-200 hover:bg-fill-2"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={assignableDrivers.length === 0 || !form.driverId || !commissionResolved}
            className="rounded-lg bg-accent-solid px-4 py-2 text-body-medium text-on-solid hover:bg-accent-solid-hover disabled:cursor-not-allowed disabled:bg-fill-4"
          >
            Assign Trip
          </button>
        </div>
      </form>

      <BranchChangeNoteDialog
        open={!!branchChangeNoteRequest}
        truckLabel={branchChangeNoteRequest ? `${branchChangeNoteRequest.truck.registrationNumber} (${branchChangeNoteRequest.truck.truckId})` : ""}
        fromBranch={branchChangeNoteRequest ? branchChangeNoteRequest.truck.branchRegisteredTo : ""}
        toBranch={branchChangeNoteRequest?.branchName || ""}
        onSubmit={submitVehicleBranchChange}
        onClose={cancelBranchChangeNoteRequest}
      />

      <CfsYardListDialog
        open={cfsYardDialog === "cfs"}
        onClose={() => setCfsYardDialog(null)}
        title="All CFS"
        icon={Building2}
        kind="CFS"
        onSetOrigin={(entry) => { pickPlace("origin", { name: entry.name, district: "", state: "TAMIL NADU", pincode: null, lat: entry.lat, lon: entry.lon, kind: "facility" }); setFacilityEnds((p) => ({ ...p, origin: entry })); setCfsYardDialog(null); }}
        onSetDestination={(entry) => { pickPlace("destination", { name: entry.name, district: "", state: "TAMIL NADU", pincode: null, lat: entry.lat, lon: entry.lon, kind: "facility" }); setFacilityEnds((p) => ({ ...p, destination: entry })); setCfsYardDialog(null); }}
      />
      <CfsYardListDialog
        open={cfsYardDialog === "yard"}
        onClose={() => setCfsYardDialog(null)}
        title="All Yard"
        icon={Warehouse}
        kind="YARD"
        onSetOrigin={(entry) => { pickPlace("origin", { name: entry.name, district: "", state: "TAMIL NADU", pincode: null, lat: entry.lat, lon: entry.lon, kind: "facility" }); setFacilityEnds((p) => ({ ...p, origin: entry })); setCfsYardDialog(null); }}
        onSetDestination={(entry) => { pickPlace("destination", { name: entry.name, district: "", state: "TAMIL NADU", pincode: null, lat: entry.lat, lon: entry.lon, kind: "facility" }); setFacilityEnds((p) => ({ ...p, destination: entry })); setCfsYardDialog(null); }}
      />
    </Dialog>
  );
}
