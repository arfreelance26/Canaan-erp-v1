"use client";

import { reloadTripAndSheet } from "@/lib/trip-reload";
import { useEffect, useState, useMemo, useRef } from "react";
import { tripsApi, driversApi, trucksApi, customersApi, editApprovalsApi, deletionApprovalsApi, type TripEditEventRow } from "@/lib/api";
import { tripMatchesSearch, useGlobalSearchQuery, containerRef } from "@/lib/trip-search";
import { useAuth } from "@/context/AuthContext";
import { useChat } from "@/context/ChatContext";
import type { EditApprovalRequest } from "@/types/edit-approval";
import { GenerateInvoiceDialog, type InvoiceType, type InvoiceFormData } from "@/components/trips/GenerateInvoiceDialog";
import type { Trip } from "@/types/trip";
import type { Driver } from "@/types/driver";
import type { Truck } from "@/types/truck";
import type { Customer } from "@/types/customer";
import type { TripSheetData } from "@/types/trip-sheet";
import type { TripClosureData } from "@/types/trip-closure";
import { n, calcTripExpenses } from "@/types/trip-sheet";
import { stageRowClass, type StageColor } from "@/lib/stage-colors";
import { useAutoRefresh } from "@/hooks/useAutoRefresh";
import { useWebSocketEvent } from "@/hooks/useWebSocketEvent";
import { RiCheckboxCircleLine as CheckCircle2, RiTimeLine as Clock, RiFileTextLine as FileText, RiAlertLine as AlertTriangle, RiDownloadLine as Download, RiEyeLine as Eye, RiCloseLine as X, RiDeleteBinLine as Trash2, RiStackLine as Layers, RiHistoryLine as History, RiAddLine as Plus, RiPencilLine as Pencil, RiFileList3Line as ClipboardList, RiCloseCircleLine as XCircle, RiArrowGoBackLine as RotateCcw } from "@remixicon/react";
import { PageSkeleton } from "@/components/ui/PageSkeleton";
import { showSuccess, showError } from "@/lib/feedback";
import { DateRangePill } from "@/components/ui/DateRangePill";
import { formatDateTime } from "@/lib/format-date";
import { Dialog } from "@/components/ui/Dialog";
import { cn } from "@/lib/utils";

import { PillSearch } from "@/components/ui/PillSearch";
import { ReportViewButton } from "@/components/ui/ReportViewButton";
import type { ResourceReport } from "@/lib/resource-report-pdf";
import { TRIP_CATEGORY_LABEL } from "@/components/trips/TripCategoryTag";
import { TripCategoryFilter, inTripCategory, type TripCategoryChoice } from "@/components/trips/TripCategoryFilter";
import { TripCategoryTag } from "@/components/trips/TripCategoryTag";

import { EmptyState } from "@/components/ui/EmptyState";
import { GlassSelect } from "@/components/ui/GlassSelect";
import dynamic from "next/dynamic";
import { PagedTbody } from "@/components/ui/PagedTbody";

// Dialogs load on demand, after the page has drawn (next/dynamic).
const EditRequestDialog = dynamic(() => import("@/components/attendance/EditRequestDialog").then((m) => m.EditRequestDialog));
const VerifyTripDialog = dynamic(() => import("@/components/trips/VerifyTripDialog").then((m) => m.VerifyTripDialog));
const TripSheetDialog = dynamic(() => import("@/components/trips/TripSheetDialog").then((m) => m.TripSheetDialog));
const BookingSheetDialog = dynamic(() => import("@/components/trips/BookingSheetDialog").then((m) => m.BookingSheetDialog));
const InvoicePreviewDialog = dynamic(() => import("@/components/trips/InvoicePreviewDialog").then((m) => m.InvoicePreviewDialog));
const GenerateCombinedInvoiceDialog = dynamic(() => import("@/components/trips/GenerateCombinedInvoiceDialog").then((m) => m.GenerateCombinedInvoiceDialog));
const CombinedInvoicePreviewDialog = dynamic(() => import("@/components/trips/CombinedInvoicePreviewDialog").then((m) => m.CombinedInvoicePreviewDialog));
const LRConsignmentDialog = dynamic(() => import("@/components/trips/LRConsignmentDialog").then((m) => m.LRConsignmentDialog));
const WaiveInvoiceDialog = dynamic(() => import("@/components/trips/WaiveInvoiceDialog").then((m) => m.WaiveInvoiceDialog));
const DABDialog = dynamic(() => import("@/components/trips/DABDialog").then((m) => m.DABDialog));
const CABDialog = dynamic(() => import("@/components/trips/CABDialog").then((m) => m.CABDialog));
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
type SheetDialogMode = "view" | "edit";

type PreviewState = {
  trip: Trip;
  closure: TripClosureData;
  sheet: TripSheetData | undefined;
  customer: Customer | undefined;
  invoiceType: InvoiceType;
  savedInvoice?: Partial<InvoiceFormData>;
  autoDownload?: boolean;
};

type InvoiceDialogState = { trip: Trip; savedInvoice: Partial<InvoiceFormData> | null };

type StatusFilter = "All" | "Pending" | "Verified" | "Invoiced" | "Rejected" | "Waived Invoice";

function StatusBadge({ status }: { status: "pending" | "verified" | "invoiced" | "rejected" | "waived" }) {
  const map = {
    pending:  "bg-warning-surface-strong text-warning-text",
    verified: "bg-success-surface-strong text-success-text",
    invoiced: "bg-accent-surface-strong text-accent-text",
    rejected: "bg-danger-surface-strong text-danger-text",
    waived:   "bg-purple-surface-strong text-purple-text",
  };
  const labels = { pending: "Pending", verified: "Verified", invoiced: "Invoiced", rejected: "Rejected", waived: "Waived Invoice" };
  return (
    <span className={`inline-flex items-center rounded-full px-2.5 py-1 text-caption-1-semibold ${map[status]}`}>
      {labels[status]}
    </span>
  );
}

export default function TripVerificationPage() {
  const { user } = useAuth();
  const isAdmin = user?.softwareDesignation === "Admin";

  const [trips, setTrips]         = useState<Trip[]>([]);
  const [drivers, setDrivers]     = useState<Driver[]>([]);
  const [trucks, setTrucks]       = useState<Truck[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [loading, setLoading]     = useState(true);
  const [refreshKey, setRefreshKey] = useState(0);

  const [closures, setClosures]     = useState<Map<string, TripClosureData>>(new Map());
  const [sheets, setSheets]         = useState<Map<string, TripSheetData>>(new Map());
  const [verifiedIds, setVerifiedIds]   = useState<Set<string>>(new Set());
  const [rejectedIds, setRejectedIds]   = useState<Set<string>>(new Set());
  const [invoicedIds, setInvoicedIds]   = useState<Set<string>>(new Set());
  const [invoiceData, setInvoiceData] = useState<Map<string, any>>(new Map());
  const [invoiceTypes, setInvoiceTypes] = useState<Map<string, InvoiceType>>(new Map());
  const [waivedIds, setWaivedIds]       = useState<Set<string>>(new Set());

  // Dialog state
  const [verifyTrip, setVerifyTrip]           = useState<Trip | null>(null);
  const [waiveTrip, setWaiveTrip]             = useState<Trip | null>(null);
  const [verifyTripReadOnly, setVerifyTripReadOnly] = useState(false);
  const [sheetTrip, setSheetTrip]             = useState<Trip | null>(null);
  const [sheetMode, setSheetMode]             = useState<SheetDialogMode>("view");
  const [bookingSheetTrip, setBookingSheetTrip] = useState<Trip | null>(null);
  const [bookingSheetReadOnly, setBookingSheetReadOnly] = useState(false);
  const [invoiceDialog, setInvoiceDialog]     = useState<InvoiceDialogState | null>(null);
  const [preview, setPreview]                 = useState<PreviewState | null>(null);
  const [lrDialogTrip, setLrDialogTrip]       = useState<Trip | null>(null);
  const [dabDialogTrip, setDabDialogTrip]     = useState<Trip | null>(null);
  const [cabDialogTrip, setCabDialogTrip]     = useState<Trip | null>(null);

  // Combined invoicing — select several Verified, not-yet-invoiced trips for the
  // same customer and raise one invoice covering all of them.
  const [combineSelection, setCombineSelection] = useState<Set<string>>(new Set());
  const [combineDialog, setCombineDialog] = useState<{ mode: "create" | "edit"; trips: Trip[] } | null>(null);
  const [combinePreview, setCombinePreview] = useState<{ trips: Trip[]; autoDownload?: boolean } | null>(null);

  // Editing an already-Invoiced trip's invoice is Admin-only by default. Anyone else
  // (Accounts) must send an Edit Request to Admin first — approving it grants the same
  // 8-hour window used everywhere else in the app (see routers/edit_approvals.py).
  const [activeApprovals, setActiveApprovals] = useState<EditApprovalRequest[]>([]);
  const [editRequestOpen, setEditRequestOpen] = useState(false);
  const [pendingEditInvoiceTrip, setPendingEditInvoiceTrip] = useState<Trip | null>(null);
  const [deleteRequestTrip, setDeleteRequestTrip] = useState<Trip | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  // Trip Category — stays set across the status cards, and scopes the View report too.
  const [category, setCategory] = useState<TripCategoryChoice>("");
  useGlobalSearchQuery(setSearchQuery);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("All");
  const [invoiceTypeFilter, setInvoiceTypeFilter] = useState<"All" | "Tax Invoice" | "Bill of Supply" | "Transport Memo">("All");
  const [page, setPage] = useState(1);
  const PAGE_SIZE = 10;
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [showReportModal, setShowReportModal] = useState(false);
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
  const [modalStatusFilter, setModalStatusFilter] = useState<"All" | "Pending" | "Rejected" | "Verified" | "Invoiced" | "Waived Invoice">("All");

  // Trip ids whose closure/sheet/invoice have already been fetched — so paging
  // back doesn't refetch. Reset when the trip list reloads.
  const fetchedDetailIds = useRef<Set<string>>(new Set());

  async function loadAll() {
    // Only the trip list + reference data + status flags load here (a few
    // requests). Closures, sheets and invoices are fetched lazily per visible
    // page — see the effect below — so this page no longer fires a request per
    // trip on load, which was exhausting the DB connection pool.
    //
    // allSettled, not all — a single failed source (e.g. right after relogin)
    // must not blank the whole table; each keeps its last-known-good state
    // and a toast names what didn't refresh.
    const [allTrips, d, tr, c] = await Promise.allSettled([
      tripsApi.list(), driversApi.list(), trucksApi.list(), customersApi.list(),
    ]);
    const failed: string[] = [];
    if (d.status === "fulfilled") setDrivers(d.value); else failed.push("Drivers");
    if (tr.status === "fulfilled") setTrucks(tr.value); else failed.push("Trucks");
    if (c.status === "fulfilled") setCustomers(c.value); else failed.push("Customers");

    if (allTrips.status === "fulfilled") {
      // All trips with a sheet — covers verification + finalization in one list
      // A trip returned to Completed Trips (Reject & Return) keeps its sheet but
      // has no closing: it waits there until it is closed again.
      const sheettedTrips = allTrips.value.filter((t) => (t as any).hasSheet === true && (t as any).hasClosure !== false);
      setTrips(sheettedTrips);

      const verified  = new Set<string>(allTrips.value.filter((t) => (t as any).verificationStatus === "verified").map((t) => t.id));
      const rejected  = new Set<string>(allTrips.value.filter((t) => (t as any).verificationStatus === "rejected").map((t) => t.id));
      const invoiced  = new Set<string>(allTrips.value.filter((t) => (t as any).isInvoiced === true).map((t) => t.id));
      const waived    = new Set<string>(allTrips.value.filter((t) => (t as any).invoiceWaived === true).map((t) => t.id));
      setVerifiedIds(verified); setRejectedIds(rejected); setInvoicedIds(invoiced); setWaivedIds(waived);
      fetchedDetailIds.current = new Set();
    } else {
      failed.push("Trips");
    }

    if (failed.length > 0) {
      showError(`Couldn't refresh ${failed.join(", ")} — showing last known data.`);
    }
  }

  useEffect(() => { loadAll().catch(() => {}).finally(() => setLoading(false)); }, [refreshKey]);
  useAutoRefresh(() => setRefreshKey(k => k + 1), 10000);
  useWebSocketEvent("trip_updated",    () => setRefreshKey(k => k + 1));
  useWebSocketEvent("trip_closed",     () => setRefreshKey(k => k + 1));
  useWebSocketEvent("sheet_collected", () => setRefreshKey(k => k + 1));
  useWebSocketEvent("sheet_entered",   () => setRefreshKey(k => k + 1));

  useEffect(() => {
    if (isAdmin) return;
    editApprovalsApi.getMyActive().then(setActiveApprovals).catch(() => {});
  }, [isAdmin]);
  useWebSocketEvent("edit_approval_updated", () => {
    if (isAdmin) return;
    editApprovalsApi.getMyActive().then(setActiveApprovals).catch(() => {});
  });

  function hasActiveEditInvoiceApproval(tripId: string): boolean {
    return activeApprovals.some((a) =>
      a.resourceType === "Trip" &&
      String(a.resourceId) === tripId &&
      a.action === "Edit" &&
      a.expiresAt != null &&
      new Date(a.expiresAt.endsWith("Z") ? a.expiresAt : a.expiresAt + "Z") > new Date()
    );
  }

  const driverById   = new Map(drivers.map((d) => [d.driverId, d]));
  const truckById    = new Map(trucks.map((t) => [t.truckId, t]));
  const customerById = new Map(customers.map((c) => [c.id, c]));

  // ── Verification handlers ──────────────────────────────────────────────────
  function openBookingSheet(trip: Trip, readOnly: boolean) {
    setVerifyTrip(null); setBookingSheetTrip(trip); setBookingSheetReadOnly(readOnly);
  }

  async function handleBookingSheetSubmit(data: TripClosureData) {
    if (!bookingSheetTrip) return;
    try {
      const updated = await tripsApi.close(bookingSheetTrip.id, data);
      setClosures((prev) => new Map([...prev, [bookingSheetTrip.id, updated]]));
      const fresh = await reloadTripAndSheet(bookingSheetTrip.id, setTrips, setSheets);
      setVerifyTrip(fresh ?? bookingSheetTrip); setBookingSheetTrip(null);
      showSuccess("Booking sheet saved.");
    } catch (err: unknown) { showError(err instanceof Error ? err.message : "Failed to save booking sheet."); }
  }

  function openSheetDialog(trip: Trip, mode: SheetDialogMode) {
    setVerifyTrip(null); setSheetTrip(trip); setSheetMode(mode);
  }

  async function handleSaveSheet(data: TripSheetData) {
    if (!sheetTrip) return;
    try {
      const saved = await tripsApi.upsertSheet(sheetTrip.id, data);
      setSheets((prev) => new Map([...prev, [sheetTrip.id, saved]]));
      const fresh = await reloadTripAndSheet(sheetTrip.id, setTrips, setSheets);
      setVerifyTrip(fresh ?? sheetTrip); setSheetTrip(null);
      showSuccess("Trip sheet saved.");
    } catch (err: unknown) { showError(err instanceof Error ? err.message : "Failed to save trip sheet."); }
  }

  // Verify Trip → Driver Batta marked wrong → corrected amount saved on the trip sheet
  // (the server works out the sheet's totals again).
  async function handleSaveDriverBatta(amount: string): Promise<boolean> {
    if (!verifyTrip) return false;
    const sheet = sheets.get(verifyTrip.id);
    if (!sheet) return false;
    try {
      const saved = await tripsApi.upsertSheet(verifyTrip.id, { ...sheet, driverPay: amount });
      setSheets((prev) => new Map([...prev, [verifyTrip.id, saved]]));
      const id = verifyTrip.id;
      reloadTripAndSheet(id, setTrips, setSheets)
        .then((fresh) => { if (fresh) setVerifyTrip((v) => (v && v.id === id ? fresh : v)); });
      showSuccess(`Driver Batta for ${verifyTrip.tripId} updated to ₹${Number(amount).toLocaleString("en-IN", { minimumFractionDigits: 2 })}.`);
      return true;
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to update the Driver Batta.");
      return false;
    }
  }

  async function handleConfirmVerification(inTripOk = false) {
    if (!verifyTrip) return;
    try {
      const updated = await tripsApi.verify(verifyTrip.id, inTripOk);
      setVerifiedIds((prev) => new Set([...prev, verifyTrip.id]));
      setRejectedIds((prev) => { const s = new Set(prev); s.delete(verifyTrip.id); return s; });
      // SHIFTING trips and "To Be Paid" trips are auto-waived by the backend on
      // verify (neither is ever invoiced to a customer) — reflect that immediately
      // instead of waiting for the next refresh.
      if (updated.invoiceWaived) {
        setWaivedIds((prev) => new Set([...prev, verifyTrip.id]));
      }
      setVerifyTrip(null);
      const toInvoice = !updated.invoiceWaived && !updated.isInvoiced;
      showSuccess(
        updated.invoiceWaived
          ? "Trip verified — this trip isn't invoiced, so it was automatically marked Waived Invoice."
          : toInvoice ? "Trip verified. Its invoice is filled in: check it, then generate it."
          : "Trip verified successfully."
      );
      if (toInvoice) await openInvoice(updated.id);
    } catch (err: unknown) { showError(err instanceof Error ? err.message : "Failed to verify trip."); }
  }

  async function handleRejectVerification(reason: string) {
    if (!verifyTrip) return;
    try {
      await tripsApi.rejectVerification(verifyTrip.id, reason);
      setRejectedIds((prev) => new Set([...prev, verifyTrip.id]));
      setVerifiedIds((prev) => { const s = new Set(prev); s.delete(verifyTrip.id); return s; });
      setVerifyTrip(null);
      showSuccess("Trip sheet sent back to Docs team with rejection reason.");
    } catch (err: unknown) { showError(err instanceof Error ? err.message : "Failed to reject trip."); }
  }

  async function handleWaiveInvoice(trip: Trip, reason: string) {
    try {
      await tripsApi.waiveInvoice(trip.id, reason);
      setWaivedIds((prev) => new Set([...prev, trip.id]));
      setWaiveTrip(null);
      showSuccess("Invoice waived. Trip marked as complete without invoicing.");
    } catch (err: unknown) { showError(err instanceof Error ? err.message : "Failed to waive invoice."); }
  }

  async function handleDeleteSubmit(trip: Trip, reason: string) {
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

  // ── Invoice handlers ───────────────────────────────────────────────────────
  /** The trip, its sheet and closing as they are now, put on the page: the hire can change up to and while verifying. */
  async function freshTrip(tripId: string): Promise<Trip> {
    const [trip, sheet, closure] = await Promise.all([tripsApi.get(tripId), tripsApi.getSheet(tripId), tripsApi.getClosure(tripId)]);
    if (sheet) setSheets((prev) => new Map(prev).set(tripId, sheet));
    if (closure) setClosures((prev) => new Map(prev).set(tripId, closure));
    setTrips((prev) => prev.map((t) => (t.id === tripId ? { ...t, ...trip } : t)));
    return trip;
  }

  /** A new invoice, filled in by the ERP's rules (lib/invoice-rules.ts). */
  async function openInvoice(tripId: string) {
    try {
      const trip = await freshTrip(tripId);
      setInvoiceDialog({ trip, savedInvoice: null });
    } catch (err: unknown) { showError(err instanceof Error ? err.message : "Couldn't open this trip's invoice."); }
  }

  // The assistant was asked for a trip's invoice: verified, the invoice opens; else its verification, and the invoice after it.
  // It waits for the page's data, as the customer decides the invoice type.
  const { invoiceTrip, setInvoiceTrip } = useChat();
  useEffect(() => {
    if (!invoiceTrip || loading) return;
    setInvoiceTrip(null);
    freshTrip(invoiceTrip)
      .then((trip) => {
        if (trip.verificationStatus === "verified") { setVerifyTrip(null); setInvoiceDialog({ trip, savedInvoice: null }); }
        else { setInvoiceDialog(null); setVerifyTripReadOnly(false); setVerifyTrip(trip); }
      })
      .catch((err: unknown) => showError(err instanceof Error ? err.message : "Couldn't open this trip."));
  }, [invoiceTrip, loading]); // eslint-disable-line react-hooks/exhaustive-deps

  async function handleInvoiceSubmit(data: InvoiceFormData, invoiceType: InvoiceType) {
    if (!invoiceDialog) return;
    const { trip } = invoiceDialog;
    try {
      await tripsApi.invoice(trip.id, {
        invoice_no: data.invoiceNo, invoice_date: data.invoiceDate || null,
        invoice_type: data.invoiceType, bill_to: data.billTo, gst_number: data.gstNumber,
        mode_of_shipment: data.modeOfShipment, container_type: data.containerType,
        cfs: data.cfs, shipping_line: data.shippingLine, vessel_name: data.vesselName,
        origin: data.from, destination: data.to, container_no: data.containerNo,
        consignee: data.consignee, services: data.services, bank_name: data.bankName,
        branch_name: data.branchName, account_number: data.accountNumber,
        ifsc_code: data.ifscCode, contact_person: data.contactPerson,
        email: data.email, contact: data.contact, narration: data.narration,
        gst_applicable: data.gstApplicable, igst_applicable: data.igstApplicable,
      });
      setInvoicedIds((prev) => new Set([...prev, trip.id]));
      // A new trip object, so the search (cached per trip) finds the new number.
      noteInvoiceNo([trip.id], data.invoiceNo);
      const [savedClosure, savedInv] = await Promise.all([
        tripsApi.getClosure(trip.id).catch(() => null),
        tripsApi.getInvoice(trip.id).catch(() => null),
      ]);
      if (savedClosure) setClosures((prev) => new Map(prev).set(trip.id, savedClosure));
      if (savedInv) setInvoiceData((prev) => new Map(prev).set(trip.id, savedInv));
      setInvoiceTypes((prev) => new Map(prev).set(trip.id, invoiceType));
      setInvoiceDialog(null);
      if (savedClosure) {
        setPreview({ trip, closure: savedClosure, sheet: sheets.get(trip.id), customer: customerById.get(trip.customerId), invoiceType, savedInvoice: data });
      }
      showSuccess("Invoice generated successfully.");
    } catch (err: unknown) { showError(err instanceof Error ? err.message : "Failed to generate invoice."); }
  }

  function rawToSavedInvoice(raw: Record<string, unknown>): Partial<InvoiceFormData> {
    const s = (v: unknown) => (v != null ? String(v) : "");
    const yn = (v: unknown): "Yes" | "No" => (String(v) === "Yes" ? "Yes" : "No");
    return {
      invoiceNo: s(raw.invoice_no), invoiceDate: s(raw.invoice_date),
      invoiceType: (raw.invoice_type as InvoiceType | undefined) ?? "Bill of Supply",
      billTo: s(raw.bill_to), gstNumber: s(raw.gst_number),
      modeOfShipment: s(raw.mode_of_shipment), containerType: s(raw.container_type),
      cfs: s(raw.cfs), shippingLine: s(raw.shipping_line), vesselName: s(raw.vessel_name),
      from: s(raw.origin), to: s(raw.destination), containerNo: s(raw.container_no),
      consignee: s(raw.consignee),
      services: Array.isArray(raw.services) && (raw.services as unknown[]).length > 0
        ? raw.services as InvoiceFormData["services"]
        : [{ descriptionOfService: "", sacCode: "", sacId: "", gstRate: "", quantity: "", rate: "" }],
      bankName: s(raw.bank_name), branchName: s(raw.branch_name),
      accountNumber: s(raw.account_number), ifscCode: s(raw.ifsc_code),
      contactPerson: s(raw.contact_person), email: s(raw.email),
      contact: s(raw.contact), narration: s(raw.narration),
      gstApplicable: yn(raw.gst_applicable), igstApplicable: yn(raw.igst_applicable),
    };
  }

  // Fetches (and caches into closures/sheets/invoiceData) closure + sheet + latest
  // invoice for a set of trip ids that may belong to a combined-invoice group —
  // siblings can live on a different page than the one currently visible, so the
  // normal per-page lazy loader (below) can't be relied on to have them yet.
  async function fetchGroupDetails(ids: string[]) {
    const missingCl = ids.filter((id) => !closures.has(id));
    const missingSh = ids.filter((id) => !sheets.has(id));
    const [cls, shs, invs] = await Promise.all([
      missingCl.length ? tripsApi.getClosuresBulk(missingCl).catch(() => null) : Promise.resolve(null),
      missingSh.length ? tripsApi.getSheetsBulk(missingSh).catch(() => null) : Promise.resolve(null),
      tripsApi.getInvoicesBulk(ids).catch(() => null),
    ]);
    if (cls) setClosures((prev) => new Map([...prev, ...cls]));
    if (shs) setSheets((prev) => new Map([...prev, ...shs]));
    if (invs) setInvoiceData((prev) => new Map([...prev, ...invs]));
  }

  async function handleEditInvoice(trip: Trip) {
    if (!isAdmin && !hasActiveEditInvoiceApproval(trip.id)) {
      setPendingEditInvoiceTrip(trip);
      setEditRequestOpen(true);
      return;
    }
    const raw = await tripsApi.getInvoice(trip.id).catch(() => null);
    if (!raw) return;
    const invNo = String((raw as Record<string, unknown>).invoice_no ?? "");
    const groupIds = invNo ? await tripsApi.getInvoiceGroup(invNo).catch(() => []) : [];
    if (groupIds.length > 1) {
      const idStrs = groupIds.map(String);
      await fetchGroupDetails(idStrs);
      setCombineDialog({ mode: "edit", trips: trips.filter((t) => idStrs.includes(t.id)) });
      return;
    }
    setInvoiceDialog({ trip, savedInvoice: rawToSavedInvoice(raw as Record<string, unknown>) });
  }

  // New trip objects with the invoice number, so the search (cached per trip) finds it.
  function noteInvoiceNo(ids: string[], invoiceNo: unknown) {
    if (typeof invoiceNo !== "string" || !invoiceNo) return;
    const set = new Set(ids);
    setTrips((prev) => prev.map((t) => (set.has(t.id) ? { ...t, invoiceNo } : t)));
  }

  async function handleCombinedInvoiceSubmit(payload: Record<string, unknown>) {
    if (!combineDialog) return;
    try {
      if (combineDialog.mode === "create") {
        const updatedTrips = await tripsApi.invoiceCombined(payload);
        const ids = updatedTrips.map((t) => t.id);
        setInvoicedIds((prev) => new Set([...prev, ...ids]));
        setInvoiceTypes((prev) => { const next = new Map(prev); for (const id of ids) next.set(id, payload.invoice_type as InvoiceType); return next; });
        setCombineSelection(new Set());
        noteInvoiceNo(ids, payload.invoice_no);
        await fetchGroupDetails(ids);
        setCombineDialog(null);
        setCombinePreview({ trips: updatedTrips, autoDownload: false });
        showSuccess(`Combined invoice generated for ${ids.length} trips.`);
      } else {
        const { trips: tripLines, ...shared } = payload as { trips: Record<string, unknown>[] } & Record<string, unknown>;
        for (const line of tripLines) {
          const { trip_id, ...lineFields } = line as { trip_id: number } & Record<string, unknown>;
          await tripsApi.invoice(String(trip_id), { ...shared, ...lineFields });
        }
        const ids = combineDialog.trips.map((t) => t.id);
        noteInvoiceNo(ids, shared.invoice_no);
        await fetchGroupDetails(ids);
        setCombineDialog(null);
        showSuccess("Combined invoice updated.");
      }
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to save combined invoice.");
    }
  }

  // A trip can join the current combined-invoice selection only if it's Verified,
  // not yet invoiced, and — once a selection exists — shares the first selected
  // trip's customer and "billed to Self/CGI" state (mixing either would produce an
  // invoice with an ambiguous bill-to / invoice-type).
  function canJoinCombineSelection(trip: Trip): boolean {
    if (!verifiedIds.has(trip.id) || invoicedIds.has(trip.id) || waivedIds.has(trip.id)) return false;
    if (combineSelection.size === 0) return true;
    const first = trips.find((t) => combineSelection.has(t.id));
    if (!first) return true;
    return trip.customerId === first.customerId && (trip.billTo === "SELF/CGI") === (first.billTo === "SELF/CGI");
  }

  function toggleCombineSelection(trip: Trip) {
    setCombineSelection((prev) => {
      const next = new Set(prev);
      if (next.has(trip.id)) next.delete(trip.id);
      else if (canJoinCombineSelection(trip)) next.add(trip.id);
      return next;
    });
  }

  async function openCombineGenerateDialog() {
    const selected = trips.filter((t) => combineSelection.has(t.id));
    if (selected.length < 2) return;
    await fetchGroupDetails(selected.map((t) => t.id));
    setCombineDialog({ mode: "create", trips: selected });
  }

  async function handleEditInvoiceRequestSubmit(reason: string) {
    if (!pendingEditInvoiceTrip) return;
    try {
      await editApprovalsApi.create({
        resourceType: "Trip",
        resourceId: parseInt(pendingEditInvoiceTrip.id, 10),
        resourceName: pendingEditInvoiceTrip.bookingReferenceNo || pendingEditInvoiceTrip.tripId,
        action: "Edit",
        reason,
      });
      showSuccess("Edit request sent to Admin.");
      setEditRequestOpen(false);
      setPendingEditInvoiceTrip(null);
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to send edit request.");
    }
  }

  async function openPreview(trip: Trip, autoDownload = false) {
    const closure = closures.get(trip.id);
    if (!closure) return;
    const raw = await tripsApi.getInvoice(trip.id).catch(() => null);
    const invNo = raw ? String((raw as Record<string, unknown>).invoice_no ?? "") : "";
    const groupIds = invNo ? await tripsApi.getInvoiceGroup(invNo).catch(() => []) : [];
    if (groupIds.length > 1) {
      const idStrs = groupIds.map(String);
      await fetchGroupDetails(idStrs);
      setCombinePreview({ trips: trips.filter((t) => idStrs.includes(t.id)), autoDownload });
      return;
    }
    let savedInvoice: Partial<InvoiceFormData> | undefined;
    if (raw) { savedInvoice = rawToSavedInvoice(raw as Record<string, unknown>); }
    setPreview({
      trip, closure, sheet: sheets.get(trip.id),
      customer: customerById.get(trip.customerId),
      invoiceType: savedInvoice?.invoiceType ?? invoiceTypes.get(trip.id) ?? "Bill of Supply",
      savedInvoice, autoDownload,
    });
  }

  const fmt = (v: number) =>
    `₹${v.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  const fromMs = dateFrom ? new Date(dateFrom).setHours(0, 0, 0, 0) : null;
  const toMs   = dateTo   ? new Date(dateTo).setHours(23, 59, 59, 999) : null;




  // Date range reference depends on status:
  //  - Invoiced trips → invoice_date (when the invoice was raised)
  //  - Otherwise (Pending etc.) → scheduledDate (the trip date), since there is no invoice date yet
  function inReportRange(t: Trip) {
    if (!fromMs && !toMs) return true;
    let ms: number | null = null;
    const inv = invoiceData.get(t.id);
    if (invoicedIds.has(t.id) && inv?.invoice_date) {
      ms = new Date(inv.invoice_date as string).getTime();
    } else if (t.scheduledDate) {
      ms = new Date(t.scheduledDate + "T00:00:00").getTime();
    }
    if (ms === null) return true;
    return !(fromMs && ms < fromMs) && !(toMs && ms > toMs);
  }

  // The date range beside the View button only filters that report (see the
  // View modal, which uses inReportRange) — the table always lists every trip.
  const searched = useMemo(
    () => trips.filter((t) => tripMatchesSearch(t, searchQuery, trucks, drivers, customers)),
    [trips, searchQuery, trucks, drivers, customers],
  );
  // The status cards count within the chosen category (as on Trip History)…
  const allFiltered = useMemo(() => searched.filter((t) => inTripCategory(t, category)), [searched, category]);

  // …and the category pill counts within the chosen status card.
  const stageTrips = useMemo(() => searched
    .filter((t) => {
      if (statusFilter === "Pending")        return !verifiedIds.has(t.id) && !rejectedIds.has(t.id) && !invoicedIds.has(t.id) && !waivedIds.has(t.id);
      if (statusFilter === "Rejected")       return rejectedIds.has(t.id);
      if (statusFilter === "Verified")       return verifiedIds.has(t.id) && !invoicedIds.has(t.id) && !waivedIds.has(t.id);
      if (statusFilter === "Waived Invoice") return waivedIds.has(t.id) && !invoicedIds.has(t.id);
      if (statusFilter === "Invoiced") {
        if (!invoicedIds.has(t.id)) return false;
        if (invoiceTypeFilter !== "All") {
          const invType = (invoiceData.get(t.id)?.invoice_type ?? "") as string;
          return invType === invoiceTypeFilter;
        }
        return true;
      }
      return true;
    })
    .sort((a, b) => {
      const order = (t: Trip) => invoicedIds.has(t.id) ? 4 : waivedIds.has(t.id) ? 3 : verifiedIds.has(t.id) ? 1 : rejectedIds.has(t.id) ? 2 : 0;
      return order(a) - order(b);
    }), [searched, statusFilter, invoiceTypeFilter, invoiceData, verifiedIds, rejectedIds, invoicedIds, waivedIds]);
  const filteredTrips = useMemo(() => stageTrips.filter((t) => inTripCategory(t, category)), [stageTrips, category]);

  const totalPages = Math.max(1, Math.ceil(filteredTrips.length / PAGE_SIZE));
  const safePage   = Math.min(page, totalPages);
  const paginatedTrips = useMemo(
    () => filteredTrips.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE),
    [filteredTrips, safePage],
  );

  // Lazy-load closure + sheet (+ invoice, if invoiced) for ONLY the current
  // page's trips. Cached via fetchedDetailIds so paging back doesn't refetch.
  useEffect(() => {
    const toFetch = paginatedTrips.filter((t) => !fetchedDetailIds.current.has(t.id));
    if (toFetch.length === 0) return;
    let cancelled = false;
    (async () => {
      // One bulk request each for the whole page, instead of up to 3 per trip.
      const ids = toFetch.map((t) => t.id);
      const invIds = ids.filter((id) => invoicedIds.has(id));
      const [cls, shs, invs] = await Promise.all([
        tripsApi.getClosuresBulk(ids).catch(() => null),
        tripsApi.getSheetsBulk(ids).catch(() => null),
        invIds.length ? tripsApi.getInvoicesBulk(invIds).catch(() => null) : Promise.resolve(new Map()),
      ]);
      if (cancelled) return;
      if (cls) setClosures((prev) => new Map([...prev, ...cls]));
      if (shs) setSheets((prev) => new Map([...prev, ...shs]));
      if (invs) setInvoiceData((prev) => new Map([...prev, ...invs]));
      if (cls && shs && invs) for (const id of ids) fetchedDetailIds.current.add(id);
    })();
    return () => { cancelled = true; };
  }, [paginatedTrips, invoicedIds]);

  // The report modal / PDF filters and displays invoice data across ALL invoiced
  // trips (not just the visible page), so when it opens we bulk-fetch any invoice
  // data not already cached.
  useEffect(() => {
    if (!showReportModal) return;
    const missing = trips.filter((t) => invoicedIds.has(t.id) && !invoiceData.has(t.id));
    if (missing.length === 0) return;
    let cancelled = false;
    tripsApi.getInvoicesBulk(missing.map((t) => t.id))
      .then((invs) => { if (!cancelled) setInvoiceData((prev) => new Map([...prev, ...invs])); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [showReportModal, trips, invoicedIds]);

  if (loading) return <PageSkeleton hasButton={false} hasSearch columns={10} />;

  // Counts for filter cards
  const pendingCount       = allFiltered.filter((t) => !verifiedIds.has(t.id) && !rejectedIds.has(t.id) && !invoicedIds.has(t.id) && !waivedIds.has(t.id)).length;
  const rejectedCount      = allFiltered.filter((t) => rejectedIds.has(t.id)).length;
  const verifiedCount      = allFiltered.filter((t) => verifiedIds.has(t.id) && !invoicedIds.has(t.id) && !waivedIds.has(t.id)).length;
  const invoicedCount      = allFiltered.filter((t) => invoicedIds.has(t.id)).length;
  const waivedInvoiceCount = allFiltered.filter((t) => waivedIds.has(t.id) && !invoicedIds.has(t.id)).length;

  const FILTER_CARDS: { key: StatusFilter; label: string; count: number; color: string }[] = [
    { key: "All",            label: "All Trips",      count: allFiltered.length,   color: "border-separator-border bg-background-primary-default text-text-primary" },
    { key: "Pending",        label: "Pending",        count: pendingCount,          color: "border-warning-border bg-warning-surface text-warning-text" },
    { key: "Rejected",       label: "Rejected",       count: rejectedCount,         color: "border-danger-border bg-danger-surface text-danger-text" },
    { key: "Verified",       label: "Verified",       count: verifiedCount,         color: "border-success-border bg-success-surface text-success-text" },
    { key: "Invoiced",       label: "Invoiced",       count: invoicedCount,         color: "border-accent-border bg-accent-surface text-accent-text" },
    { key: "Waived Invoice", label: "Waived Invoice", count: waivedInvoiceCount,    color: "border-purple-border bg-purple-surface text-purple-text" },
  ];

  return (
    <div className="animate-stagger flex flex-col gap-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3.5">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-success-border bg-success-surface text-success-text shadow-sm">
            <FileText className="h-5 w-5" />
          </span>
          <div>
            <h1 className="text-title-1-semibold tracking-tight text-text-primary">Verification & Invoicing</h1>
            <p className="mt-0.5 text-sm text-text-secondary">Verify trip data and generate invoices in one place</p>
          </div>
        </div>
        {isAdmin && (
<button
          type="button"
          onClick={openEditHistory}
          className="flex h-10 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-border-button-default bg-background-primary-default px-4 text-body-semibold text-text-primary shadow-sm transition duration-300 hover:bg-fill-2"
        >
          <History className="h-4 w-4" />
          Edit History
        </button>
)}
      </div>
      {/* Toolbar: search on the left, invoice-date range + View on the right */}
      <div className="flex flex-wrap items-center gap-3">
        <PillSearch placeholder="Search by truck no., driver, trip ID, invoice no…" value={searchQuery} onChange={setSearchQuery} />
        <TripCategoryFilter tour="trip-category-filter" trips={stageTrips} value={category} onChange={(v) => { setCategory(v); setPage(1); }} />
        <div className="ml-auto flex flex-wrap items-center gap-3">
          <div title="Invoice Date — scopes the View report to trips invoiced in this range">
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
            title="View and download invoiced trips for selected date range"
            className="flex h-10 items-center gap-2 whitespace-nowrap rounded-full bg-accent-solid px-5 text-body-medium text-on-solid shadow-sm transition duration-300 hover:bg-accent-solid-hover hover:shadow-md"
          >
            <Eye className="h-4 w-4" />
            View
          </button>
        </div>
      </div>

      {/* Filter cards */}
      <div data-tour="verify-stats" className="grid grid-cols-2 gap-3 sm:grid-cols-6">
        {FILTER_CARDS.map(({ key, label, count, color }) => (
          <button
            key={key}
            type="button"
            onClick={() => { setStatusFilter(key); setPage(1); if (key !== "Invoiced") setInvoiceTypeFilter("All"); }}
            className={`rounded-xl border px-4 py-3 text-left transition focus:outline-none focus:ring-2 focus:ring-accent-border-strong ${color} ${statusFilter === key ? "ring-2 ring-accent-solid shadow-md" : "hover:shadow-sm"}`}
          >
            <p className="text-caption-1-semibold opacity-70">{label}</p>
            <p className="mt-1 text-title-1-semibold">{count}</p>
          </button>
        ))}
      </div>

      {/* Workflow steps legend + invoice type sub-filter */}
      <div data-tour="verify-workflow" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-separator-border bg-fill-1 px-4 py-2.5 text-xs text-text-secondary">
        <div className="flex flex-wrap items-center gap-3">
          <span className="font-semibold text-text-secondary">Workflow:</span>
          <span className="flex items-center gap-1"><Clock className="h-3.5 w-3.5 text-warning-text" /> Pending → verify trip data</span>
          <span className="text-text-tertiary">›</span>
          <span className="flex items-center gap-1"><CheckCircle2 className="h-3.5 w-3.5 text-success-text" /> Verified → generate invoice</span>
          <span className="text-text-tertiary">›</span>
          <span className="flex items-center gap-1"><FileText className="h-3.5 w-3.5 text-accent-text" /> Invoiced</span>
        </div>
        {/* Invoice type sub-filter — only visible when Invoiced tab is selected */}
        {statusFilter === "Invoiced" && <div className="flex items-center gap-1">
          <span className="mr-1 text-caption-2-semibold text-text-tertiary">Invoice Type:</span>
          {(["All", "Tax Invoice", "Bill of Supply", "Transport Memo"] as const).map((opt) => (
            <button
              key={opt}
              type="button"
              onClick={() => { setInvoiceTypeFilter(opt); setPage(1); }}
              className={`rounded-full px-2.5 py-0.5 text-caption-2-semibold transition-colors ${
                invoiceTypeFilter === opt
                  ? "bg-accent-solid text-on-solid shadow-sm"
                  : "border border-separator-border bg-background-primary-default text-text-secondary hover:border-accent-border-strong hover:text-accent-text"
              }`}
            >
              {opt}
            </button>
          ))}
        </div>}
      </div>

      {/* Combined-invoice selection bar */}
      {combineSelection.size > 0 && (() => {
        const selected = trips.filter((t) => combineSelection.has(t.id));
        const selectedCustomer = selected[0] ? customerById.get(selected[0].customerId) : undefined;
        const total = selected.reduce((sum, t) => sum + (sheets.get(t.id) ? n(sheets.get(t.id)!.hireAmount) : 0), 0);
        const canGenerate = selected.length >= 2;
        return (
          <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-purple-border bg-purple-surface px-5 py-3.5 shadow-sm">
            <div className="flex items-center gap-3.5">
              <span className="relative flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-purple-border bg-purple-surface-strong text-purple-text shadow-sm">
                <Layers className="h-5 w-5" />
                <span className="absolute -right-1.5 -top-1.5 flex h-5 min-w-5 items-center justify-center rounded-full bg-purple-solid px-1 text-caption-2-semibold text-on-solid shadow-sm">
                  {selected.length}
                </span>
              </span>
              <div>
                <p className="text-body-semibold text-text-primary">
                  {selected.length} trip{selected.length !== 1 ? "s" : ""} selected
                  <span className="mx-1.5 text-text-tertiary">·</span>
                  <span className="text-purple-text">{selectedCustomer?.name ?? "no customer"}</span>
                </p>
                <p className="mt-0.5 text-xs text-text-secondary">
                  Approx total <span className="font-semibold text-text-primary">{fmt(total)}</span>
                  {!canGenerate && <span className="ml-2 text-warning-text">· select at least 1 more trip to combine</span>}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={() => setCombineSelection(new Set())}
                className="rounded-full border border-separator-border bg-background-primary-default px-4 py-2 text-caption-1-semibold text-text-secondary shadow-sm transition-colors hover:border-border-button-default hover:bg-fill-2"
              >
                Clear
              </button>
              <button
                type="button"
                onClick={openCombineGenerateDialog}
                disabled={!canGenerate}
                title={!canGenerate ? "Select at least 2 trips to combine" : undefined}
                className="flex items-center gap-2 whitespace-nowrap rounded-full bg-purple-solid px-5 py-2 text-caption-1-semibold text-on-solid shadow-sm transition duration-300 hover:shadow-md disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:shadow-sm"
              >
                <FileText className="h-3.5 w-3.5" />
                Generate Combined Invoice
              </button>
            </div>
          </div>
        );
      })()}

      {filteredTrips.length === 0 ? (
        <div className="rounded-xl border border-separator-border bg-background-primary-default p-10 text-center text-sm text-text-secondary">
          {allFiltered.length === 0
            ? <>No trips ready. Add a trip sheet on the{" "}<a href="/trips/reconciliation" className="text-accent-text underline">Reconciliation</a> page first.</>
            : "No trips match this filter."}
        </div>
      ) : (
        <>
          <div className="overflow-auto max-h-[75vh] rounded-xl border border-separator-border bg-background-primary-default">
            <table className="w-full min-w-[1200px] text-left text-sm whitespace-nowrap">
              <thead className="sticky top-0 z-10">
                <tr className="border-b border-separator-border bg-fill-1">
                  {[
                    ...(statusFilter === "Verified" ? ["Combine"] : []),
                    "Status", "Actions", "Date", "Vehicle", "Driver", "Container No", "From → To", "Trip ID", "Booking Ref",
                    "Hire Amt", "Expense", "Invoice No", "Delete",
                  ].map((col) => (
                    <th key={col} className="px-4 py-3 text-caption-1-semibold text-text-secondary">
                      {col}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-separator-border">
                {paginatedTrips.map((trip) => {
                  const closure    = closures.get(trip.id);
                  const sheet      = sheets.get(trip.id);
                  const driver     = driverById.get(trip.driverId);
                  const truck      = truckById.get(trip.vehicleId);
                  const isVerified  = verifiedIds.has(trip.id);
                  const isRejected  = rejectedIds.has(trip.id);
                  const isInvoiced  = invoicedIds.has(trip.id);
                  const isWaived    = waivedIds.has(trip.id) && !isInvoiced;
                  const inv         = invoiceData.get(trip.id);

                  const hireAmt    = sheet ? n(sheet.hireAmount) : 0;
                  const expenseAmt = sheet ? calcTripExpenses(sheet) : 0;
                  const invNo      = inv?.invoice_no ?? "—";
                  const invType    = (inv?.invoice_type ?? invoiceTypes.get(trip.id) ?? "") as string;
                  const invTypeBadge = invType === "Bill of Supply" ? "bg-success-surface-strong text-success-text"
                    : invType === "Transport Memo" ? "bg-orange-surface-strong text-orange-text"
                    : invType === "Tax Invoice" ? "bg-accent-surface-strong text-accent-text" : "";

                  const tripStatus = isInvoiced ? "invoiced" : isWaived ? "waived" : isVerified ? "verified" : isRejected ? "rejected" : "pending";
                  // Row tint matches the filter cards: Invoiced→blue, Waived→purple, Verified→emerald, Rejected→rose, Pending→yellow.
                  const stageColor: StageColor = isInvoiced ? "blue" : isWaived ? "purple" : isVerified ? "emerald" : isRejected ? "rose" : "yellow";

                  return (
                    <tr
                      key={trip.id}
                      className={stageRowClass(stageColor)}
                    >
                      {statusFilter === "Verified" && (
                        <td className="px-4 py-3">
                          {isVerified && !isInvoiced && !isWaived && (
                            <input
                              type="checkbox"
                              checked={combineSelection.has(trip.id)}
                              disabled={!combineSelection.has(trip.id) && !canJoinCombineSelection(trip)}
                              onChange={() => toggleCombineSelection(trip)}
                              title={!combineSelection.has(trip.id) && !canJoinCombineSelection(trip)
                                ? "Combined invoices must share the same customer and bill-to"
                                : "Select for combined invoice"}
                              className="h-4 w-4 rounded border-border-button-default text-purple-text focus:ring-purple-solid disabled:cursor-not-allowed disabled:opacity-30"
                            />
                          )}
                        </td>
                      )}
                      <td className="px-4 py-3">
                        <StatusBadge status={tripStatus} />
                      </td>
                      <td className="px-4 py-3">
                        {isInvoiced ? (
                          <div className="flex flex-wrap gap-1.5">
                            <button type="button" onClick={() => handleEditInvoice(trip)}
                              className="flex items-center gap-1 rounded-lg border border-orange-border-strong px-2.5 py-1 text-caption-1-semibold text-orange-text hover:bg-orange-surface-strong">
                              Edit Invoice
                            </button>
                            <button type="button" onClick={() => openPreview(trip, false)} disabled={!closure}
                              className="flex items-center gap-1 rounded-lg border border-purple-border-strong px-2.5 py-1 text-caption-1-semibold text-purple-text hover:bg-purple-surface-strong disabled:opacity-40">
                              Preview
                            </button>
                            <button type="button" onClick={() => openPreview(trip, true)} disabled={!closure}
                              className="flex items-center gap-1 rounded-lg border border-accent-border-strong px-2.5 py-1 text-caption-1-semibold text-accent-text hover:bg-accent-surface-strong disabled:opacity-40">
                              Download PDF
                            </button>
                            <button type="button" onClick={() => setLrDialogTrip(trip)}
                              className="flex items-center gap-1 rounded-lg border border-accent-solid/30 px-2.5 py-1 text-caption-1-semibold text-accent-text-strong hover:bg-accent-surface-strong">
                              Generate LR
                            </button>
                            {parseFloat(trip.customerFuelAdvanceAmount || "0") > 0 && (
                              <button type="button" onClick={() => setDabDialogTrip(trip)}
                                className="flex items-center gap-1 rounded-lg border border-warning-border-strong bg-warning-surface px-2.5 py-1 text-caption-1-semibold text-warning-text-strong hover:bg-warning-surface-strong">
                                Generate DAB
                              </button>
                            )}
                            {parseFloat(trip.customerCashAdvance || "0") > 0 &&
                              (trip.paymentType === "Cash" || trip.paymentType === "Credit") && (
                              <button type="button" onClick={() => setCabDialogTrip(trip)}
                                className="flex items-center gap-1 rounded-lg border border-success-border-strong bg-success-surface px-2.5 py-1 text-caption-1-semibold text-success-text-strong hover:bg-success-surface-strong">
                                Generate CAB
                              </button>
                            )}
                          </div>
                        ) : isWaived ? (
                          <div className="flex flex-col gap-1">
                            <span className="text-caption-1-semibold text-purple-text">Invoice Waived</span>
                            <button
                              type="button"
                              onClick={() => void openInvoice(trip.id)}
                              className="rounded-lg bg-purple-solid px-3 py-1.5 text-caption-1-semibold text-on-solid hover:bg-purple-solid-hover"
                            >
                              GENERATE INVOICE
                            </button>
                            <button type="button" onClick={() => { setVerifyTripReadOnly(true); setVerifyTrip(trip); }}
                              className="w-fit rounded-lg border border-border-button-default px-2.5 py-1 text-caption-2-medium text-text-secondary hover:bg-fill-2">
                              View Details
                            </button>
                          </div>
                        ) : isVerified ? (
                          <div className="flex flex-col gap-1">
                            <button
                              type="button"
                              onClick={() => void openInvoice(trip.id)}
                              className="rounded-lg bg-purple-solid px-3 py-1.5 text-caption-1-semibold text-on-solid hover:bg-purple-solid-hover"
                            >
                              GENERATE INVOICE
                            </button>
                            <button type="button" onClick={() => setLrDialogTrip(trip)}
                              className="rounded-lg border border-accent-solid/30 bg-background-primary-default px-3 py-1.5 text-caption-1-semibold text-accent-text-strong hover:bg-accent-surface-strong">
                              GENERATE LR
                            </button>
                            <button type="button" onClick={() => setWaiveTrip(trip)}
                              className="rounded-lg border border-purple-border-strong bg-background-primary-default px-3 py-1.5 text-caption-1-semibold text-purple-text hover:bg-purple-surface-strong">
                              WAIVE INVOICE
                            </button>
                            <button type="button" onClick={() => { setVerifyTripReadOnly(true); setVerifyTrip(trip); }}
                              className="w-fit rounded-lg border border-border-button-default px-2.5 py-1 text-caption-2-medium text-text-secondary hover:bg-fill-2">
                              View Details
                            </button>
                          </div>
                        ) : isRejected ? (
                          <div className="flex flex-col gap-1">
                            <span className="flex items-center gap-1 text-caption-1-semibold text-danger-text">
                              <AlertTriangle className="h-3 w-3" /> Rejected by Accounts
                            </span>
                            {trip.verificationRejectionReason && (
                              <p className="text-[11px] text-text-secondary max-w-[160px] whitespace-normal leading-snug">
                                {trip.verificationRejectionReason}
                              </p>
                            )}
                            <button type="button" onClick={() => { setVerifyTripReadOnly(false); setVerifyTrip(trip); }}
                              className="w-fit rounded-lg border border-danger-border-strong px-3 py-1 text-caption-1-semibold text-danger-text hover:bg-danger-surface-strong">
                              Review
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => { setVerifyTripReadOnly(false); setVerifyTrip(trip); }}
                            className="rounded-lg bg-success-solid px-3 py-1.5 text-caption-1-semibold text-on-solid hover:bg-success-solid-hover"
                          >
                            VERIFY TRIP DATA
                          </button>
                        )}
                      </td>
                      <td className="px-4 py-3 text-text-secondary text-xs">
                        {trip.bookingCreatedDate
                          ? new Date(trip.bookingCreatedDate).toLocaleDateString("en-GB", { day: "2-digit", month: "2-digit", year: "numeric" }).replace(/\//g, "-")
                          : "—"}
                      </td>
                      <td className="px-4 py-3 font-medium text-text-primary">{trip.truckRegistration ?? truck?.registrationNumber ?? "—"}</td>
                      <td className="px-4 py-3 text-text-primary">
                        <span>{trip.driverName ?? driver?.name ?? "—"}</span>
                        {trip.driverChangeRemark && (
                          <p className="mt-0.5 text-[11px] text-warning-text leading-snug max-w-[120px] whitespace-normal">
                            {trip.driverChangeRemark}
                          </p>
                        )}
                      </td>
                      <td className="px-4 py-3 text-text-secondary font-mono text-xs">{containerRef(trip)}</td>
                      <td className="px-4 py-3 text-text-secondary">
                        {trip.origin} <span className="text-text-tertiary">→</span> {trip.destination}
                      </td>
                      <td className="px-4 py-3 font-medium text-text-primary">
                        {trip.tripId}
                        {trip.tripCategory && <TripCategoryTag category={trip.tripCategory} className="mt-1 block" />}
                      </td>
                      <td className="px-4 py-3 text-text-secondary text-xs">{trip.bookingReferenceNo}</td>
                      <td className="px-4 py-3 font-medium text-accent-text">{fmt(hireAmt)}</td>
                      <td className="px-4 py-3 font-medium text-text-secondary">{fmt(expenseAmt)}</td>
                      <td className="px-4 py-3">
                        {isInvoiced ? (
                          <div className="flex flex-col gap-0.5">
                            <span className="text-caption-1-medium text-text-primary">{invNo}</span>
                            {invType && (
                              <span className={`inline-flex w-fit rounded-full px-2 py-0.5 text-caption-2-semibold ${invTypeBadge}`}>
                                {invType}
                              </span>
                            )}
                          </div>
                        ) : (
                          <span className="text-text-tertiary text-xs">—</span>
                        )}
                      </td>
                      <td className="px-4 py-3">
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

          {totalPages > 1 && (
            <div className="flex items-center justify-between rounded-xl border border-separator-border bg-background-primary-default px-4 py-3">
              <p className="text-sm text-text-secondary">
                Showing {(safePage - 1) * PAGE_SIZE + 1}–{Math.min(safePage * PAGE_SIZE, filteredTrips.length)} of {filteredTrips.length} trips
              </p>
              <div className="flex items-center gap-1">
                <button type="button" onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={safePage === 1}
                  className="rounded-lg border border-separator-border px-3 py-1.5 text-caption-1-medium text-text-secondary hover:bg-fill-2 disabled:opacity-40 disabled:cursor-not-allowed">
                  Previous
                </button>
                {Array.from({ length: totalPages }, (_, i) => i + 1)
                  .filter((n) => n === 1 || n === totalPages || Math.abs(n - safePage) <= 1)
                  .reduce<(number | "...")[]>((acc, n, i, arr) => { if (i > 0 && n - (arr[i - 1] as number) > 1) acc.push("..."); acc.push(n); return acc; }, [])
                  .map((item, i) => item === "..." ? (
                    <span key={`e${i}`} className="px-2 text-xs text-text-tertiary">…</span>
                  ) : (
                    <button key={item} type="button" onClick={() => setPage(item as number)}
                      className={`rounded-lg px-3 py-1.5 text-caption-1-medium transition-colors ${safePage === item ? "bg-accent-solid text-on-solid" : "border border-separator-border text-text-secondary hover:bg-fill-2"}`}>
                      {item}
                    </button>
                  ))}
                <button type="button" onClick={() => setPage((p) => Math.min(totalPages, p + 1))} disabled={safePage === totalPages}
                  className="rounded-lg border border-separator-border px-3 py-1.5 text-caption-1-medium text-text-secondary hover:bg-fill-2 disabled:opacity-40 disabled:cursor-not-allowed">
                  Next
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {/* ── Dialogs ── */}
      <VerifyTripDialog
        open={verifyTrip !== null}
        trip={verifyTrip}
        closure={verifyTrip ? closures.get(verifyTrip.id) : undefined}
        sheet={verifyTrip ? sheets.get(verifyTrip.id) : undefined}
        customer={verifyTrip ? customerById.get(verifyTrip.customerId) : undefined}
        readOnly={verifyTripReadOnly}
        onClose={() => { setVerifyTrip(null); setVerifyTripReadOnly(false); }}
        onViewSheet={() => verifyTrip && openSheetDialog(verifyTrip, "view")}
        onEditSheet={() => verifyTrip && openSheetDialog(verifyTrip, "edit")}
        onViewBookingSheet={() => verifyTrip && openBookingSheet(verifyTrip, true)}
        onEditBookingSheet={() => verifyTrip && openBookingSheet(verifyTrip, false)}
        onConfirm={handleConfirmVerification}
        onReject={handleRejectVerification}
        onSaveDriverBatta={handleSaveDriverBatta}
      />

      <BookingSheetDialog
        open={bookingSheetTrip !== null}
        trip={bookingSheetTrip}
        closure={bookingSheetTrip ? closures.get(bookingSheetTrip.id) : undefined}
        driver={bookingSheetTrip ? driverById.get(bookingSheetTrip.driverId) : undefined}
        truck={bookingSheetTrip ? truckById.get(bookingSheetTrip.vehicleId) : undefined}
        drivers={drivers} trucks={trucks} customers={customers}
        readOnly={bookingSheetReadOnly}
        onClose={() => { setVerifyTrip(bookingSheetTrip); setBookingSheetTrip(null); }}
        onSubmit={handleBookingSheetSubmit}
      />

      <TripSheetDialog
        open={sheetTrip !== null}
        trip={sheetTrip}
        closure={sheetTrip ? closures.get(sheetTrip.id) : undefined}
        existingSheet={sheetTrip ? sheets.get(sheetTrip.id) : undefined}
        readOnly={sheetMode === "view"}
        drivers={drivers} trucks={trucks}
        onClose={() => { setVerifyTrip(sheetTrip); setSheetTrip(null); }}
        onSubmit={handleSaveSheet}
      />

      <GenerateInvoiceDialog
        key={invoiceDialog ? `${invoiceDialog.trip.id}-${invoiceDialog.savedInvoice ? "edit" : "new"}` : "closed"}
        open={invoiceDialog !== null}
        trip={invoiceDialog?.trip ?? null}
        closure={invoiceDialog ? closures.get(invoiceDialog.trip.id) : undefined}
        sheet={invoiceDialog ? sheets.get(invoiceDialog.trip.id) : undefined}
        driver={invoiceDialog ? driverById.get(invoiceDialog.trip.driverId) : undefined}
        truck={invoiceDialog ? truckById.get(invoiceDialog.trip.vehicleId) : undefined}
        customer={invoiceDialog ? customerById.get(invoiceDialog.trip.customerId) : undefined}
        savedInvoice={invoiceDialog?.savedInvoice ?? undefined}
        onClose={() => setInvoiceDialog(null)}
        onSubmit={handleInvoiceSubmit}
      />

      <InvoicePreviewDialog
        open={preview !== null}
        invoiceType={preview?.invoiceType ?? "Bill of Supply"}
        trip={preview?.trip ?? null}
        closure={preview?.closure ?? null}
        sheet={preview?.sheet}
        customer={preview?.customer}
        savedInvoice={preview?.savedInvoice}
        autoDownload={preview?.autoDownload}
        onClose={() => setPreview(null)}
      />

      {combineDialog && (
        <GenerateCombinedInvoiceDialog
          open={combineDialog !== null}
          trips={combineDialog.trips}
          sheets={sheets}
          customer={customerById.get(combineDialog.trips[0]?.customerId ?? "")}
          mode={combineDialog.mode}
          savedInvoices={combineDialog.mode === "edit" ? invoiceData : undefined}
          onClose={() => setCombineDialog(null)}
          onSubmit={handleCombinedInvoiceSubmit}
        />
      )}

      <CombinedInvoicePreviewDialog
        open={combinePreview !== null}
        trips={combinePreview?.trips ?? []}
        closures={closures}
        sheets={sheets}
        customer={combinePreview?.trips[0] ? customerById.get(combinePreview.trips[0].customerId) : undefined}
        rawInvoices={invoiceData}
        autoDownload={combinePreview?.autoDownload}
        onClose={() => setCombinePreview(null)}
      />

      <LRConsignmentDialog
        open={lrDialogTrip !== null}
        trip={lrDialogTrip}
        truck={lrDialogTrip ? truckById.get(lrDialogTrip.vehicleId) : undefined}
        invoiceNo={lrDialogTrip ? (invoiceData.get(lrDialogTrip.id)?.invoice_no ?? "") : ""}
        onClose={() => setLrDialogTrip(null)}
      />

      <DABDialog
        open={dabDialogTrip !== null}
        trip={dabDialogTrip}
        truck={dabDialogTrip ? truckById.get(dabDialogTrip.vehicleId) : undefined}
        customer={dabDialogTrip ? customerById.get(dabDialogTrip.customerId) : undefined}
        invoiceNo={dabDialogTrip ? (invoiceData.get(dabDialogTrip.id)?.invoice_no ?? "") : ""}
        onClose={() => setDabDialogTrip(null)}
      />

      <CABDialog
        open={cabDialogTrip !== null}
        trip={cabDialogTrip}
        truck={cabDialogTrip ? truckById.get(cabDialogTrip.vehicleId) : undefined}
        customer={cabDialogTrip ? customerById.get(cabDialogTrip.customerId) : undefined}
        invoiceNo={cabDialogTrip ? (invoiceData.get(cabDialogTrip.id)?.invoice_no ?? "") : ""}
        onClose={() => setCabDialogTrip(null)}
      />

      <EditRequestDialog
        open={editRequestOpen}
        resourceType="Trip"
        resourceName={pendingEditInvoiceTrip ? (pendingEditInvoiceTrip.bookingReferenceNo || pendingEditInvoiceTrip.tripId) : ""}
        action="Edit"
        onSubmit={handleEditInvoiceRequestSubmit}
        onClose={() => { setEditRequestOpen(false); setPendingEditInvoiceTrip(null); }}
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

      {showReportModal && (() => {
        const fmtDate = (iso: string) => new Date(iso + "T00:00:00").toLocaleDateString("en-GB", { day: "2-digit", month: "2-digit", year: "numeric" }).replace(/\//g, "-");
        // The range starts empty (every date); either end can be picked alone.
        const rangeLabel = !dateFrom && !dateTo ? "All dates"
          : !dateTo ? `From ${fmtDate(dateFrom)}`
          : !dateFrom ? `Up to ${fmtDate(dateTo)}`
          : dateFrom === dateTo ? fmtDate(dateFrom) : `${fmtDate(dateFrom)} – ${fmtDate(dateTo)}`;
        const pdfTrips = trips.filter((t) => {
          if (!inTripCategory(t, category)) return false;
          // Status filter
          if (modalStatusFilter === "Pending" && (verifiedIds.has(t.id) || rejectedIds.has(t.id) || invoicedIds.has(t.id) || waivedIds.has(t.id))) return false;
          if (modalStatusFilter === "Rejected" && !rejectedIds.has(t.id)) return false;
          if (modalStatusFilter === "Verified" && (!verifiedIds.has(t.id) || invoicedIds.has(t.id) || waivedIds.has(t.id))) return false;
          if (modalStatusFilter === "Invoiced" && !invoicedIds.has(t.id)) return false;
          if (modalStatusFilter === "Waived Invoice" && !(waivedIds.has(t.id) && !invoicedIds.has(t.id))) return false;
          return inReportRange(t);
        });
        const tripStatus = (t: Trip) =>
          invoicedIds.has(t.id) ? "Invoiced"
          : waivedIds.has(t.id) ? "Waived Invoice"
          : verifiedIds.has(t.id) ? "Verified"
          : rejectedIds.has(t.id) ? "Rejected"
          : "Pending";
        return (
          <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-scrim/50 p-4" onClick={(e) => { if (e.target === e.currentTarget) setShowReportModal(false); }}>
            <div className="w-full max-w-5xl rounded-xl bg-background-primary-default shadow-2xl flex flex-col max-h-[90vh]">
              <div className="flex items-center justify-between border-b px-5 py-4 shrink-0">
                <div>
                  <p className="font-semibold text-text-primary">Verification & Invoicing Report</p>
                  <p className="text-xs text-text-secondary mt-0.5">{rangeLabel} · {pdfTrips.length} trip{pdfTrips.length !== 1 ? "s" : ""}</p>
                </div>
                <button type="button" onClick={() => setShowReportModal(false)} className="rounded-lg p-1.5 text-text-tertiary hover:bg-fill-3"><X className="h-4 w-4" /></button>
              </div>
              {/* Modal status filter */}
              <div className="flex flex-wrap items-center gap-3 border-b px-5 py-3 shrink-0 bg-fill-1">
                <div className="flex items-center gap-1.5">
                  <span className="text-caption-1-medium text-text-secondary whitespace-nowrap">Status:</span>
                  <GlassSelect
                    size="sm"
                    aria-label="Status"
                    value={modalStatusFilter}
                    onChange={(v) => setModalStatusFilter(v as typeof modalStatusFilter)}
                    options={[
                      { value: "All", label: "All Trips" },
                      { value: "Pending", label: "Pending" },
                      { value: "Rejected", label: "Rejected" },
                      { value: "Verified", label: "Verified" },
                      { value: "Invoiced", label: "Invoiced" },
                      { value: "Waived Invoice", label: "Waived Invoice" },
                    ]}
                    className="w-44"
                  />
                </div>
                {modalStatusFilter !== "All" && (
                  <button type="button" onClick={() => setModalStatusFilter("All")} className="rounded-full border border-border-button-default bg-background-primary-default px-2.5 py-1 text-xs text-text-secondary hover:bg-fill-3">Clear</button>
                )}
              </div>
              <div className="flex-1 overflow-auto px-5 py-4">
                {pdfTrips.length === 0 ? (
                  <EmptyState size="compact" illustration="not-found" title="No trips found for the selected filters" />
                ) : (
                  <table className="w-full text-left text-sm">
                    <thead className="sticky top-0 z-10">
                      <tr className="border-b border-separator-border bg-fill-1">
                        {["#", "Status", "Trip ID", "Booking Ref", "Trip Date", "Vehicle", "Route", "Container No", "Invoice No", "Invoice Type", "Invoice Date"].map((col) => (
                          <th key={col} className="px-3 py-2.5 text-caption-1-semibold text-text-secondary whitespace-nowrap">{col}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-separator-border">
                      {pdfTrips.map((t, i) => {
                        const inv = invoiceData.get(t.id);
                        const customer = customers.find((c) => c.id === t.customerId);
                        const invoiceDateFmt = inv?.invoice_date ? new Date(inv.invoice_date as string).toLocaleDateString("en-GB", { day: "2-digit", month: "2-digit", year: "numeric" }).replace(/\//g, "-") : "—";
                        const status = tripStatus(t);
                        const statusColor: Record<string, string> = {
                          "Invoiced": "bg-accent-surface-strong text-accent-text",
                          "Verified": "bg-success-surface-strong text-success-text",
                          "Rejected": "bg-danger-surface-strong text-danger-text",
                          "Waived Invoice": "bg-purple-surface-strong text-purple-text",
                          "Pending": "bg-warning-surface-strong text-warning-text",
                        };
                        return (
                          <tr key={t.id} className="hover:bg-fill-2">
                            <td className="px-3 py-2 text-text-tertiary text-xs">{i + 1}</td>
                            <td className="px-3 py-2 whitespace-nowrap">
                              <span className={`inline-flex rounded-full px-2 py-0.5 text-caption-2-semibold ${statusColor[status]}`}>{status}</span>
                            </td>
                            <td className="px-3 py-2 font-medium text-text-primary whitespace-nowrap">{t.tripId ?? t.id}</td>
                            <td className="px-3 py-2 text-text-primary whitespace-nowrap">{t.bookingReferenceNo ?? "—"}</td>
                            <td className="px-3 py-2 text-text-secondary whitespace-nowrap">{t.scheduledDate ? new Date(t.scheduledDate + "T00:00:00").toLocaleDateString("en-GB", { day: "2-digit", month: "2-digit", year: "numeric" }).replace(/\//g, "-") : "—"}</td>
                            <td className="px-3 py-2 text-text-primary whitespace-nowrap">{t.truckRegistration ?? "—"}</td>
                            <td className="px-3 py-2 text-text-secondary whitespace-nowrap max-w-[140px] truncate">{[t.origin, t.destination].filter(Boolean).join(" → ") || "—"}</td>
                            <td className="px-3 py-2 text-text-primary whitespace-nowrap">{t.containerNumber ?? "—"}</td>
                            <td className="px-3 py-2 font-medium text-text-primary whitespace-nowrap">{inv?.invoice_no ?? "—"}</td>
                            <td className="px-3 py-2 text-text-primary whitespace-nowrap">{inv?.invoice_type ?? "—"}</td>
                            <td className="px-3 py-2 text-text-secondary whitespace-nowrap">{invoiceDateFmt}</td>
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
                  filename="Verification_and_Invoicing.xlsx"
                  title={`Verification & Invoicing Report — ${dateFrom || dateTo ? `${dateFrom ? dateFrom.split("-").reverse().join("-") : "start"} to ${dateTo ? dateTo.split("-").reverse().join("-") : "today"}` : "all dates"}${modalStatusFilter !== "All" ? ` — ${modalStatusFilter}` : ""}${category ? ` — ${TRIP_CATEGORY_LABEL[category]}` : ""}`}
                  params={{ kind: "trips_verification", ...(modalStatusFilter !== "All" ? { stage: modalStatusFilter } : {}), ...(category ? { trip_category: category } : {}), ...(dateFrom ? { from_date: dateFrom } : {}), ...(dateTo ? { to_date: dateTo } : {}) }}
                  pdf={(report, file) => import("@/lib/resource-report-pdf").then((m) => m.downloadResourceReportPdf({ report: report as ResourceReport, filename: file }))}
                />
              </div>
            </div>
          </div>
        );
      })()}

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
      {waiveTrip && <WaiveInvoiceDialog trip={waiveTrip} onClose={() => setWaiveTrip(null)} onConfirm={handleWaiveInvoice} />}
    </div>
  );
}
