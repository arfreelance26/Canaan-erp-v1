"use client";

import { useState } from "react";
import { RiBriefcase4Line as NonTrip, RiStackLine as Combined } from "@remixicon/react";
import { Dialog } from "@/components/ui/Dialog";
import { DateRangePill } from "@/components/ui/DateRangePill";
import { ReportViewButton } from "@/components/ui/ReportViewButton";
import type { ResourceReport } from "@/lib/resource-report-pdf";

export type AllDriversDownload = "non-trip" | "combined";

/** kind: the report (backend finance_report.py). */
const OPTIONS: { key: AllDriversDownload; kind: string; label: string; icon: typeof NonTrip; tone: string }[] = [
  { key: "non-trip", kind: "drivernontrip", label: "All Drivers Non-Trip Earnings", icon: NonTrip, tone: "border-purple-border bg-purple-surface text-purple-text" },
  { key: "combined", kind: "drivercombined", label: "All Drivers Combined Earnings", icon: Combined, tone: "border-success-border bg-success-surface text-success-text" },
];

const VIEW =
  "flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-accent-solid px-4 text-body-medium text-on-solid shadow-sm transition duration-300 hover:bg-accent-solid-hover hover:shadow-md disabled:cursor-not-allowed disabled:opacity-50";

const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const ddmmyyyy = (v: string) => v.split("-").reverse().join("-");

/** This month, first to last day. */
function thisMonth(): [string, string] {
  const t = new Date();
  return [iso(new Date(t.getFullYear(), t.getMonth(), 1)), iso(new Date(t.getFullYear(), t.getMonth() + 1, 0))];
}

/** Driver Compensation → Download For All Drivers (2026-12-22): every driver's
 *  earnings for a period. The dates start as the page's date range, or this
 *  month when none is picked, and can be changed here. */
export function DownloadAllDriversDialog({ open, onClose, rangeFrom, rangeTo }: {
  open: boolean;
  onClose: () => void;
  rangeFrom?: string;
  rangeTo?: string;
}) {
  const [from, setFrom] = useState(() => (rangeFrom || rangeTo ? rangeFrom ?? "" : thisMonth()[0]));
  const [to, setTo] = useState(() => (rangeFrom || rangeTo ? rangeTo ?? "" : thisMonth()[1]));
  const period = `${from ? ddmmyyyy(from) : "start"} to ${to ? ddmmyyyy(to) : "today"}`;

  return (
    <Dialog open={open} onClose={onClose} title="Download For All Drivers" className="sm:max-w-lg">
      <div className="flex flex-col gap-4 p-1">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="text-body-medium text-text-secondary">Period</span>
          <DateRangePill from={from} to={to} onFromChange={setFrom} onToChange={setTo} />
        </div>
        <div className="flex flex-col gap-2">
          {OPTIONS.map(({ key, kind, label, icon: Icon, tone }) => (
            <div key={key} className="flex items-center gap-3 rounded-xl border border-separator-border bg-background-primary-default px-3 py-3">
              <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border ${tone}`}>
                <Icon className="h-4.5 w-4.5" />
              </span>
              <span className="flex-1 text-body-semibold text-text-primary">{label}</span>
              <ReportViewButton
                path="/exports/resource-report"
                filename={`${label.replace(/ /g, "_")}.xlsx`}
                title={`${label} — ${period}`}
                params={{ kind, ...(from ? { from_date: from } : {}), ...(to ? { to_date: to } : {}) }}
                pdf={(report, file) => import("@/lib/resource-report-pdf").then((m) => m.downloadResourceReportPdf({ report: report as ResourceReport, filename: file }))}
                className={VIEW}
              />
            </div>
          ))}
        </div>
      </div>
    </Dialog>
  );
}
