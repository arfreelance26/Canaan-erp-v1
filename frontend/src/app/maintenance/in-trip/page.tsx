"use client";

import { useEffect, useState } from "react";
import { RiSteering2Line as PageIcon, RiToolsLine as Wrench, RiTimeLine as Clock, RiCheckDoubleLine as CheckDouble, RiProhibitedLine as NoneIcon, RiCloseCircleLine as CancelIcon } from "@remixicon/react";
import { TripTable } from "@/components/trips/TripTable";
import { TripCategoryFilter, inTripCategory, type TripCategoryChoice } from "@/components/trips/TripCategoryFilter";
import { tripsApi, driversApi, trucksApi, customersApi, maintenanceRequestsApi, type InTripRepairStatus } from "@/lib/api";
import { cn } from "@/utils/cn";
import { tripMatchesSearch } from "@/lib/trip-search";
import type { Trip } from "@/types/trip";
import type { Driver } from "@/types/driver";
import type { Truck } from "@/types/truck";
import type { Customer } from "@/types/customer";
import { confirmAction, showError, showSuccess } from "@/lib/feedback";
import { useAutoRefresh } from "@/hooks/useAutoRefresh";
import { useWebSocketEvent } from "@/hooks/useWebSocketEvent";
import { PageSkeleton } from "@/components/ui/PageSkeleton";
import { PillSearch } from "@/components/ui/PillSearch";
import { InTripExpensesDialog } from "@/components/maintenance/InTripExpensesDialog";
import { HubEditHistoryButton } from "@/components/maintenance/HubEditHistory";
import { ResourceReportButton } from "@/components/reports/ResourceReportButton";
import { DateRangePill } from "@/components/ui/DateRangePill";
import { inDateRange } from "@/lib/format-date";

// Maintenance Hub → In Trip Maintenance (2026-12-09): every trip that's out or
// on its way — Assigned, Started … Completed — until its trip sheet is marked
// Received (Trip Reconciliation), so its in-trip repairs can be typed in. Listed
// like Assign Trips (TripTable). "Enter In-Trip Expenses" opens InTripExpensesDialog;
// "No In-Trip Expenses" answers it with nothing. At Sheet Received a trip never
// answered is sent for verification as "no expenses" by itself, so none slips through.
const onTheRoad = (t: Trip) => t.status !== "Cancelled" && !t.tripSheetReceived;

// Filters (2026-12-09). Pending: on the road, nothing sent yet. The other three
// follow the trip's in-trip state, sheet delivered or not (verification comes later).
type Filter = "pending" | "sent" | "approved" | "rejected";
const FILTERS: { key: Filter; label: string; badge: string }[] = [
  { key: "pending", label: "Pending", badge: "bg-accent-solid" },
  { key: "sent", label: "Sent for Verification", badge: "bg-warning-solid" },
  { key: "approved", label: "Approved", badge: "bg-success-solid" },
  { key: "rejected", label: "Rejected", badge: "bg-danger-solid" },
];
const SENT_STATE: Record<string, Filter> = { complete: "sent", verified: "approved", returned: "rejected" };
// A cancelled trip stays only if its in-trip expenses were entered (they're sent for
// verification when it's cancelled, 2026-12-09) — tagged "Cancelled trip".
function filterOf(t: Trip): Filter | null {
  const sent = t.inTripState ? SENT_STATE[t.inTripState] : undefined;
  if (t.status === "Cancelled") return sent ?? null;
  return sent ?? (onTheRoad(t) ? "pending" : null);
}

export default function InTripMaintenancePage() {
  const [trips, setTrips] = useState<Trip[]>([]);
  const [drivers, setDrivers] = useState<Driver[]>([]);
  const [trucks, setTrucks] = useState<Truck[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  // The period: filters this list and the View report alike (2026-12-10).
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [category, setCategory] = useState<TripCategoryChoice>("");
  const [refreshKey, setRefreshKey] = useState(0);
  const [entering, setEntering] = useState<Trip | null>(null);
  const [filter, setFilter] = useState<Filter>("pending");
  const [sendingNone, setSendingNone] = useState<string | null>(null);

  // Nothing was repaired on this trip: sent for verification with no expenses.
  async function sendNone(trip: Trip) {
    const { isConfirmed } = await confirmAction(
      `No in-trip expenses on ${trip.tripId}?`,
      "It's sent for verification with nothing entered. If Accounts know of a repair, they'll send it back for you to enter.",
      "Yes, nothing to enter",
    );
    if (!isConfirmed) return;
    setSendingNone(trip.id);
    try {
      await maintenanceRequestsApi.sendNoInTripExpenses(trip.id);
      showSuccess(`${trip.tripId} sent for verification with no in-trip expenses.`);
      setRefreshKey((k) => k + 1);
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Couldn't send it. Please try again.");
    } finally {
      setSendingNone(null);
    }
  }
  // From the bell ("Fix TRP-…'s in-trip repairs"): ?tab=rejected&search=TRP-….
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const tab = q.get("tab");
    if (tab && FILTERS.some((f) => f.key === tab)) setFilter(tab as Filter);
    if (q.get("search")) setSearch(q.get("search") ?? "");
  }, []);
  // Sent-back trips' in-trip status: the reason shown under the button.
  const [states, setStates] = useState<Record<string, InTripRepairStatus>>({});

  useEffect(() => {
    // allSettled: one failed source keeps its last-known data, as on Assign Trips.
    Promise.allSettled([tripsApi.list(), driversApi.list(), trucksApi.list(), customersApi.list()])
      .then(([t, d, tr, c]) => {
        const failed: string[] = [];
        if (t.status === "fulfilled") {
          setTrips(t.value);
          const ids = t.value.filter((x) => x.inTripState === "returned").map((x) => x.id);   // their reasons
          if (ids.length) {
            maintenanceRequestsApi.inTripStatus(ids)
              .then((st) => setStates(Object.fromEntries(st.map((x) => [x.tripId, x])))).catch(() => {});
          }
        } else failed.push("Trips");
        if (d.status === "fulfilled") setDrivers(d.value); else failed.push("Drivers");
        if (tr.status === "fulfilled") setTrucks(tr.value); else failed.push("Trucks");
        if (c.status === "fulfilled") setCustomers(c.value); else failed.push("Customers");
        if (failed.length > 0) showError(`Couldn't refresh ${failed.join(", ")} — showing last known data.`);
      })
      .finally(() => setLoading(false));
  }, [refreshKey]);
  useAutoRefresh(() => setRefreshKey((k) => k + 1), 5000);
  useWebSocketEvent("trip_created", () => setRefreshKey((k) => k + 1));
  useWebSocketEvent("trip_updated", () => setRefreshKey((k) => k + 1));

  // The period goes by the trip's scheduled date (else its assigned date), as the report does.
  const searched = trips.filter((t) => filterOf(t) !== null && tripMatchesSearch(t, search, trucks, drivers)
    && inDateRange(t.scheduledDate || t.assignedDate, from, to));
  const counts = Object.fromEntries(FILTERS.map((f) => [f.key, searched.filter((t) => filterOf(t) === f.key && inTripCategory(t, category)).length])) as Record<Filter, number>;
  const beforeCategory = searched.filter((t) => filterOf(t) === filter);
  const shown = beforeCategory.filter((t) => inTripCategory(t, category));

  if (loading) return <PageSkeleton hasButton={false} hasSearch columns={6} />;

  return (
    <div className="animate-stagger flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3.5">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-accent-border bg-accent-surface text-accent-text shadow-sm">
            <PageIcon className="h-5 w-5" />
          </span>
          <div>
            <h1 className="text-title-1-semibold tracking-tight text-text-primary">In Trip Maintenance</h1>
            <p className="mt-0.5 text-sm text-text-secondary">Trips on the road, until their trip sheet is received: enter repairs done during the trip</p>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-3">
          <HubEditHistoryButton page="in-trip" />
          <ResourceReportButton kind="hub_intrip" title="In Trip Maintenance Report" filename="In_Trip_Maintenance.xlsx" search={search} from={from} to={to} />
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <PillSearch placeholder="Search by truck no., driver, trip ID…" value={search} onChange={setSearch} />
          <DateRangePill from={from} to={to} onFromChange={setFrom} onToChange={setTo} />
          <TripCategoryFilter tour="trip-category-filter" trips={beforeCategory} value={category} onChange={setCategory} />
        </div>
        <div role="tablist" aria-label="Filter in-trip maintenance" className="flex flex-wrap items-center gap-1 rounded-xl border border-separator-border bg-fill-1 p-1">
          {FILTERS.map((f) => (
            <button key={f.key} type="button" role="tab" aria-selected={filter === f.key} onClick={() => setFilter(f.key)}
              className={cn("flex items-center rounded-lg px-3 py-1.5 text-caption-1-semibold transition-colors",
                filter === f.key ? "bg-background-primary-default text-text-primary shadow-sm" : "text-text-secondary hover:text-text-primary")}>
              {f.label}
              {counts[f.key] > 0 && (
                <span className={cn("ml-1.5 rounded-full px-1.5 py-px text-caption-2-semibold text-on-solid", f.badge)}>{counts[f.key]}</span>
              )}
            </button>
          ))}
        </div>
      </div>

      <TripTable
        trips={shown}
        drivers={drivers}
        trucks={trucks}
        customers={customers}
        emptyStateMessage={search || category ? "No trips match this search"
          : { pending: "No trips waiting for in-trip expenses", sent: "Nothing sent for verification", approved: "No approved in-trip expenses yet", rejected: "No rejected in-trip expenses" }[filter]}
        extraActions={(trip) => {
          const st = trip.inTripState;
          const none = !!trip.noInTripRepair;
          // A cancelled trip's expenses: the tag sits in front of whatever this row shows.
          const tag = trip.status === "Cancelled" && (
            <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-danger-border bg-danger-surface px-2 py-0.5 text-caption-2-semibold text-danger-text">
              <CancelIcon className="h-3 w-3" /> Cancelled trip
            </span>
          );
          // Saved and sent: waiting in Trip Verification, or verified — no more entries.
          if (st === "complete" || st === "verified") {
            const verified = st === "verified";
            return (
              <div className="flex flex-col items-start gap-1">
              {tag}
              <span className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1 text-caption-1-semibold ${verified ? "bg-success-surface-strong text-success-text" : "bg-warning-surface-strong text-warning-text"}`}>
                {verified ? <CheckDouble className="h-3.5 w-3.5" /> : <Clock className="h-3.5 w-3.5" />}
                {verified ? (none ? "Verified: no expenses" : "In-trip expenses verified") : (none ? "Sent: no expenses" : "Sent for verification")}
              </span>
              </div>
            );
          }
          return (
            <div className="flex flex-col items-start gap-1">
              {tag}
              {st === "returned" ? (
                // Sent back: fix what was entered (replaces it on the truck's record) and send again.
                <button type="button" onClick={() => setEntering(trip)} aria-label={`Fix the in-trip expenses of ${trip.tripId}`}
                  className="inline-flex items-center gap-1 whitespace-nowrap rounded-lg bg-danger-solid px-3 py-1.5 text-caption-1-semibold text-on-solid shadow-sm transition duration-150 hover:bg-danger-solid-hover">
                  <Wrench className="h-3.5 w-3.5" /> Fix In-Trip Expenses
                </button>
              ) : (
                <button type="button" onClick={() => setEntering(trip)} aria-label={`Enter in-trip expenses for ${trip.tripId}`}
                  className="inline-flex items-center gap-1 whitespace-nowrap rounded-lg bg-accent-solid px-3 py-1.5 text-caption-1-semibold text-on-solid shadow-sm transition duration-150 hover:bg-accent-solid-hover">
                  <Wrench className="h-3.5 w-3.5" /> Enter In-Trip Expenses
                </button>
              )}
              {(st === null || st === undefined || (st === "returned" && none)) && (
                <button type="button" onClick={() => void sendNone(trip)} disabled={sendingNone === trip.id}
                  className="inline-flex items-center gap-1 whitespace-nowrap rounded-lg border border-separator-border bg-background-primary-default px-3 py-1.5 text-caption-1-semibold text-text-secondary transition duration-150 hover:bg-fill-2 hover:text-text-primary disabled:opacity-50">
                  <NoneIcon className="h-3.5 w-3.5" /> {sendingNone === trip.id ? "Sending…" : "No In-Trip Expenses"}
                </button>
              )}
              {st === "returned" && (
                <span className="max-w-[220px] whitespace-normal text-[11px] text-danger-text">
                  Sent back{states[trip.id]?.returnReason ? `: ${states[trip.id]?.returnReason}` : ""}
                </span>
              )}
            </div>
          );
        }}
      />

      <InTripExpensesDialog trip={entering} truck={entering ? trucks.find((t) => t.truckId === entering.vehicleId) ?? null : null}
        fixReason={entering?.inTripState === "returned" ? states[entering.id]?.returnReason ?? "" : null}
        onClose={() => setEntering(null)} onSaved={() => { setEntering(null); setRefreshKey((k) => k + 1); }} />
    </div>
  );
}
