"use client";

import { ReportViewButton } from "@/components/ui/ReportViewButton";
import type { ResourceReport } from "@/lib/resource-report-pdf";

/**
 * A page's "View" for a report in the Resource Hub shape (backend
 * resource_report.py kinds): the period and the page's search go with it.
 */
const dmy = (iso: string) => iso.split("-").reverse().join("-");

export function ResourceReportButton({ kind, title, filename, from = "", to = "", search = "" }: {
  kind: string;
  /** e.g. "Assign Maintenance Report" */
  title: string;
  filename: string;
  from?: string;
  to?: string;
  search?: string;
}) {
  const term = search.trim();
  if (from && to && from > to) {
    return <span className="text-caption-1-regular text-text-tertiary">Fix the dates to view the report</span>;
  }
  const span = from || to ? `${from ? dmy(from) : "start"} to ${to ? dmy(to) : "today"}` : "all time";
  return (
    <ReportViewButton
      path="/exports/resource-report"
      filename={filename}
      title={`${title} — ${span}${term ? ` — "${term}"` : ""}`}
      params={{ kind, ...(from ? { from_date: from } : {}), ...(to ? { to_date: to } : {}), ...(term ? { search: term } : {}) }}
      pdf={(report, file) => import("@/lib/resource-report-pdf").then((m) => m.downloadResourceReportPdf({ report: report as ResourceReport, filename: file }))}
    />
  );
}
