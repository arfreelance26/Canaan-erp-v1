"use client";

import { useEffect, useState } from "react";
import { RiHammerLine as PageIcon, RiQuillPenLine as Pen, RiFileList3Line as LogIcon } from "@remixicon/react";
import { maintenanceJobsApi, type MaintenanceJob } from "@/lib/api";
import { showError } from "@/lib/feedback";
import { useAutoRefresh } from "@/hooks/useAutoRefresh";
import { useWebSocketEvent } from "@/hooks/useWebSocketEvent";
import { PageSkeleton } from "@/components/ui/PageSkeleton";
import { PillSearch } from "@/components/ui/PillSearch";
import { MaintenanceJobTable, jobMatches } from "@/components/maintenance/MaintenanceJobTable";
import { NotesLogDialog, WriteNoteDialog } from "@/components/maintenance/MaintenanceNotesDialogs";
import { CloseMaintenanceDialog } from "@/components/maintenance/CloseMaintenanceDialog";
import { HubEditHistoryButton } from "@/components/maintenance/HubEditHistory";
import { ResourceReportButton } from "@/components/reports/ResourceReportButton";
import { DateRangePill } from "@/components/ui/DateRangePill";
import { inDateRange } from "@/lib/format-date";

// Maintenance Hub → Active Maintenance (2026-12-08): the records marked as
// started on Assign Maintenance (status Active). Someone writes a note for
// every day it stays here (Sundays too); a 6 PM reminder names the ones without
// today's note (backend maintenance_log_reminder.py).
export default function ActiveMaintenancePage() {
  const [jobs, setJobs] = useState<MaintenanceJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  // The period: filters this list and the View report alike (2026-12-10).
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [refreshKey, setRefreshKey] = useState(0);
  const [writing, setWriting] = useState<MaintenanceJob | null>(null);
  const [viewing, setViewing] = useState<MaintenanceJob | null>(null);
  const [closing, setClosing] = useState<MaintenanceJob | null>(null);

  useEffect(() => {
    maintenanceJobsApi.list("Active")
      .then(setJobs)
      .catch(() => showError("Couldn't refresh the maintenance records — showing last known data."))
      .finally(() => setLoading(false));
  }, [refreshKey]);
  useAutoRefresh(() => setRefreshKey((k) => k + 1), 5000);
  useWebSocketEvent("maintenance_job_updated", () => setRefreshKey((k) => k + 1));

  const q = search.trim().toLowerCase();
  const shown = jobs.filter((j) => jobMatches(j, q) && inDateRange(j.start_date || j.record_date, from, to));   // the day it started

  if (loading) return <PageSkeleton hasButton={false} hasSearch columns={6} />;

  return (
    <div className="animate-stagger flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3.5">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-accent-border bg-accent-surface text-accent-text shadow-sm">
            <PageIcon className="h-5 w-5" />
          </span>
          <div>
            <h1 className="text-title-1-semibold tracking-tight text-text-primary">Active Maintenance</h1>
            <p className="mt-0.5 text-sm text-text-secondary">Maintenance work in progress right now</p>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-3">
          <HubEditHistoryButton page="active" />
          <ResourceReportButton kind="hub_active" title="Active Maintenance Report" filename="Active_Maintenance.xlsx" search={search} from={from} to={to} />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <PillSearch placeholder="Search by truck no., record ID, repair, location…" value={search} onChange={setSearch} />
        <DateRangePill from={from} to={to} onFromChange={setFrom} onToChange={setTo} />
      </div>

      <MaintenanceJobTable
        jobs={shown}
        searching={jobs.length > 0}
        emptyTitle="No maintenance in progress"
        showStarted
        showNotes
        actions={(job) => {
          const needs = job.today_note === null || job.missing_days.length > 0;
          return (
            <div className="flex items-center gap-2">
              <button type="button" onClick={() => setWriting(job)}
                className={needs
                  ? "inline-flex items-center gap-1 rounded-lg bg-accent-solid px-3 py-1.5 text-caption-1-semibold text-on-solid hover:bg-accent-solid-hover"
                  : "inline-flex items-center gap-1 rounded-lg border border-separator-border px-3 py-1.5 text-caption-1-semibold text-text-secondary hover:bg-fill-2"}>
                <Pen className="h-3.5 w-3.5" /> Log Note
              </button>
              <button type="button" onClick={() => setViewing(job)} aria-label={`View the notes of ${job.code}`} title="View Log"
                className="inline-flex items-center gap-1 rounded-lg border border-separator-border px-3 py-1.5 text-caption-1-semibold text-text-secondary hover:bg-fill-2">
                <LogIcon className="h-3.5 w-3.5" /> View Log{job.note_count > 0 ? ` (${job.note_count})` : ""}
              </button>
              {/* Actual costs → Resolved + Maintenance Approvals; locked while a day has no note. */}
              <button type="button" onClick={() => setClosing(job)}
                className="rounded-lg bg-success-solid px-3 py-1.5 text-caption-1-semibold text-on-solid hover:bg-success-solid-hover">
                Close Maintenance
              </button>
            </div>
          );
        }}
      />

      <WriteNoteDialog job={writing} onClose={() => setWriting(null)}
        onSaved={() => { setWriting(null); setRefreshKey((k) => k + 1); }} />
      <CloseMaintenanceDialog job={closing} onClose={() => setClosing(null)}
        onClosed={(j) => { setClosing(null); setJobs((prev) => prev.filter((x) => x.id !== j.id)); setRefreshKey((k) => k + 1); }} />
      <NotesLogDialog job={viewing} onClose={() => setViewing(null)} onChanged={() => setRefreshKey((k) => k + 1)} />
    </div>
  );
}
