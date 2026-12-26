"use client";

import { reloadTripAndSheet } from "@/lib/trip-reload";
import { useEffect, useState, useMemo, useRef } from "react";
import { tripsApi, driversApi, trucksApi, customersApi, editApprovalsApi, deletionApprovalsApi, type TripEditEventRow } from "@/lib/api";
import { useGlobalSearchQuery, containerRef } from "@/lib/trip-search";
import type { Trip } from "@/types/trip";
import type { Driver } from "@/types/driver";
import type { Truck } from "@/types/truck";
import type { Customer } from "@/types/customer";
import type { TripSheetData } from "@/types/trip-sheet";
import { useChat } from "@/context/ChatContext";
import type { TripClosureData } from "@/types/trip-closure";
import type { EditApprovalResourceType, EditApprovalRequest } from "@/types/edit-approval";
import { n } from "@/types/trip-sheet";
import { useAutoRefresh } from "@/hooks/useAutoRefresh";
import { useWebSocketEvent } from "@/hooks/useWebSocketEvent";
import { RiEyeLine as Eye, RiCheckboxCircleLine as CheckCircle2, RiDownloadLine as Download, RiInboxLine as Inbox, RiFileList3Line as ClipboardList, RiNavigationLine as Navigation, RiCloseLine as X, RiDeleteBinLine as Trash2, RiHistoryLine as History, RiAddLine as Plus, RiPencilLine as Pencil, RiCloseCircleLine as XCircle, RiArrowGoBackLine as RotateCcw, RiCheckLine as OkIcon, RiCloseLine as NoIcon, RiTimeLine as WaitIcon } from "@remixicon/react";
import { CurrentTripsCard } from "@/components/dashboard/CurrentTripsCard";
import { PageSkeleton } from "@/components/ui/PageSkeleton";
import { showSuccess, showError, prompt } from "@/lib/feedback";
import { confirmJourneyBreak } from "@/lib/journey";
import { DateRangePill } from "@/components/ui/DateRangePill";
import { PillSearch } from "@/components/ui/PillSearch";
import { ReportViewButton } from "@/components/ui/ReportViewButton";
import type { ResourceReport } from "@/lib/resource-report-pdf";
import { TRIP_CATEGORY_LABEL } from "@/components/trips/TripCategoryTag";
import { TripCategoryFilter, inTripCategory, type TripCategoryChoice } from "@/components/trips/TripCategoryFilter";
import { TripCategoryTag } from "@/components/trips/TripCategoryTag";
import { useAuth } from "@/context/AuthContext";
import { Dialog } from "@/components/ui/Dialog";
import { cn } from "@/lib/utils";
import { formatDateTime } from "@/lib/format-date";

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
import { useNotifications } from "@/context/NotificationContext";
import { stageRowClass, stageBadgeClass, type StageColor } from "@/lib/stage-colors";

import { EmptyState } from "@/components/ui/EmptyState";
import { GlassSelect } from "@/components/ui/GlassSelect";
import dynamic from "next/dynamic";
import { PagedTbody } from "@/components/ui/PagedTbody";
import { tripCustomerName } from "@/lib/trip-data";

// Dialogs load on demand, after the page has drawn (next/dynamic).
const TripSheetDialog = dynamic(() => import("@/components/trips/TripSheetDialog").then((m) => m.TripSheetDialog));
const BookingSheetDialog = dynamic(() => import("@/components/trips/BookingSheetDialog").then((m) => m.BookingSheetDialog));
const EditRequestDialog = dynamic(() => import("@/components/attendance/EditRequestDialog").then((m) => m.EditRequestDialog));
type DialogMode = "add" | "view" | "edit";

// Reconciliation stage → color/label, matching the status filter cards.
function reconStage(trip: Trip, hasSheet: boolean): { color: StageColor; label: string } {
  if (trip.verificationStatus === "rejected") return { color: "rose", label: "Rejected" };
  if (hasSheet) return { color: "emerald", label: "Sheet Entered" };
  if (trip.tripSheetReceived) return { color: "blue", label: "Pending Sheet Entry" };
  return { color: "amber", label: "Pending Receive" };
}

export default function TripReconciliationPage() {
  const { user } = useAuth();
  const isStaff = user?.softwareDesignation === "Trip Sheet Register";
  const isAdmin = user?.softwareDesignation === "Admin";
  // Commercial Manager / Assistant Commercial Manager can also approve/reject
  // edit requests (see require_roles on /edit-approvals/{id}/approve|reject) —
  // so they need the same "see everyone's requests" scope Admin gets below,
  // otherwise a request they just rejected (raised by someone else) never
  // shows up under Request Raised/Approved/Rejected from their own view.
  const canSeeAllEditRequests =
    isAdmin ||
    user?.softwareDesignation === "Commercial Manager" ||
    user?.softwareDesignation === "Assistant Commercial Manager";
  const { pushSheetAlert } = useNotifications();

  const [trips, setTrips] = useState<Trip[]>([]);
  const [drivers, setDrivers] = useState<Driver[]>([]);
  const [trucks, setTrucks] = useState<Truck[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshKey, setRefreshKey] = useState(0);

  // Local cache: tripId -> closure data and sheet data
  const [closures, setClosures] = useState<Map<string, TripClosureData>>(new Map());
  const [sheets, setSheets] = useState<Map<string, TripSheetData>>(new Map());
  // Trip ids whose closure/sheet have been fetched — so paging back doesn't refetch.
  const fetchedDetailIds = useRef<Set<string>>(new Set());

  // Trip Sheet dialog
  const [selectedTrip, setSelectedTrip] = useState<Trip | null>(null);
  const [dialogMode, setDialogMode] = useState<DialogMode>("add");
  const { sheet: fromChat, setSheet: setFromChat } = useChat();   // a sheet the assistant was asked to enter
  const closeSheet = () => { setSelectedTrip(null); setFromChat(null); };

  // Its booking details come first: the form takes the advances from them, and
  // the table loads them only for the page being shown.
  useEffect(() => {
    if (!fromChat) return;
    let live = true;
    Promise.all([tripsApi.get(fromChat.tripId), tripsApi.getClosuresBulk([fromChat.tripId])])
      .then(([trip, closed]) => {
        if (!live) return;
        setClosures((prev) => new Map([...prev, ...closed]));
        setSelectedTrip(trip);
        setDialogMode("add");
      })
      .catch((err: unknown) => {
        if (!live) return;
        setFromChat(null);
        showError(err instanceof Error ? err.message : "Couldn't open this trip's sheet.");
      });
    return () => { live = false; };
  }, [fromChat, setFromChat]);

  // Booking Sheet dialog
  const [bookingSheetTrip, setBookingSheetTrip] = useState<Trip | null>(null);
  // Mark as Received → first check the physical sheet: Accept Sheet or Reject Sheet.
  const [checkingTrip, setCheckingTrip] = useState<Trip | null>(null);
  const [bookingSheetReadOnly, setBookingSheetReadOnly] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  // Trip Category — stays set across the status cards, and scopes the View report too.
  const [category, setCategory] = useState<TripCategoryChoice>("");
  useGlobalSearchQuery(setSearchQuery);
  const [statusFilter, setStatusFilter] = useState<"All" | "Pending Receive" | "Pending Sheet Entry" | "Sheet Entered" | "Rejected" | "Request Raised" | "Request Approved" | "Request Rejected">("All");
  // Sub-filter shown only under the "Request Approved" card.
  const [approvedSubFilter, setApprovedSubFilter] = useState<"All" | "Completed" | "Pending">("All");
  const [toggling, setToggling] = useState<Set<string>>(new Set());
  const [page, setPage] = useState(1);
  const PAGE_SIZE = 10;
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");

  // Edit approval state (Staff only)
  const [editRequestOpen, setEditRequestOpen] = useState(false);
  const [pendingEditAction, setPendingEditAction] = useState<{
    resourceType: EditApprovalResourceType;
    trip: Trip;
    rejectionContext?: string;
  } | null>(null);
  const [myActiveApprovals, setMyActiveApprovals] = useState<EditApprovalRequest[]>([]);
  const [myRequests, setMyRequests] = useState<EditApprovalRequest[]>([]);
  const [resubmitting, setResubmitting] = useState<Set<string>>(new Set());
  const [deleteRequestTrip, setDeleteRequestTrip] = useState<Trip | null>(null);

  async function loadReconciliationData() {
    // allSettled, not all — a single failed source (e.g. right after relogin)
    // must not leave every section silently stale; each keeps its last-known-good
    // state (fulfilled sources still update) and a toast names what didn't refresh.
    const [t, d, tr, c] = await Promise.allSettled([
      tripsApi.list("Completed"),
      driversApi.list(),
      trucksApi.list(),
      customersApi.list(),
    ]);
    const failed: string[] = [];
    if (d.status === "fulfilled") setDrivers(d.value); else failed.push("Drivers");
    if (tr.status === "fulfilled") setTrucks(tr.value); else failed.push("Trucks");
    if (c.status === "fulfilled") setCustomers(c.value); else failed.push("Customers");

    if (t.status === "fulfilled") {
      // All delivered trips — closure is guaranteed by the sheet-collection step (hasClosure gate)
      // A trip sent back by Reject & Return stays delivered but has no closing:
      // it waits on Completed Trips and comes back here once closed again.
      const deliveredTrips = t.value.filter((trip) => trip.tripSheetCollected === true && trip.hasClosure !== false);
      setTrips(deliveredTrips);
      // Closures/sheets are fetched lazily per visible page (see effect below) so
      // a large reconciliation list no longer fires a request per trip on load.
      fetchedDetailIds.current = new Set();
    } else {
      failed.push("Trips");
    }

    if (failed.length > 0) {
      showError(`Couldn't refresh ${failed.join(", ")} — showing last known data.`);
    }
  }

  useEffect(() => {
    loadReconciliationData().catch(() => {}).finally(() => setLoading(false));
    editApprovalsApi.getMyActive().then(setMyActiveApprovals).catch(() => {});
    // Admin/Commercial Manager see every staff member's edit requests (they're
    // the ones who approve/reject them); everyone else sees only their own.
    (canSeeAllEditRequests ? editApprovalsApi.list() : editApprovalsApi.getMine())
      .then(setMyRequests).catch(() => {});
  }, [refreshKey]);

  useAutoRefresh(() => setRefreshKey(k => k + 1), 5000);

  useWebSocketEvent("sheet_collected", () => setRefreshKey(k => k + 1));
  useWebSocketEvent("sheet_unmarked", () => setRefreshKey(k => k + 1));
  useWebSocketEvent("sheet_received", () => setRefreshKey(k => k + 1));
  useWebSocketEvent("trip_updated", () => setRefreshKey(k => k + 1));
  useWebSocketEvent("edit_approval_updated", () => {
    editApprovalsApi.getMyActive().then(setMyActiveApprovals).catch(() => {});
    (canSeeAllEditRequests ? editApprovalsApi.list() : editApprovalsApi.getMine())
      .then(setMyRequests).catch(() => {});
  });

  // Admin alert: someone in reconciliation reported a missing physical sheet
  useWebSocketEvent("sheet_not_received_alert", (payload) => {
    const isAdminOrManager =
      user?.softwareDesignation === "Admin" ||
      user?.softwareDesignation === "Commercial Manager" ||
      user?.softwareDesignation === "Assistant Commercial Manager" ||
      user?.softwareDesignation === "Accounts";
    if (!isAdminOrManager) return;
    const p = payload as { trip_id_str?: string; booking_reference_no?: string; reported_by?: string };
    showError(
      `Trip sheet not received\n\nTrip ${p.trip_id_str ?? ""} (${p.booking_reference_no ?? ""}) was marked as delivered by the Yard Supervisor but was NOT received in reconciliation.\n\nReported by: ${p.reported_by ?? "Unknown"}`
    );
    setRefreshKey(k => k + 1);
  });


  const driverById = new Map(drivers.map((d) => [d.driverId, d]));
  const truckById = new Map(trucks.map((t) => [t.truckId, t]));
  // Memoised: the filtered table below depends on it, and a new Map every
  // render would rebuild that list (and skip the React Compiler) each time.
  const customerById = useMemo(() => new Map(customers.map((c) => [c.id, c])), [customers]);

  function getTripSheetApproval(trip: Trip) {
    return myActiveApprovals.find(
      (a) => a.resourceType === "TripSheet" && String(a.resourceId) === trip.id,
    ) ?? null;
  }

  function getBookingSheetApproval(trip: Trip) {
    return myActiveApprovals.find(
      (a) => a.resourceType === "BookingSheet" && String(a.resourceId) === trip.id,
    ) ?? null;
  }

  function hasTripSheetApproval(trip: Trip): boolean {
    return getTripSheetApproval(trip) !== null;
  }

  function hasBookingSheetApproval(trip: Trip): boolean {
    return getBookingSheetApproval(trip) !== null;
  }

  function openDialog(trip: Trip, mode: DialogMode) {
    if (mode === "edit" && isStaff) {
      if (hasTripSheetApproval(trip)) {
        setSelectedTrip(trip);
        setDialogMode("edit");
        return;
      }
      setPendingEditAction({ resourceType: "TripSheet", trip });
      setEditRequestOpen(true);
      return;
    }
    setSelectedTrip(trip);
    setDialogMode(mode);
  }

  function openBookingSheet(trip: Trip, readOnly: boolean) {
    if (!readOnly && isStaff) {
      if (!hasBookingSheetApproval(trip)) {
        setPendingEditAction({ resourceType: "BookingSheet", trip });
        setEditRequestOpen(true);
        return;
      }
    }
    setBookingSheetTrip(trip);
    setBookingSheetReadOnly(readOnly);
  }

  async function handleEditRequestSubmit(reason: string) {
    if (!pendingEditAction) return;
    const { resourceType, trip, rejectionContext } = pendingEditAction;
    const resourceName = trip.bookingReferenceNo || trip.tripId;
    const fullReason = rejectionContext
      ? `[Accounts Rejection Reason: ${rejectionContext}]\n\nDocs Request: ${reason}`
      : reason;
    try {
      await editApprovalsApi.create({
        resourceType,
        resourceId: parseInt(trip.id),
        resourceName,
        action: "Edit",
        reason: fullReason,
      });
      showSuccess("Edit request has been sent to Kumar (Commercial Manager) for approval.");
      setEditRequestOpen(false);
      setPendingEditAction(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to send edit request.";
      showError(msg);
    }
  }

  async function handleResubmitVerification(trip: Trip) {
    if (resubmitting.has(trip.id)) return;
    setResubmitting((prev) => new Set([...prev, trip.id]));
    try {
      const updated = await tripsApi.resubmitVerification(trip.id);
      setTrips((prev) => prev.map((t) => t.id === trip.id ? updated : t));
      showSuccess(`Trip ${trip.tripId} re-submitted for Accounts verification.`);
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to re-submit trip.");
    } finally {
      setResubmitting((prev) => { const s = new Set(prev); s.delete(trip.id); return s; });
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

  async function handleSubmitSheet(data: TripSheetData) {
    if (!selectedTrip) return;
    try {
      const saved = await tripsApi.upsertSheet(selectedTrip.id, data);
      setSheets((prev) => new Map([...prev, [selectedTrip.id, saved]]));
      void reloadTripAndSheet(selectedTrip.id, setTrips, setSheets);
      closeSheet();
      showSuccess("Trip sheet saved successfully.");
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to save trip sheet.");
    }
  }

  async function handleBookingSheetSubmit(data: TripClosureData) {
    if (!bookingSheetTrip) return;
    try {
      const updated = await tripsApi.close(bookingSheetTrip.id, data);
      setClosures((prev) => new Map([...prev, [bookingSheetTrip.id, updated]]));
      void reloadTripAndSheet(bookingSheetTrip.id, setTrips, setSheets);
      setBookingSheetTrip(null);
      showSuccess("Booking sheet saved successfully.");
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to save booking sheet.");
    }
  }

  async function handleMarkNotReceived(trip: Trip) {
    if (toggling.has(trip.id)) return;
    setToggling((prev) => new Set([...prev, trip.id]));
    try {
      await tripsApi.unmarkSheet(trip.id);
      setTrips((prev) => prev.filter((t) => t.id !== trip.id));
      showSuccess(`Trip sheet for ${trip.tripId} marked as not received.`);
      pushSheetAlert({
        tripDbId: Number(trip.id),
        tripIdStr: trip.tripId,
        bookingRef: trip.bookingReferenceNo,
        reportedBy: user?.name ?? "Unknown",
      });
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to update trip sheet status.");
    } finally {
      setToggling((prev) => {
        const next = new Set(prev);
        next.delete(trip.id);
        return next;
      });
    }
  }

  // Reject Sheet: asks why, then sends the sheet back to Sheet Collection as Rejected.
  async function handleRejectSheet(trip: Trip) {
    const reason = await prompt({
      title: `Reject the trip sheet for ${trip.tripId}?`,
      description: "Say why this sheet is being rejected.",
      inputLabel: "Reason",
      required: true,
      confirmLabel: "Reject Sheet",
      tone: "danger",
    });
    if (reason === null || !reason.trim()) return;
    setToggling((prev) => new Set([...prev, trip.id]));
    try {
      await tripsApi.rejectSheet(trip.id, reason.trim());
      setTrips((prev) => prev.filter((t) => t.id !== trip.id));
      showSuccess(`Trip sheet for ${trip.tripId} rejected. It's back in Sheet Collection as Rejected.`);
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to reject the trip sheet.");
    } finally {
      setToggling((prev) => { const next = new Set(prev); next.delete(trip.id); return next; });
    }
  }

  // Reject & Return: asks why, then removes the trip's closing so it is back on
  // Completed Trips to be closed again (any trip not yet verified, 2026-12-24).
  async function handleRejectReturn(trip: Trip) {
    const reason = await prompt({
      title: `Reject and return ${trip.tripId}?`,
      description: "The trip goes back to Completed Trips to be closed again. Once closed it comes straight back here to be marked as received (no Sheet Collection again); a trip sheet already entered is kept. Say why.",
      inputLabel: "Reason",
      required: true,
      confirmLabel: "Reject & Return",
      tone: "danger",
    });
    if (reason === null || !reason.trim()) return;
    setToggling((prev) => new Set([...prev, trip.id]));
    try {
      await tripsApi.rejectReturn(trip.id, reason.trim());
      setTrips((prev) => prev.filter((t) => t.id !== trip.id));
      showSuccess(`${trip.tripId} returned. It's back in Completed Trips to be closed again.`);
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to return the trip.");
    } finally {
      setToggling((prev) => { const next = new Set(prev); next.delete(trip.id); return next; });
    }
  }

  async function handleMarkReceived(trip: Trip) {
    if (toggling.has(trip.id)) return;
    setToggling((prev) => new Set([...prev, trip.id]));
    try {
      const updated = await tripsApi.receiveSheet(trip.id);
      setTrips((prev) => prev.map((t) => (t.id === trip.id ? updated : t)));
      showSuccess(`Trip sheet for ${trip.tripId} marked as received.`);
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to mark trip sheet as received.");
    } finally {
      setToggling((prev) => {
        const next = new Set(prev);
        next.delete(trip.id);
        return next;
      });
    }
  }

  const [showCurrentTrips, setShowCurrentTrips] = useState(false);
  const [showReportModal, setShowReportModal] = useState(false);
  const [modalStatusFilter, setModalStatusFilter] = useState<"All" | "Sheet Entered" | "Pending Sheet Entry" | "Rejected">("All");
  const [editHistoryOpen, setEditHistoryOpen] = useState(false);
  const [editHistoryEvents, setEditHistoryEvents] = useState<TripEditEventRow[]>([]);
  const [editHistoryLoading, setEditHistoryLoading] = useState(false);
  const [editHistorySearch, setEditHistorySearch] = useState("");

  function openEditHistory() {
    setEditHistoryOpen(true);
    setEditHistoryLoading(true);
    tripsApi.listEditEvents()
      .then(setEditHistoryEvents)
      .catch(() => {})
      .finally(() => setEditHistoryLoading(false));
  }

  const fmt = (v: number) =>
    `₹${v.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  const receivedTrips = trips.filter((t) => t.tripSheetReceived === true);

  const fromMs = dateFrom ? new Date(dateFrom).setHours(0, 0, 0, 0) : null;
  const toMs   = dateTo   ? new Date(dateTo).setHours(23, 59, 59, 999) : null;


  // Edit-request filters. Admin sees every staff member's requests; Docs staff
  // see their own. `myRequests` already holds the correct role-scoped set.
  // "Trip" is included because the Verification page's "Edit Invoice" request
  // flow raises edit approvals with resourceType "Trip" (keyed by the same
  // trip id) — without it, those requests silently never appeared under
  // Request Raised/Approved/Rejected here.
  const TRIP_REQUEST_RESOURCES = ["TripSheet", "BookingSheet", "TripData", "Trip"];
  const tripRequests = useMemo(
    () => myRequests.filter((r) => TRIP_REQUEST_RESOURCES.includes(r.resourceType)),
    [myRequests],
  );
  const requestRaisedIds = useMemo(
    () => new Set(tripRequests.filter((r) => r.status === "Pending").map((r) => String(r.resourceId))),
    [tripRequests],
  );
  const requestApprovedIds = useMemo(
    () => new Set(tripRequests.filter((r) => r.status === "Approved").map((r) => String(r.resourceId))),
    [tripRequests],
  );
  const requestRejectedIds = useMemo(
    () => new Set(tripRequests.filter((r) => r.status === "Rejected").map((r) => String(r.resourceId))),
    [tripRequests],
  );
  // "Completed" = at least one of this trip's approved requests has been acted
  // on (the staff member actually saved an edit under it). "Pending" = it's
  // approved but they haven't touched it yet. Sub-filter under "Request Approved".
  const requestApprovedUsedIds = useMemo(
    () => new Set(tripRequests.filter((r) => r.status === "Approved" && r.usedAt).map((r) => String(r.resourceId))),
    [tripRequests],
  );
  // Latest createdAt among a trip's approved requests — drives the "Pending"
  // sub-filter's Last Requested (most recently requested first) sort.
  const lastRequestedAtByTripId = useMemo(() => {
    const m = new Map<string, string>();
    for (const r of tripRequests) {
      if (r.status !== "Approved" || !r.createdAt) continue;
      const key = String(r.resourceId);
      const existing = m.get(key);
      if (!existing || r.createdAt > existing) m.set(key, r.createdAt);
    }
    return m;
  }, [tripRequests]);

  // Filtering + pagination are memoised so the current page's slice has a stable
  // identity to drive the lazy closure/sheet fetch below. Status uses the trip's
  // own `hasSheet` flag (from the list endpoint) rather than the lazily-fetched
  // `sheets` map, so counts/filters stay correct without fetching every sheet.
  // The date range beside the View button is for that report only — the table
  // and its status counts always cover every trip.
  // Everything but the category: the category pill counts from this list.
  const stageTrips = useMemo(() => trips
    .filter((t) => {
      if (statusFilter === "Pending Receive" && t.tripSheetReceived) return false;
      if (statusFilter === "Pending Sheet Entry" && (!t.tripSheetReceived || t.hasSheet)) return false;
      if (statusFilter === "Sheet Entered" && !t.hasSheet) return false;
      if (statusFilter === "Rejected" && t.verificationStatus !== "rejected") return false;
      if (statusFilter === "Request Raised" && !requestRaisedIds.has(t.id)) return false;
      if (statusFilter === "Request Approved") {
        if (!requestApprovedIds.has(t.id)) return false;
        if (approvedSubFilter === "Completed" && !requestApprovedUsedIds.has(t.id)) return false;
        if (approvedSubFilter === "Pending" && requestApprovedUsedIds.has(t.id)) return false;
      }
      if (statusFilter === "Request Rejected" && !requestRejectedIds.has(t.id)) return false;

      if (!searchQuery) return true;
      const q = searchQuery.toLowerCase();
      return (
        t.tripId?.toLowerCase().includes(q) ||
        t.bookingReferenceNo?.toLowerCase().includes(q) ||
        t.vehicleId?.toLowerCase().includes(q) ||
        (t.truckRegistration ?? "").toLowerCase().includes(q) ||
        (t.driverName ?? "").toLowerCase().includes(q) ||
        (t.containerNumber ?? "").toLowerCase().includes(q) ||
        (t.containerNumber1 ?? "").toLowerCase().includes(q) ||
        (t.containerNumber2 ?? "").toLowerCase().includes(q) ||
        (t.cargoReference ?? "").toLowerCase().includes(q) ||
        tripCustomerName(t, customerById.get(t.customerId)).toLowerCase().includes(q)
      );
    })
    .sort((a, b) => {
      // "Pending" sub-filter: Last Requested first (most recently requested trip on top).
      if (statusFilter === "Request Approved" && approvedSubFilter === "Pending") {
        const aAt = lastRequestedAtByTripId.get(a.id) ?? "";
        const bAt = lastRequestedAtByTripId.get(b.id) ?? "";
        return bAt.localeCompare(aAt);
      }
      const priority = (t: typeof a) => {
        if (!t.hasSheet) return 0;
        if (!t.tripSheetReceived) return 1;
        return 2;
      };
      return priority(a) - priority(b);
    }), [trips, statusFilter, approvedSubFilter, searchQuery, requestRaisedIds, requestApprovedIds, requestApprovedUsedIds, requestRejectedIds, lastRequestedAtByTripId, customerById]);
  const filteredTrips = useMemo(() => stageTrips.filter((t) => inTripCategory(t, category)), [stageTrips, category]);

  const totalPages = Math.max(1, Math.ceil(filteredTrips.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const paginatedTrips = useMemo(
    () => filteredTrips.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE),
    [filteredTrips, safePage],
  );

  // Lazy-load closure + sheet for ONLY the current page's trips, cached so paging
  // back doesn't refetch. Replaces the old "fetch every trip's closure+sheet on
  // load" burst that exhausted the DB connection pool.
  useEffect(() => {
    const toFetch = paginatedTrips.filter((t) => !fetchedDetailIds.current.has(t.id));
    if (toFetch.length === 0) return;
    let cancelled = false;
    (async () => {
      // One bulk request each for the whole page, instead of 2 per trip.
      const ids = toFetch.map((t) => t.id);
      const sheetIds = toFetch.filter((t) => t.hasSheet).map((t) => t.id);
      const [cls, shs] = await Promise.all([
        tripsApi.getClosuresBulk(ids).catch(() => null),
        sheetIds.length ? tripsApi.getSheetsBulk(sheetIds).catch(() => null) : Promise.resolve(new Map()),
      ]);
      if (cancelled) return;
      if (cls) setClosures((prev) => new Map([...prev, ...cls]));
      if (shs) setSheets((prev) => new Map([...prev, ...shs]));
      if (cls && shs) for (const id of ids) fetchedDetailIds.current.add(id);
    })();
    return () => { cancelled = true; };
  }, [paginatedTrips]);

  // The report modal shows sheet/closure data across ALL trips in range, so when
  // it opens we bulk-fetch any not already cached.
  useEffect(() => {
    if (!showReportModal) return;
    const missing = trips.filter((t) => t.hasSheet && !sheets.has(t.id));
    if (missing.length === 0) return;
    let cancelled = false;
    tripsApi.getSheetsBulk(missing.map((t) => t.id))
      .then((shs) => { if (!cancelled) setSheets((prev) => new Map([...prev, ...shs])); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [showReportModal, trips]);

  if (loading) return <PageSkeleton hasButton={false} hasSearch columns={10} />;

  // tripId -> latest edit request (list/mine come ordered newest-first) so each
  // row can show who raised it and the reason they entered.
  const latestRequestByTripId = new Map<string, EditApprovalRequest>();
  for (const r of tripRequests) {
    const key = String(r.resourceId);
    if (!latestRequestByTripId.has(key)) latestRequestByTripId.set(key, r);
  }

  const counts = {
    All:                trips.length,
    "Pending Receive":  trips.filter((t) => !t.tripSheetReceived).length,
    "Pending Sheet Entry": trips.filter((t) => t.tripSheetReceived && !t.hasSheet).length,
    "Sheet Entered":    trips.filter((t) => t.hasSheet).length,
    "Rejected":         trips.filter((t) => t.verificationStatus === "rejected").length,
    "Request Raised":   trips.filter((t) => requestRaisedIds.has(t.id)).length,
    "Request Approved": trips.filter((t) => requestApprovedIds.has(t.id)).length,
    "Request Rejected": trips.filter((t) => requestRejectedIds.has(t.id)).length,
  };
  const approvedSubCounts = {
    Completed: trips.filter((t) => requestApprovedIds.has(t.id) && requestApprovedUsedIds.has(t.id)).length,
    Pending:   trips.filter((t) => requestApprovedIds.has(t.id) && !requestApprovedUsedIds.has(t.id)).length,
  };

  return (
    <div className="animate-stagger flex flex-col gap-6">
      <div className="flex items-center gap-3.5">
        <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-purple-border bg-purple-surface text-purple-text shadow-sm">
          <ClipboardList className="h-5 w-5" />
        </span>
        <div>
          <h1 className="text-title-1-semibold tracking-tight text-text-primary">Trip Reconciliation</h1>
          <p className="mt-0.5 text-sm text-text-secondary">
            View and manage booking sheets and trip sheets for closed trips
          </p>
        </div>
        {isAdmin && (
<button
          type="button"
          onClick={openEditHistory}
          className="ml-auto flex h-10 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-border-button-default bg-background-primary-default px-4 text-body-semibold text-text-primary shadow-sm transition duration-300 hover:bg-fill-2"
        >
          <History className="h-4 w-4" />
          Edit History
        </button>
)}
      </div>
      {/* Toolbar: search + current trips on the left, trip-date range + View on the right */}
      <div className="flex flex-wrap items-center gap-3">
        <PillSearch
          placeholder="Search by truck no., driver, trip ID…"
          value={searchQuery}
          onChange={(v) => { setSearchQuery(v); setPage(1); }}
        />
        <TripCategoryFilter tour="trip-category-filter" trips={stageTrips} value={category} onChange={(v) => { setCategory(v); setPage(1); }} />
        <button
          type="button"
          onClick={() => setShowCurrentTrips(true)}
          className="flex h-10 items-center gap-2 whitespace-nowrap rounded-full border border-accent-border bg-background-primary-default px-4 text-body-medium text-accent-text shadow-sm transition duration-300 hover:bg-accent-surface-strong hover:shadow-md"
        >
          <Navigation className="h-4 w-4" />
          View Current Trips
        </button>

        <div className="ml-auto flex flex-wrap items-center gap-3">
          <div title="Trip Date — scopes the View report to trips in this range">
            <DateRangePill
              from={dateFrom}
              to={dateTo}
              onFromChange={(v) => { setDateFrom(v); setPage(1); }}
              onToChange={(v) => { setDateTo(v); setPage(1); }}
            />
          </div>
          <button
            type="button"
            onClick={() => setShowReportModal(true)}
            title="View and download trip sheets for selected date range"
            className="flex h-10 items-center gap-2 whitespace-nowrap rounded-full bg-accent-solid px-5 text-body-medium text-on-solid shadow-sm transition duration-300 hover:bg-accent-solid-hover hover:shadow-md"
          >
            <Eye className="h-4 w-4" />
            View
          </button>
        </div>
      </div>

      {/* Status filter count cards */}
      <div data-tour="recon-stats" className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-8">
        {(["All", "Pending Receive", "Pending Sheet Entry", "Sheet Entered", "Rejected", "Request Raised", "Request Approved", "Request Rejected"] as const).map((f) => {
          const colors: Record<string, string> = {
            "All":                  "border-separator-border bg-background-primary-default text-text-primary",
            "Pending Receive":      "border-warning-border bg-warning-surface text-warning-text",
            "Pending Sheet Entry":  "border-accent-border bg-accent-surface text-accent-text",
            "Sheet Entered":        "border-success-border bg-success-surface text-success-text",
            "Rejected":             "border-danger-border bg-danger-surface text-danger-text",
            "Request Raised":       "border-purple-border bg-purple-surface text-purple-text",
            "Request Approved":     "border-teal-border bg-teal-surface text-teal-text",
            "Request Rejected":    "border-orange-border bg-orange-surface text-orange-text",
          };
          const activeRing: Record<string, string> = {
            "All":                  "ring-2 ring-border-button-default",
            "Pending Receive":      "ring-2 ring-warning-border-strong",
            "Pending Sheet Entry":  "ring-2 ring-accent-border-strong",
            "Sheet Entered":        "ring-2 ring-success-border-strong",
            "Rejected":             "ring-2 ring-danger-border-strong",
            "Request Raised":       "ring-2 ring-purple-border-strong",
            "Request Approved":     "ring-2 ring-teal-border-strong",
            "Request Rejected":    "ring-2 ring-orange-border-strong",
          };
          return (
            <button
              key={f}
              type="button"
              onClick={() => { setStatusFilter(f); setApprovedSubFilter("All"); setPage(1); }}
              className={`flex flex-col items-center rounded-xl border px-3 py-3 transition ${colors[f]} ${statusFilter === f ? activeRing[f] : "hover:opacity-80"}`}
            >
              <span className="text-title-2-semibold">{counts[f]}</span>
              <span className="text-caption-1-medium text-center">{f}</span>
            </button>
          );
        })}
      </div>

      {/* Completed / Pending sub-filter — only under "Request Approved" */}
      {statusFilter === "Request Approved" && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-caption-1-medium text-text-secondary">Refine:</span>
          {(["All", "Completed", "Pending"] as const).map((sf) => {
            const active = approvedSubFilter === sf;
            const count = sf === "All" ? counts["Request Approved"] : approvedSubCounts[sf];
            return (
              <button
                key={sf}
                type="button"
                onClick={() => { setApprovedSubFilter(sf); setPage(1); }}
                className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-caption-1-semibold transition-colors ${
                  active
                    ? sf === "Completed"
                      ? "border-success-border-strong bg-success-surface-strong text-success-text"
                      : sf === "Pending"
                        ? "border-warning-border-strong bg-warning-surface-strong text-warning-text"
                        : "border-border-button-hover bg-inverse text-on-solid "
                    : "border-separator-border bg-background-primary-default text-text-secondary hover:bg-fill-2"
                }`}
              >
                {sf} ({count})
              </button>
            );
          })}
        </div>
      )}

      {/* Workflow legend */}
      <div data-tour="recon-workflow" className="flex flex-wrap items-center gap-3 rounded-xl border border-separator-border bg-fill-1 px-4 py-2.5 text-xs text-text-secondary">
        <span className="font-semibold text-text-secondary">Workflow:</span>
        <span className="flex items-center gap-1"><Inbox className="h-3.5 w-3.5 text-warning-text" /> Sheet delivered by Yard → pending receive</span>
        <span className="text-text-tertiary">›</span>
        <span className="flex items-center gap-1"><ClipboardList className="h-3.5 w-3.5 text-accent-text" /> Received → pending sheet entry</span>
        <span className="text-text-tertiary">›</span>
        <span className="flex items-center gap-1"><CheckCircle2 className="h-3.5 w-3.5 text-success-text" /> Sheet entered → moves to Verification</span>
      </div>

      {/* Active filter label */}
      <div className="flex items-center gap-2 text-sm text-text-secondary">
        <span>
          Showing <span className="font-semibold text-text-primary">{filteredTrips.length}</span> of{" "}
          <span className="font-semibold text-text-primary">{trips.length}</span> trips
          {statusFilter !== "All" && (
            <>
              {" "}— filtered by <span className="font-semibold text-text-primary">{statusFilter}</span>
              {statusFilter === "Request Approved" && approvedSubFilter !== "All" && (
                <> / <span className="font-semibold text-text-primary">{approvedSubFilter}</span></>
              )}
            </>
          )}
        </span>
        {statusFilter !== "All" && (
          <button
            type="button"
            onClick={() => { setStatusFilter("All"); setApprovedSubFilter("All"); setPage(1); }}
            className="ml-1 rounded-full border border-border-button-default bg-background-primary-default px-2 py-0.5 text-xs text-text-secondary hover:bg-fill-3"
          >
            Clear
          </button>
        )}
      </div>

      {filteredTrips.length === 0 ? (
        <EmptyState size="compact" illustration="logistics" title="No closed trips yet" />
      ) : (
        <>
        <div className="overflow-auto max-h-[75vh] rounded-xl border border-separator-border bg-background-primary-default">
          <table className="w-full min-w-[1300px] text-left text-sm whitespace-nowrap">
            <thead className="sticky top-0 z-10">
              <tr className="border-b border-separator-border bg-fill-1">
                {["Trip Sheet Status", "Actions", "Vehicle", "Driver", "Container No", "From → To", "Trip ID", "Booking Ref", "Customer",
                  "Hire Amount", "Total Expense", "Delete"].map((col) => (
                  <th key={col} className="px-4 py-2 text-caption-1-semibold text-text-secondary">
                    {col}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-separator-border">
              {paginatedTrips.map((trip) => {
                const sheet = sheets.get(trip.id);
                const customer = customerById.get(trip.customerId);
                const stage = reconStage(trip, !!trip.hasSheet);

                return (
                  <tr key={trip.id} className={stageRowClass(stage.color)}>
                    {/* Trip Sheet Status */}
                    <td className="px-4 py-2">
                      <span className={`${stageBadgeClass(stage.color)} mb-2`}>{stage.label}</span>
                      <div className="flex flex-col gap-2">
                        <span className="inline-flex items-center gap-1.5 rounded-full bg-success-surface-strong px-2.5 py-1 text-caption-1-semibold text-success-text w-fit">
                          <CheckCircle2 className="h-3 w-3" />
                          Delivered
                        </span>
                        {trip.tripSheetCollectedAt && (
                          <p className="text-[11px] text-text-secondary leading-snug max-w-[160px] whitespace-normal">
                            Trip Sheet for this Trip has been handed over on{" "}
                            <span className="font-semibold text-text-primary">
                              {new Date(
                                trip.tripSheetCollectedAt.endsWith("Z") || trip.tripSheetCollectedAt.includes("+")
                                  ? trip.tripSheetCollectedAt
                                  : trip.tripSheetCollectedAt + "Z"
                              ).toLocaleDateString("en-GB", {
                                day: "2-digit",
                                month: "2-digit",
                                year: "numeric",
                                timeZone: "Asia/Kolkata",
                              }).replace(/\//g, "-")}
                            </span>
                          </p>
                        )}
                        {trip.tripSheetReceived ? (
                          <span className="inline-flex items-center gap-1.5 rounded-full bg-accent-surface-strong px-2.5 py-1 text-caption-1-semibold text-accent-text w-fit">
                            <CheckCircle2 className="h-3 w-3" />
                            Received
                            {trip.tripSheetReceivedAt && (
                              <span className="font-normal text-accent-text">
                                {new Date(
                                  trip.tripSheetReceivedAt.endsWith("Z") || trip.tripSheetReceivedAt.includes("+")
                                    ? trip.tripSheetReceivedAt
                                    : trip.tripSheetReceivedAt + "Z"
                                ).toLocaleDateString("en-GB", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "Asia/Kolkata" }).replace(/\//g, "-")}
                              </span>
                            )}
                          </span>
                        ) : (
                          <button
                            type="button"
                            disabled={toggling.has(trip.id)}
                            onClick={() => setCheckingTrip(trip)}
                            className="rounded-lg bg-accent-solid px-2.5 py-1 text-caption-1-semibold text-on-solid hover:bg-accent-solid-hover disabled:opacity-50 w-fit"
                          >
                            {toggling.has(trip.id) ? "..." : "Mark as Received"}
                          </button>
                        )}
                        {sheet ? (
                          <span
                            title="Trip sheet has already been entered — cannot unmark delivery"
                            className="inline-block rounded-lg border border-separator-border bg-fill-1 px-2.5 py-1 text-caption-1-semibold text-text-tertiary cursor-not-allowed w-fit"
                          >
                            Locked
                          </span>
                        ) : (
                          <button
                            type="button"
                            disabled={toggling.has(trip.id)}
                            onClick={() => handleMarkNotReceived(trip)}
                            className="rounded-lg border border-danger-border-strong bg-danger-surface px-2.5 py-1 text-caption-1-semibold text-danger-text hover:bg-danger-surface-strong disabled:opacity-50 w-fit"
                          >
                            {toggling.has(trip.id) ? "..." : "Mark as Not Received"}
                          </button>
                        )}
                      </div>
                    </td>

                    {/* Actions */}
                    <td className="px-4 py-2">
                      <div className="flex flex-col gap-2">
                        {/* Booking Sheet */}
                        <div className="flex flex-col gap-0.5">
                          <p className="text-caption-2-semibold text-text-tertiary">Booking Sheet</p>
                          {(() => {
                            const appr = getBookingSheetApproval(trip);
                            if (!appr) return null;
                            return (
                              <p className="mb-0.5 flex items-center gap-1 text-caption-2-semibold text-success-text">
                                <OkIcon className="size-3.5 shrink-0" />{appr.approvedByName ?? "Approver"} approved your Edit Request
                              </p>
                            );
                          })()}
                          <div className="flex gap-1.5">
                            <button
                              type="button"
                              onClick={() => openBookingSheet(trip, true)}
                              className="rounded-lg border border-border-button-default px-2.5 py-1 text-caption-1-semibold text-text-primary hover:bg-fill-3"
                            >
                              View
                            </button>
                            <button
                              type="button"
                              onClick={() => openBookingSheet(trip, false)}
                              className="rounded-lg border border-purple-border-strong px-2.5 py-1 text-caption-1-semibold text-purple-text hover:bg-purple-surface-strong"
                            >
                              {isStaff ? "Request Edit" : "Edit"}
                            </button>
                            {/* Reject & Return: back to Completed Trips, closing removed. Not once verified. */}
                            {trip.verificationStatus !== "verified" && !trip.isInvoiced && (
                              <button
                                type="button"
                                disabled={toggling.has(trip.id)}
                                onClick={() => handleRejectReturn(trip)}
                                className="whitespace-nowrap rounded-lg border border-danger-border-strong px-2.5 py-1 text-caption-1-semibold text-danger-text hover:bg-danger-surface-strong disabled:opacity-50"
                              >
                                Reject &amp; Return
                              </button>
                            )}
                          </div>
                        </div>

                        {/* Trip Sheet */}
                        <div className="flex flex-col gap-0.5">
                          <p className="text-caption-2-semibold text-text-tertiary">Trip Sheet</p>
                          {(() => {
                            const req = latestRequestByTripId.get(trip.id);
                            if (!req) return null;
                            const approved = req.status === "Approved";
                            const rejected = req.status === "Rejected";
                            const style = approved
                              ? { border: "border-teal-border bg-teal-surface", text: "text-teal-text", label: "Edit Request Approved", Icon: OkIcon }
                              : rejected
                                ? { border: "border-orange-border bg-orange-surface", text: "text-orange-text", label: "Edit Request Rejected", Icon: NoIcon }
                                : { border: "border-purple-border bg-purple-surface", text: "text-purple-text", label: "Edit Request Raised", Icon: WaitIcon };
                            return (
                              <div className={`mb-1 rounded-lg border px-2.5 py-1.5 flex flex-col gap-0.5 max-w-[220px] ${style.border}`}>
                                <p className={`flex items-center gap-1 text-caption-2-semibold ${style.text}`}>
                                  <style.Icon className="size-3.5 shrink-0" />
                                  {style.label}
                                </p>
                                {isAdmin && (
                                  <p className="text-[10px] text-text-secondary">
                                    Raised by: <span className="font-semibold">{req.staffName}</span>
                                    {req.staffCode ? ` (${req.staffCode})` : ""}
                                  </p>
                                )}
                                <p className="text-[10px] text-text-secondary whitespace-normal leading-snug">
                                  Reason: {req.reason}
                                </p>
                                {approved && req.approvedByName && (
                                  <p className="text-[10px] text-success-text">Approved by: {req.approvedByName}</p>
                                )}
                                {rejected && req.approvedByName && (
                                  <p className="text-[10px] text-orange-text">Rejected by: {req.approvedByName}</p>
                                )}
                                {rejected && req.adminNote && (
                                  <p className="text-[10px] text-orange-text whitespace-normal leading-snug">
                                    Note: {req.adminNote}
                                  </p>
                                )}
                              </div>
                            );
                          })()}
                          {trip.verificationStatus === "rejected" && (
                            <div className="mb-1 rounded-lg border border-danger-border bg-danger-surface px-2.5 py-2 flex flex-col gap-1.5">
                              <p className="flex items-center gap-1 text-caption-2-semibold text-danger-text"><NoIcon className="size-3.5 shrink-0" />Rejected by Accounts</p>
                              {trip.verificationRejectionReason && (
                                <p className="text-[10px] text-danger-text max-w-[200px] whitespace-normal leading-snug">
                                  {trip.verificationRejectionReason}
                                </p>
                              )}
                              {getTripSheetApproval(trip) ? (
                                <p className="flex items-center gap-1 text-caption-2-semibold text-success-text">
                                  <OkIcon className="size-3.5 shrink-0" />{getTripSheetApproval(trip)!.approvedByName ?? "Approver"} approved your Edit Request
                                </p>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setPendingEditAction({
                                      resourceType: "TripSheet",
                                      trip,
                                      rejectionContext: trip.verificationRejectionReason ?? undefined,
                                    });
                                    setEditRequestOpen(true);
                                  }}
                                  className="self-start rounded-lg border border-danger-border-strong bg-background-primary-default px-2.5 py-1 text-caption-2-semibold text-danger-text hover:bg-danger-surface-strong"
                                >
                                  Request Edit Approval from Kumar
                                </button>
                              )}
                              {trip.hasSheet && (
                                <button
                                  type="button"
                                  disabled={resubmitting.has(trip.id)}
                                  onClick={() => handleResubmitVerification(trip)}
                                  className="self-start rounded-lg bg-danger-solid px-2.5 py-1 text-caption-2-semibold text-on-solid hover:bg-danger-solid-hover disabled:opacity-50"
                                >
                                  {resubmitting.has(trip.id) ? "Re-submitting..." : "Re-submit for Verification"}
                                </button>
                              )}
                            </div>
                          )}
                          {(() => {
                            const appr = getTripSheetApproval(trip);
                            if (!appr || trip.verificationStatus === "rejected") return null;
                            return (
                              <p className="mb-0.5 flex items-center gap-1 text-caption-2-semibold text-success-text">
                                <OkIcon className="size-3.5 shrink-0" />{appr.approvedByName ?? "Approver"} approved your Edit Request
                              </p>
                            );
                          })()}
                          {sheet ? (
                            <div className="flex gap-1.5">
                              <button
                                type="button"
                                onClick={() => openDialog(trip, "view")}
                                className="rounded-lg border border-border-button-default px-2.5 py-1 text-caption-1-semibold text-text-primary hover:bg-fill-3"
                              >
                                View
                              </button>
                              <button
                                type="button"
                                onClick={() => openDialog(trip, "edit")}
                                className="rounded-lg border border-accent-border-strong px-2.5 py-1 text-caption-1-semibold text-accent-text hover:bg-accent-surface-strong"
                              >
                                {isStaff ? "Request Edit" : "Edit"}
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              disabled={!trip.tripSheetReceived}
                              title={!trip.tripSheetReceived ? "Mark the trip sheet as received first" : undefined}
                              onClick={() => openDialog(trip, "add")}
                              className="self-start rounded-lg bg-accent-solid px-2.5 py-1 text-caption-1-semibold text-on-solid hover:bg-accent-solid-hover disabled:cursor-not-allowed disabled:opacity-40"
                            >
                              ADD
                            </button>
                          )}
                        </div>

                      </div>
                    </td>

                    {/* Trip detail columns */}
                    <td className="px-4 py-2 font-medium text-text-primary">
                      {trip.truckRegistration ?? "—"}
                    </td>
                    <td className="px-4 py-2 text-text-primary">
                      <span>{trip.driverName ?? "—"}</span>
                      {trip.driverChangeRemark && (
                        <p className="mt-0.5 text-[11px] text-warning-text leading-snug max-w-[140px] whitespace-normal">
                          Remark: {trip.driverChangeRemark}
                        </p>
                      )}
                    </td>
                    <td className="px-4 py-2 text-text-secondary font-mono text-xs">{containerRef(trip)}</td>
                    <td className="px-4 py-2 text-text-secondary">
                      {trip.origin} <span className="text-text-tertiary">→</span> {trip.destination}
                    </td>
                    <td className="px-4 py-2 font-medium text-text-primary">
                      {trip.tripId}
                      {trip.tripCategory && <TripCategoryTag category={trip.tripCategory} className="mt-1 block" />}
                    </td>
                    <td className="px-4 py-2 text-text-secondary text-xs">{trip.bookingReferenceNo}</td>
                    <td className="px-4 py-2 text-text-secondary">{tripCustomerName(trip, customer) || "—"}</td>
                    <td className="px-4 py-2 font-medium text-accent-text">
                      {sheet ? fmt(n(sheet.hireAmount)) : <span className="text-text-tertiary">—</span>}
                    </td>
                    <td className="px-4 py-2 font-medium text-success-text">
                      {sheet ? fmt(n(sheet.totalExpense)) : <span className="text-text-tertiary">—</span>}
                    </td>
                    <td className="px-4 py-2">
                      {isAdmin ? (
                        <button
                          type="button"
                          onClick={() => setDeleteRequestTrip(trip)}
                          title="Delete this trip and all its data"
                          className="flex items-center gap-1 rounded-lg border border-danger-border bg-danger-surface px-2.5 py-1 text-caption-1-semibold text-danger-text hover:bg-danger-surface-strong transition-colors"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          Delete
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setDeleteRequestTrip(trip)}
                          title="Request Admin to delete this trip"
                          className="flex items-center gap-1 rounded-lg border border-warning-border bg-warning-surface px-2.5 py-1 text-caption-1-semibold text-warning-text hover:bg-warning-surface-strong transition-colors"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          Request Delete
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        {totalPages > 1 && (
          <div className="flex items-center justify-between rounded-xl border border-separator-border bg-background-primary-default px-4 py-3">
            <p className="text-sm text-text-secondary">
              Showing {(safePage - 1) * PAGE_SIZE + 1}–{Math.min(safePage * PAGE_SIZE, filteredTrips.length)} of {filteredTrips.length} trips
            </p>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={safePage === 1}
                className="rounded-lg border border-separator-border px-3 py-1.5 text-caption-1-medium text-text-secondary hover:bg-fill-2 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                Previous
              </button>
              {Array.from({ length: totalPages }, (_, i) => i + 1)
                .filter((n) => n === 1 || n === totalPages || Math.abs(n - safePage) <= 1)
                .reduce<(number | "...")[]>((acc, n, i, arr) => {
                  if (i > 0 && n - (arr[i - 1] as number) > 1) acc.push("...");
                  acc.push(n);
                  return acc;
                }, [])
                .map((item, i) =>
                  item === "..." ? (
                    <span key={`ellipsis-${i}`} className="px-2 text-xs text-text-tertiary">…</span>
                  ) : (
                    <button
                      key={item}
                      type="button"
                      onClick={() => setPage(item as number)}
                      className={`rounded-lg px-3 py-1.5 text-caption-1-medium transition-colors ${
                        safePage === item
                          ? "bg-accent-solid text-on-solid"
                          : "border border-separator-border text-text-secondary hover:bg-fill-2"
                      }`}
                    >
                      {item}
                    </button>
                  )
                )}
              <button
                type="button"
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                disabled={safePage === totalPages}
                className="rounded-lg border border-separator-border px-3 py-1.5 text-caption-1-medium text-text-secondary hover:bg-fill-2 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                Next
              </button>
            </div>
          </div>
        )}
        </>
      )}

      <TripSheetDialog
        open={selectedTrip !== null}
        trip={selectedTrip}
        closure={selectedTrip ? closures.get(selectedTrip.id) : undefined}
        existingSheet={selectedTrip ? sheets.get(selectedTrip.id) : undefined}
        given={fromChat && fromChat.tripId === selectedTrip?.id ? fromChat.sheet : null}
        readOnly={dialogMode === "view"}
        autoEditable={isAdmin}
        onRequestAutoEdit={
          isAdmin || !selectedTrip
            ? undefined
            : () => {
                setPendingEditAction({ resourceType: "TripData", trip: selectedTrip });
                setEditRequestOpen(true);
              }
        }
        drivers={drivers}
        trucks={trucks}
        onClose={closeSheet}
        onSubmit={handleSubmitSheet}
      />

      <BookingSheetDialog
        open={bookingSheetTrip !== null}
        trip={bookingSheetTrip}
        closure={bookingSheetTrip ? closures.get(bookingSheetTrip.id) : undefined}
        driver={bookingSheetTrip ? driverById.get(bookingSheetTrip.driverId) : undefined}
        truck={bookingSheetTrip ? truckById.get(bookingSheetTrip.vehicleId) : undefined}
        drivers={drivers}
        trucks={trucks}
        customers={customers}
        readOnly={bookingSheetReadOnly}
        onClose={() => setBookingSheetTrip(null)}
        onSubmit={handleBookingSheetSubmit}
      />

      {/* Current Trips dialog */}
      <div
        className={`fixed inset-0 z-50 flex items-center justify-center px-4 bg-scrim/50 transition-opacity duration-150 ${showCurrentTrips ? "opacity-100" : "opacity-0 invisible"}`}
        onClick={() => setShowCurrentTrips(false)}
      >
        <div
          className="w-full max-w-4xl rounded-2xl bg-background-primary-default shadow-2xl overflow-hidden"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between border-b border-separator-border px-5 py-4">
            <div className="flex items-center gap-2.5">
              <Navigation className="h-4 w-4 text-accent-text" />
              <h2 className="text-body-semibold text-text-primary">Current Trips</h2>
            </div>
            <button
              type="button"
              onClick={() => setShowCurrentTrips(false)}
              className="rounded-lg p-1.5 text-text-tertiary hover:bg-fill-3 hover:text-text-secondary transition-colors"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="p-4">
            <CurrentTripsCard />
          </div>
        </div>
      </div>

      {/* Edit approval request dialog — shown when Staff clicks Edit without active approval */}
      {pendingEditAction && (
        <EditRequestDialog
          open={editRequestOpen}
          resourceType={pendingEditAction.resourceType}
          resourceName={pendingEditAction.trip.bookingReferenceNo || pendingEditAction.trip.tripId}
          action="Edit"
          onSubmit={handleEditRequestSubmit}
          onClose={() => { setEditRequestOpen(false); setPendingEditAction(null); }}
          rejectionContext={pendingEditAction.rejectionContext}
        />
      )}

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

      {showReportModal && (() => {
        const fmtDate = (iso: string) => new Date(iso + "T00:00:00").toLocaleDateString("en-GB", { day: "2-digit", month: "2-digit", year: "numeric" }).replace(/\//g, "-");
        // The range starts empty (every date); either end can be picked alone.
        const rangeLabel = !dateFrom && !dateTo ? "All dates"
          : !dateTo ? `From ${fmtDate(dateFrom)}`
          : !dateFrom ? `Up to ${fmtDate(dateTo)}`
          : dateFrom === dateTo ? fmtDate(dateFrom) : `${fmtDate(dateFrom)} – ${fmtDate(dateTo)}`;
        const dateFilteredTrips = receivedTrips.filter((t) => {
          if (!inTripCategory(t, category)) return false;
          if (!fromMs && !toMs) return true;
          // Date filter reference depends on status:
          //  - Sheet entered → filter by tripSheetDate (when the sheet was entered)
          //  - Pending Sheet Entry → filter by tripSheetReceivedAt (when the trip sheet register marked it received), since there is no sheet-entered date yet
          let ms: number | null = null;
          if (t.hasSheet && t.tripSheetDate) {
            ms = new Date(t.tripSheetDate).getTime();
          } else if (t.tripSheetReceivedAt) {
            const raw = t.tripSheetReceivedAt.endsWith("Z") || t.tripSheetReceivedAt.includes("+") ? t.tripSheetReceivedAt : t.tripSheetReceivedAt + "Z";
            ms = new Date(raw).getTime();
          }
          if (ms === null) return false;
          if (fromMs && ms < fromMs) return false;
          if (toMs && ms > toMs) return false;
          return true;
        });
        const pdfTrips = dateFilteredTrips.filter((t) => {
          if (modalStatusFilter === "Sheet Entered" && !t.hasSheet) return false;
          if (modalStatusFilter === "Pending Sheet Entry" && t.hasSheet) return false;
          if (modalStatusFilter === "Rejected" && t.verificationStatus !== "rejected") return false;
          return true;
        });
        return (
          <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-scrim/50 p-4" onClick={(e) => { if (e.target === e.currentTarget) setShowReportModal(false); }}>
            <div className="w-full max-w-5xl rounded-xl bg-background-primary-default shadow-2xl flex flex-col max-h-[90vh]">
              <div className="flex items-center justify-between border-b px-5 py-4 shrink-0">
                <div>
                  <p className="font-semibold text-text-primary">Trip Reconciliation Report</p>
                  <p className="text-xs text-text-secondary mt-0.5">{rangeLabel} · {pdfTrips.length} trip sheet{pdfTrips.length !== 1 ? "s" : ""}</p>
                </div>
                <button type="button" onClick={() => setShowReportModal(false)} className="rounded-lg p-1.5 text-text-tertiary hover:bg-fill-3"><X className="h-4 w-4" /></button>
              </div>
              {/* Modal filters */}
              <div className="flex flex-wrap items-center gap-3 border-b px-5 py-3 shrink-0 bg-fill-1">
                <div className="flex items-center gap-1.5">
                  <span className="text-caption-1-medium text-text-secondary whitespace-nowrap">Status:</span>
                  <GlassSelect
                    size="sm"
                    aria-label="Status"
                    value={modalStatusFilter}
                    onChange={(v) => setModalStatusFilter(v as typeof modalStatusFilter)}
                    options={[
                      { value: "All", label: "All" },
                      { value: "Sheet Entered", label: "Sheet Entered" },
                      { value: "Pending Sheet Entry", label: "Pending Sheet Entry" },
                      { value: "Rejected", label: "Rejected" },
                    ]}
                    className="w-44"
                  />
                </div>
                {modalStatusFilter !== "All" && (
                  <button
                    type="button"
                    onClick={() => setModalStatusFilter("All")}
                    className="rounded-full border border-border-button-default bg-background-primary-default px-2.5 py-1 text-xs text-text-secondary hover:bg-fill-3"
                  >
                    Clear
                  </button>
                )}
              </div>
              <div className="flex-1 overflow-auto px-5 py-4">
                {pdfTrips.length === 0 ? (
                  <EmptyState size="compact" illustration="logistics" title="No trip sheets found for the selected date range" />
                ) : (
                  <table className="w-full text-left text-sm">
                    <thead className="sticky top-0 z-10">
                      <tr className="border-b border-separator-border bg-fill-1">
                        {["#", "Trip ID", "Booking Ref", "Customer", "Route", "Container No", "Driver", "Vehicle", "Hire Amt", "Total Exp", "Sheet Date"].map((col) => (
                          <th key={col} className="px-3 py-2.5 text-caption-1-semibold text-text-secondary whitespace-nowrap">{col}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-separator-border">
                      {pdfTrips.map((t, i) => {
                        const sheet = sheets.get(t.id);
                        const closure = closures.get(t.id);
                        const hireAmt = closure?.hireAmount != null ? `₹${Number(closure.hireAmount).toLocaleString("en-IN")}` : "—";
                        const totalExp = sheet ? fmt(
                          [sheet.tollCharges, sheet.otherExpenses, sheet.dieselTotal].reduce((s, v) => s + (Number(v) || 0), 0)
                        ) : "—";
                        const customer = customers.find((c) => c.id === t.customerId);
                        return (
                          <tr key={t.id} className="hover:bg-fill-2">
                            <td className="px-3 py-2 text-text-tertiary text-xs">{i + 1}</td>
                            <td className="px-3 py-2 font-medium text-text-primary whitespace-nowrap">{t.tripId ?? t.id}</td>
                            <td className="px-3 py-2 text-text-primary whitespace-nowrap">{t.bookingReferenceNo ?? "—"}</td>
                            <td className="px-3 py-2 text-text-primary whitespace-nowrap max-w-[130px] truncate">{tripCustomerName(t, customer) || "—"}</td>
                            <td className="px-3 py-2 text-text-secondary whitespace-nowrap max-w-[140px] truncate">{[t.origin, t.destination].filter(Boolean).join(" → ") || "—"}</td>
                            <td className="px-3 py-2 text-text-primary whitespace-nowrap">{t.containerNumber ?? "—"}</td>
                            <td className="px-3 py-2 text-text-primary whitespace-nowrap">{t.driverName ?? "—"}</td>
                            <td className="px-3 py-2 text-text-primary whitespace-nowrap">{t.truckRegistration ?? "—"}</td>
                            <td className="px-3 py-2 text-text-primary whitespace-nowrap">{hireAmt}</td>
                            <td className="px-3 py-2 text-text-primary whitespace-nowrap">{totalExp}</td>
                            <td className="px-3 py-2 text-text-secondary whitespace-nowrap">{t.tripSheetDate ? fmtDate(t.tripSheetDate) : "—"}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
              <div className="border-t px-5 py-3 flex items-center justify-end gap-2 shrink-0">
                {/* The designed report — the same trips as listed above (trip_pages_report.py). */}
                <ReportViewButton
                  path="/exports/resource-report"
                  filename="Trip_Reconciliation.xlsx"
                  title={`Trip Reconciliation Report — ${dateFrom || dateTo ? `${dateFrom ? dateFrom.split("-").reverse().join("-") : "start"} to ${dateTo ? dateTo.split("-").reverse().join("-") : "today"}` : "all dates"}${modalStatusFilter !== "All" ? ` — ${modalStatusFilter}` : ""}${category ? ` — ${TRIP_CATEGORY_LABEL[category]}` : ""}`}
                  params={{ kind: "trips_reconciliation", resource_type: "received", ...(modalStatusFilter !== "All" ? { stage: modalStatusFilter } : {}), ...(category ? { trip_category: category } : {}), ...(dateFrom ? { from_date: dateFrom } : {}), ...(dateTo ? { to_date: dateTo } : {}) }}
                  pdf={(report, file) => import("@/lib/resource-report-pdf").then((m) => m.downloadResourceReportPdf({ report: report as ResourceReport, filename: file }))}
                />
              </div>
            </div>
          </div>
        );
      })()}

      {/* Mark as Received → check the sheet first: accept it, or reject it with a reason. */}
      <Dialog
        open={checkingTrip !== null}
        onClose={() => setCheckingTrip(null)}
        title={checkingTrip ? `Trip sheet for ${checkingTrip.tripId}` : "Trip sheet"}
        className="sm:max-w-md"
      >
        {checkingTrip && (
          <div className="flex flex-col gap-4">
            <p className="text-body-regular text-text-secondary">
              Is this trip sheet complete and correct? Accept it to mark it as received, or reject it if something is wrong or missing.
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => { const t = checkingTrip; setCheckingTrip(null); handleRejectSheet(t); }}
                className="rounded-lg bg-danger-solid px-4 py-2 text-body-medium text-on-solid hover:bg-danger-solid-hover"
              >
                Reject Sheet
              </button>
              <button
                type="button"
                onClick={() => { const t = checkingTrip; setCheckingTrip(null); handleMarkReceived(t); }}
                className="rounded-lg bg-success-solid px-4 py-2 text-body-medium text-on-solid hover:bg-success-solid-hover"
              >
                Accept Sheet
              </button>
            </div>
          </div>
        )}
      </Dialog>

      {/* Edit History — every Create/Edit/Sheet/Close/Verify/Delete/Restore
          ever logged, across every trip (the same log shown on Trip
          History), in one searchable log. Useful here specifically for
          seeing whether an approved edit request actually got used to
          change a booking/trip sheet, and what changed. */}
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
