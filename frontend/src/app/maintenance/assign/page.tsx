"use client";

import { useEffect, useState } from "react";
import { RiCalendarScheduleLine as PageIcon, RiAddLine as Plus, RiPencilLine as Edit2, RiDeleteBinLine as Trash2 } from "@remixicon/react";
import { CreateMaintenanceRecordDialog } from "@/components/maintenance/CreateMaintenanceRecordDialog";
import { maintenanceJobsApi, type MaintenanceJob } from "@/lib/api";
import { confirmAction, showError, showInfo, showSuccess } from "@/lib/feedback";
import { useAutoRefresh } from "@/hooks/useAutoRefresh";
import { useWebSocketEvent } from "@/hooks/useWebSocketEvent";
import { PageSkeleton } from "@/components/ui/PageSkeleton";
import { PillSearch } from "@/components/ui/PillSearch";
import { MaintenanceJobTable, jobMatches } from "@/components/maintenance/MaintenanceJobTable";
import { HubEditHistoryButton } from "@/components/maintenance/HubEditHistory";
import { ResourceReportButton } from "@/components/reports/ResourceReportButton";
import { DateRangePill } from "@/components/ui/DateRangePill";
import { inDateRange } from "@/lib/format-date";

// Maintenance Hub → Assign Maintenance (2026-12-08): "Create Maintenance Record"
// saves a job (status Assigned) and it's listed here, laid out like Assign Trips.
// "Mark as Started" moves it to Active Maintenance.

export default function AssignMaintenancePage() {
  const [jobs, setJobs] = useState<MaintenanceJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<MaintenanceJob | null>(null);
  const [startingId, setStartingId] = useState<number | null>(null);
  const [search, setSearch] = useState("");
  // The period: filters this list and the View report alike (2026-12-10).
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    maintenanceJobsApi.list("Assigned")
      .then(setJobs)
      .catch(() => showError("Couldn't refresh the maintenance records — showing last known data."))
      .finally(() => setLoading(false));
  }, [refreshKey]);
  useAutoRefresh(() => setRefreshKey((k) => k + 1), 5000);
  useWebSocketEvent("maintenance_job_created", () => setRefreshKey((k) => k + 1));
  useWebSocketEvent("maintenance_job_updated", () => setRefreshKey((k) => k + 1));

  function handleSaved(job: MaintenanceJob) {
    if (editing) {
      setJobs((prev) => prev.map((j) => (j.id === job.id ? job : j)));
      showSuccess(`Maintenance record ${job.code} updated.`);
    } else {
      setJobs((prev) => [job, ...prev.filter((j) => j.id !== job.id)]);
      showSuccess(`Maintenance record ${job.code} created.`);
    }
    setCreating(false);
    setEditing(null);
  }

  // Mark as Started: Assigned → Active, so it moves to Active Maintenance.
  async function handleStart(job: MaintenanceJob) {
    setStartingId(job.id);
    try {
      await maintenanceJobsApi.start(job.id);
      setJobs((prev) => prev.filter((j) => j.id !== job.id));
      showSuccess(`${job.code} marked as started. It's now on Active Maintenance.`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Couldn't mark it as started. Please try again.";
      if (/deleted by someone else|is already/i.test(msg)) {
        setJobs((prev) => prev.filter((j) => j.id !== job.id));
        setRefreshKey((k) => k + 1);
        showInfo(msg);
      } else showError(msg);
    } finally {
      setStartingId(null);
    }
  }

  async function handleDelete(job: MaintenanceJob) {
    const { isConfirmed } = await confirmAction(
      `Delete ${job.code}?`,
      `${job.registration_number ?? "This truck"}'s ${job.maintenance_type} record is removed from this list. Its Record ID won't be given to another record.`,
      "Yes, delete",
    );
    if (!isConfirmed) return;
    try {
      await maintenanceJobsApi.remove(job.id);
      setJobs((prev) => prev.filter((j) => j.id !== job.id));
      showSuccess(`${job.code} deleted.`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Couldn't delete the record. Please try again.";
      if (/deleted by someone else/i.test(msg)) {
        setJobs((prev) => prev.filter((j) => j.id !== job.id));
        setRefreshKey((k) => k + 1);
        showInfo(msg);
      } else showError(msg);
    }
  }

  const q = search.trim().toLowerCase();
  const shown = jobs.filter((j) => jobMatches(j, q) && inDateRange(j.record_date, from, to));   // Maintenance Record Date

  if (loading) return <PageSkeleton hasButton hasSearch columns={6} />;

  return (
    <div className="animate-stagger flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3.5">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-accent-border bg-accent-surface text-accent-text shadow-sm">
            <PageIcon className="h-5 w-5" />
          </span>
          <div>
            <h1 className="text-title-1-semibold tracking-tight text-text-primary">Assign Maintenance</h1>
            <p className="mt-0.5 text-sm text-text-secondary">Assign maintenance work to a truck</p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-3">
          <HubEditHistoryButton page="assign" />
          <ResourceReportButton kind="hub_assign" title="Assign Maintenance Report" filename="Assign_Maintenance.xlsx" search={search} from={from} to={to} />
          <button
            type="button"
            onClick={() => setCreating(true)}
            className="flex h-10 items-center gap-2 whitespace-nowrap rounded-full bg-accent-solid px-5 text-body-medium text-on-solid shadow-sm transition duration-300 hover:bg-accent-solid-hover hover:shadow-md"
          >
            <Plus className="h-4 w-4" />
            Create Maintenance Record
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <PillSearch placeholder="Search by truck no., record ID, repair, location…" value={search} onChange={setSearch} />
        <DateRangePill from={from} to={to} onFromChange={setFrom} onToChange={setTo} />
      </div>

      <MaintenanceJobTable
        jobs={shown}
        searching={jobs.length > 0}
        emptyTitle="No maintenance records assigned yet"
        actions={(job) => (
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => void handleStart(job)} disabled={startingId === job.id}
              className="rounded-lg bg-warning-solid px-3 py-1.5 text-caption-1-semibold text-on-solid hover:bg-warning-solid-hover disabled:cursor-not-allowed disabled:opacity-60">
              {startingId === job.id ? "Starting…" : "Mark as Started"}
            </button>
            <button type="button" onClick={() => setEditing(job)} aria-label={`Edit ${job.code}`} title="Edit record"
              className="transition duration-300 rounded-md p-1.5 text-text-secondary hover:bg-accent-surface-strong hover:text-accent-text">
              <Edit2 className="h-4 w-4" />
            </button>
            <button type="button" onClick={() => void handleDelete(job)} aria-label={`Delete ${job.code}`} title="Delete record"
              className="transition duration-300 rounded-md p-1.5 text-text-secondary hover:bg-danger-surface-strong hover:text-danger-text">
              <Trash2 className="h-4 w-4" />
            </button>
          </div>
        )}
      />

      <CreateMaintenanceRecordDialog
        open={creating || editing !== null}
        editJob={editing}
        onClose={() => { setCreating(false); setEditing(null); }}
        onSaved={handleSaved}
      />
    </div>
  );
}
