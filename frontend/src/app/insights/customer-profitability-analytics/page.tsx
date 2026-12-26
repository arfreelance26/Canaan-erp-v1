"use client";

import { PillSearch } from "@/components/ui/PillSearch";
import { ReportViewButton } from "@/components/ui/ReportViewButton";
import type { ResourceReport } from "@/lib/resource-report-pdf";
import React, { useEffect, useMemo, useState } from "react";
import { Segmented } from "@/components/ui/Segmented";
import { DateRangePill } from "@/components/ui/DateRangePill";
import { RiGroupLine as Users, RiArrowRightUpLine as TrendingUp, RiMoneyRupeeCircleLine as IndianRupee, RiTrophyLine as Trophy, RiArrowDownSLine as ChevronDown, RiArrowUpSLine as ChevronUp, RiBarChart2Line as BarChart2, RiErrorWarningLine as AlertCircle } from "@remixicon/react";
import { tripsApi, type CustomerProfitabilityData, type CostMode } from "@/lib/api";
import { showError } from "@/lib/feedback";
import { useWebSocketEvent } from "@/hooks/useWebSocketEvent";
import { cn } from "@/lib/utils";
import { COST_INPUT_RESOURCES, onRevalidated } from "@/lib/api-cache";
import { useLiveRefresh } from "@/hooks/useAutoRefresh";

import { EmptyState } from "@/components/ui/EmptyState";
import { PagedTbody } from "@/components/ui/PagedTbody";
// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type RouteBreakdown = CustomerProfitabilityData["routes"][number];
type RecentTrip     = CustomerProfitabilityData["recent_trips"][number];
type Mode = "basic" | "intermediate" | "advanced";

// ---------------------------------------------------------------------------
// Profit level (Trip / Gross / Final) and Cost/KM mode — the same three
// levels as the Profitability page, worked out from the same Cost/KM.
// ---------------------------------------------------------------------------

type ProfitLevel = "trip" | "gross" | "final";

const LEVELS: Record<ProfitLevel, { label: string; short: string; hint: string }> = {
  trip:  { label: "Trip Profit",  short: "Trip",  hint: "Hire (after commission) − the trip sheet's expenses. Did the trip cover its own on-the-road costs?" },
  gross: { label: "Gross Profit", short: "Gross", hint: "Trip Profit − diesel (km × the truck's diesel cost per km). Does the price cover fuel?" },
  final: { label: "Final Profit", short: "Final", hint: "Trip Profit − km × the truck's full Cost/KM (diesel, EMI, tyres, maintenance, documents). Does this customer really make money?" },
};

/** A customer as the page shows it: total_profit / margins / routes / trips at
 *  the chosen level, plus all three levels and how many trips lack a figure. */
type ViewCustomer = CustomerProfitabilityData & {
  levels: { trip: number; gross: number; final: number };
  incomplete: number;
};

const pctOf = (profit: number, revenue: number) => (revenue > 0 ? (profit / revenue) * 100 : 0);

function toView(data: CustomerProfitabilityData[], level: ProfitLevel, mode: CostMode): ViewCustomer[] {
  const deduct = (x: { diesel: Record<CostMode, number | null>; truck_cost: Record<CostMode, number | null> }) =>
    level === "gross" ? x.diesel[mode] : level === "final" ? x.truck_cost[mode] : 0;
  const missingOf = (x: { diesel_missing: Record<CostMode, number>; cost_missing: Record<CostMode, number> }) =>
    level === "gross" ? x.diesel_missing[mode] : level === "final" ? x.cost_missing[mode] : 0;
  return data
    .map((c) => {
      const trip = c.total_profit;
      const levels = { trip, gross: trip - c.diesel[mode], final: trip - c.truck_cost[mode] };
      const profit = levels[level];
      return {
        ...c,
        levels,
        incomplete: missingOf(c),
        total_profit: profit,
        profit_margin_pct: pctOf(profit, c.total_revenue),
        routes: c.routes
          .map((r) => {
            const rp = r.profit - (deduct(r) ?? 0);
            return { ...r, profit: rp, margin_pct: pctOf(rp, r.revenue), incomplete: missingOf(r) };
          })
          .sort((a, b) => b.profit - a.profit),
        recent_trips: c.recent_trips.map((t) => {
          const cost = deduct(t);
          const tp = t.profit - (cost ?? 0);
          return { ...t, profit: tp, margin_pct: pctOf(tp, t.revenue), incomplete: cost == null && t.km > 0 };
        }),
      };
    })
    .sort((a, b) => b.total_profit - a.total_profit);
}

/** Middle value — the average of the two middle ones for an even count. */
function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** "<warning icon> 3" — trips counted at ₹0 cost because their truck has no figure. */
function IncompleteMark({ n, mode }: { n: number; mode: CostMode }) {
  if (!n) return null;
  return (
    <span
      title={`${n} trip${n === 1 ? "" : "s"} on a truck with no diesel / Cost/KM figure in ${mode} mode — counted as ₹0 cost, so this profit is overstated.`}
      className="ml-1 inline-flex cursor-help items-center gap-0.5 rounded-full bg-warning-surface-strong px-1.5 py-px text-[9px] font-semibold text-warning-text align-middle"
    >
      <AlertCircle className="h-2.5 w-2.5" /> {n}
    </span>
  );
}

function CustomTag({ c }: { c: CustomerProfitabilityData }) {
  if (!c.is_custom) return null;
  return (
    <span
      title={c.customer_id === "none" ? "Trips with no customer recorded (e.g. return loads)" : "Customer typed in by name on the trip — not in Our Customers"}
      className="ml-1.5 rounded-full bg-fill-2 px-1.5 py-px text-[9px] font-semibold text-text-secondary align-middle"
    >
      {c.customer_id === "none" ? "no customer" : "custom"}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function fmtINR(n: number, compact = false): string {
  if (compact) {
    if (Math.abs(n) >= 1_00_00_000) return `₹${(n / 1_00_00_000).toFixed(1)}Cr`;
    if (Math.abs(n) >= 1_00_000)    return `₹${(n / 1_00_000).toFixed(1)}L`;
    if (Math.abs(n) >= 1_000)       return `₹${(n / 1_000).toFixed(1)}K`;
    return `₹${n.toFixed(0)}`;
  }
  return new Intl.NumberFormat("en-IN", {
    style: "currency", currency: "INR", maximumFractionDigits: 0,
  }).format(n);
}

function profitColor(n: number): string {
  return n >= 0 ? "text-success-text" : "text-danger-text";
}

function marginBg(pct: number): string {
  if (pct >= 20) return "bg-success-surface text-success-text border-success-border";
  if (pct >= 10) return "bg-warning-surface text-warning-text border-warning-border";
  if (pct >= 0)  return "bg-orange-surface text-orange-text border-orange-border";
  return "bg-danger-surface text-danger-text border-danger-border";
}

// ---------------------------------------------------------------------------
// Mode info content + modal
// ---------------------------------------------------------------------------

const MODE_INFO: Record<Mode, {
  calc: { heading: string; body: string }[];
  guide: { step: string; body: string }[];
}> = {
  basic: {
    calc: [
      { heading: "Revenue", body: "Sum of all freight amounts billed to the customer across completed trips that have a trip sheet submitted." },
      { heading: "Expenses", body: "Sum of all trip-level costs (fuel, driver allowance, tolls, loading/unloading, and any other expenses logged in the trip sheet) attributed to trips for this customer." },
      { heading: "Net Profit", body: "Revenue minus Expenses. A negative value means you are spending more to service this customer than you are earning." },
      { heading: "Profit Margin %", body: "(Net Profit ÷ Revenue) × 100. The share of each rupee earned that becomes profit. The Avg Margin KPI is the simple average across all customers." },
    ],
    guide: [
      { step: "Check the KPI row", body: "Get the fleet-wide totals at a glance — total revenue, total profit, and average margin across all customers." },
      { step: "Scan the leaderboard", body: "Customers are sorted by Net Profit (highest first). The top rows are your most profitable relationships; scroll down to find trouble spots." },
      { step: "Expand a row", body: "Click any customer row to reveal a route-by-route breakdown — useful for spotting which specific lane is dragging down an otherwise good account." },
      { step: "Read the margin badge", body: "Green = ≥20%, Amber = 10–20%, Orange = 0–10%, Red = negative. Use it as a quick health signal without reading the numbers." },
    ],
  },
  intermediate: {
    calc: [
      { heading: "Quadrant placement", body: "Each customer is placed based on two metrics: their total revenue vs. the median revenue of all customers, and their profit margin % vs. the median margin. Medians are recalculated each time data is refreshed." },
      { heading: "Stars (high revenue, high margin)", body: "Above-median revenue AND above-median margin. Best accounts by both volume and efficiency." },
      { heading: "Gems (low revenue, high margin)", body: "Below-median revenue but above-median margin. Profitable per rupee earned — worth growing if capacity exists." },
      { heading: "Workhorses (high revenue, low margin)", body: "Above-median revenue but below-median margin. High-volume accounts with thin profitability — review trip costs or freight rates." },
      { heading: "Underperformers (low revenue, low margin)", body: "Below-median on both dimensions. Candidates for repricing or deprioritisation." },
    ],
    guide: [
      { step: "Identify your Stars", body: "Top-right quadrant. These relationships drive both volume and profit — they deserve the most attention for retention and service quality." },
      { step: "Grow your Gems", body: "Top-left quadrant. The economics are great; the only constraint is trip volume. These are ideal targets for pitching more lanes or frequency." },
      { step: "Fix or reprice Workhorses", body: "Bottom-right quadrant. Revenue is healthy but margins are thin. Open a card and check which routes are the worst — sometimes one bad lane drags the whole account." },
      { step: "Expand a card for details", body: "Click any customer card in a quadrant to see revenue, profit, trip count, distance, and route count inline." },
    ],
  },
  advanced: {
    calc: [
      { heading: "Route-level profit", body: "For each route a customer uses, revenue is the sum of freight for trips on that lane; expenses are the sum of all logged trip costs. Profit and margin are derived from these two figures." },
      { heading: "Best / Worst Route", body: "Best Route is the lane with the highest net profit. Worst Route is the lane with the lowest net profit (most negative, or least positive). Both are from the customer's own history." },
      { heading: "Recent Trips", body: "The last completed trips for the selected customer, ordered by date descending. Revenue and profit here are trip-level figures, not route aggregates." },
      { heading: "Total Distance", body: "Sum of KM across all completed trips for this customer — a proxy for fleet utilisation on this account." },
    ],
    guide: [
      { step: "Select a customer", body: "Use the sidebar — type in the search box to filter by name, then click any row to load their full scorecard on the right." },
      { step: "Check the scorecard KPIs", body: "The six KPI tiles give the overall picture: revenue, expenses, net profit, best route, worst route, and total distance." },
      { step: "Drill into route breakdown", body: "The Route Breakdown table shows every lane sorted by profitability. A negative-margin route is the conversation to have with ops." },
      { step: "Review recent trips", body: "Use the Recent Trips table to spot if a sudden margin drop is a one-off anomaly or a sustained trend." },
      { step: "Compare customers", body: "Customers in the sidebar show trip count and margin below the name. Use it to benchmark the selected customer at a glance." },
    ],
  },
};

function InfoModal({
  mode, panel, onClose,
}: { mode: Mode; panel: "calc" | "guide"; onClose: () => void }) {
  const info  = MODE_INFO[mode];
  const isCalc = panel === "calc";
  const title  = isCalc ? "How is this Calculated?" : "Quick Start Guide";
  const items  = isCalc ? info.calc : info.guide;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-end"
      onClick={onClose}
    >
      {/* Backdrop */}
      <div className="absolute inset-0 bg-scrim/20" />

      {/* Panel — slides in from right */}
      <div
        className="relative z-10 flex h-full w-full max-w-sm flex-col bg-background-primary-default shadow-2xl"
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center gap-3 border-b border-separator-border px-5 py-4">
          <div>
            <p className="text-caption-2-semibold text-text-tertiary mb-0.5">
              {MODES.find(m => m.id === mode)?.label} mode
            </p>
            <h2 className="text-body-semibold text-text-primary">{title}</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="ml-auto flex h-8 w-8 items-center justify-center rounded-full text-text-tertiary hover:bg-fill-3 hover:text-text-secondary transition-colors"
          >
            <ChevronDown className="h-4 w-4 rotate-[-90deg]" />
          </button>
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto px-5 py-4 flex flex-col gap-4">
          {isCalc
            ? (items as { heading: string; body: string }[]).map(item => (
                <div key={item.heading} className="flex flex-col gap-1">
                  <p className="text-caption-1-semibold text-text-primary">{item.heading}</p>
                  <p className="text-[11px] text-text-secondary leading-relaxed">{item.body}</p>
                </div>
              ))
            : (items as { step: string; body: string }[]).map((item, i) => (
                <div key={i} className="flex gap-3">
                  <span
                    className="flex shrink-0 items-center justify-center rounded-full bg-accent-surface text-[9px] font-semibold text-accent-text"
                    style={{ minWidth: "1.25rem", height: "1.25rem", marginTop: "1px" }}
                  >
                    {i + 1}
                  </span>
                  <div className="flex flex-col gap-0.5">
                    <p className="text-caption-1-semibold text-text-primary">{item.step}</p>
                    <p className="text-[11px] text-text-secondary leading-relaxed">{item.body}</p>
                  </div>
                </div>
              ))
          }
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Mode Slider
// ---------------------------------------------------------------------------

const MODES: { id: Mode; label: string; sub: string }[] = [
  { id: "basic",        label: "Basic",        sub: "Leaderboard"      },
  { id: "intermediate", label: "Intermediate", sub: "Portfolio Matrix" },
  { id: "advanced",     label: "Advanced",     sub: "Scorecard"        },
];

function ModeSlider({ mode, onChange }: { mode: Mode; onChange: (m: Mode) => void }) {
  const idx = MODES.findIndex((m) => m.id === mode);

  return (
    <div className="seg-track relative inline-flex rounded-full p-1 shrink-0">
      {/* Sliding pill */}
      <div
        className="seg-thumb pointer-events-none absolute top-1 bottom-1 rounded-full"
        style={{
          width: `calc((100% - 8px) / 3)`,
          left: `calc(4px + ${idx} * (100% - 8px) / 3)`,
          boxShadow: "0 1px 4px rgba(0,0,0,0.10), 0 0 0 1px rgba(0,0,0,0.04)",
          transition: "left 0.22s cubic-bezier(0.4, 0, 0.2, 1)",
        }}
      />
      {MODES.map((m) => {
        const active = mode === m.id;
        return (
          <button
            key={m.id}
            type="button"
            onClick={() => onChange(m.id)}
            className="relative z-10 flex flex-col items-center rounded-full px-6 py-1.5"
          >
            <span
              className={`text-xs whitespace-nowrap transition ${active ? "font-semibold text-text-primary" : "font-medium text-text-secondary"}`}
              style={{ lineHeight: 1.4 }}
            >
              {m.label}
            </span>
            <span
              className={`text-[9px] transition-colors ${active ? "text-text-secondary" : "text-text-tertiary"}`}
            >
              {m.sub}
            </span>
          </button>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Basic View — Profitability Leaderboard
// ---------------------------------------------------------------------------

function RankBadge({ rank }: { rank: number }) {
  const base = "flex h-6 w-6 items-center justify-center rounded-full text-caption-2-semibold text-on-solid shadow-sm";
  if (rank === 1) return <span className={`${base} bg-warning-solid`}>1</span>;
  if (rank === 2) return <span className={`${base} bg-fill-4`}>2</span>;
  if (rank === 3) return <span className={`${base} bg-orange-solid`}>3</span>;
  return <span className="flex h-6 w-6 items-center justify-center rounded-full bg-fill-2 text-caption-2-semibold text-text-secondary">{rank}</span>;
}

function BasicView({ data, search, level, mode }: { data: ViewCustomer[]; search: string; level: ProfitLevel; mode: CostMode }) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const filtered = search.trim()
    ? data.filter((c) => c.customer_name.toLowerCase().includes(search.trim().toLowerCase()))
    : data;

  const totalRevenue = data.reduce((s, d) => s + d.total_revenue, 0);
  const totalProfit  = data.reduce((s, d) => s + d.total_profit, 0);
  // Overall margin = total profit ÷ total revenue (a one-trip customer doesn't
  // count as much as a fifty-trip one).
  const avgMargin    = pctOf(totalProfit, totalRevenue);
  const incomplete   = data.reduce((s, d) => s + d.incomplete, 0);

  function toggle(id: string) {
    setExpanded(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  return (
    <div className="flex flex-col gap-4">
      {/* KPI summary */}
      <div className="grid grid-cols-4 gap-3">
        {[
          { label: "Total Customers",   value: String(data.length),          accent: "text-accent-text",   icon: <Users className="h-4 w-4" />       },
          { label: "Total Revenue",     value: fmtINR(totalRevenue, true),   accent: "text-purple-text", icon: <IndianRupee className="h-4 w-4" /> },
          { label: `Total ${LEVELS[level].label}`, value: fmtINR(totalProfit, true), accent: totalProfit >= 0 ? "text-success-text" : "text-danger-text", icon: <TrendingUp className="h-4 w-4" />, profitVal: true, n: totalProfit },
          { label: "Overall Margin",    value: `${avgMargin.toFixed(1)}%`,   accent: "text-warning-text",  icon: <BarChart2 className="h-4 w-4" />   },
        ].map(({ label, value, accent, icon, profitVal, n }) => (
          <div key={label} className="rounded-xl border border-separator-border bg-background-primary-default px-4 py-3 shadow-sm">
            <div className="flex items-center gap-2 mb-1">
              <span className={`${accent}`}>{icon}</span>
              <span className="text-caption-2-semibold text-text-tertiary">{label}</span>
            </div>
            <p className={`text-title-2-semibold tabular-nums ${profitVal ? profitColor(n ?? 0) : "text-text-primary"}`}>{value}</p>
          </div>
        ))}
      </div>
      {incomplete > 0 && (
        <p className="-mt-2 flex items-center gap-1.5 text-[11px] text-warning-text">
          <AlertCircle className="h-3.5 w-3.5" />
          {incomplete} trip{incomplete === 1 ? "" : "s"} on trucks with no {level === "gross" ? "diesel" : "Cost/KM"} figure in {mode} mode are counted at ₹0 — those customers&apos; {LEVELS[level].label} is overstated (marked with a warning icon).
        </p>
      )}

      {/* Leaderboard table */}
      <div className="rounded-xl border border-separator-border bg-background-primary-default shadow-sm overflow-hidden">
        <div className="border-b border-separator-border bg-fill-1 px-4 py-2.5 flex items-center gap-3">
          <Trophy className="h-4 w-4 text-warning-text shrink-0" />
          <h2 className="text-body-semibold text-text-primary shrink-0">Customer Leaderboard</h2>
          <span className="ml-auto shrink-0 text-xs text-text-tertiary">
            {search.trim() ? `${filtered.length} of ${data.length}` : `${data.length} customers`}
          </span>
        </div>

        <div className="overflow-auto max-h-[70vh]">
          <table className="w-full text-left min-w-[720px]">
            <thead className="sticky top-0 z-10 bg-fill-1">
              <tr className="border-b border-separator-border bg-fill-1">
                {["#", "Customer", "Trips", "Revenue", "Expenses", LEVELS[level].label, "Margin", ""].map((h, i) => (
                  <th key={i} className={`px-4 py-2 text-caption-2-semibold text-text-tertiary ${i >= 2 && i <= 6 ? "text-right" : ""} ${i === 7 ? "w-8" : ""} ${i === 0 ? "w-12" : ""}`}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <PagedTbody items={filtered} head={<>{filtered.length === 0 && (
                <tr>
                  <td colSpan={8} className="px-4 py-10 text-center text-sm text-text-tertiary">
                    No customers match &quot;{search}&quot;.
                  </td>
                </tr>
              )}</>}>
              {(c) => {
                const isOpen = expanded.has(c.customer_id);
                return (
                  <React.Fragment key={c.customer_id}>
                    <tr
                      className="border-b border-separator-border hover:bg-fill-2 cursor-pointer transition-colors"
                      onClick={() => toggle(c.customer_id)}
                    >
                      <td className="px-4 py-3"><RankBadge rank={data.indexOf(c) + 1} /></td>
                      <td className="px-4 py-3">
                        <p className="text-body-semibold text-text-primary">{c.customer_name}<CustomTag c={c} /></p>
                        <p className="text-[10px] text-text-tertiary">{c.total_km.toFixed(0)} km · {c.routes.length} route{c.routes.length !== 1 ? "s" : ""}</p>
                      </td>
                      <td className="px-4 py-3 text-right text-body-semibold text-text-primary tabular-nums">
                        {c.trip_count}
                        {c.flagged_trip_count > 0 && (
                          <span
                            title={`${c.flagged_trip_count} trip(s) under review — excluded from this customer's totals`}
                            className="ml-1.5 inline-flex items-center gap-1 rounded-full bg-warning-surface-strong px-1.5 py-0.5 text-[9px] font-semibold text-warning-text align-middle"
                          >
                            <AlertCircle className="h-2.5 w-2.5" /> {c.flagged_trip_count}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right text-body-semibold text-text-primary tabular-nums">{fmtINR(c.total_revenue)}</td>
                      <td className="px-4 py-3 text-right text-body-semibold text-text-primary tabular-nums">{fmtINR(c.total_expense)}</td>
                      <td className={`px-4 py-3 text-right text-body-semibold tabular-nums ${profitColor(c.total_profit)}`}>
                        {c.total_profit >= 0 ? "+" : ""}{fmtINR(c.total_profit)}
                        <IncompleteMark n={c.incomplete} mode={mode} />
                      </td>
                      <td className="px-4 py-3 text-right">
                        <span className={`inline-block rounded-full border px-2 py-0.5 text-caption-2-medium tabular-nums ${marginBg(c.profit_margin_pct)}`}>
                          {c.profit_margin_pct.toFixed(1)}%
                        </span>
                      </td>
                      <td className="px-4 py-3 text-center text-text-tertiary">
                        {isOpen ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                      </td>
                    </tr>

                    {isOpen && (
                      <tr>
                        <td colSpan={8} className="bg-accent-surface/30 px-6 py-3">
                          <p className="text-caption-2-semibold text-text-tertiary mb-2">Route Breakdown</p>
                          <div className="flex flex-col gap-1.5">
                            {c.routes.map((r: RouteBreakdown) => (
                              <div key={r.route} className="flex items-center gap-3 rounded-lg bg-background-primary-default border border-separator-border px-3 py-2 shadow-sm">
                                <span className="flex-1 text-caption-1-semibold text-text-primary truncate min-w-0">{r.route}</span>
                                <span className="text-[10px] text-text-tertiary shrink-0">{r.trip_count} trip{r.trip_count !== 1 ? "s" : ""}</span>
                                <span className="text-caption-2-semibold text-text-secondary tabular-nums w-28 text-right shrink-0">{fmtINR(r.revenue)}</span>
                                <span className={`text-caption-2-semibold tabular-nums w-28 text-right shrink-0 ${profitColor(r.profit)}`}>
                                  {r.profit >= 0 ? "+" : ""}{fmtINR(r.profit)}
                                </span>
                                <span className={`inline-block rounded-full border px-2 py-0.5 text-[9px] font-medium tabular-nums shrink-0 ${marginBg(r.margin_pct)}`}>
                                  {r.margin_pct.toFixed(1)}%
                                </span>
                              </div>
                            ))}
                          </div>
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              }}
            </PagedTbody>
          </table>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Intermediate View — Portfolio Matrix (SVG scatter)
// ---------------------------------------------------------------------------

type Quadrant = "stars" | "gems" | "workhorses" | "underperformers";

const QUADRANT_META: Record<Quadrant, { label: string; color: string; fill: string; text: string; desc: string }> = {
  stars:           { label: "Stars",           color: "#16a34a", fill: "#f0fdf4", text: "#15803d", desc: "High revenue, high margin. Your most valuable customers — prioritise retention and deepening the relationship." },
  gems:            { label: "Gems",            color: "#2563eb", fill: "#eff6ff", text: "#1d4ed8", desc: "Low revenue but strong margin. Unit economics are excellent — these accounts are worth growing aggressively." },
  workhorses:      { label: "Workhorses",      color: "#d97706", fill: "#fffbeb", text: "#b45309", desc: "High revenue, thin margin. Volume drivers that keep trucks moving — review pricing or rein in trip costs." },
  underperformers: { label: "Underperformers", color: "#dc2626", fill: "#fef2f2", text: "#b91c1c", desc: "Low revenue and low margin. Candidates for renegotiation, repricing, or deprioritising." },
};

function quadrant(c: ViewCustomer, medRev: number, medMgn: number): Quadrant {
  const hiRev = c.total_revenue >= medRev;
  const hiMgn = c.profit_margin_pct >= medMgn;
  if ( hiRev &&  hiMgn) return "stars";
  if (!hiRev &&  hiMgn) return "gems";
  if ( hiRev && !hiMgn) return "workhorses";
  return "underperformers";
}


function IntermediateView({ data, search, level, mode }: { data: ViewCustomer[]; search: string; level: ProfitLevel; mode: CostMode }) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const q = search.trim().toLowerCase();

  if (data.length === 0) return <EmptyState size="compact" illustration="no-data" title="No data" />;

  const revenues = data.map(d => d.total_revenue);
  const margins  = data.map(d => d.profit_margin_pct);

  const medRev = median(revenues);
  const medMgn = median(margins);

  // Quadrant order for the 2×2 board: top-left=gems, top-right=stars, bottom-left=underperformers, bottom-right=workhorses
  const BOARD_ORDER: Quadrant[] = ["gems", "stars", "underperformers", "workhorses"];

  const groups = Object.fromEntries(
    BOARD_ORDER.map(q => [
      q,
      data
        .filter(c => quadrant(c, medRev, medMgn) === q)
        .sort((a, b) => b.total_revenue - a.total_revenue),
    ])
  ) as Record<Quadrant, ViewCustomer[]>;

  return (
    <div className="flex flex-col gap-4">
      {q && (
        <p className="text-xs text-text-tertiary">
          {BOARD_ORDER.reduce((n, qq) => n + groups[qq].filter((c) => c.customer_name.toLowerCase().includes(q)).length, 0)} match{" "}of {data.length}
        </p>
      )}

      {/* 2×2 Matrix board */}
      <div className="grid grid-cols-2 gap-px rounded-2xl overflow-hidden border border-separator-border bg-fill-3 shadow-sm">
        {BOARD_ORDER.map((quad) => {
          const m       = QUADRANT_META[quad];
          const group   = groups[quad];
          const visible = q ? group.filter((c) => c.customer_name.toLowerCase().includes(q)) : group;
          const rev     = group.reduce((s, c) => s + c.total_revenue, 0);
          const profit  = group.reduce((s, c) => s + c.total_profit, 0);

          return (
            <div
              key={quad}
              className="flex flex-col gap-0 bg-background-primary-default"
              style={{ minHeight: 260 }}
            >
              {/* Quadrant header strip — translucent tint adapts to light & dark */}
              <div
                className="flex items-center gap-2 px-4 py-2.5"
                style={{ background: m.color + "1f" }}
              >
                <div className="h-2 w-2 rounded-full shrink-0" style={{ background: m.color }} />
                <span className="text-caption-2-semibold" style={{ color: m.color }}>
                  {m.label}
                </span>
                <span className="ml-auto text-caption-2-medium" style={{ color: m.color + "bb" }}>
                  {q ? `${visible.length} of ${group.length}` : `${group.length} customer${group.length !== 1 ? "s" : ""}`}
                </span>
              </div>

              {/* Description + aggregate stats */}
              <div className="px-4 pt-2.5 pb-2 border-b border-separator-border">
                <p className="text-[11px] text-text-secondary leading-relaxed mb-2">{m.desc}</p>
                <div className="flex items-center gap-5">
                  <div>
                    <p className="text-[9px] font-semibold text-text-tertiary">Total Revenue</p>
                    <p className="text-body-semibold text-text-primary tabular-nums">{fmtINR(rev, true)}</p>
                  </div>
                  <div>
                    <p className="text-[9px] font-semibold text-text-tertiary">{LEVELS[level].label}</p>
                    <p className={`text-body-semibold tabular-nums ${profitColor(profit)}`}>
                      {profit >= 0 ? "+" : ""}{fmtINR(profit, true)}
                    </p>
                  </div>
                </div>
              </div>

              {/* Customer cards */}
              <div className="flex-1 overflow-y-auto px-3 py-2 flex flex-col gap-1.5" style={{ maxHeight: 280 }}>
                {group.length === 0 && (
                  <p className="py-6 text-center text-[11px] text-text-tertiary">No customers here yet.</p>
                )}
                {group.length > 0 && visible.length === 0 && (
                  <p className="py-6 text-center text-[11px] text-text-tertiary">No match in this quadrant.</p>
                )}
                {visible.map((c) => {
                  const isOpen = expandedId === c.customer_id;
                  return (
                    <div key={c.customer_id}>
                      <button
                        type="button"
                        onClick={() => setExpandedId(isOpen ? null : c.customer_id)}
                        className="w-full text-left rounded-lg border border-separator-border bg-fill-1 px-3 py-2 hover:bg-fill-3 transition-colors"
                      >
                        <div className="flex items-center gap-2">
                          <span className="flex-1 text-caption-1-semibold text-text-primary truncate">{c.customer_name}<CustomTag c={c} /><IncompleteMark n={c.incomplete} mode={mode} /></span>
                          <span
                            className="shrink-0 rounded-full border px-2 py-0.5 text-[9px] font-medium tabular-nums"
                            style={{ borderColor: m.color + "50", color: m.color, background: m.color + "1f" }}
                          >
                            {c.profit_margin_pct.toFixed(1)}%
                          </span>
                          <span className="shrink-0 text-caption-2-semibold text-text-primary tabular-nums">
                            {fmtINR(c.total_revenue, true)}
                          </span>
                        </div>
                        {/* Expanded detail */}
                        {isOpen && (
                          <div className="mt-2 pt-2 border-t border-separator-border grid grid-cols-3 gap-x-3 gap-y-1">
                            {[
                              ["Expenses", fmtINR(c.total_expense, true), "text-text-secondary"],
                              ["Profit",   (c.total_profit >= 0 ? "+" : "") + fmtINR(c.total_profit, true), profitColor(c.total_profit)],
                              ["Trips",    String(c.trip_count) + " trips", "text-accent-text"],
                              ["Distance", c.total_km.toFixed(0) + " km",   "text-text-secondary"],
                              ["Routes",   String(c.routes.length),          "text-text-secondary"],
                            ].map(([k, v, cls]) => (
                              <div key={k}>
                                <p className="text-[8px] font-semibold text-text-tertiary">{k}</p>
                                <p className={`text-caption-2-semibold tabular-nums ${cls}`}>{v}</p>
                              </div>
                            ))}
                          </div>
                        )}
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

    </div>
  );
}

// ---------------------------------------------------------------------------
// Advanced View — Customer Scorecard
// ---------------------------------------------------------------------------

function AdvancedView({ data, search, level, mode }: { data: ViewCustomer[]; search: string; level: ProfitLevel; mode: CostMode }) {
  const [selectedId, setSelectedId] = useState(data[0]?.customer_id ?? "");

  const list     = data.filter(d => d.customer_name.toLowerCase().includes(search.toLowerCase()));
  const selected = data.find(d => d.customer_id === selectedId) ?? data[0];

  if (!selected) return <EmptyState size="compact" illustration="no-data" title="No customer data available" />;

  const bestRoute  = selected.routes[0];
  const worstRoute = [...selected.routes].sort((a, b) => a.profit - b.profit)[0];

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-4 gap-4 items-start">
      {/* Customer list sidebar */}
      <div className="col-span-1 flex flex-col gap-2">
        <p className="px-1 text-caption-2-medium text-text-tertiary">
          {search.trim() ? `${list.length} of ${data.length} customers` : `${data.length} customers`}
        </p>
        <div className="flex flex-col gap-1 max-h-[100vh] overflow-y-auto">
          {list.length === 0 && (
            <p className="px-3 py-6 text-center text-[11px] text-text-tertiary">No customers match &quot;{search}&quot;.</p>
          )}
          {list.map((c) => {
            const active = selectedId === c.customer_id;
            return (
              <button
                key={c.customer_id}
                type="button"
                onClick={() => setSelectedId(c.customer_id)}
                className={`flex items-center gap-2.5 rounded-xl px-3 py-2.5 text-left transition ${
                  active
                    ? "bg-accent-solid shadow-sm"
                    : "bg-background-primary-default border border-separator-border hover:bg-fill-2 shadow-sm"
                }`}
              >
                <span className={`text-caption-2-semibold w-4 shrink-0 tabular-nums ${active ? "text-on-solid/80" : "text-text-tertiary"}`}>
                  {data.indexOf(c) + 1}
                </span>
                <div className="min-w-0 flex-1">
                  <p className={`text-caption-1-semibold truncate ${active ? "text-on-solid" : "text-text-primary"}`}>{c.customer_name}</p>
                  <p className={`text-[9px] ${active ? "text-on-solid/80" : "text-text-tertiary"}`}>
                    {c.trip_count} trips · {c.profit_margin_pct.toFixed(1)}%
                  </p>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Scorecard panel */}
      <div className="col-span-3 flex flex-col gap-4">
        {/* Header + KPIs */}
        <div className="rounded-xl border border-separator-border bg-background-primary-default px-5 py-4 shadow-sm">
          <div className="flex items-start justify-between mb-4">
            <div>
              <h2 className="text-title-3-semibold text-text-primary">{selected.customer_name}<CustomTag c={selected} /></h2>
              <p className="text-xs text-text-tertiary mt-0.5">
                {selected.trip_count} completed trips · {selected.total_km.toFixed(0)} km total
              </p>
            </div>
            <span className={`inline-block rounded-full border px-3 py-1 text-caption-1-medium ${marginBg(selected.profit_margin_pct)}`}>
              {selected.profit_margin_pct.toFixed(1)}% margin
            </span>
          </div>

          <div className="grid grid-cols-3 gap-3">
            {[
              { label: "Total Revenue",  value: fmtINR(selected.total_revenue),          profitVal: false, n: 0 },
              { label: "Total Expenses", value: fmtINR(selected.total_expense),          profitVal: false, n: 0 },
              { label: LEVELS[level].label, value: fmtINR(selected.total_profit),        profitVal: true,  n: selected.total_profit },
              { label: "Best Route",     value: bestRoute?.route  ?? "—",                profitVal: false, n: 0, small: true },
              { label: "Worst Route",    value: worstRoute?.route ?? "—",               profitVal: false, n: 0, small: true },
              { label: "Total Distance", value: `${selected.total_km.toFixed(0)} km`,   profitVal: false, n: 0 },
            ].map(({ label, value, profitVal, n, small }) => (
              <div key={label} className="rounded-lg border border-separator-border bg-fill-1 px-3 py-2.5">
                <p className="text-[9px] font-semibold text-text-tertiary mb-0.5">{label}</p>
                <p className={`font-semibold tabular-nums ${profitVal ? profitColor(n) : "text-text-primary"} ${small ? "text-xs truncate" : "text-base"}`}>{value}</p>
              </div>
            ))}
          </div>
        </div>

        {/* All three profit levels, whichever is selected above */}
        <div className="rounded-xl border border-separator-border bg-background-primary-default px-5 py-4 shadow-sm">
          <p className="mb-3 text-caption-2-semibold text-text-tertiary">
            Profit step by step <span className="font-medium normal-case tracking-normal">· Cost/KM: {mode} mode</span>
          </p>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            {(["trip", "gross", "final"] as ProfitLevel[]).map((lv, i) => {
              const v = selected.levels[lv];
              const active = lv === level;
              return (
                <div key={lv} title={LEVELS[lv].hint}
                  className={cn("rounded-lg border px-3 py-2.5", active ? "border-accent-border-strong bg-accent-surface/60 ring-1 ring-accent-border" : "border-separator-border bg-fill-1")}>
                  <p className="text-[9px] font-semibold text-text-tertiary">
                    {i > 0 && <span className="text-text-tertiary">→ </span>}{LEVELS[lv].label}
                  </p>
                  <p className={cn("text-headline-semibold tabular-nums", profitColor(v))}>{v >= 0 ? "+" : ""}{fmtINR(v)}</p>
                  <p className="text-[10px] tabular-nums text-text-tertiary">{pctOf(v, selected.total_revenue).toFixed(1)}% margin</p>
                </div>
              );
            })}
          </div>
          <p className="mt-2 text-[10px] text-text-tertiary">
            Gross = Trip − diesel ({fmtINR(selected.diesel[mode])}) · Final = Trip − km × Cost/KM ({fmtINR(selected.truck_cost[mode])})
          </p>
        </div>

        {/* Route breakdown table */}
        <div className="rounded-xl border border-separator-border bg-background-primary-default shadow-sm overflow-hidden">
          <div className="border-b border-separator-border bg-fill-1 px-4 py-2.5 flex items-center gap-2">
            <h3 className="text-body-semibold text-text-primary">Route Breakdown</h3>
            <span className="ml-auto text-xs text-text-tertiary">{selected.routes.length} route{selected.routes.length !== 1 ? "s" : ""}</span>
          </div>
          <div className="overflow-auto max-h-[70vh]">
            <table className="w-full text-left min-w-[600px]">
              <thead className="sticky top-0 z-10 bg-fill-1">
                <tr className="border-b border-separator-border bg-fill-1">
                  {["Route", "Trips", "Revenue", "Expenses", LEVELS[level].label, "Margin", "Avg KM"].map((h, i) => (
                    <th key={h} className={`px-4 py-2 text-caption-2-semibold text-text-tertiary ${i >= 1 ? "text-right" : ""}`}>{h}</th>
                  ))}
                </tr>
              </thead>
              <PagedTbody className="divide-y divide-separator-border" items={selected.routes}>
                {(r: RouteBreakdown) => (
                  <tr key={r.route} className="hover:bg-fill-2 transition-colors">
                    <td className="px-4 py-2.5 text-caption-1-semibold text-text-primary max-w-[200px] truncate">{r.route}</td>
                    <td className="px-4 py-2.5 text-right text-xs text-text-secondary">{r.trip_count}</td>
                    <td className="px-4 py-2.5 text-right text-caption-1-semibold text-text-primary tabular-nums">{fmtINR(r.revenue)}</td>
                    <td className="px-4 py-2.5 text-right text-caption-1-semibold text-text-primary tabular-nums">{fmtINR(r.expense)}</td>
                    <td className={`px-4 py-2.5 text-right text-caption-1-semibold tabular-nums ${profitColor(r.profit)}`}>
                      {r.profit >= 0 ? "+" : ""}{fmtINR(r.profit)}
                      <IncompleteMark n={(r as { incomplete?: number }).incomplete ?? 0} mode={mode} />
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      <span className={`inline-block rounded-full border px-2 py-0.5 text-[9px] font-medium tabular-nums ${marginBg(r.margin_pct)}`}>
                        {r.margin_pct.toFixed(1)}%
                      </span>
                    </td>
                    <td className="px-4 py-2.5 text-right text-xs text-text-tertiary tabular-nums">{r.avg_km.toFixed(0)} km</td>
                  </tr>
                )}
              </PagedTbody>
            </table>
          </div>
        </div>

        {/* Recent trips table */}
        {selected.recent_trips.length > 0 && (
          <div className="rounded-xl border border-separator-border bg-background-primary-default shadow-sm overflow-hidden">
            <div className="border-b border-separator-border bg-fill-1 px-4 py-2.5 flex items-center gap-2">
              <h3 className="text-body-semibold text-text-primary">Recent Trips</h3>
              <span className="text-xs text-text-tertiary">last {selected.recent_trips.length}</span>
            </div>
            <div className="overflow-auto max-h-[45vh]">
              <table className="w-full text-left min-w-[560px]">
                <thead className="sticky top-0 z-10 bg-fill-1">
                  <tr className="border-b border-separator-border bg-fill-1">
                    {["Trip ID", "Date", "Route", "Revenue", LEVELS[level].label, "Margin"].map((h, i) => (
                      <th key={h} className={`px-4 py-2 text-caption-2-semibold text-text-tertiary ${i >= 3 ? "text-right" : ""}`}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <PagedTbody className="divide-y divide-separator-border" items={selected.recent_trips}>
                  {(t: RecentTrip) => (
                    <tr key={t.trip_id} className={cn("hover:bg-fill-2 transition-colors", t.excluded_from_totals && "bg-warning-surface/60 hover:bg-warning-surface-strong")}>
                      <td className="px-4 py-2 text-caption-1-semibold font-mono text-accent-text">
                        {t.trip_id}
                        {t.flagged_for_recheck && (
                          <span
                            title={t.flagged_remark ? `Flagged for recheck: ${t.flagged_remark}` : "Flagged for recheck"}
                            className="ml-1.5 inline-flex items-center gap-1 rounded-full bg-warning-surface-strong px-1.5 py-0.5 text-[9px] font-semibold text-warning-text"
                          >
                            <AlertCircle className="h-2.5 w-2.5" /> Under Review
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-2 text-xs text-text-secondary tabular-nums">{t.date ?? "—"}</td>
                      <td className="px-4 py-2 text-xs text-text-primary max-w-[180px] truncate">{t.route}</td>
                      <td className={cn("px-4 py-2 text-right text-caption-1-semibold tabular-nums", t.excluded_from_totals ? "text-text-tertiary" : "text-text-primary")}>{fmtINR(t.revenue)}</td>
                      {t.excluded_from_totals ? (
                        <td className="px-4 py-2 text-right text-[11px] text-text-tertiary" colSpan={2}>Excluded *</td>
                      ) : (
                        <>
                          <td className={`px-4 py-2 text-right text-caption-1-semibold tabular-nums ${profitColor(t.profit)}`}>
                            {t.profit >= 0 ? "+" : ""}{fmtINR(t.profit)}
                            <IncompleteMark n={(t as { incomplete?: boolean }).incomplete ? 1 : 0} mode={mode} />
                          </td>
                          <td className="px-4 py-2 text-right">
                            <span className={`inline-block rounded-full border px-2 py-0.5 text-[9px] font-medium tabular-nums ${marginBg(t.margin_pct)}`}>
                              {t.margin_pct.toFixed(1)}%
                            </span>
                          </td>
                        </>
                      )}
                    </tr>
                  )}
                </PagedTbody>
              </table>
            </div>
            {selected.flagged_trip_count > 0 && (
              <p className="border-t border-separator-border bg-warning-surface/40 px-4 py-2 text-[11px] text-warning-text">
                * {selected.flagged_trip_count} trip{selected.flagged_trip_count !== 1 ? "s" : ""} flagged for recheck by Audit — excluded from this customer&apos;s totals until resolved.
              </p>
            )}
          </div>
        )}
      </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function CustomerProfitabilityPage() {
  const [mode, setMode]               = useState<Mode>("basic");
  const [transitionKey, setTKey]      = useState(0);
  const [data, setData]               = useState<CustomerProfitabilityData[]>([]);
  const [loading, setLoading]         = useState(true);
  const [activePanel, setActivePanel] = useState<"calc" | "guide" | null>(null);

  const [search, setSearch] = useState("");
  // Profit level + Cost/KM mode, remembered for this browser (Gross by
  // default). Read after mount so the first render matches the server's.
  const [level, setLevel] = useState<ProfitLevel>("gross");
  const [costMode, setCostMode] = useState<CostMode>("Advanced");
  const [prefsLoaded, setPrefsLoaded] = useState(false);
  useEffect(() => {
    try {
      const l = localStorage.getItem("cpa_profit_level");
      const m = localStorage.getItem("cpa_cost_mode");
      if (l === "trip" || l === "gross" || l === "final") setLevel(l);
      if (m === "Basic" || m === "Advanced" || m === "Manual") setCostMode(m);
    } catch { /* private mode */ }
    setPrefsLoaded(true);
  }, []);
  useEffect(() => {
    if (!prefsLoaded) return;
    try { localStorage.setItem("cpa_profit_level", level); localStorage.setItem("cpa_cost_mode", costMode); } catch { /* private mode */ }
  }, [level, costMode, prefsLoaded]);
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");

  function handleModeChange(m: Mode) {
    if (m === mode) return;
    setMode(m);
    setTKey((k) => k + 1);
    setActivePanel(null);
  }

  const [refreshKey, setRefreshKey] = useState(0);
  useEffect(() => {
    tripsApi.getCustomerProfitability(dateFrom || undefined, dateTo || undefined)
      .then(setData)
      .catch(() => {
        showError("Couldn't load customer profitability data — showing last known results, not necessarily current.");
      })
      .finally(() => setLoading(false));
  }, [refreshKey, dateFrom, dateTo]);
  const view = useMemo(() => toView(data, level, costMode), [data, level, costMode]);
  // Closing a trip, editing a trip sheet, or archiving a customer elsewhere
  // previously left this leaderboard/matrix/scorecard stale until a manual reload.
  useWebSocketEvent("trip_closed", () => setRefreshKey((k) => k + 1));
  useWebSocketEvent("trip_updated", () => setRefreshKey((k) => k + 1));
  useWebSocketEvent("customer_updated", () => setRefreshKey((k) => k + 1));
  // Cost/KM inputs (fuel, EMI, tyres, maintenance, documents, the calculator).
  useWebSocketEvent("data_changed", (payload) => {
    const r = String((payload as { resource?: unknown })?.resource ?? "");
    if (COST_INPUT_RESOURCES.has(r) || r === "running-cost") setRefreshKey((k) => k + 1);
  });
  // A background cache refresh found newer figures → show them; and a backup
  // refresh while the live connection is down.
  useEffect(() => onRevalidated(() => setRefreshKey((k) => k + 1)), []);
  useLiveRefresh(() => setRefreshKey((k) => k + 1), 30_000, { only: [], waitWhileEditing: true });

  if (loading) {
    return (
      <div className="flex flex-col gap-6">
        <div className="h-8 w-72 animate-pulse rounded-lg bg-fill-3" />
        <div className="h-28 animate-pulse rounded-xl bg-fill-2" />
        <div className="grid grid-cols-4 gap-3">
          {[1, 2, 3, 4].map(i => <div key={i} className="h-20 animate-pulse rounded-xl bg-fill-2" />)}
        </div>
        <div className="h-64 animate-pulse rounded-xl bg-fill-2" />
      </div>
    );
  }

  return (
    <>
      <style>{`
        @keyframes modeEnter {
          from { opacity: 0; transform: translateY(8px); }
          to   { opacity: 1; transform: translateY(0); }
        }
        .mode-content-enter {
          animation: modeEnter 0.28s cubic-bezier(0.22, 1, 0.36, 1) both;
        }
      `}</style>

      {activePanel && (
        <InfoModal mode={mode} panel={activePanel} onClose={() => setActivePanel(null)} />
      )}

      <div className="flex flex-col gap-6">
        {/* Page header */}
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-center gap-3.5">
            <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-teal-border bg-teal-surface text-teal-text shadow-sm">
            <Users className="h-5 w-5" />
          </span>
            <div>
              <h1 className="text-title-1-semibold tracking-tight text-text-primary">Customer Profitability Analytics</h1>
              <p className="mt-0.5 text-sm text-text-secondary">
                Revenue and profit — at the trip, after diesel, or after the truck&apos;s full running cost — across your customers&apos; completed trips.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => setActivePanel(p => p === "calc" ? null : "calc")}
              className="flex h-10 items-center gap-2 whitespace-nowrap rounded-full border border-separator-border bg-background-primary-default px-5 text-body-medium text-text-primary shadow-sm transition duration-300 hover:border-accent-border-strong hover:text-accent-text hover:shadow-md"
            >
              How is this Calculated?
            </button>
            <button
              type="button"
              onClick={() => setActivePanel(p => p === "guide" ? null : "guide")}
              className="flex h-10 items-center gap-2 whitespace-nowrap rounded-full border border-separator-border bg-background-primary-default px-5 text-body-medium text-text-primary shadow-sm transition duration-300 hover:border-accent-border-strong hover:text-accent-text hover:shadow-md"
            >
              Quick Start Guide
            </button>
          </div>
        </div>

        {/* Profit level + Cost/KM mode + date range */}
        <div className="flex flex-wrap items-center gap-3 rounded-2xl border border-separator-border bg-background-primary-default px-4 py-3 shadow-sm">
          <span className="text-caption-2-semibold text-text-tertiary">Profit</span>
          <div title={LEVELS[level].hint}>
            <Segmented<ProfitLevel>
              label="Profit level"
              size="md"
              value={level}
              onChange={setLevel}
              options={(Object.keys(LEVELS) as ProfitLevel[]).map((k) => ({ value: k, label: LEVELS[k].label }))}
            />
          </div>
          {level !== "trip" && (
            <>
              <span className="ml-1 text-caption-2-semibold text-text-tertiary">Cost/KM</span>
              <Segmented<CostMode>
                label="Cost/KM mode"
                size="md"
                value={costMode}
                onChange={setCostMode}
                options={[{ value: "Basic", label: "Basic" }, { value: "Advanced", label: "Advanced" }, { value: "Manual", label: "Manual" }]}
              />
            </>
          )}
          <div className="ml-auto flex items-center gap-2">
            <DateRangePill from={dateFrom} to={dateTo} onFromChange={setDateFrom} onToChange={setDateTo} />
            {(dateFrom || dateTo) && (
              <button type="button" onClick={() => { setDateFrom(""); setDateTo(""); }}
                className="text-caption-1-semibold text-accent-text hover:underline">All time</button>
            )}
          </div>
          <p className="basis-full text-[11px] text-text-tertiary">{LEVELS[level].hint}</p>
        </div>

        {/* Toolbar: search on the left, analysis mode + View on the right */}
        <div className="flex flex-wrap items-center gap-3">
          <PillSearch placeholder="Search customers…" value={search} onChange={setSearch} />
          <div className="ml-auto flex flex-wrap items-center gap-3">
            <ModeSlider mode={mode} onChange={handleModeChange} />
            {/* The designed report (profit_reports.py): a ranking and a sheet per customer. */}
            <ReportViewButton
              path="/exports/resource-report"
              filename="Customer_Profitability.xlsx"
              title={`Customer Profitability Report — ${dateFrom || dateTo ? `${dateFrom ? dateFrom.split("-").reverse().join("-") : "start"} to ${dateTo ? dateTo.split("-").reverse().join("-") : "today"}` : "all time"} — Cost/KM ${costMode}${search.trim() ? ` — "${search.trim()}"` : ""}`}
              params={{
                kind: "custprofit",
                resource_type: costMode,
                ...(dateFrom ? { from_date: dateFrom } : {}),
                ...(dateTo ? { to_date: dateTo } : {}),
                ...(search.trim() ? { search: search.trim() } : {}),
              }}
              pdf={(report, file) => import("@/lib/resource-report-pdf").then((m) => m.downloadResourceReportPdf({ report: report as ResourceReport, filename: file }))}
            />
          </div>
        </div>

        {/* Content */}
        {data.length === 0 ? (
          <EmptyState size="compact" illustration="logistics" title={dateFrom || dateTo ? "No completed trips with trip sheets in this date range" : "No completed trips with trip sheets found. Complete and sheet some trips to see analytics here"} />
        ) : (
          <div key={transitionKey} className="mode-content-enter">
            {mode === "basic" ? (
              <BasicView data={view} search={search} level={level} mode={costMode} />
            ) : mode === "intermediate" ? (
              <IntermediateView data={view} search={search} level={level} mode={costMode} />
            ) : (
              <AdvancedView data={view} search={search} level={level} mode={costMode} />
            )}
          </div>
        )}
      </div>
    </>
  );
}
