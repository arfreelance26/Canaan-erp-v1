"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { RiSearchLine as Search, RiGasStationLine as Fuel, RiArrowDownSLine as ChevronDown, RiTruckLine as TruckIcon, RiFileList3Line as ClipboardList, RiMoneyRupeeCircleLine as IndianRupee, RiCalendarScheduleLine as CalendarClock, RiDashboard3Line as Gauge } from "@remixicon/react";
import { useAuth } from "@/context/AuthContext";
import { trucksApi, fuelLogsApi } from "@/lib/api";
import type { Truck } from "@/types/truck";
import type { FuelLog } from "@/types/fuel-log";
import { useAutoRefresh } from "@/hooks/useAutoRefresh";
import { useWebSocketEvent } from "@/hooks/useWebSocketEvent";
import { PageSkeleton } from "@/components/ui/PageSkeleton";
import { ReportViewButton } from "@/components/ui/ReportViewButton";
import type { FuelReport } from "@/lib/fuel-report-pdf";
import { DateRangePill } from "@/components/ui/DateRangePill";
import { formatDate, inDateRange } from "@/lib/format-date";

import { EmptyState } from "@/components/ui/EmptyState";
import { AnimatedNumber } from "@/components/ui/AnimatedNumber";
import { PagedTbody } from "@/components/ui/PagedTbody";
import { hasRole } from "@/lib/roles";
const ALLOWED_ROLES = ["Auditor", "Admin"];

const n = (v: string | number | undefined | null) => {
  const num = typeof v === "number" ? v : parseFloat(v ?? "");
  return Number.isFinite(num) ? num : 0;
};
const fmtCur = (v: string | number) =>
  `₹${n(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const fmtCurCompact = (v: number) => `₹${v.toLocaleString("en-IN", { maximumFractionDigits: 0 })}`;

function DetailChip({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="text-caption-2-semibold text-text-tertiary">{label}</span>
      <span className={`truncate text-body-medium text-text-primary ${mono ? "font-mono" : ""}`}>{value || "—"}</span>
    </div>
  );
}

function StatCard({ icon: Icon, label, value, accent }: { icon: typeof TruckIcon; label: string; value: string; accent: string }) {
  return (
    <div className="flex items-center gap-3 rounded-xl border border-separator-border bg-background-primary-default px-4 py-3.5 shadow-sm">
      <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${accent}`}>
        <Icon className="h-4 w-4" />
      </span>
      <div className="min-w-0">
        <p className="text-caption-2-semibold text-text-tertiary">{label}</p>
        <p className="truncate text-title-3-semibold leading-tight text-text-primary"><AnimatedNumber value={value} /></p>
      </div>
    </div>
  );
}

export default function TruckFuelRecordPage() {
  const { user } = useAuth();
  const router = useRouter();
  const isAllowed = !user || hasRole(user.softwareDesignation, ALLOWED_ROLES);

  useEffect(() => {
    if (user && !hasRole(user.softwareDesignation, ALLOWED_ROLES)) {
      router.replace("/");
    }
  }, [user, router]);

  const [trucks, setTrucks] = useState<Truck[]>([]);
  const [logs, setLogs] = useState<FuelLog[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshKey, setRefreshKey] = useState(0);
  const [search, setSearch] = useState("");
  const [exportFrom, setExportFrom] = useState("");
  const [exportTo, setExportTo] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  useEffect(() => {
    if (!isAllowed) return;
    Promise.all([trucksApi.list(), fuelLogsApi.listFuelLogs()])
      .then(([t, l]) => { setTrucks(t); setLogs(l); })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [refreshKey, isAllowed]);

  useAutoRefresh(() => setRefreshKey((k) => k + 1), 10000);
  useWebSocketEvent("fuel_updated", () => setRefreshKey((k) => k + 1));
  useWebSocketEvent("truck_updated", () => setRefreshKey((k) => k + 1));

  const datedLogs = useMemo(
    () => logs.filter((l) => inDateRange(l.date, exportFrom, exportTo)),
    [logs, exportFrom, exportTo],
  );

  const logsByTruck = useMemo(() => {
    const map = new Map<string, FuelLog[]>();
    for (const l of datedLogs) {
      const list = map.get(l.truckId) ?? [];
      list.push(l);
      map.set(l.truckId, list);
    }
    // Newest first; on the same day the higher odometer is the later fill.
    for (const list of map.values()) list.sort((a, b) => b.date.localeCompare(a.date) || Number(b.odometer) - Number(a.odometer));
    return map;
  }, [datedLogs]);

  const totalCost = useMemo(() => datedLogs.reduce((sum, l) => sum + n(l.totalCost), 0), [datedLogs]);
  const totalLitres = useMemo(() => datedLogs.reduce((sum, l) => sum + n(l.litres), 0), [datedLogs]);

  function toggle(truckId: string) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(truckId)) next.delete(truckId);
      else next.add(truckId);
      return next;
    });
  }

  const q = search.trim().toLowerCase();

  function truckDetailsMatch(t: Truck): boolean {
    return (
      t.registrationNumber.toLowerCase().includes(q) ||
      t.manufacturer.toLowerCase().includes(q) ||
      t.modelName.toLowerCase().includes(q)
    );
  }

  // A truck matches if its own details match, or any of its fuel logs do — a
  // log-only match auto-expands the card so the matching entry is visible
  // right away instead of making the auditor open it themselves.
  const visibleTrucks = useMemo(() => {
    const inRange = exportFrom || exportTo ? trucks.filter((t) => logsByTruck.has(t.id)) : trucks;
    if (!q) return [...inRange].sort((a, b) => a.registrationNumber.localeCompare(b.registrationNumber));
    return inRange
      .filter((t) => {
        const logMatch = (logsByTruck.get(t.id) ?? []).some(
          (l) =>
            (l.fuelStation ?? "").toLowerCase().includes(q) ||
            (l.enteredByName ?? "").toLowerCase().includes(q)
        );
        return truckDetailsMatch(t) || logMatch;
      })
      .sort((a, b) => a.registrationNumber.localeCompare(b.registrationNumber));
  }, [trucks, q, logsByTruck, exportFrom, exportTo]);

  useEffect(() => {
    if (!q) return;
    setExpanded((prev) => {
      const next = new Set(prev);
      for (const t of visibleTrucks) {
        if (!truckDetailsMatch(t)) next.add(t.id);
      }
      return next;
    });
  }, [q]);

  if (!isAllowed) return null;
  if (loading) return <PageSkeleton hasButton={false} hasSearch columns={6} />;

  return (
    <div className="animate-stagger flex flex-col gap-6">
      {/* Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-3.5">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-teal-border bg-teal-surface text-teal-text shadow-sm">
            <Fuel className="h-5 w-5" />
          </span>
          <div>
            <h1 className="text-title-1-semibold tracking-tight text-text-primary">Truck Fuel Record</h1>
            <p className="mt-0.5 text-sm text-text-secondary">Read-only audit view of every fuel log across the fleet</p>
          </div>
        </div>
      </div>

      {/* Summary */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
        <StatCard icon={TruckIcon} label="Trucks" value={String(trucks.length)} accent="bg-accent-surface text-accent-text" />
        <StatCard icon={ClipboardList} label="Total Fuel Logs" value={String(logs.length)} accent="bg-purple-surface text-purple-text" />
        <StatCard icon={Gauge} label="Total Litres Filled" value={`${totalLitres.toLocaleString("en-IN", { maximumFractionDigits: 0 })} L`} accent="bg-warning-surface text-warning-text" />
        <StatCard icon={IndianRupee} label="Total Fuel Cost" value={fmtCurCompact(totalCost)} accent="bg-success-surface text-success-text" />
      </div>

      {/* Filters */}
      {/* Minimal pill controls — each one lifts/enlarges slightly on hover */}
      <div className="flex flex-wrap items-center gap-3">
        {/* Search: collapsed icon pill that expands on hover / focus / when it holds text */}
        <label
          className={`group flex h-10 cursor-text items-center gap-2 overflow-hidden rounded-full border border-separator-border bg-background-primary-default px-3 shadow-sm transition duration-300 hover:shadow-md focus-within:scale-105 focus-within:border-accent-border-strong focus-within:shadow-md ${
            search ? "w-72" : "w-10 hover:w-72 focus-within:w-72"
          }`}
        >
          <Search className="h-4 w-4 shrink-0 text-text-secondary" />
          <input
            type="text"
            placeholder="Search by truck, fuel station, entered by…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full min-w-0 bg-transparent text-sm text-text-primary outline-none placeholder:text-text-placeholder"
          />
        </label>

        <div className="ml-auto flex flex-wrap items-center gap-3">
          {/* Export date range — one minimal pill */}
          <DateRangePill from={exportFrom} to={exportTo} onFromChange={setExportFrom} onToChange={setExportTo} />

          {/* The Fuel report (fuel_report.py) — every fill, truck by truck. */}
          <ReportViewButton
            path="/exports/fuel-report"
            filename="Fuel_Report.xlsx"
            title={`Fuel Report — ${exportFrom || exportTo ? `${exportFrom ? exportFrom.split("-").reverse().join("-") : "start"} to ${exportTo ? exportTo.split("-").reverse().join("-") : "today"}` : "all time"}${search.trim() ? ` — "${search.trim()}"` : ""}`}
            params={{ ...(exportFrom ? { from_date: exportFrom } : {}), ...(exportTo ? { to_date: exportTo } : {}), ...(search.trim() ? { search: search.trim() } : {}) }}
            pdf={(report, file) => import("@/lib/fuel-report-pdf").then((m) => m.downloadFuelReportPdf({ report: report as FuelReport, filename: file }))}
          />
        </div>
      </div>

      {/* Truck cards */}
      {visibleTrucks.length === 0 ? (
        <EmptyState size="compact" illustration="not-found" title={trucks.length === 0 ? "No trucks yet" : "No trucks or fuel logs match these filters"} className="rounded-xl border border-separator-border bg-background-primary-default" />
      ) : (
        <div className="flex flex-col gap-3">
          {visibleTrucks.map((truck) => {
            const truckLogs = logsByTruck.get(truck.id) ?? [];
            const isOpen = expanded.has(truck.id);
            const truckCost = truckLogs.reduce((sum, l) => sum + n(l.totalCost), 0);
            const lastFillUp = truckLogs[0]?.date;

            return (
              <div
                key={truck.id}
                className={`overflow-hidden rounded-xl border bg-background-primary-default shadow-sm transition ${
                  isOpen ? "border-accent-border ring-1 ring-accent-border " : "border-separator-border hover:border-accent-border "
                }`}
              >
                {/* Horizontal truck detail card — click anywhere to expand/collapse */}
                <button
                  type="button"
                  onClick={() => toggle(truck.id)}
                  className="flex w-full items-center gap-5 px-5 py-4 text-left transition-colors hover:bg-fill-2"
                >
                  <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-warning-surface text-warning-text">
                    <TruckIcon className="h-5 w-5" />
                  </span>

                  <div className="grid min-w-0 flex-1 grid-cols-2 gap-x-6 gap-y-2.5 sm:grid-cols-3 lg:grid-cols-6">
                    <DetailChip label="Reg No" value={truck.registrationNumber} mono />
                    <DetailChip label="Manufacturer" value={truck.manufacturer} />
                    <DetailChip label="Model" value={truck.modelName} />
                    <DetailChip label="Truck Type" value={truck.truckType} />
                    <DetailChip label="Branch" value={truck.branchRegisteredTo} />
                    <DetailChip label="Fuel Capacity" value={truck.fuelCapacity ? `${truck.fuelCapacity} L` : ""} />
                  </div>

                  <div className="ml-auto flex shrink-0 items-center gap-4">
                    {truckLogs.length > 0 && (
                      <div className="hidden flex-col items-end gap-0.5 sm:flex">
                        <span className="flex items-center gap-1 text-[11px] text-text-tertiary">
                          <CalendarClock className="h-3 w-3" /> Last fill-up {lastFillUp ? formatDate(lastFillUp) : "—"}
                        </span>
                        <span className="text-caption-1-semibold text-success-text">{fmtCurCompact(truckCost)} spent</span>
                      </div>
                    )}
                    <span className={`inline-flex items-center rounded-full px-2.5 py-1 text-caption-1-semibold ${
                      truckLogs.length > 0 ? "bg-warning-surface-strong text-warning-text" : "bg-fill-2 text-text-secondary"
                    }`}>
                      {truckLogs.length} log{truckLogs.length !== 1 ? "s" : ""}
                    </span>
                    <ChevronDown className={`h-4 w-4 shrink-0 text-text-tertiary transition-transform ${isOpen ? "rotate-180" : ""}`} />
                  </div>
                </button>

                {/* Fuel logs — wrapped underneath, shown when expanded */}
                {isOpen && (
                  <div className="border-t border-separator-border bg-fill-1">
                    {truckLogs.length === 0 ? (
                      <p className="px-5 py-6 text-center text-sm text-text-tertiary">No fuel logs for this truck.</p>
                    ) : (
                      <div className="overflow-x-auto px-3 pb-3 pt-1">
                        <table className="w-full text-left text-sm whitespace-nowrap">
                          <thead>
                            <tr className="text-left text-caption-2-semibold text-text-tertiary">
                              <th className="px-3 py-2">Date</th>
                              <th className="px-3 py-2 text-right">Odometer</th>
                              <th className="px-3 py-2 text-right">Litres</th>
                              <th className="px-3 py-2 text-right">Price/L</th>
                              <th className="px-3 py-2 text-right">Total Cost</th>
                              <th className="px-3 py-2 text-right">Distance</th>
                              <th className="px-3 py-2 text-right">Mileage</th>
                              <th className="px-3 py-2">Fuel Station</th>
                              <th className="px-3 py-2">Entered By</th>
                              <th className="px-3 py-2">Source</th>
                            </tr>
                          </thead>
                          <PagedTbody items={truckLogs}>
                            {(l, i) => (
                              <tr
                                key={l.id}
                                className={`rounded-lg transition-colors hover:bg-warning-surface-strong/50 ${i % 2 === 1 ? "bg-background-primary-default " : "bg-background-primary-default "}`}
                              >
                                <td className="rounded-l-lg px-3 py-2.5 text-text-secondary">{l.date ? formatDate(l.date) : "—"}</td>
                                <td className="px-3 py-2.5 text-right tabular-nums text-text-secondary">{n(l.odometer).toLocaleString("en-IN")} km</td>
                                <td className="px-3 py-2.5 text-right tabular-nums text-text-secondary">{n(l.litres).toLocaleString("en-IN")} L</td>
                                <td className="px-3 py-2.5 text-right tabular-nums text-text-secondary">{fmtCur(l.pricePerLitre)}</td>
                                <td className="px-3 py-2.5 text-right font-semibold tabular-nums text-text-primary">{fmtCur(l.totalCost)}</td>
                                <td className="px-3 py-2.5 text-right tabular-nums text-text-secondary">{n(l.distance) > 0 ? `${n(l.distance).toLocaleString("en-IN")} km` : "—"}</td>
                                <td className="px-3 py-2.5 text-right tabular-nums text-text-secondary">{n(l.mileage) > 0 ? `${n(l.mileage).toFixed(2)} km/L` : "—"}</td>
                                <td className="px-3 py-2.5 text-text-secondary">{l.fuelStation || "—"}</td>
                                <td className="px-3 py-2.5 text-text-secondary">{l.enteredByName ?? "—"}</td>
                                <td className="rounded-r-lg px-3 py-2.5 text-text-secondary">{l.source ?? "—"}</td>
                              </tr>
                            )}
                          </PagedTbody>
                        </table>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
