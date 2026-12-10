"use client";

import { useState } from "react";
import { Dialog } from "@/components/ui/Dialog";
import { ReportViewButton } from "@/components/ui/ReportViewButton";
import type { ResourceReport } from "@/lib/resource-report-pdf";
import { PeriodFields, ALL_TIME } from "@/components/reports/PeriodFields";
import { OnlyTheseField } from "@/components/reports/OnlyTheseField";
import { GlassSelect } from "@/components/ui/GlassSelect";

/**
 * Driver Based Record, Vehicle Based Record, AdBlue History and Truck Run Record from Reports
 * Center — each the same designed report as its page's View (backend
 * record_reports.py), for a period and, optionally, just the matching ones.
 */

export type RecordKind = "driver_record" | "vehicle_record" | "adblue" | "runrecord" | "docmove"
  | "hub_assign" | "hub_active" | "hub_resolved" | "hub_intrip"
  | "leave_requests" | "holidays" | "proof_documents" | "security_log" | "usage" | "facilities";

const REPORTS: Record<RecordKind, { title: string; filename: string; about: string; date: string; search: string }> = {
  driver_record: { title: "Driver Based Record Report", filename: "Driver_Based_Record.xlsx",
    about: "A sheet per driver: every trip Accounts has verified, with its Salary Record line (regular pay, advance, expenses, net payable) and its audit status.",
    date: "Trips are picked by their trip date.", search: "Driver name or ID" },
  vehicle_record: { title: "Vehicle Based Record Report", filename: "Vehicle_Based_Record.xlsx",
    about: "A sheet per truck, removed trucks included: every trip Accounts has verified, with its driver, km, hire and audit status.",
    date: "Trips are picked by their trip date.", search: "Registration or truck ID" },
  runrecord: { title: "Truck Run Record Report", filename: "Truck_Run_Record.xlsx",
    about: "Each truck's km in the period, month by month and trip by trip, with its lifetime run (monthly average, normal km a month, km a day) and the completed trips still without a trip sheet.",
    date: "Trips are picked by their assigned date. The lifetime figures don't change with the period.", search: "Registration or truck ID" },
  hub_assign: { title: "Assign Maintenance Report", filename: "Assign_Maintenance.xlsx",
    about: "Maintenance records waiting to start: truck, repairs, quote, location and how many days each has waited.",
    date: "Records are picked by their record date.", search: "Record, truck, repair or location" },
  hub_active: { title: "Active Maintenance Report", filename: "Active_Maintenance.xlsx",
    about: "Work in progress: days open, quote, whether today's note is written, and a sheet per record with its daily notes.",
    date: "Records are picked by their start date.", search: "Record, truck, repair or location" },
  hub_resolved: { title: "Resolved Maintenance Report", filename: "Resolved_Maintenance.xlsx",
    about: "Finished work: bills to enter, waiting for approval, approved or rejected, and every repair's quote against its actual cost and invoice.",
    date: "Records are picked by their end date.", search: "Record, truck, repair or location" },
  hub_intrip: { title: "In Trip Maintenance Report", filename: "In_Trip_Maintenance.xlsx",
    about: "Trips with in-trip repairs: what was repaired, the cost, and whether it's being entered, waiting for verification, verified or sent back.",
    date: "Trips are picked by their trip date.", search: "Trip, truck, driver or place" },
  leave_requests: { title: "Leave Requests Report", filename: "Leave_Requests.xlsx",
    about: "Every leave request: who, when, how many days, the reason and the decision, with totals by person.",
    date: "Requests are picked by their first day of leave.", search: "Name, code, category or reason" },
  holidays: { title: "Staff Holidays Report", filename: "Staff_Holidays.xlsx",
    about: "The year's holidays, working days month by month, and who worked on each holiday.",
    date: "", search: "" },
  proof_documents: { title: "Proof and Documents Report", filename: "Proof_and_Documents.xlsx",
    about: "Every proof of payment and document by type, and the costs still without a proof.",
    date: "Documents are picked by their date.", search: "Invoice no., vendor, truck or file" },
  security_log: { title: "Security Log Report", filename: "Security_Log.xlsx",
    about: "Logins, failed logins, privileged actions and downloads: failed ones first, then by event and by person.",
    date: "Events are picked by when they happened.", search: "Person, event, IP address or detail" },
  usage: { title: "SW Usage Analytics Report", filename: "SW_Usage_Analytics.xlsx",
    about: "Each person's days used, sessions, active and idle hours and actions, and time spent in each module.",
    date: "Sessions are picked by their login time.", search: "Name or role" },
  facilities: { title: "Our Facilities Report", filename: "Our_Facilities.xlsx",
    about: "Every CFS and yard with its address and map pin, and the changes made to them in the period.",
    date: "The period picks only the changes; every facility is listed.", search: "Name, address or pincode" },
  docmove: { title: "Document Movement Report", filename: "Document_Movement.xlsx",
    about: "Every document handed from one person to another: what, why, who has it now, what's late, and a sheet per person who received documents.",
    date: "Movements are picked by their date sent.", search: "Document, ID, person, truck or reason" },
  adblue: { title: "AdBlue History Report", filename: "AdBlue_History.xlsx",
    about: "Every AdBlue fill: litres, price and cost, km since the last fill and km per litre, by truck and by filling location.",
    date: "Fills are picked by their date. Each truck's km per litre is its lifetime figure.", search: "Registration or truck ID" },
};

const dmy = (iso: string) => iso.split("-").reverse().join("-");

export function RecordReportDialog({ kind, onClose }: { kind: RecordKind; onClose: () => void }) {
  const r = REPORTS[kind];
  const [period, setPeriod] = useState({ start: "", end: "", preset: ALL_TIME });
  const [search, setSearch] = useState("");
  const [year, setYear] = useState(() => new Date().getFullYear());
  const { start, end } = period;
  const backwards = !!start && !!end && start > end;
  const term = search.trim();
  const span = start || end ? `${start ? dmy(start) : "start"} to ${end ? dmy(end) : "today"}` : "all time";

  return (
    <Dialog open onClose={onClose} title={r.title} className="sm:max-w-2xl">
      <div className="flex flex-col gap-5">
        {kind === "holidays" ? (
          <label className="flex flex-col gap-1.5">
            <span className="text-caption-2-semibold text-text-tertiary">Year</span>
            <GlassSelect aria-label="Year" value={String(year)} onChange={(v) => setYear(Number(v))}
              options={Array.from({ length: 6 }, (_, i) => new Date().getFullYear() + 1 - i).map((y) => ({ value: String(y), label: String(y) }))} />
          </label>
        ) : (
          <>
            <PeriodFields start={start} end={end} preset={period.preset} onChange={setPeriod} allTime />
            <p className="-mt-3 text-caption-1-regular text-text-tertiary">{r.date}</p>
            <OnlyTheseField value={search} onChange={setSearch} placeholder={r.search} />
          </>
        )}
        <p className="text-caption-1-regular text-text-tertiary">{r.about}</p>

        <div className="flex items-center justify-end gap-2 border-t border-separator-border pt-4">
          <button
            type="button"
            onClick={onClose}
            className="h-10 rounded-full border border-separator-border px-4 text-body-medium text-text-primary transition-colors hover:bg-fill-2"
          >
            Cancel
          </button>
          {kind === "holidays" ? (
            <ReportViewButton
              path="/exports/resource-report"
              filename={`Staff_Holidays_${year}.xlsx`}
              title={`Staff Holidays Report — ${year}`}
              params={{ kind, year: String(year) }}
              pdf={(report, file) => import("@/lib/resource-report-pdf").then((m) => m.downloadResourceReportPdf({ report: report as ResourceReport, filename: file }))}
            />
          ) : backwards ? (
            <span className="text-caption-1-regular text-text-tertiary">Fix the dates to view the report</span>
          ) : (
            <ReportViewButton
              path="/exports/resource-report"
              filename={r.filename}
              title={`${r.title} — ${span}${term ? ` — "${term}"` : ""}`}
              params={{ kind, ...(start ? { from_date: start } : {}), ...(end ? { to_date: end } : {}), ...(term ? { search: term } : {}) }}
              pdf={(report, file) => import("@/lib/resource-report-pdf").then((m) => m.downloadResourceReportPdf({ report: report as ResourceReport, filename: file }))}
            />
          )}
        </div>
      </div>
    </Dialog>
  );
}
