"use client";

import { sameOr } from "@/lib/same";
import { useAuth } from "@/context/AuthContext";
import { useEffect, useState } from "react";
import { TruckMaintenanceTable } from "@/components/maintenance/TruckMaintenanceTable";
import { TruckViewToggle, useTruckView } from "@/components/fleet/TruckTiles";
import { trucksApi, maintenanceApi, maintenanceRequestsApi, type MaintenanceRecordEditEventRow, type SentBackSet } from "@/lib/api";
import { RiHistoryLine as History, RiAddLine as Plus, RiPencilLine as Pencil, RiDeleteBinLine as Trash2 } from "@remixicon/react";
import type { Truck } from "@/types/truck";
import type { MaintenanceRecord } from "@/types/truck-maintenance";
import { useAutoRefresh } from "@/hooks/useAutoRefresh";
import { useWebSocketEvent } from "@/hooks/useWebSocketEvent";
import { ReportViewButton } from "@/components/ui/ReportViewButton";
import type { MaintenanceReport } from "@/lib/maintenance-report-pdf";
import { PillSearch } from "@/components/ui/PillSearch";
import { DateRangePill } from "@/components/ui/DateRangePill";
import { PageSkeleton } from "@/components/ui/PageSkeleton";
import { Dialog } from "@/components/ui/Dialog";
import { cn } from "@/lib/utils";
import { formatDateTime, inDateRange, maintenanceReportDate } from "@/lib/format-date";

import { EmptyState } from "@/components/ui/EmptyState";
import dynamic from "next/dynamic";
import { PagedTbody } from "@/components/ui/PagedTbody";

// Dialogs load on demand, after the page has drawn (next/dynamic).
const MaintenanceRecordHistoryDialog = dynamic(() => import("@/components/maintenance/MaintenanceRecordHistoryDialog").then((m) => m.MaintenanceRecordHistoryDialog));
const TruckStatusDialog = dynamic(() => import("@/components/maintenance/TruckStatusDialog").then((m) => m.TruckStatusDialog));
const EDIT_EVENT_ICON: Record<MaintenanceRecordEditEventRow["event"], typeof Plus> = {
  "Record Created": Plus,
  "Record Edited": Pencil,
  "Record Deleted": Trash2,
};

const EDIT_EVENT_COLOR: Record<MaintenanceRecordEditEventRow["event"], string> = {
  "Record Created": "bg-accent-surface-strong text-accent-text",
  "Record Edited": "bg-warning-surface-strong text-warning-text",
  "Record Deleted": "bg-danger-surface-strong text-danger-text",
};

// Maintenance Hub → Maintenance History (2026-12-09): was Truck Maintenance. New work is
// entered through the Hub (Assign → Active → Resolved, In Trip Maintenance), so this page
// only shows each truck's saved records (View Record) and its state (Full Status). The
// records feed P&L and running costs as before. /maintenance/trucks redirects here.
export default function MaintenanceHistoryPage() {
  const { user: authUser } = useAuth();
  const isAdmin = authUser?.softwareDesignation === "Admin";
  const [trucks, setTrucks] = useState<Truck[]>([]);
  // In-trip expenses sent back to fix: a red count on the truck, linking to In Trip Maintenance.
  const [sentBack, setSentBack] = useState<SentBackSet[]>([]);
  const [records, setRecords] = useState<MaintenanceRecord[]>([]);
  const [loading, setLoading] = useState(true);

  const [selectedTruck, setSelectedTruck] = useState<Truck | null>(null);
  const [historyDialogOpen, setHistoryDialogOpen] = useState(false);
  const [statusDialogOpen, setStatusDialogOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [view, setView] = useTruckView("truck-maintenance");
  // ?search=<registration> — a maintenance alert in the bell opens its truck.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search).get("search");
    if (q) setSearchQuery(q);
  }, []);
  const [refreshKey, setRefreshKey] = useState(0);
  const [exportFrom, setExportFrom] = useState("");
  const [exportTo, setExportTo] = useState("");
  const [editHistoryOpen, setEditHistoryOpen] = useState(false);
  const [editHistoryEvents, setEditHistoryEvents] = useState<MaintenanceRecordEditEventRow[]>([]);
  const [editHistoryLoading, setEditHistoryLoading] = useState(false);
  const [editHistorySearch, setEditHistorySearch] = useState("");

  // Fetched fresh every time it's opened, covering every maintenance record
  // edit ever logged — searching by registration/truck ID doubles as that
  // truck's own history. A deleted record's row still shows (it's a
  // snapshot, not a live join), which is the whole point of this log.
  function openEditHistory() {
    setEditHistoryOpen(true);
    setEditHistoryLoading(true);
    maintenanceApi.listRecordEditEvents()
      .then(setEditHistoryEvents)
      .catch(() => {})
      .finally(() => setEditHistoryLoading(false));
  }

  useEffect(() => {
    Promise.all([trucksApi.list(), maintenanceApi.listRecords()])
      .then(([t, r]) => {
        setTrucks(t);
        setRecords(r);
      })
      .catch(() => {}).finally(() => setLoading(false));
    // sameOr: an unchanged refresh keeps the same lists (no re-render).
    maintenanceRequestsApi.sentBack().then((v) => setSentBack((p) => sameOr(p, v))).catch(() => {});
  }, [refreshKey]);

  useAutoRefresh(() => setRefreshKey(k => k + 1), 5000);
  useWebSocketEvent("maintenance_updated", () => setRefreshKey(k => k + 1));
  useWebSocketEvent("truck_updated", () => setRefreshKey(k => k + 1));
  useWebSocketEvent("maintenance_request_updated", () => setRefreshKey(k => k + 1));


  function handleViewRecord(truck: Truck) {
    setSelectedTruck(truck);
    setHistoryDialogOpen(true);
  }

  function handleViewStatus(truck: Truck) {
    setSelectedTruck(truck);
    setStatusDialogOpen(true);
  }

  if (loading) return <PageSkeleton hasButton={false} hasSearch columns={4} />;

  const hasRange = Boolean(exportFrom || exportTo);
  const datedRecords = records.filter((r) => inDateRange(maintenanceReportDate(r), exportFrom, exportTo));   // by invoice date (2026-12-12)
  const filteredTrucks = trucks.filter(
    (t) =>
      (!hasRange || datedRecords.some((r) => r.truckId === t.id)) &&
      (!searchQuery ||
        t.registrationNumber?.toLowerCase().includes(searchQuery.toLowerCase()) ||
        t.truckId?.toLowerCase().includes(searchQuery.toLowerCase()))
  );

  return (
    <div className="animate-stagger flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3.5">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-orange-border bg-orange-surface text-orange-text shadow-sm">
            <History className="h-5 w-5" />
          </span>
          <div>
            <h1 className="text-title-1-semibold tracking-tight text-text-primary">Maintenance History</h1>
            <p className="mt-0.5 text-sm text-text-secondary">Every truck&apos;s saved maintenance records and full status</p>
          </div>
        </div>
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
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <PillSearch placeholder="Search trucks..." value={searchQuery} onChange={setSearchQuery} />
        <TruckViewToggle view={view} onChange={setView} />
        <div className="ml-auto flex flex-wrap items-center gap-3">
          <DateRangePill from={exportFrom} to={exportTo} onFromChange={setExportFrom} onToChange={setExportTo} />
          {/* The truck-wise report: Summary, All Trucks, a sheet per truck, By Vendor (+ its PDF). */}
          <ReportViewButton
            path="/exports/maintenance-report"
            filename="Truck_Maintenance.xlsx"
            title={`Truck Maintenance Report — ${exportFrom || exportTo ? `${exportFrom ? exportFrom.split("-").reverse().join("-") : "start"} to ${exportTo ? exportTo.split("-").reverse().join("-") : "today"}` : "all time"}${searchQuery.trim() ? ` — "${searchQuery.trim()}"` : ""}`}
            params={{
              ...(exportFrom ? { from_date: exportFrom } : {}),
              ...(exportTo ? { to_date: exportTo } : {}),
              ...(searchQuery.trim() ? { search: searchQuery.trim() } : {}),
            }}
            pdf={(report, file) => import("@/lib/maintenance-report-pdf").then((m) => m.downloadMaintenanceReportPdf({ report: report as MaintenanceReport, filename: file }))}
          />
        </div>
      </div>

      <TruckMaintenanceTable
        trucks={filteredTrucks}
        view={view}
        records={datedRecords}
        sentBackCounts={sentBack.reduce<Record<string, number>>((acc, s) => (s.truckDbId ? { ...acc, [s.truckDbId]: (acc[s.truckDbId] ?? 0) + 1 } : acc), {})}
        onViewRecord={handleViewRecord}
        onViewStatus={handleViewStatus}
      />

      <MaintenanceRecordHistoryDialog
        open={historyDialogOpen}
        onClose={() => setHistoryDialogOpen(false)}
        truck={selectedTruck}
        records={records}
        onDelete={(id) => setRecords((prev) => prev.filter((r) => r.id !== id))}
        onUpdate={(saved) => {
          setRecords((prev) => prev.map((r) => (r.id === saved.id ? saved : r)));
        }}
      />

      <TruckStatusDialog
        open={statusDialogOpen}
        onClose={() => setStatusDialogOpen(false)}
        truckDbId={selectedTruck?.id}
        records={selectedTruck ? records.filter((r) => r.truckId === selectedTruck.id) : []}
        tyreLayout={selectedTruck?.tyreLayout}
        truck={selectedTruck}
      />

      {/* Edit History — every Create/Edit/Delete ever logged, across every
          maintenance record (not just the ones currently on this page), in
          one searchable log instead of having to open each truck
          individually. Searching by registration/truck ID doubles as that
          truck's own history. A deleted record's row still shows since
          it's logged as a snapshot, not a live join. */}
      <Dialog
        open={editHistoryOpen}
        onClose={() => setEditHistoryOpen(false)}
        title="Edit History"
        className="sm:max-w-3xl"
      >
        <div className="flex flex-col gap-4">
          <PillSearch placeholder="Search by registration, truck ID, type, or actor…" value={editHistorySearch} onChange={setEditHistorySearch} />
          {editHistoryLoading ? (
            <p className="py-8 text-center text-sm text-text-tertiary">Loading history…</p>
          ) : (() => {
            const filtered = editHistoryEvents.filter((ev) =>
              !editHistorySearch ||
              ev.truckIdStr.toLowerCase().includes(editHistorySearch.toLowerCase()) ||
              ev.registrationNumber.toLowerCase().includes(editHistorySearch.toLowerCase()) ||
              ev.maintenanceType.toLowerCase().includes(editHistorySearch.toLowerCase()) ||
              ev.actorName.toLowerCase().includes(editHistorySearch.toLowerCase())
            );
            return filtered.length === 0 ? (
              <EmptyState size="compact" illustration={editHistoryEvents.length === 0 ? "no-data" : "not-found"} title={editHistoryEvents.length === 0 ? "No maintenance record edits have been logged yet" : "No history matches this search"} />
            ) : (
              <div className="max-h-[60vh] overflow-auto rounded-lg border border-separator-border">
                <table className="w-full min-w-[640px] text-left text-sm">
                  <thead className="sticky top-0 bg-fill-1">
                    <tr className="border-b border-separator-border">
                      <th className="px-3 py-2 text-caption-2-semibold text-text-tertiary">Truck</th>
                      <th className="px-3 py-2 text-caption-2-semibold text-text-tertiary">Record</th>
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
                          <td className="px-3 py-2">
                            <p className="font-semibold text-text-primary">{ev.registrationNumber}</p>
                            <p className="text-[11px] text-text-tertiary">{ev.truckIdStr}</p>
                          </td>
                          <td className="px-3 py-2 text-text-secondary">{ev.maintenanceType}</td>
                          <td className="px-3 py-2">
                            <span className={cn("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-caption-2-semibold", EDIT_EVENT_COLOR[ev.event])}>
                              <Icon className="h-3 w-3" /> {ev.event}
                            </span>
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
