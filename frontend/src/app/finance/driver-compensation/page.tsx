"use client";

import { useAuth } from "@/context/AuthContext";
import { useEffect, useMemo, useState } from "react";
import { CompensationTable, type CompensationPerson } from "@/components/compensation/CompensationTable";
import { CompensationGuideDialog, type GuideTab } from "@/components/compensation/CompensationGuideDialog";
import { RiWallet3Line as Wallet, RiHistoryLine as History, RiAddLine as Plus, RiDeleteBinLine as Trash2, RiInformationLine as Info, RiDownloadLine as DownloadAll } from "@remixicon/react";
import { driversApi, tripsApi, financeApi, trucksApi, type CompensationEditEventRow } from "@/lib/api";
import type { Driver } from "@/types/driver";
import type { Trip } from "@/types/trip";
import type { Truck } from "@/types/truck";
import { useAutoRefresh } from "@/hooks/useAutoRefresh";
import { useWebSocketEvent } from "@/hooks/useWebSocketEvent";
import { PageSkeleton } from "@/components/ui/PageSkeleton";
import { ReportViewButton } from "@/components/ui/ReportViewButton";
import type { ResourceReport } from "@/lib/resource-report-pdf";
import { PillSearch } from "@/components/ui/PillSearch";
import { DateRangePill } from "@/components/ui/DateRangePill";
import { Dialog } from "@/components/ui/Dialog";
import { cn } from "@/lib/utils";
import { formatDateTime } from "@/lib/format-date";

import { EmptyState } from "@/components/ui/EmptyState";
import dynamic from "next/dynamic";
import { PagedTbody } from "@/components/ui/PagedTbody";

// Dialogs load on demand, after the page has drawn (next/dynamic).
const AdvanceRecordDialog = dynamic(() => import("@/components/compensation/AdvanceRecordDialog").then((m) => m.AdvanceRecordDialog));
const SalaryRecordDialog = dynamic(() => import("@/components/compensation/SalaryRecordDialog").then((m) => m.SalaryRecordDialog));
const SalaryStatementDialog = dynamic(() => import("@/components/compensation/SalaryStatementDialog").then((m) => m.SalaryStatementDialog));
const DownloadAllDriversDialog = dynamic(() => import("@/components/compensation/DownloadAllDriversDialog").then((m) => m.DownloadAllDriversDialog));
const BattaRecordDialog = dynamic(() => import("@/components/compensation/BattaRecordDialog").then((m) => m.BattaRecordDialog));
const EDIT_EVENT_ICON: Record<CompensationEditEventRow["event"], typeof Plus> = {
  "Transaction Added": Plus,
  "Transaction Deleted": Trash2,
};

const EDIT_EVENT_COLOR: Record<CompensationEditEventRow["event"], string> = {
  "Transaction Added": "bg-accent-surface-strong text-accent-text",
  "Transaction Deleted": "bg-danger-surface-strong text-danger-text",
};

export default function DriverCompensationPage() {
  // "How is this Calculated?" guide — page button, or the record dialogs' "Full guide".
  const [guideTab, setGuideTab] = useState<GuideTab | null>(null);
  const [downloadAllOpen, setDownloadAllOpen] = useState(false);
  // Halt Pay Record — view-only list of every On Halt day (BattaRecordDialog kind="halt").
  const [haltTarget, setHaltTarget] = useState<CompensationPerson | null>(null);
  // Cleaner / Workshop Batta Records — view-only, one row per attendance day that earns it.
  const [cleanerTarget, setCleanerTarget] = useState<CompensationPerson | null>(null);
  const [workshopTarget, setWorkshopTarget] = useState<CompensationPerson | null>(null);
  // Workshop Advance Record — view-only, one row per On Workshop day an advance was paid.
  const [workshopAdvanceTarget, setWorkshopAdvanceTarget] = useState<CompensationPerson | null>(null);
  const { user: authUser } = useAuth();
  const isAdmin = authUser?.softwareDesignation === "Admin";
  const [drivers, setDrivers] = useState<Driver[]>([]);
  const [trips, setTrips] = useState<Trip[]>([]);
  const [trucks, setTrucks] = useState<Truck[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshKey, setRefreshKey] = useState(0);

  const [advanceRecordTarget, setAdvanceRecordTarget] = useState<CompensationPerson | null>(null);
  const [salaryRecordTarget, setSalaryRecordTarget] = useState<CompensationPerson | null>(null);
  const [salaryStatementTarget, setSalaryStatementTarget] = useState<CompensationPerson | null>(null);
  const [search, setSearch] = useState("");
  const [exportFrom, setExportFrom] = useState("");
  const [exportTo, setExportTo] = useState("");
  const [editHistoryOpen, setEditHistoryOpen] = useState(false);
  const [editHistoryEvents, setEditHistoryEvents] = useState<CompensationEditEventRow[]>([]);
  const [editHistoryLoading, setEditHistoryLoading] = useState(false);
  const [editHistorySearch, setEditHistorySearch] = useState("");

  // Fetched fresh every time it's opened, covering every driver advance/
  // salary transaction ever added or deleted — searching by driver name
  // doubles as that driver's own history. A deleted transaction's row still
  // shows since it's logged as a snapshot, not a live join.
  function openEditHistory() {
    setEditHistoryOpen(true);
    setEditHistoryLoading(true);
    financeApi.listCompensationEditEvents("driver")
      .then(setEditHistoryEvents)
      .catch(() => {})
      .finally(() => setEditHistoryLoading(false));
  }

  function loadData() {
    return Promise.all([driversApi.list(), tripsApi.list(), trucksApi.list()]).then(([d, t, tr]) => {
      setDrivers(d);
      setTrips(t);
      setTrucks(tr);
    });
  }

  useEffect(() => { loadData().catch(() => {}).finally(() => setLoading(false)); }, [refreshKey]);
  useAutoRefresh(() => setRefreshKey(k => k + 1), 5000);

  useWebSocketEvent("finance_updated", () => setRefreshKey(k => k + 1));
  useWebSocketEvent("trip_updated", () => setRefreshKey(k => k + 1));
  useWebSocketEvent("driver_updated", () => setRefreshKey(k => k + 1));

  const people: CompensationPerson[] = useMemo(
    () =>
      drivers.map((driver) => ({
        id: driver.id,
        driverId: driver.driverId,
        photoUrl: driver.photoUrl,
        name: driver.name,
      })),
    [drivers]
  );

  function handlePayAdvance(person: CompensationPerson) {
    setAdvanceRecordTarget(person);
  }

  function handlePaySalary(person: CompensationPerson) {
    setSalaryRecordTarget(person);
  }

  const filteredPeople = useMemo(() => {
    const q = search.trim().toLowerCase();
    return q ? people.filter((p) => p.name.toLowerCase().includes(q)) : people;
  }, [people, search]);

  if (loading) return <PageSkeleton hasButton={false} hasSearch columns={5} />;

  return (
    <div className="animate-stagger flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3.5">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-purple-border bg-purple-surface text-purple-text shadow-sm">
            <Wallet className="h-5 w-5" />
          </span>
          <div>
            <h1 className="text-title-1-semibold tracking-tight text-text-primary">Driver Compensation</h1>
            <p className="mt-0.5 text-sm text-text-secondary">View advance and salary records for drivers</p>
            <p className="mt-1 text-body-semibold text-purple-text">Total Drivers: {people.length}{search.trim() && ` (showing ${filteredPeople.length})`}</p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-3">
        {/* Download For All Drivers (2026-12-22): opens the three choices. */}
        <button
          type="button"
          onClick={() => setDownloadAllOpen(true)}
          className="flex h-10 items-center gap-1.5 whitespace-nowrap rounded-full border border-border-button-default bg-background-primary-default px-4 text-body-semibold text-text-primary shadow-sm transition duration-300 hover:bg-fill-2"
        >
          <DownloadAll className="h-4 w-4" />
          Download For All Drivers
        </button>
        <button
          type="button"
          onClick={() => setGuideTab("overview")}
          className="flex h-10 items-center gap-1.5 whitespace-nowrap rounded-full border border-border-button-default bg-background-primary-default px-4 text-body-semibold text-text-primary shadow-sm transition duration-300 hover:bg-fill-2"
        >
          <Info className="h-4 w-4" />
          How is this Calculated?
        </button>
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
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <PillSearch placeholder="Search drivers..." value={search} onChange={setSearch} />
        <div className="ml-auto flex flex-wrap items-center gap-3">
          <DateRangePill from={exportFrom} to={exportTo} onFromChange={setExportFrom} onToChange={setExportTo} />
          {/* The designed report: Summary, a sheet per item, and its PDF (finance_report.py). */}
          <ReportViewButton
            path="/exports/resource-report"
            filename="Driver_Compensation.xlsx"
            title={`Driver Compensation Report — ${exportFrom || exportTo ? `${exportFrom ? exportFrom.split("-").reverse().join("-") : "start"} to ${exportTo ? exportTo.split("-").reverse().join("-") : "today"}` : "all time"}${search.trim() ? ` — "${search.trim()}"` : ""}`}
            params={{ kind: "drivercomp", ...(exportFrom ? { from_date: exportFrom } : {}), ...(exportTo ? { to_date: exportTo } : {}), ...(search.trim() ? { search: search.trim() } : {}) }}
            pdf={(report, file) => import("@/lib/resource-report-pdf").then((m) => m.downloadResourceReportPdf({ report: report as ResourceReport, filename: file }))}
          />
        </div>
      </div>

      <CompensationTable
        people={filteredPeople}
        showAdvance
        onPayAdvance={handlePayAdvance}
        onPaySalary={handlePaySalary}
        onSalaryStatement={setSalaryStatementTarget}
        onHaltPay={setHaltTarget}
        onCleanerBatta={setCleanerTarget}
        onWorkshopBatta={setWorkshopTarget}
        onWorkshopAdvance={setWorkshopAdvanceTarget}
        photoLabel="Driver Photo"
        nameLabel="Driver Name"
        idLabel="Driver ID"
      />

      <AdvanceRecordDialog
        open={advanceRecordTarget !== null}
        onClose={() => setAdvanceRecordTarget(null)}
        driver={advanceRecordTarget}
        rangeFrom={exportFrom}
        rangeTo={exportTo}
        trips={trips}
        trucks={trucks}
        onShowGuide={() => setGuideTab("advance")}
      />

      <SalaryRecordDialog
        open={salaryRecordTarget !== null}
        onClose={() => setSalaryRecordTarget(null)}
        driver={salaryRecordTarget}
        rangeFrom={exportFrom}
        rangeTo={exportTo}
        trips={trips}
        trucks={trucks}
        onShowGuide={() => setGuideTab("salary")}
      />

      <SalaryStatementDialog
        open={salaryStatementTarget !== null}
        onClose={() => setSalaryStatementTarget(null)}
        driver={salaryStatementTarget}
        rangeFrom={exportFrom}
        rangeTo={exportTo}
        onShowGuide={() => setGuideTab("final")}
      />

      {/* Halt Pay Record (2026-12-22): each On Halt attendance day at the branch's Halt Fee. */}
      <BattaRecordDialog
        kind="halt"
        open={haltTarget !== null}
        onClose={() => setHaltTarget(null)}
        driver={haltTarget}
        rangeFrom={exportFrom}
        rangeTo={exportTo}
        onShowGuide={() => setGuideTab("halt")}
      />

      <BattaRecordDialog
        kind="cleaner"
        open={cleanerTarget !== null}
        onClose={() => setCleanerTarget(null)}
        driver={cleanerTarget}
        rangeFrom={exportFrom}
        rangeTo={exportTo}
        onShowGuide={() => setGuideTab("cleaner")}
      />

      <BattaRecordDialog
        kind="workshop"
        open={workshopTarget !== null}
        onClose={() => setWorkshopTarget(null)}
        driver={workshopTarget}
        rangeFrom={exportFrom}
        rangeTo={exportTo}
        onShowGuide={() => setGuideTab("workshop")}
      />

      <BattaRecordDialog
        kind="workshopAdvance"
        open={workshopAdvanceTarget !== null}
        onClose={() => setWorkshopAdvanceTarget(null)}
        driver={workshopAdvanceTarget}
        rangeFrom={exportFrom}
        rangeTo={exportTo}
      />

      {downloadAllOpen && (
        <DownloadAllDriversDialog
          open
          onClose={() => setDownloadAllOpen(false)}
          rangeFrom={exportFrom}
          rangeTo={exportTo}
        />
      )}

      <CompensationGuideDialog
        open={guideTab !== null}
        onClose={() => setGuideTab(null)}
        initialTab={guideTab ?? "overview"}
      />

      {/* Edit History — every Add/Delete ever logged, across every driver's
          advance/salary transactions (not just the ones currently on this
          page), in one searchable log instead of having to open each
          driver's own transaction history individually. A deleted
          transaction's row still shows since it's logged as a snapshot,
          not a live join. */}
      <Dialog
        open={editHistoryOpen}
        onClose={() => setEditHistoryOpen(false)}
        title="Edit History"
        className="sm:max-w-3xl"
      >
        <div className="flex flex-col gap-4">
          <PillSearch placeholder="Search by driver name or actor…" value={editHistorySearch} onChange={setEditHistorySearch} />
          {editHistoryLoading ? (
            <p className="py-8 text-center text-sm text-text-tertiary">Loading history…</p>
          ) : (() => {
            const filtered = editHistoryEvents.filter((ev) =>
              !editHistorySearch ||
              (ev.personName ?? "").toLowerCase().includes(editHistorySearch.toLowerCase()) ||
              ev.actorName.toLowerCase().includes(editHistorySearch.toLowerCase())
            );
            return filtered.length === 0 ? (
              <EmptyState size="compact" illustration={editHistoryEvents.length === 0 ? "no-data" : "not-found"} title={editHistoryEvents.length === 0 ? "No compensation edits have been logged yet" : "No history matches this search"} />
            ) : (
              <div className="max-h-[60vh] overflow-auto rounded-lg border border-separator-border">
                <table className="w-full min-w-[600px] text-left text-sm">
                  <thead className="sticky top-0 bg-fill-1">
                    <tr className="border-b border-separator-border">
                      <th className="px-3 py-2 text-caption-2-semibold text-text-tertiary">Driver</th>
                      <th className="px-3 py-2 text-caption-2-semibold text-text-tertiary">Transaction</th>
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
                          <td className="px-3 py-2 font-semibold text-text-primary">{ev.personName ?? "—"}</td>
                          <td className="px-3 py-2 text-text-secondary">{ev.txType} · ₹{Number(ev.amount).toLocaleString("en-IN")}</td>
                          <td className="px-3 py-2">
                            <span className={cn("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-caption-2-semibold", EDIT_EVENT_COLOR[ev.event])}>
                              <Icon className="h-3 w-3" /> {ev.event}
                            </span>
                          </td>
                          <td className="px-3 py-2 text-text-secondary">{ev.actorName}</td>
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
