"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PerRepair, byText, invoiceDatesText, money } from "@/components/maintenance/RepairLines";
import { createPortal } from "react-dom";
import { RiPencilLine as Pencil, RiDeleteBinLine as Trash2, RiCloseLine as X, RiAlertLine as AlertTriangle, RiAttachment2 as Paperclip, RiTimeLine as Clock, RiRouteLine as RouteIcon, RiEyeLine as Eye, RiArrowLeftLine as Back, RiFileTextLine as RecordIcon } from "@remixicon/react";
import { TripCategoryTag } from "@/components/trips/TripCategoryTag";
import { MaintenanceProofsDialog } from "./MaintenanceProofsDialog";
import { MaintenanceRecordFormDialog } from "./MaintenanceRecordFormDialog";
import { Dialog } from "@/components/ui/Dialog";
import { Segmented } from "@/components/ui/Segmented";
import { DateRangePill } from "@/components/ui/DateRangePill";
import { ReportViewButton } from "@/components/ui/ReportViewButton";
import type { MaintenanceReport } from "@/lib/maintenance-report-pdf";
import type { MaintenanceRecord } from "@/types/truck-maintenance";
import type { Truck } from "@/types/truck";
import { formatDate, inDateRange, maintenanceBillDate, maintenanceReportDate } from "@/lib/format-date";
import { useAuth } from "@/context/AuthContext";
import { editApprovalsApi, maintenanceApi, maintenanceJobsApi, maintenanceRecordChanges, maintenanceRequestsApi, type MaintenanceJob } from "@/lib/api";
import type { MaintenanceRequest } from "@/types/maintenance-request";
import { useWebSocketEvent } from "@/hooks/useWebSocketEvent";
import { showSuccess, showError, confirm } from "@/lib/feedback";

import { EmptyState } from "@/components/ui/EmptyState";
import { PagedTbody } from "@/components/ui/PagedTbody";
import dynamic from "next/dynamic";
const MaintenanceRecordSheet = dynamic(() => import("./MaintenanceRecordSheet").then((m) => m.MaintenanceRecordSheet));
type MaintenanceRecordHistoryDialogProps = {
  open: boolean;
  onClose: () => void;
  truck: Truck | null;
  records: MaintenanceRecord[];
  onDelete?: (recordId: string) => void;
  /** Called with the saved record after an Admin edit. */
  onUpdate?: (record: MaintenanceRecord) => void;
};

const DATA_COLUMNS = [
  "Start Date", "End Date", "Maintenance Type", "Compliant", "Location", "Maintenance By",
  "Invoice No.", "Invoice Date", "Remarks", "Odometer (km)", "User Modified", "Source", "Cost", "Proof of Payment", "",
];
// In-Trip Repair Record: "Trip" in place of "Source".
const IN_TRIP_COLUMNS = DATA_COLUMNS.map((c) => (c === "Source" ? "Trip" : c));

/** View Record: the truck's Maintenance Record, or its In-Trip Repair Record. */
type RecordTab = "maintenance" | "in-trip";

/** A trip's in-trip repairs: open, complete (waiting for verification), verified or sent back. */
function InTripStatePill({ state }: { state?: string | null }) {
  const [label, cls] = state === "verified" ? ["Verified", "bg-success-surface text-success-text"]
    : state === "complete" ? ["Complete · to verify", "bg-warning-surface text-warning-text"]
    : state === "returned" ? ["Sent back", "bg-danger-surface text-danger-text"]
    : ["Open", "bg-fill-2 text-text-secondary"];
  return <span className={`rounded-full px-2 py-0.5 text-caption-2-medium ${cls}`}>{label}</span>;
}

// ---------------------------------------------------------------------------
// Deletion reason dialog (non-admin flow)
// ---------------------------------------------------------------------------

function DeletionReasonDialog({
  record,
  truckId,
  onClose,
  onSubmit,
}: {
  record: MaintenanceRecord;
  truckId: string;
  onClose: () => void;
  onSubmit: (reason: string) => Promise<void>;
}) {
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => { textareaRef.current?.focus(); }, []);

  async function handleSubmit() {
    if (!reason.trim()) return;
    setSubmitting(true);
    try {
      await onSubmit(reason.trim());
      onClose();
    } catch (err: any) {
      showError(err?.message ?? "Failed to submit deletion request. Please try again.");
      setSubmitting(false);
    }
  }

  return createPortal(
    <div className="fixed inset-0 z-[200] flex items-center justify-center bg-scrim/60 p-4">
      <div className="w-full max-w-md rounded-2xl bg-background-primary-default shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-separator-border bg-warning-surface px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-warning-solid text-on-solid">
              <AlertTriangle className="h-4 w-4" />
            </div>
            <div>
              <p className="text-body-semibold text-text-primary">Request Deletion</p>
              <p className="text-[11px] text-text-secondary">Admin approval required</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-separator-border p-1.5 text-text-tertiary hover:bg-fill-3 hover:text-text-secondary transition-colors"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Record summary */}
        <div className="bg-fill-1 border-b border-separator-border px-5 py-3">
          <p className="text-caption-2-semibold text-text-tertiary mb-1.5">Record to delete</p>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-text-primary">
            <span><span className="text-text-tertiary">Truck</span> {truckId}</span>
            <span><span className="text-text-tertiary">Date</span> {formatDate(record.date)}</span>
            <span><span className="text-text-tertiary">Type</span> {record.maintenanceType}</span>
            {record.compliant && <span><span className="text-text-tertiary">Compliant</span> {record.compliant}</span>}
            <span><span className="text-text-tertiary">Odometer</span> {Number(record.odometer).toLocaleString()} km</span>
            <span><span className="text-text-tertiary">Cost</span> ₹{Number(record.cost).toLocaleString()}</span>
            {record.enteredByName && <span><span className="text-text-tertiary">Entered by</span> {record.enteredByName}</span>}
            {record.source && <span><span className="text-text-tertiary">Source</span> {record.source}</span>}
          </div>
        </div>

        {/* Reason */}
        <div className="px-5 py-5 flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <label className="text-body-semibold text-text-primary">
              Reason for deletion <span className="text-danger-text">*</span>
            </label>
            <textarea
              ref={textareaRef}
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Explain why this maintenance record needs to be deleted…"
              className="w-full resize-none rounded-xl border border-separator-border bg-fill-1 px-4 py-3 text-sm text-text-primary outline-none transition focus:border-warning-border-strong focus:bg-background-primary-default focus:ring-2 focus:ring-warning-border placeholder-text-placeholder"
            />
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-separator-border px-4 py-2 text-body-semibold text-text-secondary hover:bg-fill-2 transition-colors"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleSubmit}
              disabled={!reason.trim() || submitting}
              className="rounded-lg bg-warning-solid px-5 py-2 text-body-semibold text-on-solid hover:bg-warning-solid-hover disabled:opacity-50 transition-colors"
            >
              {submitting ? "Submitting…" : "Submit Request"}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}

// ---------------------------------------------------------------------------
// Main dialog
// ---------------------------------------------------------------------------

export function MaintenanceRecordHistoryDialog({ open, onClose, truck, records, onDelete, onUpdate }: MaintenanceRecordHistoryDialogProps) {
  const { user } = useAuth();
  const isAdmin = user?.softwareDesignation === "Admin";
  // Maintenance History (2026-12-09): records are entered through the Maintenance Hub
  // (Assign → Active → Resolved, In Trip Maintenance); here they're read-only, and only
  // Admin may edit or delete one. Sent-back in-trip expenses are fixed on In Trip Maintenance.
  // A record that came from the Hub opens its full Maintenance Record (logo, daily log, proofs).
  const [hubJob, setHubJob] = useState<MaintenanceJob | null>(null);
  const [openingHub, setOpeningHub] = useState<string | null>(null);
  async function openHubRecord(record: MaintenanceRecord) {
    setOpeningHub(record.id);
    try {
      setHubJob(await maintenanceJobsApi.forRecord(record.id));
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Couldn't open the maintenance record.");
    } finally {
      setOpeningHub(null);
    }
  }

  // Same date range + View (Excel/PDF) as every other page — the range filters
  // the table below and the export identically.
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [reasonRecord, setReasonRecord] = useState<MaintenanceRecord | null>(null);
  const [proofsRecord, setProofsRecord] = useState<MaintenanceRecord | null>(null);
  // Edit: Admins save directly; everyone else raises an Edit Request.
  const [editingRecord, setEditingRecord] = useState<MaintenanceRecord | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);
  // Counts updated in place after a proof is deleted here (records come from the parent).
  const [proofCounts, setProofCounts] = useState<Record<string, number>>({});

  const [tab, setTab] = useState<RecordTab>("maintenance");
  // In-Trip Repair Record: the trip list first; View Record opens one trip's repairs.
  const [openTripId, setOpenTripId] = useState<string | null>(null);
  useEffect(() => {
    if (open) { setFromDate(""); setToDate(""); setTab("maintenance"); setOpenTripId(null); }
  }, [open]);

  // Submitted but not yet approved — shown above the records so nobody thinks
  // an entry was lost and enters it twice. Not counted in the total.
  const [pending, setPending] = useState<MaintenanceRequest[]>([]);
  const [pendingProofs, setPendingProofs] = useState<MaintenanceRequest | null>(null);
  const truckDbId = truck?.id;
  const loadPending = useCallback(() => {
    if (!open || !truckDbId) return;
    maintenanceRequestsApi.list({ status: "Pending", truckId: truckDbId }).then(setPending).catch(() => {});
  }, [open, truckDbId]);
  useEffect(() => {
    setPending([]);
    loadPending();
  }, [loadPending]);
  useWebSocketEvent("maintenance_request_updated", loadPending);

  const truckRecords = useMemo(() => {
    if (!truck) return [];
    return records
      .filter((r) => r.truckId === truck.id)
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  }, [records, truck]);

  // By the bill's Invoice Date, else the start date (2026-12-12; same as the report).
  const inRange = useMemo(
    () => truckRecords.filter((r) => inDateRange(maintenanceReportDate(r), fromDate, toDate)),
    [truckRecords, fromDate, toDate],
  );
  const shownPending = useMemo(
    () => pending.filter((r) => inDateRange(maintenanceReportDate(r), fromDate, toDate)),
    [pending, fromDate, toDate],
  );
  const inTripCount = useMemo(() => inRange.filter((r) => r.inTrip).length, [inRange]);
  const tabRecords = useMemo(
    () => inRange.filter((r) => (tab === "in-trip") === Boolean(r.inTrip)),
    [inRange, tab],
  );
  // The trips this truck's in-trip repairs were done on, newest first.
  const repairTripsList = useMemo(() => {
    if (tab !== "in-trip") return [];
    const by = new Map<string, { rec: MaintenanceRecord; count: number; cost: number; last: string }>();
    for (const r of tabRecords) {
      const key = r.tripDbId ?? "none";
      const cur = by.get(key);
      if (cur) { cur.count += 1; cur.cost += parseFloat(r.cost) || 0; if (r.date > cur.last) cur.last = r.date; }
      else by.set(key, { rec: r, count: 1, cost: parseFloat(r.cost) || 0, last: r.date });
    }
    return [...by.entries()]
      .map(([id, v]) => ({ id, ...v }))
      .sort((a, b) => (b.rec.tripDate || b.last).localeCompare(a.rec.tripDate || a.last));
  }, [tab, tabRecords]);
  const openTrip = repairTripsList.find((t) => t.id === openTripId) ?? null;
  const showTripList = tab === "in-trip" && !openTrip;
  const filteredRecords = useMemo(
    () => (tab === "in-trip" && openTripId ? tabRecords.filter((r) => (r.tripDbId ?? "none") === openTripId) : tabRecords),
    [tab, tabRecords, openTripId],
  );

  const totalCost = useMemo(
    () => filteredRecords.reduce((sum, r) => sum + (parseFloat(r.cost) || 0), 0),
    [filteredRecords]
  );

  if (!truck) return null;

  async function handleAdminDelete(record: MaintenanceRecord) {
    if (!(await confirm({ title: `Delete this maintenance record?`, description: `${record.maintenanceType} · ${formatDate(record.date)}. This can't be undone`, confirmLabel: "Delete", tone: "danger" }))) return;
    setDeletingId(record.id);
    try {
      await maintenanceApi.deleteRecord(record.id);
      showSuccess("Maintenance record deleted.");
      onDelete?.(record.id);
    } catch (err: any) {
      showError(err.message ?? "Failed to delete.");
    } finally {
      setDeletingId(null);
    }
  }

  async function handleSaveEdit(updated: MaintenanceRecord, _proofs: File[], reason?: string) {
    if (!truck || !editingRecord || savingEdit) return;
    setSavingEdit(true);
    try {
      if (isAdmin) {
        const saved = await maintenanceApi.updateRecord(editingRecord.id, updated);
        onUpdate?.({ ...saved, proofCount: proofCounts[editingRecord.id] ?? editingRecord.proofCount });
        showSuccess(isAdmin ? "Maintenance record updated."
          : `Repair fixed. Mark ${editingRecord.tripIdStr}'s in-trip repairs as complete again to send them for verification.`);
      } else {
        await editApprovalsApi.create({
          resourceType: "MaintenanceRecord",
          resourceId: parseInt(editingRecord.id),
          resourceName: `Maintenance — ${truck.registrationNumber} · ${editingRecord.maintenanceType} · ${formatDate(editingRecord.date)}`,
          action: "Edit",
          reason: reason ?? "",
          proposedChanges: maintenanceRecordChanges(updated),
        });
        showSuccess("Edit request submitted. The change is applied once an Admin approves it.");
      }
      setEditingRecord(null);
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Failed to save the changes.");
    } finally {
      setSavingEdit(false);
    }
  }

  async function handleRequestDeletion(record: MaintenanceRecord, reason: string) {
    if (!truck) return;
    const resourceName = `Maintenance — ${truck.truckId} · ${record.maintenanceType} · ${formatDate(record.date)}`;
    await maintenanceApi.requestDeletion({
      resource_id: parseInt(record.id),
      resource_name: resourceName,
      log_details: {
        truck_id: truck.truckId,
        date: record.date,
        maintenance_end_date: record.maintenanceEndDate,
        maintenance_type: record.maintenanceType,
        compliant: record.compliant,
        maintenance_location: record.maintenanceLocation,
        maintenance_by: record.maintenanceBy,
        invoice_number: record.invoiceNumber || null,
        invoice_date: record.invoiceDate || null,
        description: record.description,
        odometer: record.odometer,
        cost: record.cost,
        entered_by_name: record.enteredByName,
        source: record.source,
      },
      reason,
    });
    showSuccess("Deletion request submitted. Awaiting admin approval.");
  }

  return (
    <>
      <Dialog
        open={open}
        onClose={onClose}
        title={`Maintenance Record — ${truck.registrationNumber}`}
        className="max-w-5xl"
      >
        {/* ── Maintenance Record / In-Trip Repair Record ── */}
        <div className="mb-3">
          <Segmented<RecordTab>
            value={tab}
            onChange={(v) => { setTab(v); setOpenTripId(null); }}
            label="Record"
            size="md"
            options={[
              { value: "maintenance", label: "Maintenance Record", count: inRange.length - inTripCount },
              { value: "in-trip", label: "In-Trip Repair Record", count: inTripCount },
            ]}
          />
        </div>

        {/* ── Toolbar: count + total on the left, date range + View on the right ── */}
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-caption-2-semibold text-text-tertiary">
            {openTrip && (
              <button
                type="button"
                onClick={() => setOpenTripId(null)}
                className="flex items-center gap-1 rounded-full border border-separator-border bg-background-primary-default px-2.5 py-1 text-caption-1-semibold text-text-secondary transition hover:bg-fill-2 hover:text-text-primary"
              >
                <Back className="h-3.5 w-3.5" /> All trips
              </button>
            )}
            {showTripList && <span>{repairTripsList.length} {repairTripsList.length === 1 ? "trip" : "trips"}</span>}
            <span>{filteredRecords.length} {filteredRecords.length === 1 ? "record" : "records"}</span>
            {filteredRecords.length > 0 && (
              <span>
                Total:{" "}
                <span className="tabular-nums text-accent-text">
                  ₹{totalCost.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </span>
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <DateRangePill from={fromDate} to={toDate} onFromChange={setFromDate} onToChange={setToDate} />
            {/* The same report as Truck Maintenance's, for this truck only. */}
            <ReportViewButton
              path="/exports/maintenance-report"
              filename={`${tab === "in-trip" ? "In_Trip_Repairs" : "Maintenance_Record"}_${truck.registrationNumber}${openTrip?.rec.tripIdStr ? `_${openTrip.rec.tripIdStr}` : ""}.xlsx`}
              title={`${tab === "in-trip" ? "In-Trip Repair Report" : "Maintenance Record Report"} — ${truck.registrationNumber}${openTrip?.rec.tripIdStr ? ` — ${openTrip.rec.tripIdStr}` : ""}`}
              params={{
                truck_id: truck.id,
                kind: tab,
                ...(openTrip && openTrip.id !== "none" ? { trip_id: openTrip.id } : {}),
                ...(fromDate ? { from_date: fromDate } : {}),
                ...(toDate ? { to_date: toDate } : {}),
              }}
              pdf={(report, file) => import("@/lib/maintenance-report-pdf").then((m) => m.downloadMaintenanceReportPdf({ report: report as MaintenanceReport, filename: file }))}
            />
          </div>
        </div>

        {tab === "maintenance" && shownPending.length > 0 && (
          <div className="mb-3 rounded-xl border border-warning-border bg-warning-surface/60 px-4 py-3">
            <p className="mb-2 flex items-center gap-1.5 text-caption-2-semibold text-warning-text">
              <Clock className="h-3 w-3" /> Pending approval ({shownPending.length}) · not counted yet
            </p>
            <ul className="flex flex-col gap-1.5">
              {shownPending.map((r) => (
                <li key={r.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg bg-background-primary-default px-3 py-2 text-xs ring-1 ring-warning-border">
                  <span className="tabular-nums text-text-secondary">{formatDate(r.date)}</span>
                  <span className="font-medium text-text-primary">{r.maintenanceType}{r.repairType ? ` · ${r.repairType}` : ""}</span>
                  <span className="tabular-nums font-semibold text-text-primary">
                    ₹{r.cost.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </span>
                  <span className="text-text-secondary">
                    by {r.submittedByName}{r.source === "Trip Sheet" ? ` · Trip Sheet${r.tripIdStr ? ` ${r.tripIdStr}` : ""}` : ""}
                  </span>
                  {r.proofCount > 0 && (
                    <button
                      type="button"
                      onClick={() => setPendingProofs(r)}
                      className="flex items-center gap-1 rounded-full border border-accent-border bg-accent-surface px-2 py-0.5 font-semibold text-accent-text transition-colors hover:bg-accent-surface-strong"
                    >
                      <Paperclip className="h-3 w-3" /> {r.proofCount}
                    </button>
                  )}
                  <span className="ml-auto rounded-full bg-warning-surface-strong px-2 py-0.5 text-caption-2-semibold text-warning-text">Awaiting Admin / Accounts</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {openTrip && (
          <div className="mb-3 flex flex-wrap items-center gap-3 rounded-xl border border-orange-border bg-orange-surface/60 px-4 py-3">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-orange-surface-strong text-orange-text">
              <RouteIcon className="h-4 w-4" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-body-semibold text-text-primary">{openTrip.rec.tripIdStr || "Trip"}</p>
              <p className="text-xs text-text-secondary">
                {openTrip.rec.tripOrigin || "?"} &rarr; {openTrip.rec.tripDestination || "?"}
                {[openTrip.rec.tripDate ? formatDate(openTrip.rec.tripDate) : "", openTrip.rec.tripDriver ?? ""].filter(Boolean).map((v) => ` · ${v}`).join("")}
              </p>
            </div>
            <InTripStatePill state={openTrip.rec.tripInTripState} />
          </div>
        )}

        {showTripList ? (
          repairTripsList.length === 0 ? (
            <EmptyState size="compact" illustration="no-data" title="No in-trip repairs found for this period" />
          ) : (
            <div className="flex max-h-96 flex-col gap-2 overflow-y-auto p-0.5">
              {repairTripsList.map((t) => (
                <div key={t.id} className="flex flex-wrap items-center gap-3 rounded-xl border border-separator-border bg-background-primary-default px-4 py-3 shadow-sm transition hover:border-accent-border hover:shadow-md">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-fill-2 text-text-tertiary">
                    <RouteIcon className="h-4 w-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="flex flex-wrap items-center gap-1.5">
                      <span className="text-body-semibold text-text-primary">{t.rec.tripIdStr || "Trip removed"}</span>
                      {t.rec.tripCategory && <TripCategoryTag category={t.rec.tripCategory} />}
                      {t.rec.tripStatus && (
                        <span className={`rounded-full px-2 py-0.5 text-caption-2-medium ${t.rec.tripStatus === "Completed" ? "bg-success-surface text-success-text" : "bg-warning-surface text-warning-text"}`}>
                          {t.rec.tripStatus}
                        </span>
                      )}
                      <InTripStatePill state={t.rec.tripInTripState} />
                    </p>
                    <p className="mt-0.5 text-xs font-medium text-text-primary">
                      {t.rec.tripOrigin || "?"} <span className="text-text-tertiary">&rarr;</span> {t.rec.tripDestination || "?"}
                    </p>
                    <p className="mt-0.5 text-[11px] text-text-tertiary">
                      {[t.rec.tripDate ? formatDate(t.rec.tripDate) : "", t.rec.tripDriver ?? ""].filter(Boolean).join(" · ")}
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="text-caption-2-semibold text-orange-text">{t.count} repair{t.count === 1 ? "" : "s"}</p>
                    <p className="text-body-semibold tabular-nums text-text-primary">{money(t.cost)}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setOpenTripId(t.id)}
                    className="flex items-center gap-1.5 rounded-full bg-accent-solid px-4 py-1.5 text-caption-1-semibold text-on-solid shadow-sm transition hover:bg-accent-solid-hover"
                  >
                    <Eye className="h-3.5 w-3.5" /> View Record
                  </button>
                </div>
              ))}
            </div>
          )
        ) : filteredRecords.length === 0 ? (
          <EmptyState size="compact" illustration="no-data" title={tab === "in-trip" ? "No in-trip repairs found for this period" : "No maintenance records found for this period"} />
        ) : (
          <div className="max-h-72 overflow-auto rounded-xl border border-separator-border">
            <table className="w-full min-w-[700px] whitespace-nowrap text-left text-xs">
              <thead className="sticky top-0 z-10 border-b border-separator-border bg-fill-1">
                <tr>
                  {(tab === "in-trip" ? IN_TRIP_COLUMNS : DATA_COLUMNS).map((col, i) => (
                    <th
                      key={i}
                      className="px-4 py-2.5 text-caption-2-semibold text-text-tertiary"
                    >
                      {col}
                    </th>
                  ))}
                </tr>
              </thead>
              <PagedTbody className="divide-y divide-separator-border" items={filteredRecords}>
                {(record) => (
                  <tr
                    key={record.id}
                    className="bg-background-primary-default transition-colors hover:bg-fill-2"
                  >
                    <td className="px-4 py-2.5 tabular-nums text-text-secondary">
                      {formatDate(record.date)}
                    </td>
                    <td className="px-4 py-2.5 tabular-nums text-text-secondary">
                      {record.maintenanceEndDate ? formatDate(record.maintenanceEndDate) : <span className="italic text-text-tertiary">—</span>}
                    </td>
                    <td className="px-4 py-2.5 font-medium text-text-primary">
                      {record.maintenanceType}
                    </td>
                    <td className="px-4 py-2.5 text-text-secondary">
                      {record.compliant || <span className="italic text-text-tertiary">—</span>}
                    </td>
                    {/* Per repair: a record can hold several, each with its own details. */}
                    <td className="px-4 py-2.5 text-text-secondary">
                      <PerRepair lines={record.repairLines ?? []} render={(l) => l.maintenanceLocation} />
                    </td>
                    <td className="px-4 py-2.5 text-text-secondary">
                      <PerRepair lines={record.repairLines ?? []} render={byText} />
                    </td>
                    <td className="px-4 py-2.5 text-text-secondary">
                      <PerRepair lines={record.repairLines ?? []} render={(l) => l.invoiceNumber} />
                    </td>
                    <td className="px-4 py-2.5 tabular-nums text-text-secondary">
                      {maintenanceBillDate(record)
                        ? <PerRepair lines={record.repairLines ?? []} render={invoiceDatesText} />
                        : <span className="text-caption-1-semibold text-warning-text" title="Placed by its start date in date filters and reports">No invoice date</span>}
                    </td>
                    <td className="px-4 py-2.5 text-text-secondary">
                      {record.description || <span className="italic text-text-tertiary">—</span>}
                    </td>
                    <td className="px-4 py-2.5 tabular-nums text-text-secondary">
                      {Number(record.odometer).toLocaleString("en-IN")} km
                    </td>
                    <td className="px-4 py-2.5 text-text-secondary">
                      {record.enteredByName || <span className="italic text-text-tertiary">—</span>}
                    </td>
                    <td className="px-4 py-2.5 text-text-secondary">
                      {tab === "in-trip"
                        ? (record.tripIdStr ? <span className="font-semibold text-orange-text">{record.tripIdStr}</span> : <span className="italic text-text-tertiary">—</span>)
                        : record.source || <span className="italic text-text-tertiary">—</span>}
                    </td>
                    <td className="px-4 py-2.5 tabular-nums font-semibold text-accent-text">
                      ₹{Number(record.cost).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      {(record.repairLines?.length ?? 0) > 1 && (
                        <ul className="mt-1 flex flex-col gap-0.5 text-caption-2-medium font-normal text-text-tertiary">
                          {record.repairLines!.map((l, i) => (
                            <li key={i} className="whitespace-nowrap">{l.repairType}{l.maintenanceType ? ` (${l.maintenanceType})` : ""} · {money(l.cost)}</li>
                          ))}
                        </ul>
                      )}
                    </td>
                    <td className="px-4 py-2.5">
                      {(proofCounts[record.id] ?? record.proofCount ?? 0) > 0 ? (
                        <button
                          type="button"
                          onClick={() => setProofsRecord(record)}
                          className="flex items-center gap-1 rounded-full border border-accent-border bg-accent-surface px-2.5 py-0.5 text-caption-1-semibold text-accent-text transition-colors hover:bg-accent-surface-strong"
                        >
                          <Paperclip className="h-3 w-3" />
                          {proofCounts[record.id] ?? record.proofCount} file{(proofCounts[record.id] ?? record.proofCount) === 1 ? "" : "s"}
                        </button>
                      ) : (
                        <span className="italic text-text-tertiary">—</span>
                      )}
                    </td>
                    <td className="px-2 py-2.5">
                      <div className="flex items-center justify-end gap-0.5">
                      {record.source === "Maintenance Hub" && (
                        <button
                          type="button"
                          title="View Maintenance Record"
                          disabled={openingHub === record.id}
                          onClick={() => void openHubRecord(record)}
                          className="flex items-center gap-1 whitespace-nowrap rounded-lg border border-accent-border bg-accent-surface px-2 py-1 text-caption-2-semibold text-accent-text transition-colors hover:bg-accent-surface-strong disabled:opacity-50"
                        >
                          <RecordIcon className="h-3.5 w-3.5" /> {openingHub === record.id ? "Opening…" : "View Maintenance Record"}
                        </button>
                      )}
                      {isAdmin && (
                        <>
                          <button
                            type="button"
                            title="Edit"
                            onClick={() => setEditingRecord(record)}
                            className="flex h-7 w-7 items-center justify-center rounded-lg text-text-tertiary transition-colors hover:bg-accent-surface-strong hover:text-accent-text"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            title="Delete"
                            disabled={deletingId === record.id}
                            onClick={() => handleAdminDelete(record)}
                            className="flex h-7 w-7 items-center justify-center rounded-lg text-text-tertiary hover:bg-danger-surface-strong hover:text-danger-text transition-colors disabled:opacity-40"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </>
                      )}
                      </div>
                    </td>
                  </tr>
                )}
              </PagedTbody>
            </table>
          </div>
        )}
      </Dialog>

      <MaintenanceProofsDialog
        open={proofsRecord !== null}
        recordId={proofsRecord?.id ?? null}
        subtitle={proofsRecord ? `${proofsRecord.maintenanceType} · ${formatDate(proofsRecord.date)}` : undefined}
        canDelete={isAdmin}
        onClose={() => setProofsRecord(null)}
        onCountChange={(n) => proofsRecord && setProofCounts((prev) => ({ ...prev, [proofsRecord.id]: n }))}
      />

      <MaintenanceProofsDialog
        open={pendingProofs !== null}
        recordId={pendingProofs?.id ?? null}
        source="request"
        subtitle={pendingProofs ? `${pendingProofs.maintenanceType} · ${formatDate(pendingProofs.date)} · pending approval` : undefined}
        canDelete={false}
        onClose={() => setPendingProofs(null)}
      />

      <MaintenanceRecordFormDialog
        open={editingRecord !== null}
        onClose={() => setEditingRecord(null)}
        onSave={handleSaveEdit}
        truck={truck}
        saving={savingEdit}
        editRecord={editingRecord}
        requireReason={!isAdmin}
      />

      <MaintenanceRecordSheet job={hubJob} readOnly onClose={() => setHubJob(null)} />

      {reasonRecord && (
        <DeletionReasonDialog
          record={reasonRecord}
          truckId={truck.truckId}
          onClose={() => setReasonRecord(null)}
          onSubmit={(reason) => handleRequestDeletion(reasonRecord, reason)}
        />
      )}
    </>
  );
}
