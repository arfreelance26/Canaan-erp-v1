"use client";

import { useEffect, useState } from "react";
import { TripTable } from "@/components/trips/TripTable";
import { DriverStartedNotice } from "@/components/trips/DriverStartedNotice";
import { tripsApi, driversApi, trucksApi, customersApi, deletionApprovalsApi } from "@/lib/api";
import { RiRouteLine as Route } from "@remixicon/react";
import { tripMatchesSearch, useGlobalSearchQuery } from "@/lib/trip-search";
import type { Trip } from "@/types/trip";
import type { Driver } from "@/types/driver";
import type { Truck } from "@/types/truck";
import type { Customer } from "@/types/customer";
import { useAutoRefresh } from "@/hooks/useAutoRefresh";
import { useWebSocketEvent } from "@/hooks/useWebSocketEvent";
import { PageSkeleton } from "@/components/ui/PageSkeleton";
import { showSuccess, showError, confirmAction } from "@/lib/feedback";
import { confirmJourneyBreak } from "@/lib/journey";
import { useAuth } from "@/context/AuthContext";
import { ReportViewButton } from "@/components/ui/ReportViewButton";
import type { ResourceReport } from "@/lib/resource-report-pdf";
import { TRIP_CATEGORY_LABEL } from "@/components/trips/TripCategoryTag";

import { PillSearch } from "@/components/ui/PillSearch";
import { TripCategoryFilter, inTripCategory, type TripCategoryChoice } from "@/components/trips/TripCategoryFilter";
import dynamic from "next/dynamic";

// Dialogs load on demand, after the page has drawn (next/dynamic).
const EditRequestDialog = dynamic(() => import("@/components/attendance/EditRequestDialog").then((m) => m.EditRequestDialog));
const CURRENT_STATUSES: Trip["status"][] = ["Started", "Loaded", "On-Transit", "Reached", "Unloaded"];

export default function CurrentTripsPage() {
  const { user } = useAuth();
  const isAdmin = user?.softwareDesignation === "Admin";
  const [allTrips, setAllTrips] = useState<Trip[]>([]);
  const [drivers, setDrivers] = useState<Driver[]>([]);
  const [trucks, setTrucks] = useState<Truck[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [category, setCategory] = useState<TripCategoryChoice>("");
  useGlobalSearchQuery(setSearchQuery);
  const [refreshKey, setRefreshKey] = useState(0);
  const [deleteRequestTrip, setDeleteRequestTrip] = useState<Trip | null>(null);

  useEffect(() => {
        Promise.all([tripsApi.list(), driversApi.list(), trucksApi.list(), customersApi.list()])
          .then(([t, d, tr, c]) => {
            setAllTrips(t);
            setDrivers(d);
            setTrucks(tr);
            setCustomers(c);
          })
          .catch(() => {}).finally(() => setLoading(false));
      }, [refreshKey]);
  useAutoRefresh(() => setRefreshKey(k => k + 1), 5000);

  useWebSocketEvent("trip_updated", () => setRefreshKey(k => k + 1));
  useWebSocketEvent("trip_closed", () => setRefreshKey(k => k + 1));

  const trips = allTrips.filter((trip) => CURRENT_STATUSES.includes(trip.status));
  const searched = trips.filter((t) => tripMatchesSearch(t, searchQuery, trucks, drivers));
  const filteredTrips = searched.filter((t) => inTripCategory(t, category));

  async function handleMarkCompleted(id: string) {
    try {
      const updated = await tripsApi.updateStatus(id, "Completed");
      setAllTrips((prev) => prev.map((trip) => (trip.id === id ? updated : trip)));
      showSuccess("Trip marked as completed.");
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to update trip status.");
    }
  }

  async function handleCancel(id: string) {
    if (!(await confirmJourneyBreak(id, "Cancel"))) return;
    const trip = allTrips.find((t) => t.id === id);
    const res = await confirmAction(
      "Cancel this trip?",
      `Trip ${trip?.tripId ?? ""} will be marked as Cancelled and its driver and truck freed.`,
      "Yes, cancel trip"
    );
    if (!res.isConfirmed) return;
    try {
      const updated = await tripsApi.cancel(id);
      setAllTrips((prev) => prev.map((t) => (t.id === id ? updated : t)));
      showSuccess(`Trip ${updated.tripId} has been cancelled.`);
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to cancel trip.");
    }
  }

  async function handleDeleteSubmit(trip: Trip, reason: string) {
    if (!(await confirmJourneyBreak(trip.id, "Delete"))) return;
    try {
      if (isAdmin) {
        await tripsApi.remove(trip.id, reason);
        setAllTrips((prev) => prev.filter((t) => t.id !== trip.id));
        showSuccess(`Trip ${trip.tripId} deleted.`);
      } else {
        await deletionApprovalsApi.create({
          resourceType: "Trip",
          resourceId: parseInt(trip.id),
          resourceName: trip.bookingReferenceNo || trip.tripId,
          reason,
        });
        showSuccess("Delete request sent to Admin — you'll see it approved or rejected on the Deletion Approvals page.");
      }
      setDeleteRequestTrip(null);
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to delete trip.");
    }
  }

  if (loading) return <PageSkeleton hasButton={false} hasSearch columns={6} />;

  return (
    <div className="animate-stagger flex flex-col gap-6">
      <div className="flex items-center gap-3.5">
        <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-accent-border bg-accent-surface text-accent-text shadow-sm">
          <Route className="h-5 w-5" />
        </span>
        <div>
          <h1 className="text-title-1-semibold tracking-tight text-text-primary">Current Trips</h1>
          <p className="mt-0.5 text-sm text-text-secondary">
            Active and upcoming trips being handled by drivers
          </p>
        </div>
      </div>

      {/* Trips a driver completed from the driver app: they've left this table (in-progress only). */}
      <DriverStartedNotice kind="completed" trips={allTrips} drivers={drivers} />

      {/* Toolbar: search on the left, View on the right (same place as on the other pages) */}
      <div className="flex flex-wrap items-center gap-3">
        <PillSearch placeholder="Search by truck no., driver, trip ID…" value={searchQuery} onChange={setSearchQuery} />
        <TripCategoryFilter tour="trip-category-filter" trips={searched} value={category} onChange={setCategory} />
        <div className="ml-auto flex flex-wrap items-center gap-3">
          {/* Only the in-progress trips this page lists, not every trip in the system */}
          {/* The designed report: Summary, a sheet per stage, and its PDF (trip_pages_report.py). */}
          <ReportViewButton
            path="/exports/resource-report"
            filename="Current_Trips.xlsx"
            title={`Current Trips Report${category ? ` — ${TRIP_CATEGORY_LABEL[category]}` : ""}${searchQuery.trim() ? ` — "${searchQuery.trim()}"` : ""}`}
            params={{ kind: "trips_current", ...(category ? { trip_category: category } : {}), ...(searchQuery.trim() ? { search: searchQuery.trim() } : {}) }}
            pdf={(report, file) => import("@/lib/resource-report-pdf").then((m) => m.downloadResourceReportPdf({ report: report as ResourceReport, filename: file }))}
          />
        </div>
      </div>

      <TripTable
        trips={filteredTrips}
        drivers={drivers}
        trucks={trucks}
        customers={customers}
        onMarkCompleted={handleMarkCompleted}
        showDriverStarted
        onCancel={isAdmin ? handleCancel : undefined}
        onDelete={isAdmin ? (trip) => setDeleteRequestTrip(trip) : undefined}
        onDeleteRequest={!isAdmin ? (trip) => setDeleteRequestTrip(trip) : undefined}
        emptyStateMessage='No trips assigned yet. Go to Assign Trips to create one.'
      />

      {deleteRequestTrip && (
        <EditRequestDialog
          open={deleteRequestTrip !== null}
          resourceType="Trip"
          resourceName={deleteRequestTrip.bookingReferenceNo || deleteRequestTrip.tripId}
          action="Delete"
          directAction={isAdmin}
          onSubmit={(reason) => handleDeleteSubmit(deleteRequestTrip, reason)}
          onClose={() => setDeleteRequestTrip(null)}
        />
      )}
    </div>
  );
}
