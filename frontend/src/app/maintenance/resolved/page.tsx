"use client";

import { useEffect, useState } from "react";
import { RiCheckboxCircleLine as PageIcon, RiFileList3Line as LogIcon, RiFileTextLine as RecordIcon, RiBillLine as BillIcon, RiArrowGoBackLine as ReopenIcon } from "@remixicon/react";
import { maintenanceJobsApi, type MaintenanceJob } from "@/lib/api";
import { confirmAction, showError, showSuccess } from "@/lib/feedback";
import { useAutoRefresh } from "@/hooks/useAutoRefresh";
import { useWebSocketEvent } from "@/hooks/useWebSocketEvent";
import { PageSkeleton } from "@/components/ui/PageSkeleton";
import { PillSearch } from "@/components/ui/PillSearch";
import { MaintenanceJobTable, jobMatches } from "@/components/maintenance/MaintenanceJobTable";
import { NotesLogDialog } from "@/components/maintenance/MaintenanceNotesDialogs";
import { MaintenanceRecordSheet } from "@/components/maintenance/MaintenanceRecordSheet";
import { EnterBillDialog } from "@/components/maintenance/EnterBillDialog";
import { HubEditHistoryButton } from "@/components/maintenance/HubEditHistory";
import { ResourceReportButton } from "@/components/reports/ResourceReportButton";
import { DateRangePill } from "@/components/ui/DateRangePill";
import { inDateRange } from "@/lib/format-date";

// Maintenance Hub → Resolved Maintenance (2026-12-08): records closed on Active
// Maintenance. "View Maintenance Record" shows the whole job as a paper record
// with "Send for Approval" (→ Maintenance Approvals, 2026-12-09).
// Filters (2026-12-09): Resolved Work = not with Approvals yet — waiting for
// its bill (Enter Bill Details, listed first) or billed (Edit Bill, send);
// Waiting For Approval = sent; Approved = done; Rejected = sent back by
// Approvals, to fix (Edit Bill) and send again.
type Filter = "resolved" | "waiting" | "approved" | "rejected";
const FILTERS: { key: Filter; label: string; badge: string }[] = [
  { key: "resolved", label: "Resolved Work", badge: "bg-accent-solid" },
  { key: "waiting", label: "Waiting For Approval", badge: "bg-warning-solid" },
  { key: "approved", label: "Approved", badge: "bg-success-solid" },
  { key: "rejected", label: "Rejected", badge: "bg-danger-solid" },
];
const stageOf = (j: MaintenanceJob): Filter =>
  j.request_status === "Pending" ? "waiting" : j.request_status === "Approved" ? "approved"
    : j.request_status === "Rejected" ? "rejected" : "resolved";
const EMPTY: Record<Filter, string> = {
  resolved: "No resolved work to bill or send",
  waiting: "Nothing waiting for approval", approved: "No approved maintenance yet",
  rejected: "Nothing rejected",
};

export default function ResolvedMaintenancePage() {
  const [jobs, setJobs] = useState<MaintenanceJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  // The period: filters this list and the View report alike (2026-12-10).
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [filter, setFilter] = useState<Filter>("resolved");
  const [billing, setBilling] = useState<MaintenanceJob | null>(null);
  const [reopening, setReopening] = useState<number | null>(null);

  // Rejected → Reopen: back to Active Maintenance, to fix the work part and close again.
  async function reopen(job: MaintenanceJob) {
    const { isConfirmed } = await confirmAction(
      `Reopen ${job.code}?`,
      `It goes back to Active Maintenance. Fix what was wrong (repairs done, additional repairs, end date, odometer, closing remark), write today's note, then close it again. What was entered stays to start from, the bill too.`,
      "Reopen",
    );
    if (!isConfirmed) return;
    setReopening(job.id);
    try {
      await maintenanceJobsApi.reopen(job.id);
      showSuccess(`${job.code} is back on Active Maintenance.`, "Reopened");
      setRefreshKey((k) => k + 1);
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Couldn't reopen it. Please try again.");
    } finally {
      setReopening(null);
    }
  }
  const [refreshKey, setRefreshKey] = useState(0);
  const [viewing, setViewing] = useState<MaintenanceJob | null>(null);
  const [sheet, setSheet] = useState<MaintenanceJob | null>(null);

  useEffect(() => {
    maintenanceJobsApi.list("Resolved")
      .then(setJobs)
      .catch(() => showError("Couldn't refresh the maintenance records — showing last known data."))
      .finally(() => setLoading(false));
  }, [refreshKey]);
  useAutoRefresh(() => setRefreshKey((k) => k + 1), 5000);
  useWebSocketEvent("maintenance_job_updated", () => setRefreshKey((k) => k + 1));
  useWebSocketEvent("maintenance_request_updated", () => setRefreshKey((k) => k + 1));

  const q = search.trim().toLowerCase();
  const counts: Record<Filter, number> = { resolved: 0, waiting: 0, approved: 0, rejected: 0 };
  jobs.forEach((j) => { counts[stageOf(j)] += 1; });
  // Waiting for their bill first (stable: the list's own order otherwise).
  const inFilter = jobs.filter((j) => stageOf(j) === filter)
    .sort((a, b) => Number(b.bill_pending) - Number(a.bill_pending));
  const shown = inFilter.filter((j) => jobMatches(j, q) && inDateRange(j.end_date || j.record_date, from, to));   // the day it ended

  if (loading) return <PageSkeleton hasButton={false} hasSearch columns={6} />;

  return (
    <div className="animate-stagger flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3.5">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-accent-border bg-accent-surface text-accent-text shadow-sm">
            <PageIcon className="h-5 w-5" />
          </span>
          <div>
            <h1 className="text-title-1-semibold tracking-tight text-text-primary">Resolved Maintenance</h1>
            <p className="mt-0.5 text-sm text-text-secondary">Finished maintenance work: enter the bill, check each record and send it for approval</p>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-3">
          <HubEditHistoryButton page="resolved" />
          <ResourceReportButton kind="hub_resolved" title="Resolved Maintenance Report" filename="Resolved_Maintenance.xlsx" search={search} from={from} to={to} />
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <PillSearch placeholder="Search by truck no., record ID, repair, location…" value={search} onChange={setSearch} />
          <DateRangePill from={from} to={to} onFromChange={setFrom} onToChange={setTo} />
        </div>
        <div role="tablist" aria-label="Filter resolved maintenance" className="flex items-center gap-1 rounded-xl border border-separator-border bg-fill-1 p-1">
          {FILTERS.map((f) => (
            <button key={f.key} type="button" role="tab" aria-selected={filter === f.key} onClick={() => setFilter(f.key)}
              className={`flex items-center rounded-lg px-3 py-1.5 text-caption-1-semibold transition-colors ${
                filter === f.key ? "bg-background-primary-default text-text-primary shadow-sm" : "text-text-secondary hover:text-text-primary"}`}>
              {f.label}
              {counts[f.key] > 0 && (
                <span className={`ml-1.5 rounded-full px-1.5 py-px text-caption-2-semibold text-on-solid ${f.badge}`}>{counts[f.key]}</span>
              )}
            </button>
          ))}
        </div>
      </div>

      <MaintenanceJobTable
        jobs={shown}
        searching={inFilter.length > 0}
        emptyTitle={EMPTY[filter]}
        showClosed
        showStarted
        actions={(job) => (
          <div className="flex items-center gap-2">
          {/* The bill: Enter Bill Details while it waits for one; still correctable until it's sent (or after a rejection). */}
          {job.bill_pending ? (
            <button type="button" onClick={() => setBilling(job)}
              className="inline-flex items-center gap-1 whitespace-nowrap rounded-lg bg-success-solid px-3 py-1.5 text-caption-1-semibold text-on-solid shadow-sm transition duration-150 hover:bg-success-solid-hover">
              <BillIcon className="h-3.5 w-3.5" /> Enter Bill Details
            </button>
          ) : (stageOf(job) === "resolved" || stageOf(job) === "rejected") && (
            <button type="button" onClick={() => setBilling(job)}
              className="inline-flex items-center gap-1 whitespace-nowrap rounded-lg border border-success-border bg-success-surface px-3 py-1.5 text-caption-1-semibold text-success-text transition duration-150 hover:bg-success-surface-strong">
              <BillIcon className="h-3.5 w-3.5" /> Edit Bill
            </button>
          )}
          {stageOf(job) === "rejected" && (
            <button type="button" onClick={() => void reopen(job)} disabled={reopening === job.id}
              title="Back to Active Maintenance, to fix the repairs done, end date, odometer or closing remark"
              className="inline-flex items-center gap-1 whitespace-nowrap rounded-lg border border-danger-border bg-danger-surface px-3 py-1.5 text-caption-1-semibold text-danger-text transition duration-150 hover:bg-danger-surface-strong disabled:opacity-50">
              <ReopenIcon className="h-3.5 w-3.5" /> {reopening === job.id ? "Reopening…" : "Reopen"}
            </button>
          )}
          <button type="button" onClick={() => setSheet(job)}
            className="inline-flex items-center gap-1 rounded-lg bg-accent-solid px-3 py-1.5 text-caption-1-semibold text-on-solid shadow-sm transition duration-150 hover:bg-accent-solid-hover">
            <RecordIcon className="h-3.5 w-3.5" /> View Maintenance Record
          </button>
          <button type="button" onClick={() => setViewing(job)} aria-label={`View the notes of ${job.code}`} title="View Log"
            className="inline-flex items-center gap-1 rounded-lg border border-purple-border bg-purple-surface px-3 py-1.5 text-caption-1-semibold text-purple-text transition duration-150 hover:bg-purple-surface-strong">
            <LogIcon className="h-3.5 w-3.5" /> View Log{job.note_count > 0 ? ` (${job.note_count})` : ""}
          </button>
          </div>
        )}
      />

      <EnterBillDialog job={billing} onClose={() => setBilling(null)}
        onSaved={() => { setBilling(null); setRefreshKey((k) => k + 1); }} />
      <MaintenanceRecordSheet job={sheet} onClose={() => setSheet(null)} onChanged={() => setRefreshKey((k) => k + 1)} />
      <NotesLogDialog job={viewing} onClose={() => setViewing(null)} onChanged={() => setRefreshKey((k) => k + 1)} />
    </div>
  );
}
