"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { RiAddLine as Plus, RiSendPlaneLine as Send, RiHistoryLine as History, RiPencilLine as Pencil, RiFileList3Line as ClipboardList, RiCheckboxCircleLine as CheckCircle2, RiCloseCircleLine as XCircle, RiDeleteBinLine as Trash2, RiArrowGoBackLine as RotateCcw, RiClipboardLine as Paste } from "@remixicon/react";
import { TripTable } from "@/components/trips/TripTable";
import { DriverStartedNotice } from "@/components/trips/DriverStartedNotice";
import { TripFormDialog, clearTripDraft } from "@/components/trips/TripFormDialog";
import { tripsApi, driversApi, trucksApi, customersApi, assignmentsApi, deletionApprovalsApi, aiFillApi, type TripEditEventRow } from "@/lib/api";
import { tripMatchesSearch, useGlobalSearchQuery } from "@/lib/trip-search";
import { useAuth } from "@/context/AuthContext";
import type { Trip } from "@/types/trip";
import type { AiBooking, AiJob } from "@/types/ai-fill";
import { useChat } from "@/context/ChatContext";
import { PendingBookings } from "@/components/ai-fill/PendingBookings";
import type { Driver } from "@/types/driver";
import type { Truck } from "@/types/truck";
import { confirmAction, showError, showSuccess } from "@/lib/feedback";
import { confirmJourneyBreak } from "@/lib/journey";
import type { Customer } from "@/types/customer";
import type { DriverAssignment } from "@/types/driver-assignment";
import { useAutoRefresh } from "@/hooks/useAutoRefresh";
import { useWebSocketEvent } from "@/hooks/useWebSocketEvent";
import { PageSkeleton } from "@/components/ui/PageSkeleton";
import { ReportViewButton } from "@/components/ui/ReportViewButton";
import type { ResourceReport } from "@/lib/resource-report-pdf";
import { TRIP_CATEGORY_LABEL } from "@/components/trips/TripCategoryTag";
import { Dialog } from "@/components/ui/Dialog";
import { cn } from "@/lib/utils";
import { formatDateTime } from "@/lib/format-date";

import { PillSearch } from "@/components/ui/PillSearch";
import { TripCategoryFilter, inTripCategory, type TripCategoryChoice } from "@/components/trips/TripCategoryFilter";

import { EmptyState } from "@/components/ui/EmptyState";
import dynamic from "next/dynamic";
import { PagedTbody } from "@/components/ui/PagedTbody";

// Dialogs load on demand, after the page has drawn (next/dynamic).
const PasteBookingDialog = dynamic(() => import("@/components/ai-fill/PasteBookingDialog").then((m) => m.PasteBookingDialog));
const BookRestDialog = dynamic(() => import("@/components/ai-fill/BookRestDialog").then((m) => m.BookRestDialog));
const EditRequestDialog = dynamic(() => import("@/components/attendance/EditRequestDialog").then((m) => m.EditRequestDialog));
const EDIT_EVENT_ICON: Record<TripEditEventRow["event"], typeof Plus> = {
  "Booking Created": Plus,
  "Booking Edited": Pencil,
  "Trip Sheet Saved": ClipboardList,
  "Trip Updated": Pencil,
  "Trip Closed": CheckCircle2,
  "Verification Confirmed": CheckCircle2,
  "Verification Rejected": XCircle,
  "Trip Deleted": Trash2,
  "Trip Restored": RotateCcw,
  "Sheet Delivered": CheckCircle2,
  "Sheet Delivery Undone": RotateCcw,
  "Sheet Received": CheckCircle2,
  "Sheet Rejected": XCircle,
  "Sheet Not Received": XCircle,
  "Sheet Reported Missing": XCircle,
  "Advance Checked": CheckCircle2,
  "LR Saved": ClipboardList,
  "Resubmitted for Verification": RotateCcw,
  "Trip Returned": RotateCcw,
};

const EDIT_EVENT_COLOR: Record<TripEditEventRow["event"], string> = {
  "Booking Created": "bg-accent-surface-strong text-accent-text",
  "Booking Edited": "bg-warning-surface-strong text-warning-text",
  "Trip Sheet Saved": "bg-purple-surface-strong text-purple-text",
  "Trip Updated": "bg-warning-surface-strong text-warning-text",
  "Trip Closed": "bg-success-surface-strong text-success-text",
  "Verification Confirmed": "bg-success-surface-strong text-success-text",
  "Verification Rejected": "bg-danger-surface-strong text-danger-text",
  "Trip Deleted": "bg-danger-surface-strong text-danger-text",
  "Trip Restored": "bg-success-surface-strong text-success-text",
  "Sheet Delivered": "bg-success-surface-strong text-success-text",
  "Sheet Delivery Undone": "bg-warning-surface-strong text-warning-text",
  "Sheet Received": "bg-success-surface-strong text-success-text",
  "Sheet Rejected": "bg-danger-surface-strong text-danger-text",
  "Sheet Not Received": "bg-danger-surface-strong text-danger-text",
  "Sheet Reported Missing": "bg-danger-surface-strong text-danger-text",
  "Advance Checked": "bg-accent-surface-strong text-accent-text",
  "LR Saved": "bg-purple-surface-strong text-purple-text",
  "Resubmitted for Verification": "bg-accent-surface-strong text-accent-text",
  "Trip Returned": "bg-danger-surface-strong text-danger-text",
};

export default function AssignTripsPage() {
  const { user } = useAuth();
  const isAdmin = user?.softwareDesignation === "Admin";
  const [trips, setTrips] = useState<Trip[]>([]);
  const [drivers, setDrivers] = useState<Driver[]>([]);
  const [trucks, setTrucks] = useState<Truck[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [assignments, setAssignments] = useState<DriverAssignment[]>([]);
  const [loading, setLoading] = useState(true);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingTrip, setEditingTrip] = useState<Trip | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [category, setCategory] = useState<TripCategoryChoice>("");
  useGlobalSearchQuery(setSearchQuery);
  const [refreshKey, setRefreshKey] = useState(0);
  const [deleteRequestTrip, setDeleteRequestTrip] = useState<Trip | null>(null);
  const [editHistoryOpen, setEditHistoryOpen] = useState(false);
  const [editHistoryEvents, setEditHistoryEvents] = useState<TripEditEventRow[]>([]);
  const [editHistoryLoading, setEditHistoryLoading] = useState(false);
  const [editHistorySearch, setEditHistorySearch] = useState("");

  // Paste booking details (components/ai-fill): shown once an AI key is set on the server.
  const [aiOn, setAiOn] = useState(false);
  const [jobs, setJobs] = useState<AiJob[]>([]);
  const [paste, setPaste] = useState<{ start: AiBooking[] | null } | null>(null);
  const { booking: fromChat, setBooking: setFromChat } = useChat();   // read by the assistant
  const closePaste = () => { setPaste(null); setFromChat(null); };
  const [filled, setFilled] = useState<AiBooking | null>(null);   // the form was filled from this one
  const [restOf, setRestOf] = useState<number | null>(null);
  const loadJobs = useCallback(() => { aiFillApi.openBookings().then(setJobs).catch(() => {}); }, []);
  useEffect(() => {
    aiFillApi.status().then((s) => { setAiOn(s.enabled); if (s.enabled) loadJobs(); }).catch(() => {});
  }, [loadJobs]);

  async function continueJob(id: number) {
    try {
      setPaste({ start: [await aiFillApi.match(id, {})] });
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Couldn't open these booking details.");
    }
  }

  async function dropJob(job: AiJob) {
    const what = job.booked.length > 0 ? `The other ${job.left} won't be booked. The ${job.booked.length} already booked stay.` : "These booking details are taken off this list.";
    const result = await confirmAction("Not needed any more?", what, "Take it off");
    if (!result.isConfirmed) return;
    try {
      await aiFillApi.drop(job.id);
      loadJobs();
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Couldn't take it off.");
    }
  }

  /** The form saved a trip read from a message: count it, then ask about the rest of the job. */
  async function countBooked(from: AiBooking, created: Trip) {
    try {
      const job = await aiFillApi.booked(from.id, created.id, from.n);
      if (job.left > 0) setRestOf(job.id);
    } catch (err: unknown) {
      showError(err instanceof Error ? `The trip is booked, but the message's list wasn't updated: ${err.message}` : "The trip is booked, but the message's list wasn't updated.");
    }
    loadJobs();
  }

  function openEditHistory() {
    setEditHistoryOpen(true);
    setEditHistoryLoading(true);
    tripsApi.listEditEvents()
      .then(setEditHistoryEvents)
      .catch(() => {})
      .finally(() => setEditHistoryLoading(false));
  }

  useEffect(() => {
        // allSettled, not all — a single failed source (e.g. right after relogin)
        // must not blank the whole table; each keeps its last-known-good state
        // and a toast names what didn't refresh.
        Promise.allSettled([
          tripsApi.list(),
          driversApi.list(),
          trucksApi.list(),
          customersApi.list(),
          assignmentsApi.list(),
        ])
          .then(([t, d, tr, c, a]) => {
            const failed: string[] = [];
            if (t.status === "fulfilled") setTrips(t.value); else failed.push("Trips");
            if (d.status === "fulfilled") setDrivers(d.value); else failed.push("Drivers");
            if (tr.status === "fulfilled") setTrucks(tr.value); else failed.push("Trucks");
            if (c.status === "fulfilled") setCustomers(c.value); else failed.push("Customers");
            if (a.status === "fulfilled") setAssignments(a.value); else failed.push("Assignments");
            if (failed.length > 0) {
              showError(`Couldn't refresh ${failed.join(", ")} — showing last known data.`);
            }
          })
          .finally(() => setLoading(false));
      }, [refreshKey]);
  useAutoRefresh(() => setRefreshKey(k => k + 1), 5000);

  useWebSocketEvent("trip_created", () => setRefreshKey(k => k + 1));
  useWebSocketEvent("trip_updated", () => setRefreshKey(k => k + 1));
  useWebSocketEvent("driver_updated", () => setRefreshKey(k => k + 1));
  useWebSocketEvent("truck_updated", () => setRefreshKey(k => k + 1));

  const truckById = useMemo(() => new Map(trucks.map((truck) => [truck.truckId, truck])), [trucks]);

  const ACTIVE_STATUSES = new Set(["Assigned", "Started", "Loaded", "On-Transit", "Reached", "Unloaded"]);

  const activeDriverIds = useMemo(
    () => new Set(trips.filter((t) => ACTIVE_STATUSES.has(t.status) && t.id !== editingTrip?.id).map((t) => t.driverId).filter(Boolean)),
    [trips, editingTrip]
  );

  const activeVehicleIds = useMemo(
    () => new Set(trips.filter((t) => ACTIVE_STATUSES.has(t.status) && t.id !== editingTrip?.id).map((t) => t.vehicleId).filter(Boolean)),
    [trips, editingTrip]
  );

  const assignableDrivers = useMemo(
    () =>
      assignments
        .map((assignment) => {
          const driver = drivers.find((d) => d.driverId === assignment.driverId);
          const truck = truckById.get(assignment.vehicleId);
          if (!driver || !truck) return null;
          const isActive = activeDriverIds.has(driver.driverId) || activeVehicleIds.has(truck.truckId);
          return { driver, truck, isActive };
        })
        .filter((entry): entry is { driver: Driver; truck: Truck; isActive: boolean } => entry !== null),
    [assignments, drivers, truckById, activeDriverIds, activeVehicleIds]
  );

  const unassignedTrucks = useMemo(() => {
    const assigned = new Set(assignableDrivers.map((a) => a.truck.truckId));
    return trucks.filter((t) => !assigned.has(t.truckId));
  }, [trucks, assignableDrivers]);

  function handleAdd() {
    setEditingTrip(null);
    setFilled(null);
    setDialogOpen(true);
  }

  function handleEdit(trip: Trip) {
    setFilled(null);
    setEditingTrip(trip);
    setDialogOpen(true);
  }

  async function handleSave(trip: Trip): Promise<boolean> {
    try {
      if (editingTrip) {
        const updated = await tripsApi.update(editingTrip.id, trip, "BookingSheet");
        setTrips((prev) => prev.map((t) => (t.id === editingTrip.id ? updated : t)));
        showSuccess("Trip updated successfully.");
      } else {
        const created = await tripsApi.create(trip);
        setTrips((prev) => [...prev, created]);
        if (filled) void countBooked(filled, created);
        else clearTripDraft();
        // The number on the form was taken meanwhile: the server gave the next free one.
        showSuccess(created.bookingReferenceNo && created.bookingReferenceNo !== trip.bookingReferenceNo
          ? `Trip assigned. Booking Reference No is ${created.bookingReferenceNo} (the one shown was just taken).`
          : "Trip assigned successfully.");
      }
      setDialogOpen(false);
      setEditingTrip(null);
      setFilled(null);
      return true;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to save trip. Please try again.";
      await showError(msg, "Cannot Assign Trip");
      return false;
    }
  }

  async function handleMarkStarted(id: string) {
    try {
      const updated = await tripsApi.updateStatus(id, "Started");
      setTrips((prev) => prev.map((trip) => (trip.id === id ? updated : trip)));
      showSuccess("Trip marked as started.");
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to update trip status.");
    }
  }

  async function handleCancel(tripId: string) {
    if (!(await confirmJourneyBreak(tripId, "Cancel"))) return;
    const result = await confirmAction("Cancel this trip?", "The status will be changed to Cancelled.", "Yes, cancel trip");
    if (!result.isConfirmed) return;
    try {
      const updated = await tripsApi.cancel(tripId);
      setTrips((prev) => prev.map((trip) => (trip.id === tripId ? updated : trip)));
      showSuccess("Trip cancelled successfully.");
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to cancel trip.");
    }
  }

  async function handleDeleteSubmit(trip: Trip, reason: string) {
    if (!(await confirmJourneyBreak(trip.id, "Delete"))) return;
    try {
      if (isAdmin) {
        await tripsApi.remove(trip.id, reason);
        setTrips((prev) => prev.filter((t) => t.id !== trip.id));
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

  // Show only Assigned trips in Assign Trips page
  const assignedBeforeCategory = trips
    .filter((trip) => trip.status === "Assigned")
    .filter((t) => tripMatchesSearch(t, searchQuery, trucks, drivers));
  const assignedTrips = assignedBeforeCategory.filter((t) => inTripCategory(t, category));

  if (loading) return <PageSkeleton hasButton hasSearch columns={6} />;

  return (
    <div className="animate-stagger flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3.5">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-purple-border bg-purple-surface text-purple-text shadow-sm">
          <Send className="h-5 w-5" />
        </span>
          <div>
            <h1 className="text-title-1-semibold tracking-tight text-text-primary">Assign Trips</h1>
            <p className="mt-0.5 text-sm text-text-secondary">
              Create and assign trips to drivers who have a vehicle assigned
            </p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-3">
          {isAdmin && (
<button
            type="button"
            onClick={openEditHistory}
            className="flex h-10 items-center gap-1.5 whitespace-nowrap rounded-full border border-border-button-default bg-background-primary-default px-4 text-body-semibold text-text-primary shadow-sm transition duration-300 hover:bg-fill-2"
          >
            <History className="h-4 w-4" />
            Edit History
          </button>
)}
          {aiOn && (
            <button
              type="button"
              onClick={() => setPaste({ start: null })}
              className="flex h-10 items-center gap-2 whitespace-nowrap rounded-full border border-border-button-default bg-background-primary-default px-4 text-body-medium text-text-primary shadow-sm transition duration-300 hover:bg-fill-2"
            >
              <Paste className="h-4 w-4" />
              Paste booking details
            </button>
          )}
          <button
            type="button"
            onClick={handleAdd}
            className="flex h-10 items-center gap-2 whitespace-nowrap rounded-full bg-accent-solid px-5 text-body-medium text-on-solid shadow-sm transition duration-300 hover:bg-accent-solid-hover hover:shadow-md"
          >
            <Plus className="h-4 w-4" />
            Assign Trip
          </button>
        </div>
      </div>

      {/* Trips a driver started from the driver app: they've left this table (Assigned only). */}
      <DriverStartedNotice trips={trips} drivers={drivers} />

      <PendingBookings jobs={jobs} onContinue={(j) => void continueJob(j.id)} onRest={(j) => setRestOf(j.id)} onDrop={(j) => void dropJob(j)} />

      {/* Toolbar: search on the left, View on the right (same place as on the other pages) */}
      <div className="flex flex-wrap items-center gap-3">
        <PillSearch placeholder="Search by truck no., driver, trip ID…" value={searchQuery} onChange={setSearchQuery} />
        <TripCategoryFilter tour="trip-category-filter" trips={assignedBeforeCategory} value={category} onChange={setCategory} />
        <div className="ml-auto flex flex-wrap items-center gap-3">
          {/* Only the trips this page lists (status Assigned), not every trip in the system */}
          {/* The designed report: Summary, a sheet per stage, and its PDF (trip_pages_report.py). */}
          <ReportViewButton
            path="/exports/resource-report"
            filename="Assign_Trips.xlsx"
            title={`Assign Trips Report${category ? ` — ${TRIP_CATEGORY_LABEL[category]}` : ""}${searchQuery.trim() ? ` — "${searchQuery.trim()}"` : ""}`}
            params={{ kind: "trips_assign", ...(category ? { trip_category: category } : {}), ...(searchQuery.trim() ? { search: searchQuery.trim() } : {}) }}
            pdf={(report, file) => import("@/lib/resource-report-pdf").then((m) => m.downloadResourceReportPdf({ report: report as ResourceReport, filename: file }))}
          />
        </div>
      </div>

      <TripTable
        trips={assignedTrips}
        drivers={drivers}
        trucks={trucks}
        customers={customers}
        onEdit={handleEdit}
        onMarkStarted={handleMarkStarted}
        onCancel={isAdmin ? handleCancel : undefined}
        onDelete={isAdmin ? (trip) => setDeleteRequestTrip(trip) : undefined}
        onDeleteRequest={!isAdmin ? (trip) => setDeleteRequestTrip(trip) : undefined}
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

      <TripFormDialog
        open={dialogOpen}
        onClose={() => {
          setDialogOpen(false);
          setEditingTrip(null);
          setFilled(null);
        }}
        onSave={handleSave}
        initialData={editingTrip}
        prefill={filled?.prefill}
        existingTrips={trips}
        customers={customers}
        assignableDrivers={assignableDrivers}
        drivers={drivers}
        unassignedTrucks={unassignedTrucks}
      />

      {(fromChat || paste) && (
        <PasteBookingDialog
          key={fromChat?.bookings[0]?.id ?? "paste"}
          start={fromChat?.bookings ?? paste?.start ?? null}
          seenBefore={fromChat?.seenBefore}
          customers={customers}
          onCustomer={(c) => setCustomers((prev) => [...prev, c])}
          onRead={loadJobs}
          onClose={() => { closePaste(); loadJobs(); }}
          onOpenForm={(booking) => {
            closePaste();
            loadJobs();
            setEditingTrip(null);
            setFilled(booking);
            setDialogOpen(true);
          }}
        />
      )}
      {restOf !== null && (
        <BookRestDialog
          key={restOf}
          jobId={restOf}
          onClose={() => { setRestOf(null); loadJobs(); }}
          onBooked={() => { setRefreshKey((k) => k + 1); loadJobs(); }}
          onForm={() => { const id = restOf; setRestOf(null); void continueJob(id); }}
        />
      )}

      {/* Edit History — every Create/Edit/Sheet/Close/Verify/Delete/Restore
          ever logged, across every trip, in one searchable log. */}
      <Dialog
        open={editHistoryOpen}
        onClose={() => setEditHistoryOpen(false)}
        title="Edit History"
        className="sm:max-w-2xl"
      >
        <div className="flex flex-col gap-4">
          <PillSearch placeholder="Search by trip ID, driver, or actor…" value={editHistorySearch} onChange={setEditHistorySearch} />
          {editHistoryLoading ? (
            <p className="py-8 text-center text-sm text-text-tertiary">Loading history…</p>
          ) : (() => {
            const q = editHistorySearch.toLowerCase();
            const filtered = editHistoryEvents.filter((ev) =>
              !q ||
              ev.tripIdStr.toLowerCase().includes(q) ||
              (ev.driverName ?? "").toLowerCase().includes(q) ||
              ev.actorName.toLowerCase().includes(q)
            );
            return filtered.length === 0 ? (
              <EmptyState size="compact" illustration={editHistoryEvents.length === 0 ? "logistics" : "not-found"} title={editHistoryEvents.length === 0 ? "No trip edits have been logged yet" : "No history matches this search"} />
            ) : (
              <div className="max-h-[60vh] overflow-auto rounded-lg border border-separator-border">
                <table className="w-full min-w-[560px] text-left text-sm">
                  <thead className="sticky top-0 bg-fill-1">
                    <tr className="border-b border-separator-border">
                      <th className="px-3 py-2 text-caption-2-semibold text-text-tertiary">Trip</th>
                      <th className="px-3 py-2 text-caption-2-semibold text-text-tertiary">Action</th>
                      <th className="px-3 py-2 text-caption-2-semibold text-text-tertiary">By</th>
                      <th className="px-3 py-2 text-caption-2-semibold text-text-tertiary">When</th>
                    </tr>
                  </thead>
                  <PagedTbody className="divide-y divide-separator-border" items={filtered}>
                    {(ev) => {
                      const Icon = EDIT_EVENT_ICON[ev.event];
                      return (
                        <tr key={ev.id}>
                          <td className="px-3 py-2 font-semibold text-text-primary">
                            {ev.tripIdStr}
                            {ev.driverName && <span className="text-caption-2-regular text-text-tertiary"> ({ev.driverName})</span>}
                          </td>
                          <td className="px-3 py-2">
                            <span className={cn("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-caption-2-semibold", EDIT_EVENT_COLOR[ev.event])}>
                              <Icon className="h-3 w-3" /> {ev.event}
                            </span>
                            {/* Why: a rejection reason, an advance mismatch, a save over a skipped trip. */}
                            {ev.remark && <p className="mt-1 max-w-[260px] whitespace-normal text-[11px] text-warning-text">{ev.remark}</p>}
                          </td>
                          <td className="px-3 py-2 text-text-secondary">
                            {ev.actorName}
                            {ev.actorRole && <span className="text-[11px] text-text-tertiary"> ({ev.actorRole})</span>}
                          </td>
                          <td className="px-3 py-2 whitespace-nowrap text-text-secondary">{formatDateTime(ev.createdAt)}</td>
                        </tr>
                      );
                    }}
                  </PagedTbody>
                </table>
              </div>
            );
          })()}
        </div>
      </Dialog>
    </div>
  );
}
