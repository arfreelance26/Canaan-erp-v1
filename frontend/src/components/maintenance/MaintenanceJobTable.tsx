"use client";

import type { ReactNode } from "react";
import type { MaintenanceJob } from "@/lib/api";
import { formatDate } from "@/lib/format-date";
import { stageBadgeClass, stageRowClass, type StageColor } from "@/lib/stage-colors";
import { EmptyState } from "@/components/ui/EmptyState";
import { PagedTbody } from "@/components/ui/PagedTbody";

/**
 * Maintenance Hub's records table (Assign Maintenance, Active Maintenance),
 * laid out like Assign Trips' TripTable: row tint + status badge per stage.
 */

const money = (n: number) => `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const uniq = (xs: string[]) => [...new Set(xs.map((x) => x.trim()).filter(Boolean))];

/** Each stage's colour, as on Trips: Assigned blue, Active amber. */
const STAGE_COLOR: Record<string, StageColor> = { Assigned: "blue", Active: "amber", Resolved: "emerald" };

/** The Maintenance Approvals request a closed record sent. */
const APPROVAL: Record<string, { label: string; color: StageColor }> = {
  Pending: { label: "Waiting for approval", color: "amber" },
  Approved: { label: "Approved", color: "emerald" },
  Rejected: { label: "Rejected, send again", color: "rose" },
};
const NOT_SENT = { label: "Not sent yet", color: "gray" as StageColor };
const BILL_AWAITED = { label: "Waiting for bill", color: "purple" as StageColor };

/** The search box: record ID, truck, type, repairs, remarks, places, people. */
export function jobMatches(job: MaintenanceJob, q: string): boolean {
  if (!q) return true;
  const hay = [
    job.code, job.registration_number, job.truck_code, job.maintenance_type, job.repair_type, job.remarks,
    job.created_by, job.started_by, ...job.lines.flatMap((l) => [l.maintenance_location, l.maintenance_by]),
  ].join(" ").toLowerCase();
  return hay.includes(q);
}

type Props = {
  jobs: MaintenanceJob[];
  /** Shown when there are no records at all (vs. none matching the search). */
  emptyTitle: string;
  searching?: boolean;
  /** Active Maintenance: when it started and who marked it. */
  showStarted?: boolean;
  /** Active Maintenance: today's daily note (or not yet) and the missed days. */
  showNotes?: boolean;
  /** Resolved Maintenance: actual cost vs quote, end date, approval. */
  showClosed?: boolean;
  actions?: (job: MaintenanceJob) => ReactNode;
};

export function MaintenanceJobTable({ jobs, emptyTitle, searching = false, showStarted = false, showNotes = false, showClosed = false, actions }: Props) {
  if (jobs.length === 0) {
    return <EmptyState size="compact" illustration={searching ? "not-found" : "logistics"} title={searching ? "No records match this search" : emptyTitle} />;
  }
  const columns = [
    "Status", ...(showNotes ? ["Today's Note"] : []), "Vehicle", "Record ID", "Maintenance Type", "Repair Type", "Odometer", "Location", "Maintenance By", "Quoted Cost",
    ...(showClosed ? ["Actual Cost", "Approval"] : []),
    ...(showStarted ? ["Started On", "Started By"] : []), ...(showClosed ? ["Ended On", "Closed By"] : []), "Record Date", "Created By", ...(actions ? ["Actions"] : []),
  ];
  return (
    <div className="overflow-auto max-h-[75vh] rounded-xl border border-separator-border bg-background-primary-default shadow-[0_8px_30px_rgba(0,0,0,0.06)]">
      <table className="w-full min-w-[1200px] text-left text-sm whitespace-nowrap">
        <thead className="sticky top-0 z-10">
          <tr className="border-b border-separator-border bg-fill-1">
            {columns.map((c) => (
              <th key={c} className="px-4 py-3 text-caption-1-semibold text-text-secondary">{c}</th>
            ))}
          </tr>
        </thead>
        <PagedTbody className="divide-y divide-separator-border" items={jobs} itemLabel="records">
          {(job) => {
            const color = STAGE_COLOR[job.status] ?? "gray";
            const places = uniq(job.lines.map((l) => l.maintenance_location));
            const by = uniq(job.lines.map((l) => l.maintenance_by));
            const repairs = job.lines.map((l) => l.repair_type);
            return (
              <tr key={job.id} className={stageRowClass(color)}>
                <td className="px-4 py-3">
                  <span className={stageBadgeClass(color)}>{job.status}</span>
                  {job.status === "Active" && job.reopened_at && (
                    <span className="mt-1 block text-caption-2-semibold text-danger-text" title={job.reject_reason ? `Rejected: ${job.reject_reason}` : undefined}>Reopened</span>
                  )}
                </td>
                {showNotes && (
                  <td className="max-w-[240px] px-4 py-3">
                    {job.today_note !== null ? (
                      <span className="flex flex-col gap-0.5">
                        <span className={stageBadgeClass("emerald")}>Logged</span>
                        <span className="block truncate text-caption-2-regular text-text-secondary" title={job.today_note}>{job.today_note}</span>
                      </span>
                    ) : (
                      <span className={stageBadgeClass("rose")}>Not logged yet</span>
                    )}
                    {job.missing_days.length > 0 && (
                      <span className="mt-1 block text-caption-2-semibold text-danger-text"
                        title={`No note for ${job.missing_days.map(formatDate).join(", ")}`}>
                        Missing: {job.missing_days.length} day{job.missing_days.length === 1 ? "" : "s"}
                      </span>
                    )}
                  </td>
                )}
                <td className="px-4 py-3 font-medium text-text-primary">{job.registration_number ?? job.truck_code ?? "—"}</td>
                <td className="px-4 py-3 font-medium text-text-primary">{job.code}</td>
                <td className="px-4 py-3 text-text-primary">{job.maintenance_type}</td>
                <td className="max-w-[260px] px-4 py-3 text-text-secondary">
                  <span className="block truncate" title={repairs.join(", ")}>{job.repair_type ? repairs.join(", ") : "—"}</span>
                </td>
                <td className="px-4 py-3 tabular-nums text-text-secondary">{job.odometer.toLocaleString("en-IN")} km</td>
                <td className="max-w-[200px] px-4 py-3 text-text-secondary">
                  <span className="block truncate" title={places.join(", ")}>{places.join(", ") || "—"}</span>
                </td>
                <td className="max-w-[200px] px-4 py-3 text-text-secondary">
                  <span className="block truncate" title={by.join(", ")}>{by.join(", ") || "—"}</span>
                </td>
                <td className="px-4 py-3 tabular-nums text-text-primary">
                  {job.quoted_total === null ? <span className="text-text-tertiary">Not quoted yet</span> : money(job.quoted_total)}
                  {job.quoted_total !== null && job.costs_missing > 0 && (
                    <span className="block text-caption-2-regular text-text-tertiary">{job.costs_missing} repair{job.costs_missing === 1 ? "" : "s"} still to quote</span>
                  )}
                </td>
                {showClosed && (
                  <>
                    <td className="px-4 py-3 tabular-nums text-text-primary">
                      {job.actual_total !== null ? money(job.actual_total) : job.bill_pending ? "Bill awaited" : "—"}
                      {job.actual_total !== null && job.quoted_total !== null && job.quoted_total > 0 && (() => {
                        const d = job.actual_total - job.quoted_total;
                        const pct = (d / job.quoted_total) * 100;
                        const tone = d <= 0 ? "text-success-text" : pct > 10 ? "text-danger-text" : "text-warning-text";
                        return (
                          <span className={`block text-caption-2-semibold ${tone}`}>
                            {d === 0 ? "Same as quote" : `${d > 0 ? "+" : "−"}${money(Math.abs(d))} (${d > 0 ? "+" : "−"}${Math.abs(pct).toFixed(0)}%) vs quote`}
                          </span>
                        );
                      })()}
                    </td>
                    <td className="px-4 py-3">
                      {(() => {
                        const a = job.request_status ? APPROVAL[job.request_status] ?? { label: job.request_status, color: "gray" as StageColor } : job.bill_pending ? BILL_AWAITED : NOT_SENT;
                        return <span className={stageBadgeClass(a.color)}>{a.label}</span>;
                      })()}
                    </td>
                  </>
                )}
                {showStarted && (
                  <>
                    <td className="px-4 py-3 text-text-primary">{job.start_date ? formatDate(job.start_date) : "—"}</td>
                    <td className="px-4 py-3 text-text-secondary">{job.started_by || "—"}</td>
                  </>
                )}
                {showClosed && (
                  <>
                    <td className="px-4 py-3 text-text-primary">{job.end_date ? formatDate(job.end_date) : "—"}</td>
                    <td className="px-4 py-3 text-text-secondary">{job.closed_by || "—"}</td>
                  </>
                )}
                <td className="px-4 py-3 text-text-secondary">{formatDate(job.record_date)}</td>
                <td className="px-4 py-3 text-text-secondary">{job.created_by || "—"}</td>
                {actions && <td className="px-4 py-3">{actions(job)}</td>}
              </tr>
            );
          }}
        </PagedTbody>
      </table>
    </div>
  );
}
