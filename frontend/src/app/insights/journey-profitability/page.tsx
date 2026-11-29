"use client";

import { sameOr } from "@/lib/same";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import dynamic from "next/dynamic";
import {
  RiRouteLine as Route, RiLoader4Line as Loader2, RiErrorWarningLine as AlertCircle,
  RiArrowRightUpLine as TrendingUp, RiArrowRightDownLine as TrendingDown, RiMoneyDollarCircleLine as DollarSign,
  RiDashboard3Line as Gauge, RiTruckLine as Truck, RiArrowDownSLine as ChevronDown, RiCursorLine as MousePointerClick,
  RiHome4Line as Home, RiFilePdf2Line as FilePdf,
} from "@remixicon/react";
import { plSummaryApi, type JourneyProfitability, type JourneyRow, type JourneyLeg, type JourneyAlone } from "@/lib/api";
import { COST_INPUT_RESOURCES } from "@/lib/api-cache";
import { Step, Line, Source } from "@/components/insights/TripBreakdownDialog";
import { DateRangePill } from "@/components/ui/DateRangePill";
import { Segmented } from "@/components/ui/Segmented";
import { PillSearch } from "@/components/ui/PillSearch";
import { PagedTbody } from "@/components/ui/PagedTbody";
import { ReportViewButton } from "@/components/ui/ReportViewButton";
import { AnimatedNumber } from "@/components/ui/AnimatedNumber";
import { useWebSocketEvent } from "@/hooks/useWebSocketEvent";
import { useAutoRefresh } from "@/hooks/useAutoRefresh";
import { Dialog } from "@/components/ui/Dialog";
import { useAuth } from "@/context/AuthContext";
import { cn } from "@/lib/utils";

const TripBreakdownDialog = dynamic(() => import("@/components/insights/TripBreakdownDialog").then((m) => m.TripBreakdownDialog));
const JourneyOverviewReportDialog = dynamic(() => import("@/components/reports/JourneyOverviewReportDialog").then((m) => m.JourneyOverviewReportDialog));

/** Journey Profitability: an Outstation trip and the Return Trips attached to
 *  it as one row (every other trip a journey of one). The money is
 *  Profitability's own, added up per journey (backend/journey_pl.py). A
 *  journey counts in the period its Outstation trip was completed in. */

type Mode = "Manual" | "Basic" | "Advanced";
const MODE_KEY = "canaan.pl.mode";   // shared with Profitability

function toISO(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function thisMonth() { const n = new Date(); return { start: toISO(new Date(n.getFullYear(), n.getMonth(), 1)), end: toISO(new Date(n.getFullYear(), n.getMonth() + 1, 0)) }; }
function lastMonth() { const n = new Date(); return { start: toISO(new Date(n.getFullYear(), n.getMonth() - 1, 1)), end: toISO(new Date(n.getFullYear(), n.getMonth(), 0)) }; }
function lastNMonths(n: number) { const d = new Date(); return { start: toISO(new Date(d.getFullYear(), d.getMonth() - (n - 1), 1)), end: toISO(new Date(d.getFullYear(), d.getMonth() + 1, 0)) }; }
function thisYear() { const y = new Date().getFullYear(); return { start: `${y}-01-01`, end: `${y}-12-31` }; }
const PRESETS = [
  { label: "This Month", fn: thisMonth },
  { label: "Last Month", fn: lastMonth },
  { label: "Last 3 Months", fn: () => lastNMonths(3) },
  { label: "Last 6 Months", fn: () => lastNMonths(6) },
  { label: "This Year", fn: thisYear },
] as const;

function fmt(v: number) {
  const abs = Math.abs(v);
  const sign = v < 0 ? "−" : "";
  if (abs >= 1e7) return `${sign}₹${(abs / 1e7).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Cr`;
  if (abs >= 1e5) return `${sign}₹${(abs / 1e5).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} L`;
  return `${sign}₹${abs.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
function fmtFull(v: number) {
  return `${v < 0 ? "−" : ""}₹${Math.abs(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
const km = (v: number | null | undefined) => (v == null ? "—" : `${Math.round(v).toLocaleString("en-IN")} km`);
function fmtDate(iso: string | null) {
  if (!iso) return "—";
  const [y, m, d] = iso.split("-");
  return `${d}-${m}-${y}`;
}
const CLOSING: Record<string, string> = { home: "Empty back to base", back: "Empty return", next: "Empty to the next pickup" };
/** A row's one-way split: from the server, else measured when the row was opened. */
type Measured = Record<number, JourneyAlone | null | "loading">;

/** How the journeys' Final Profit ties to Profitability's (Trip tab, after empty
 *  running), and the Return Trips counted in another period's journey. */
function TiesToProfitability({ t }: { t: JourneyProfitability["totals"] }) {
  const rc = t.reconcile;
  const out = t.returnsElsewhere;
  const inn = t.returnsFromOutside;
  const sum = (xs: { finalProfit: number | null }[]) => xs.reduce((a, x) => a + (x.finalProfit ?? 0), 0);
  const lines: ReactNode[] = [];
  if (out.length) lines.push(<>{out.length} Return Trip{out.length === 1 ? "" : "s"} completed in this period ({out.map((x) => `${x.tripCode} of ${x.headCode}`).join(", ")}) {out.length === 1 ? "is" : "are"} counted with {out.length === 1 ? "its" : "their"} Outstation trip&apos;s journey in an earlier period ({fmtFull(sum(out))}).</>);
  if (inn.length) lines.push(<>{inn.length} Return Trip{inn.length === 1 ? "" : "s"} completed in another period ({inn.map((x) => x.tripCode).join(", ")}) {inn.length === 1 ? "is" : "are"} counted here, with {inn.length === 1 ? "its" : "their"} Outstation trip ({fmtFull(sum(inn))}).</>);
  if (!rc && !lines.length) return null;
  const show = rc && (Math.abs(rc.betweenSheets) >= 1 || Math.abs(rc.returnsElsewhere) >= 1 || Math.abs(rc.returnsFromOutside) >= 1);
  return (
    <div data-tour="journey-ties" className="-mt-2 flex flex-col gap-1 px-1 text-[11px] text-text-secondary">
      {show && rc && (
        <p>
          <b className="text-text-primary">Ties to Profitability:</b> its Final Profit (after empty running) {fmtFull(rc.profitability)}
          {Math.abs(rc.betweenSheets) >= 1 && <> {rc.betweenSheets < 0 ? "−" : "+"} {fmtFull(Math.abs(rc.betweenSheets))} of km between trip sheets counted in another period (before a Return Trip of an earlier journey)</>}
          {Math.abs(rc.returnsElsewhere) >= 1 && <> {rc.returnsElsewhere < 0 ? "−" : "+"} {fmtFull(Math.abs(rc.returnsElsewhere))} of Return Trips counted in an earlier period</>}
          {Math.abs(rc.returnsFromOutside) >= 1 && <> {rc.returnsFromOutside < 0 ? "−" : "+"} {fmtFull(Math.abs(rc.returnsFromOutside))} of Return Trips from another period</>}
          {" "}= <b className="text-text-primary">{fmtFull(rc.journeys)}</b> here.
        </p>
      )}
      {lines.map((l, i) => <p key={i} className="flex items-start gap-1.5"><AlertCircle className="mt-0.5 h-3 w-3 shrink-0 text-warning-text" />{l}</p>)}
    </div>
  );
}

function StatCard({ label, value, sub, icon, color, exact }: {
  label: string; value: string; sub?: string; icon: React.ReactNode; exact?: number | null;
  color: "blue" | "emerald" | "red" | "amber" | "slate";
}) {
  const ring = { blue: "border-accent-border bg-accent-surface", emerald: "border-success-border bg-success-surface", red: "border-danger-border bg-danger-surface", amber: "border-warning-border bg-warning-surface", slate: "border-separator-border bg-fill-1" };
  const txt = { blue: "text-accent-text", emerald: "text-success-text", red: "text-danger-text", amber: "text-warning-text", slate: "text-text-primary" };
  return (
    <div className={`rounded-xl border p-5 ${ring[color]}`}>
      <div className={`mb-2 flex items-center gap-2 ${txt[color]}`}>
        {icon}
        <span className="text-caption-1-semibold opacity-70">{label}</span>
      </div>
      <p className={`text-title-2-semibold ${txt[color]}`} title={exact != null ? fmtFull(exact) : undefined}><AnimatedNumber value={value} /></p>
      {sub && <p className={`mt-0.5 text-xs ${txt[color]} opacity-60`}>{sub}</p>}
    </div>
  );
}

function Profit({ v }: { v: number | null }) {
  if (v == null) return <span className="text-text-tertiary" title="Can't be judged: no km, or no diesel rate for the truck">—</span>;
  return <span title={fmtFull(v)} className={cn("font-semibold", v >= 0 ? "text-success-text" : "text-danger-text")}>{fmt(v)}</span>;
}

/** Tuticorin → Cochin ⇢ Thrissur → Tuticorin: trips solid, empty runs dashed. */
function RouteChain({ j }: { j: JourneyRow }) {
  const parts: React.ReactNode[] = [];
  j.legs.forEach((l, i) => {
    const sameStop = i > 0 && j.legs[i - 1].to.trim().toLowerCase() === l.from.trim().toLowerCase();
    if (i > 0 && !sameStop) {
      parts.push(<span key={`e${i}`} className="text-text-tertiary" title={`Empty run: ${km(l.emptyKmBefore)}`}> ⇢ </span>);
    }
    parts.push(
      <span key={`t${i}`} className="whitespace-nowrap">
        {!sameStop && <span>{l.from || "?"}</span>}
        <span className="text-text-tertiary"> → </span>
        <span>{l.to || "?"}</span>
      </span>,
    );
  });
  if (j.closing && j.closing.km > 0) {
    parts.push(<span key="c" className="text-text-tertiary" title={`${CLOSING[j.closing.why]}: ${km(j.closing.km)}`}> ⇢ {j.closing.to}</span>);
  }
  return <span className="text-xs text-text-primary">{parts}</span>;
}

/** One part of a journey: a trip (loaded), the empty running on its sheet, or
 *  km between two trip sheets - each with Profitability's own km and money.
 *
 *  Trips: their Profitability km (Approx KM, else the route's km, else the
 *  sheet's) and money, as they are. Empty running: the sheet's km beyond the
 *  trips' (Profitability's Empty running row); when the journey has more than
 *  one empty run it is shared between them by their map km (≈). Km between
 *  sheets: one sheet's End KM to the truck's next Start KM, exact. */
type Part = {
  key: string; kind: "trip" | "empty"; label: string; from: string; to: string; leg: JourneyLeg | null;
  km: number | null; exact: boolean; hire: number; tripExpenses: number;
  diesel: number | null; other: number | null; final: number | null; home?: boolean;
};

function journeyParts(j: JourneyRow): { parts: Part[]; note: string | null } {
  const n = j.legs.length;
  const last = j.legs[n - 1];
  const k = (v: number) => Math.round(v).toLocaleString("en-IN");
  const er = j.emptyRun && j.emptyRun.km > 0 ? j.emptyRun : null;
  const scale = (v: number | null, f: number) => (v == null ? null : v * f);
  const gapPart = (g: JourneyRow["gaps"][number], from: string, to: string, leg: JourneyLeg): Part => ({
    key: `g${g.fromTrip}-${g.toTrip}`, kind: "empty", label: g.inside ? "Between sheets" : "Run from the last trip",
    from, to, leg, km: g.km, exact: true, hire: 0, tripExpenses: 0,
    diesel: g.diesel, other: g.truckExpenses, final: g.finalProfit,
  });
  const gapInto = new Map(j.gaps.filter((g) => g.inside).map((g) => [g.toTrip, g]));

  // The sheet's empty running, shared between the empty runs it covers by their map km.
  const slots: { at: number; planned: number }[] = [];
  j.legs.forEach((l, i) => {
    if (i > 0 && !gapInto.has(l.tripCode) && (l.emptyKmBefore ?? 0) > 0) slots.push({ at: i, planned: l.emptyKmBefore as number });
  });
  const closingKm = Math.max(j.closing?.km ?? 0, 0);
  const tail = { at: n, planned: closingKm };
  const all = [...slots, ...(closingKm > 0 || slots.length === 0 ? [tail] : [])];
  const plannedSum = all.reduce((a, s) => a + s.planned, 0);
  const share = (s: { planned: number }) => (plannedSum > 0 ? s.planned / plannedSum : 1 / all.length);
  const emptyPart = (s: { at: number; planned: number }): Part | null => {
    if (!er) return null;
    const f = share(s);
    const leg = s.at < n ? j.legs[s.at] : last;
    const closing = s.at === n;
    return {
      key: closing ? "home" : `b${leg.tripDbId}`, kind: "empty",
      label: closing ? (j.closing ? CLOSING[j.closing.why] : "Empty running") : "Empty run",
      from: closing ? (j.closing?.from || last.to) : j.legs[s.at - 1].to, to: closing ? (j.closing?.to || j.legs[0].from) : leg.from,
      leg, km: er.km * f, exact: all.length === 1, home: closing && j.closing?.why !== "next",
      hire: 0, tripExpenses: 0, diesel: scale(er.diesel, f), other: scale(er.truckExpenses, f), final: scale(er.finalProfit, f),
    };
  };

  const parts: Part[] = [];
  // The run from the truck's last trip (before this journey) to its pickup.
  j.gaps.filter((g) => !g.inside).forEach((g) => parts.push(gapPart(g, g.from || `${g.fromTrip}'s drop`, g.to || j.legs[0].from, j.legs[0])));
  j.legs.forEach((l, i) => {
    const slot = slots.find((s) => s.at === i);
    const e = slot ? emptyPart(slot) : null;
    if (e) parts.push(e);
    const g = gapInto.get(l.tripCode);
    if (g && i > 0) parts.push(gapPart(g, j.legs[i - 1].to, l.from, l));
    parts.push({
      key: `t${l.tripDbId}`, kind: "trip", label: l.tripCode, from: l.from, to: l.to, leg: l, km: l.km, exact: true,
      hire: l.hire ?? 0, tripExpenses: l.tripExpenses ?? 0, diesel: l.diesel, other: l.truckExpenses, final: l.finalProfit,
    });
  });
  if (all.includes(tail)) {
    const e = emptyPart(tail);
    if (e) parts.push(e);
  }

  const notes: string[] = [];
  if (er) {
    notes.push(`Empty running = sheet ${k(er.sheetKm)} km − the trips' ${k(er.loadedKm)} km = ${k(er.km)} km`
      + (all.length > 1 ? ", shared between the empty runs by their map km." : "."));
  }
  if (j.gaps.length) {
    notes.push(j.gaps.map((g) => `${g.fromTrip} ended at ${k(g.fromEndKm)}, ${g.toTrip} started at ${k(g.toStartKm)}: ${k(g.km)} km on no sheet`).join("; ")
      + ". Charged here, to the trip after them (the run to its pickup), as on Profitability.");
  }
  return { parts, note: notes.length ? notes.join(" ") : null };
}

function TimelineTrip({ p, active, onSelect, last }: { p: Part; active: boolean; onSelect: () => void; last: boolean }) {
  const l = p.leg;
  return (
    <li className="relative flex gap-3">
      <span className="relative flex w-4 shrink-0 justify-center">
        <span className={cn("z-[1] mt-1.5 h-3 w-3 rounded-full border-2 border-accent-solid", active ? "bg-accent-solid" : "bg-background-primary-default")} />
        {!last && <span className="absolute bottom-0 top-4 w-0.5 bg-accent-border" />}
      </span>
      <button
        type="button" onClick={onSelect}
        className={cn("mb-3 flex flex-1 flex-col gap-1 rounded-xl border px-3.5 py-2.5 text-left transition",
          active ? "border-accent-border-strong bg-accent-surface shadow-md ring-1 ring-accent-border-strong"
            : l && !l.hasSheet ? "border-warning-border bg-warning-surface"
              : "border-separator-border bg-background-primary-default shadow-sm hover:border-accent-border-strong hover:shadow-md")}
      >
        <div className="flex items-center gap-2">
          <span className="text-caption-1-semibold text-accent-text">{p.label}</span>
          {l && <span className="rounded-full bg-fill-2 px-2 text-caption-2-medium text-text-secondary">{l.category}</span>}
          <span className="ml-auto rounded-full bg-accent-surface px-2 py-0.5 text-caption-2-medium text-accent-text">{p.exact ? "" : "≈ "}{km(p.km)}</span>
        </div>
        <p className="text-xs font-medium text-text-primary">{p.from || "?"} <span className="text-text-tertiary">&rarr;</span> {p.to || "?"}</p>
        <p className="text-[11px] text-text-tertiary">
          {l?.customerName || "—"}
          {l && !l.hasSheet && <span className="ml-1.5 font-semibold text-warning-text">· Trip sheet not in yet</span>}
        </p>
      </button>
    </li>
  );
}

function TimelineEmpty({ p, active, onSelect, last }: { p: Part; active: boolean; onSelect: () => void; last: boolean }) {
  const Icon = p.home ? Home : Truck;
  return (
    <li className="relative flex gap-3">
      <span className="relative flex w-4 shrink-0 justify-center">
        <Icon className={cn("z-[1] mt-1.5 h-3.5 w-3.5", active ? "text-warning-text" : "text-text-tertiary")} />
        {!last && <span className="absolute bottom-0 top-5 border-l-2 border-dashed border-separator-border" />}
      </span>
      <button
        type="button" onClick={onSelect}
        className={cn("mb-3 flex flex-1 items-center gap-2 rounded-xl border border-dashed px-3.5 py-2 text-left transition",
          active ? "border-warning-border-strong bg-warning-surface" : "border-separator-border hover:border-warning-border-strong")}
      >
        <div className="min-w-0">
          <p className="text-xs font-medium text-text-secondary">{p.label}</p>
          <p className="text-[11px] text-text-tertiary">{p.from} &rarr; {p.to}</p>
        </div>
        <span className="ml-auto shrink-0 rounded-full bg-fill-2 px-2 py-0.5 text-caption-2-medium text-text-secondary">{p.exact ? "" : "≈ "}{km(p.km)}</span>
      </button>
    </li>
  );
}

/** Loaded vs empty km as one bar. */
function KmBar({ parts }: { parts: Part[] }) {
  const total = parts.reduce((a, s) => a + (s.km ?? 0), 0);
  if (total <= 0 || !parts.some((p) => p.kind === "empty")) return null;
  const loaded = parts.filter((s) => s.kind === "trip").reduce((a, s) => a + (s.km ?? 0), 0);
  const empty = total - loaded;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex h-2.5 overflow-hidden rounded-full bg-fill-2">
        {parts.map((s, i) => (s.km ?? 0) > 0 && (
          <span key={s.key} style={{ width: `${((s.km ?? 0) / total) * 100}%` }}
            className={cn("h-full", s.kind === "trip" ? "bg-accent-solid" : "bg-warning-border", i > 0 && "border-l-2 border-background-primary-default")} />
        ))}
      </div>
      <div className="flex flex-wrap gap-x-4 text-[11px] text-text-secondary">
        <span className="flex items-center gap-1.5"><span className="h-2 w-2 rounded-full bg-accent-solid" />Loaded {km(loaded)}</span>
        <span className="flex items-center gap-1.5"><span className="h-2 w-2 rounded-full bg-warning-border" />Empty {km(empty)} ({Math.round((empty / total) * 100)}%)</span>
      </div>
    </div>
  );
}

const perKm = (v: number | null | undefined) => (v == null ? "\u2014" : `\u20b9${v.toFixed(2)}`);

/** The truck's running cost per km in this mode (Profitability's Cost/KM), and
 *  what it comes to over the chosen part's km. */
function RunningCostCard({ leg, legs, kmv, label, exact, mode }: {
  leg: JourneyLeg; legs: JourneyLeg[]; kmv: number | null; label: string; exact: boolean; mode: Mode;
}) {
  const r = leg.splitRates;
  const rows: [string, number | null][] = r ? [
    ["Diesel", leg.dieselRate], ["EMI", r.emi], ["AdBlue", r.adblue], ["Tyres", r.tyre],
    ["Maintenance", r.maintenance], ["Documents", r.compliance],
  ] : [["Diesel", leg.dieselRate], [leg.dieselRate != null ? "Everything else" : "All running costs", leg.costPerKm != null ? leg.costPerKm - (leg.dieselRate ?? 0) : null]];
  const total = leg.costPerKm;
  const max = Math.max(...rows.map(([, v]) => v ?? 0), 0.01);
  const differs = legs.some((l) => l.costPerKm != null && total != null && Math.abs(l.costPerKm - total) > 0.005);
  return (
    <div className="rounded-xl border border-separator-border bg-background-primary-default p-4 shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-caption-1-semibold text-text-secondary">Truck running cost</p>
          <p className="text-[11px] text-text-tertiary">{mode} mode · {leg.tripCode}&apos;s month</p>
        </div>
        <p className="text-title-3-semibold text-text-primary">{perKm(total)}<span className="text-xs font-medium text-text-tertiary"> /km</span></p>
      </div>
      {total == null ? (
        <p className="mt-3 flex items-start gap-1.5 text-xs text-warning-text">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" /> No running cost per km for this truck in {mode} mode (no diesel rate or Cost/KM).
        </p>
      ) : (
        <>
          <div className="mt-3 flex flex-col gap-1.5">
            {rows.map(([name, v]) => (
              <div key={name} className="flex items-center gap-3 text-xs">
                <span className="w-28 shrink-0 text-text-secondary">{name}</span>
                <span className="relative h-1.5 flex-1 overflow-hidden rounded-full bg-fill-2">
                  {v != null && <span className={cn("absolute inset-y-0 left-0 rounded-full", name === "Diesel" ? "bg-warning-border" : "bg-accent-border-strong")} style={{ width: `${Math.max(2, (v / max) * 100)}%` }} />}
                </span>
                <span className="w-16 shrink-0 text-right tabular-nums text-text-primary">{perKm(v)}</span>
              </div>
            ))}
          </div>
          {kmv != null && kmv > 0 && (
            <div className="mt-3 flex items-center justify-between border-t border-separator-border pt-2.5 text-xs">
              <span className="text-text-secondary">{label}: {exact ? "" : "\u2248 "}{km(kmv)} &times; {perKm(total)}</span>
              <span className="font-semibold text-danger-text">{fmtFull(kmv * total)}</span>
            </div>
          )}
          {differs && (
            <p className="mt-2 text-[11px] text-text-tertiary">Trips in other months use that month&apos;s rates; pick a trip to see its own.</p>
          )}
        </>
      )}
    </div>
  );
}

/** A trip's hire as on its sheet (less any commission on the route). */
function HireLines({ l }: { l: JourneyLeg }) {
  return (l.commission ?? 0) > 0 ? (
    <>
      <Line label="Hire on the trip sheet" value={fmtFull(l.hireGross ?? 0)} />
      <Line label={"\u2212 Commission on this route"} value={fmtFull(l.commission ?? 0)} />
      <Line label={<span className="font-semibold">= Hire counted</span>} value={fmtFull(l.hire ?? 0)} />
    </>
  ) : <Line label="Hire amount on the trip sheet" value={fmtFull(l.hire ?? 0)} />;
}

/** A trip's expenses, line by line from its sheet. */
function ExpenseLines({ l }: { l: JourneyLeg }) {
  return l.expenseLines.length === 0
    ? <Line label="No expenses on the trip sheet" value={fmtFull(0)} muted />
    : <>{l.expenseLines.map((e) => <Line key={e.label} label={e.label} value={fmtFull(e.amount)} />)}</>;
}

/** Hire → Trip Profit → Gross → Final, as on Trip Breakdown. */
function Waterfall({ hire, tripExpenses, diesel, other, final, mode, details }: {
  hire: number; tripExpenses: number; diesel: number | null; other: number | null; final: number | null; mode: Mode;
  details?: { hire?: ReactNode; expenses?: ReactNode; diesel?: ReactNode; other?: ReactNode; final?: ReactNode };
}) {
  const tripProfit = hire - tripExpenses;
  const gross = diesel != null ? tripProfit - diesel : null;
  const scale = Math.max(hire, Math.abs(tripProfit), Math.abs(final ?? 0), diesel ?? 0, 1);
  const pct = (v: number | null) => (v == null ? 0 : (Math.abs(v) / scale) * 100);
  return (
    <div className="flex flex-col gap-2">
      <Step label="Hire" amount={hire} tone="in" barPct={pct(hire)}>{details?.hire}</Step>
      <Step label="Trip Expenses" amount={tripExpenses} tone="out" barPct={pct(tripExpenses)}>{details?.expenses}</Step>
      <Step label="= Trip Profit" amount={tripProfit} tone="result" barPct={pct(tripProfit)} />
      <Step label="Diesel Expenses" amount={diesel} tone="out" barPct={pct(diesel)}
        emptyText={`No diesel rate for this truck in ${mode} mode, so this can't be judged.`}>{details?.diesel}</Step>
      <Step label="= Gross Profit" amount={gross} tone="result" barPct={pct(gross)} />
      <Step label={diesel != null ? "Other running costs" : "Truck running costs"} amount={other} tone="out" barPct={pct(other)}>{details?.other}</Step>
      <Step label="= Final Profit" amount={final} tone="result" barPct={pct(final)}>{details?.final}</Step>
    </div>
  );
}

function JourneyDetail({ j, measured, mode, onOpenTrip }: { j: JourneyRow; measured: JourneyAlone | null | "loading" | undefined; mode: Mode; onOpenTrip: (id: number) => void }) {
  // The split Profitability uses (from the server); a map measure only explains, it isn't costed.
  const alone = j.alone;
  const guess = !alone && measured && measured !== "loading" ? measured : null;
  const canSplit = !j.isJourney && j.category === "OUTSTATION" && j.km > 0 && !j.emptyRun;
  const { parts, note: kmNote } = journeyParts(j);
  // A planned closing run Profitability has no km for (the trips are on their sheets' km): shown, not costed.
  const closing = j.closing;
  const looseClosing = !parts.some((p) => p.key === "home") && !guess && closing && closing.km > 0 ? closing : null;
  const ignored = j.legs.filter((l) => l.kmIgnored);
  const [sel, setSel] = useState<string>("all");
  const part = parts.find((p) => p.key === sel) ?? null;

  const emptyParts = parts.filter((p) => p.kind === "empty");
  const emptyCost = emptyParts.reduce((a, p) => a + (p.diesel ?? 0) + (p.other ?? 0), 0);
  const emptyKm = emptyParts.reduce((a, p) => a + (p.km ?? 0), 0);
  const tripProfit = j.hire - j.tripExpenses;
  const summary = (() => {
    if (part) {
      const run = (part.diesel ?? 0) + (part.other ?? 0);
      if (part.kind === "empty") {
        return `${part.label} from ${part.from} to ${part.to}: ${part.exact ? "" : "about "}${km(part.km)} with no load. No hire; it cost ${fmtFull(run)} to run (diesel ${part.diesel != null ? fmtFull(part.diesel) : "—"} and other running costs ${part.other != null ? fmtFull(part.other) : "—"}).`;
      }
      const lastV = part.final ?? part.hire - part.tripExpenses;
      return `${part.label} (${part.from} → ${part.to}, ${part.exact ? "" : "about "}${km(part.km)} loaded) earned ${fmtFull(part.hire)}. After ${fmtFull(part.tripExpenses)} of trip expenses and ${fmtFull(run)} of running costs on its own km, it ${lastV >= 0 ? "made" : "lost"} ${fmtFull(Math.abs(lastV))}. The empty runs around it are shown separately.`;
    }
    const bits = [`${fmtFull(j.tripExpenses)} of trip expenses`];
    if (j.diesel != null) bits.push(`${fmtFull(j.diesel)} of diesel`);
    if (j.truckExpenses != null && j.truckExpenses > 0.005) bits.push(`${fmtFull(j.truckExpenses)} of ${j.diesel != null ? "other running costs" : "truck running costs"}`);
    const lastV = j.finalProfit ?? tripProfit;
    const listed = bits.length > 1 ? `${bits.slice(0, -1).join(", ")} and ${bits[bits.length - 1]}` : bits[0];
    const empty = emptyParts.length && emptyKm > 0 ? ` Running empty for ${km(emptyKm)} cost ${fmtFull(emptyCost)} of that.` : "";
    return `This ${j.isJourney ? "journey" : "trip"} earned ${fmtFull(j.hire)}. After ${listed}, it ${lastV >= 0 ? "made" : "lost"} ${fmtFull(Math.abs(lastV))}.${empty}`;
  })();

  const sheetLegs = j.legs.filter((l) => l.hasSheet);
  const rateLine = (cost: number | null, kmv: number | null) =>
    cost != null && kmv ? <Line label={`${km(kmv)} × ₹${(cost / kmv).toFixed(2)} per km`} value={fmtFull(cost)} /> : null;
  const wholeDetails = {
    hire: <>{sheetLegs.map((l) => (
        <div key={l.tripDbId} className={cn(sheetLegs.length > 1 && "mb-2")}>
          {sheetLegs.length > 1 && <p className="mb-0.5 font-semibold text-text-primary">{l.tripCode} · {l.from} &rarr; {l.to}</p>}
          <HireLines l={l} />
        </div>
      ))}
      <Source>From the trip sheet{sheetLegs.length > 1 ? "s" : ""} ({sheetLegs.map((l) => l.sheetNo || l.tripCode).join(", ")}).</Source></>,
    expenses: <>{sheetLegs.map((l) => (
        <div key={l.tripDbId} className={cn(sheetLegs.length > 1 && "mb-2")}>
          {sheetLegs.length > 1 && <p className="mb-0.5 font-semibold text-text-primary">{l.tripCode} · {fmtFull(l.tripExpenses ?? 0)}</p>}
          <ExpenseLines l={l} />
        </div>
      ))}
      <Source>Entered on the trip sheet{sheetLegs.length > 1 ? "s" : ""}. All of a trip&apos;s expenses are put on the trip, none on the empty runs.</Source></>,
    diesel: <>{parts.map((p) => <Line key={p.key} label={`${p.label} (${km(p.km)})`} value={p.diesel != null ? fmtFull(p.diesel) : "—"} muted={p.kind === "empty"} />)}
      <Source>KM &times; diesel per km for each trip&apos;s month, as on Profitability.</Source></>,
    other: <>{parts.map((p) => <Line key={p.key} label={`${p.label} (${km(p.km)})`} value={p.other != null ? fmtFull(p.other) : "—"} muted={p.kind === "empty"} />)}
      <Source>KM &times; the truck&apos;s steady costs per km: EMI, documents, maintenance, AdBlue and tyres.</Source></>,
    final: <>{parts.map((p) => <Line key={p.key} label={p.label} value={p.final != null ? fmtFull(p.final) : "—"} muted={p.kind === "empty"} />)}
      {j.profitPerKm != null && <Line label="Per km (whole journey)" value={`₹${j.profitPerKm.toFixed(2)}`} />}
      {j.marginPct != null && <Line label="Margin" value={`${j.marginPct.toFixed(1)}%`} />}</>,
  };
  const partDetails = part ? {
    diesel: <>{rateLine(part.diesel, part.km)}<Source>Diesel per km for {part.leg?.tripCode}&apos;s month, as on Profitability.</Source></>,
    other: <>{rateLine(part.other, part.km)}<Source>The truck&apos;s steady costs per km: EMI, documents, maintenance, AdBlue and tyres.</Source></>,
    hire: part.kind === "trip" && part.leg
      ? <><HireLines l={part.leg} /><Source>From trip sheet {part.leg.sheetNo || part.label}.</Source></>
      : <Source>An empty run carries no load, so no hire.</Source>,
    expenses: part.kind === "trip" && part.leg
      ? <><ExpenseLines l={part.leg} /><Source>Entered on trip sheet {part.leg.sheetNo || part.label}. All of its expenses are put on the trip, none on the empty runs.</Source></>
      : <Source>An empty run has no trip expenses of its own.</Source>,
  } : undefined;

  const pills = [{ key: "all", label: j.isJourney ? "Whole journey" : "Whole trip", kind: "all" as const, km: j.km }, ...parts.map((p) => ({ key: p.key, label: p.label, kind: p.kind, km: p.km }))];

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
      {/* The route */}
      <div className="flex flex-col gap-4">
        <div className="flex items-center justify-between">
          <p className="text-caption-1-semibold text-text-secondary">The route</p>
          <p className="text-[11px] text-text-tertiary">Sheet km: <b className="text-text-primary">{km(j.km)}</b></p>
        </div>
        <KmBar parts={parts} />
        <ol className="flex flex-col">
          {parts.map((p, i) => {
            const lastItem = i === parts.length - 1 && !looseClosing && !(canSplit && !alone);
            return p.kind === "trip"
              ? <TimelineTrip key={p.key} p={p} last={lastItem} active={sel === p.key} onSelect={() => setSel(sel === p.key ? "all" : p.key)} />
              : <TimelineEmpty key={p.key} p={p} last={lastItem} active={sel === p.key} onSelect={() => setSel(sel === p.key ? "all" : p.key)} />;
          })}
          {looseClosing && (
            <li className="relative flex gap-3">
              <span className="flex w-4 shrink-0 justify-center"><Home className="mt-1.5 h-3.5 w-3.5 text-text-tertiary" /></span>
              <div className="mb-3 flex flex-1 items-center gap-2 rounded-xl border border-dashed border-separator-border px-3.5 py-2">
                <div className="min-w-0">
                  <p className="text-xs font-medium text-text-secondary">{CLOSING[looseClosing.why]}</p>
                  <p className="text-[11px] text-text-tertiary">{looseClosing.from} &rarr; {looseClosing.to}</p>
                </div>
                <span className="ml-auto shrink-0 rounded-full bg-fill-2 px-2 py-0.5 text-caption-2-medium text-text-secondary" title="Planned on the map; the trips are charged their sheets' km, so this isn't costed separately">planned {km(looseClosing.km)}</span>
              </div>
            </li>
          )}
          {canSplit && !alone && (
            <li className="ml-7 rounded-xl border border-dashed border-separator-border px-3.5 py-2.5 text-[11px] text-text-secondary">
              {measured === "loading"
                ? <span className="flex items-center gap-2"><Loader2 className="h-3.5 w-3.5 animate-spin" />Measuring the route&hellip;</span>
                : guess
                  ? <>On the map the trip is about <b>{km(guess.tripKm)}</b> one way ({guess.detail}{guess.sure ? "" : ", rough"}), so about {km(guess.emptyKm)} of its sheet ran empty. Profitability still charges the whole sheet to the trip{guess.sure ? " until the page refreshes: the route's km are saved now, so it splits from then on" : ": the map's answer is rough, so add the route's km on the customer's route"}.</>
                  : <>The route&apos;s km aren&apos;t known, so Profitability charges the whole sheet to the trip (no empty return split out).</>}
            </li>
          )}
        </ol>
        {alone && (
          <p className="-mt-2 text-[11px] text-text-tertiary">
            Trip km from {alone.detail}{alone.sure ? "" : " (rough)"}; the empty return is the rest of the sheet&apos;s km.
          </p>
        )}
        {(() => {
          const leg = part?.leg ?? j.legs.find((l) => l.hasSheet) ?? null;
          return leg && leg.hasSheet ? (
            <RunningCostCard leg={leg} legs={j.legs.filter((l) => l.hasSheet)} mode={mode}
              kmv={part ? part.km : j.km} exact={part ? part.exact : true}
              label={part ? part.label : j.isJourney ? "Whole journey" : "Whole trip"} />
          ) : null;
        })()}
        {kmNote && <p className="-mt-2 text-[11px] text-text-tertiary">{kmNote}</p>}
        {ignored.map((l) => (
          <p key={l.tripDbId} className="-mt-1 flex items-start gap-1.5 text-[11px] font-medium text-danger-text">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            {l.tripCode}&apos;s {l.kmIgnored!.what} ({l.kmIgnored!.km.toLocaleString("en-IN")} km) can&apos;t be right: {l.kmIgnored!.why}. It is charged {l.kmSource === "route" ? "its route's" : "its sheet's"} km instead. Fix the {l.kmIgnored!.what} on the booking.
          </p>
        ))}
        {j.flags.length > 0 && (
          <ul className="flex flex-col gap-1">
            {j.flags.map((f) => (
              <li key={f} className="flex items-center gap-1.5 text-xs font-medium text-warning-text"><AlertCircle className="h-3.5 w-3.5" />{f}</li>
            ))}
          </ul>
        )}
      </div>

      {/* The money */}
      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <p className="text-caption-1-semibold text-text-secondary">The money</p>
          <p className="text-[11px] text-text-tertiary">Running costs in <b className="text-text-primary">{mode}</b> mode</p>
        </div>
        {parts.length > 1 && (
          <div className="flex flex-wrap gap-1.5">
            {pills.map((p) => (
              <button key={p.key} type="button" onClick={() => setSel(p.key)}
                className={cn("flex items-center gap-1.5 rounded-full border px-3 py-1 text-caption-2-medium transition",
                  sel === p.key
                    ? p.kind === "empty" ? "border-warning-border-strong bg-warning-surface-strong text-warning-text" : "border-accent-border-strong bg-accent-surface-strong text-accent-text"
                    : "border-separator-border bg-background-primary-default text-text-secondary hover:text-text-primary")}>
                {p.kind === "empty" ? <Truck className="h-3 w-3" /> : p.kind === "trip" ? <Route className="h-3 w-3" /> : null}
                {p.label}
                <span className="opacity-70">{km(p.km)}</span>
              </button>
            ))}
          </div>
        )}
        <p className={cn("rounded-xl px-4 py-3 text-sm leading-relaxed", part?.kind === "empty" ? "bg-warning-surface text-warning-text" : "bg-accent-surface text-accent-text-strong")}>{summary}</p>
        {part ? (
          <Waterfall hire={part.hire} tripExpenses={part.tripExpenses} diesel={part.diesel} other={part.other} final={part.final} mode={mode} details={partDetails} />
        ) : (
          <Waterfall hire={j.hire} tripExpenses={j.tripExpenses} diesel={j.diesel} other={j.truckExpenses} final={j.finalProfit} mode={mode} details={wholeDetails} />
        )}
        {part?.kind === "trip" && part.leg?.hasSheet && (
          <button type="button" onClick={() => onOpenTrip(part.leg!.tripDbId)}
            className="self-start text-xs font-semibold text-accent-text underline-offset-2 hover:underline">
            Open {part.label}&apos;s full Trip Breakdown (its whole km) &rarr;
          </button>
        )}

        {/* Every part side by side */}
        {parts.length > 1 && (
          <div className="mt-2 overflow-x-auto rounded-xl border border-separator-border bg-background-primary-default">
            <table className="w-full text-xs">
              <thead className="border-b border-separator-border bg-fill-1">
                <tr>
                  {["Part by part", "KM", "Hire", "Trip Exp.", "Diesel", "Other", "Final"].map((h, i) => (
                    <th key={h} className={cn("whitespace-nowrap px-3 py-2 text-caption-2-semibold text-text-secondary", i ? "text-right" : "text-left")}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-separator-border">
                {parts.map((p) => (
                  <tr key={p.key} onClick={() => setSel(p.key)}
                    className={cn("cursor-pointer transition-colors hover:bg-fill-1", sel === p.key && (p.kind === "empty" ? "bg-warning-surface" : "bg-accent-surface"))}>
                    <td className="px-3 py-2">
                      <span className={cn("font-semibold", p.kind === "empty" ? "text-warning-text" : "text-accent-text")}>{p.label}</span>
                      <span className="ml-1.5 text-text-tertiary">{p.from} &rarr; {p.to}</span>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-right">{p.exact ? "" : "≈ "}{km(p.km)}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right">{p.hire ? fmt(p.hire) : "—"}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right">{p.tripExpenses ? fmt(p.tripExpenses) : "—"}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right">{p.diesel != null ? fmt(p.diesel) : "—"}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right">{p.other != null ? fmt(p.other) : "—"}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right"><Profit v={p.final} /></td>
                  </tr>
                ))}
                <tr onClick={() => setSel("all")} className={cn("cursor-pointer bg-fill-1 font-semibold", sel === "all" && "bg-accent-surface")}>
                  <td className="px-3 py-2 text-text-primary">{j.isJourney ? "Whole journey" : "Whole trip"}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-right">{km(j.km)}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-right">{fmt(j.hire)}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-right">{fmt(j.tripExpenses)}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-right">{j.diesel != null ? fmt(j.diesel) : "—"}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-right">{j.truckExpenses != null ? fmt(j.truckExpenses) : "—"}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-right"><Profit v={j.finalProfit} /></td>
                </tr>
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}


export default function JourneyProfitabilityPage() {
  const initial = thisMonth();
  const [startDate, setStartDate] = useState(initial.start);
  const [endDate, setEndDate] = useState(initial.end);
  const [activePreset, setActivePreset] = useState("This Month");
  const [data, setData] = useState<JourneyProfitability | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<number | null>(null);
  const [breakdownTripId, setBreakdownTripId] = useState<number | null>(null);
  // The Journey Overview Report of the open journey (Admin: the report's own rule).
  const [reportOf, setReportOf] = useState<string | null>(null);
  const { user: authUser } = useAuth();
  const isAdmin = authUser?.softwareDesignation === "Admin";
  const [measured, setMeasured] = useState<Measured>({});
  // Opening an Outstation trip with no Return Trip and no route km: measure it once on the map.
  function toggle(j: JourneyRow) {
    setExpanded(j.headTripDbId);
    if (j.alone || j.isJourney || j.category !== "OUTSTATION" || j.km <= 0 || j.headTripDbId in measured) return;
    setMeasured((m) => ({ ...m, [j.headTripDbId]: "loading" }));
    plSummaryApi.measureJourneyTrip(j.headTripDbId)
      .then((a) => setMeasured((m) => ({ ...m, [j.headTripDbId]: a })))
      .catch(() => setMeasured((m) => ({ ...m, [j.headTripDbId]: null })));
  }
  const [mode, setModeState] = useState<Mode>("Advanced");
  useEffect(() => {
    try {
      const saved = localStorage.getItem(MODE_KEY);
      if (saved === "Manual" || saved === "Basic" || saved === "Advanced") setModeState(saved);
    } catch { /* private window — Advanced it is */ }
  }, []);
  const setMode = (m: Mode) => {
    setModeState(m);
    try { localStorage.setItem(MODE_KEY, m); } catch { /* not remembered, still switched */ }
  };

  const [search, setSearch] = useState("");
  const [onlyJourneys, setOnlyJourneys] = useState(false);
  const [debouncedSearch, setDebouncedSearch] = useState("");
  useEffect(() => {
    const id = setTimeout(() => setDebouncedSearch(search.trim()), 300);
    return () => clearTimeout(id);
  }, [search]);

  const latestRequest = useRef(0);
  async function fetchData(s = startDate, e = endDate) {
    if (!s || !e) return;
    const req = ++latestRequest.current;
    setLoading(true);
    setError(null);
    try {
      const result = await plSummaryApi.getJourneys(s, e, mode, debouncedSearch, onlyJourneys);
      // sameOr: the same figures keep the same object (tables don't redo their work).
      if (req === latestRequest.current) setData((p) => sameOr(p, result));
    } catch (err) {
      if (req === latestRequest.current) setError(err instanceof Error ? err.message : "Failed to load data");
    } finally {
      if (req === latestRequest.current) setLoading(false);
    }
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { fetchData(); }, [mode, debouncedSearch, onlyJourneys]);
  const refreshAll = () => { fetchData(); };
  useWebSocketEvent("trip_closed", refreshAll);
  useWebSocketEvent("trip_updated", refreshAll);
  useWebSocketEvent("finance_updated", refreshAll);
  useWebSocketEvent("maintenance_updated", refreshAll);
  useWebSocketEvent("truck_updated", refreshAll);
  useWebSocketEvent("data_changed", (payload) => {
    const r = String((payload as { resource?: unknown })?.resource ?? "");
    if (COST_INPUT_RESOURCES.has(r) || r === "running-cost") fetchData();
  });
  useAutoRefresh(refreshAll, 30000);

  function applyPreset(p: (typeof PRESETS)[number]) {
    const { start, end } = p.fn();
    setStartDate(start);
    setEndDate(end);
    setActivePreset(p.label);
    fetchData(start, end);
  }

  const t = data?.totals;
  const journeys = data?.journeys ?? [];

  return (
    <div className="animate-stagger flex flex-col gap-6">

      {/* Header */}
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div className="flex items-center gap-3.5">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-accent-border bg-accent-surface text-accent-text shadow-sm">
            <Route className="h-5 w-5" />
          </span>
          <div>
            <h1 className="text-title-1-semibold tracking-tight text-text-primary">Journey Profitability</h1>
            <p className="mt-0.5 text-sm text-text-secondary">
              P&L for each journey: an Outstation trip and its Return Trips, together.
            </p>
          </div>
        </div>
      </div>

      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-3">
        <Segmented
          size="md" label="Period" value={activePreset}
          onChange={(label) => { const p = PRESETS.find((x) => x.label === label); if (p) applyPreset(p); }}
          options={PRESETS.map((p) => ({ value: p.label, label: p.label }))}
        />
        <div className="ml-auto flex flex-wrap items-center gap-3">
          {loading && (
            <span className="flex items-center gap-2 text-sm text-text-secondary"><Loader2 className="h-4 w-4 animate-spin" />Loading…</span>
          )}
          <DateRangePill
            from={startDate} to={endDate}
            onFromChange={(v) => { setStartDate(v); setActivePreset(""); if (v && endDate) fetchData(v, endDate); }}
            onToChange={(v) => { setEndDate(v); setActivePreset(""); if (startDate && v) fetchData(startDate, v); }}
          />
        </div>
      </div>
      <div className="-mt-3 flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-text-secondary">
          A journey counts in the period its Outstation trip was completed. Its Return Trips come with it, even if they finished later.
        </p>
        <div className="ml-auto flex flex-wrap items-center gap-3">
          <PillSearch placeholder="Search trip, truck, customer, route..." value={search} onChange={setSearch} />
          <Segmented size="md" label="Show" value={onlyJourneys ? "journeys" : "all"} onChange={(v) => setOnlyJourneys(v === "journeys")}
            options={[{ value: "all", label: "All trips" }, { value: "journeys", label: "With Return Trips" }]} />
          <Segmented size="md" label="Cost mode" value={mode} onChange={setMode}
            options={(["Manual", "Basic", "Advanced"] as const).map((m) => ({ value: m, label: m }))} />
          {/* The designed report (profit_reports.py "journeyprofit"): a sheet per month, each journey part by part. */}
          <ReportViewButton
            path="/exports/resource-report"
            filename="Journey_Profitability.xlsx"
            title={`Journey Profitability — ${fmtDate(startDate)} to ${fmtDate(endDate)} — ${mode} mode${onlyJourneys ? " — with Return Trips" : ""}${debouncedSearch ? ` — "${debouncedSearch}"` : ""}`}
            params={{
              kind: "journeyprofit", resource_type: mode, from_date: startDate, to_date: endDate,
              ...(onlyJourneys ? { stage: "journeys" } : {}),
              ...(debouncedSearch ? { search: debouncedSearch } : {}),
            }}
            // The PDF is the designed Journey Profitability Report, drawn from the page's own numbers.
            pdf={async (_report, file, parts) => {
              const [{ downloadJourneyPlReportPdf }, fresh] = await Promise.all([
                import("@/lib/journey-pl-report-pdf"),
                plSummaryApi.getJourneys(startDate, endDate, mode, debouncedSearch, onlyJourneys),
              ]);
              await downloadJourneyPlReportPdf({ data: fresh, startDate, endDate, mode, search: debouncedSearch, onlyJourneys, parts,
                filename: file.replace(/\.xlsx$/i, ".pdf") });
            }}
            pdfNote="the designed report (summary, what the journeys say, every journey and each one part by part)"
            pdfOption={{ label: "Include each journey part by part", defaultOn: true }}
          />
        </div>
      </div>

      {error && (
        <div className="flex items-center gap-2 rounded-xl border border-danger-border bg-danger-surface px-5 py-4 text-sm text-danger-text">
          <AlertCircle className="h-4 w-4 shrink-0" />{error}
        </div>
      )}

      {t && (
        <>
          <div data-tour="journey-cards" className="grid grid-cols-2 gap-4 sm:grid-cols-3 xl:grid-cols-6">
            <StatCard label="Journeys" value={String(t.journeys)} color="blue" icon={<Route className="h-4 w-4" />}
              sub={`${t.withReturnTrips} with Return Trips · ${t.trips} trips`} />
            <StatCard label="Profitable Journeys" value={`${t.profitable} / ${t.judged}`} color="emerald" icon={<TrendingUp className="h-4 w-4" />}
              sub={t.judged ? `${Math.round((t.profitable / t.judged) * 100)}% · after all costs` : `No cost-per-km set (${mode})`} />
            <StatCard label="Total Hire" value={fmt(t.hire)} exact={t.hire} color="blue" icon={<DollarSign className="h-4 w-4" />}
              sub={`Expenses: ${fmt(t.tripExpenses)}`} />
            <StatCard label="Final Profit" value={t.final != null ? fmt(t.final) : "—"} exact={t.final}
              color={t.final == null ? "slate" : t.final >= 0 ? "emerald" : "red"}
              icon={(t.final ?? 0) >= 0 ? <TrendingUp className="h-4 w-4" /> : <TrendingDown className="h-4 w-4" />}
              sub={t.final != null ? `After all costs · ${t.judged} of ${t.counted} journeys` : `No cost-per-km set (${mode})`} />
            <StatCard label="Total KM" value={km(t.km)} color="slate" icon={<Gauge className="h-4 w-4" />}
              sub={t.final != null && t.km > 0 ? `${fmt(t.final / t.km)} profit per km` : undefined} />
            <StatCard label="Empty Running" value={t.emptyPct != null ? `${t.emptyPct}%` : "—"} color="amber" icon={<Truck className="h-4 w-4" />}
              sub={t.emptyOfKm ? `${km(t.emptyKm)} of ${km(t.emptyOfKm)}${t.betweenKm > 0 ? ` (incl. ${km(t.betweenKm)} between sheets)` : ""} · ${t.emptyJourneys} journey${t.emptyJourneys === 1 ? "" : "s"} with known km` : "No route km known yet"} />
          </div>

          {t.waitingReturnTrips.length > 0 && (
            <p className="-mt-2 flex items-center gap-1.5 text-xs font-medium text-warning-text">
              <AlertCircle className="h-3.5 w-3.5" />
              {t.waitingReturnTrips.length} Return Trip{t.waitingReturnTrips.length === 1 ? "" : "s"} ({t.waitingReturnTrips.join(", ")}) can&apos;t be shown until {t.waitingReturnTrips.length === 1 ? "its" : "their"} Outstation trip&apos;s sheet is in.
            </p>
          )}

          <TiesToProfitability t={t} />

          {journeys.length > 0 && (
            <p className="-mb-3 flex items-center gap-1.5 px-1 text-xs text-text-secondary">
              <MousePointerClick className="h-3.5 w-3.5 text-accent-text" />
              Click a journey to see its trips and empty runs. Click a trip for how its numbers are worked out.
            </p>
          )}
          <div data-tour="journey-table" className="rounded-xl border border-separator-border bg-background-primary-default">
            {journeys.length === 0 ? (
              <p className="py-14 text-center text-sm text-text-tertiary">No journeys found for this period.</p>
            ) : (
              <div className="max-h-[70vh] overflow-auto">
                <table className="w-full min-w-[1100px] text-sm">
                  <thead className="sticky top-0 z-10 border-b border-separator-border bg-fill-1">
                    <tr>
                      {["Journey", "Completed", "Truck", "Route", "KM", "Hire", "Trip Expenses", "Final Profit", "Per KM", "Margin", ""].map((h, i) => (
                        <th key={i} className={cn("whitespace-nowrap px-4 py-3 text-caption-1-semibold text-text-secondary", i >= 4 && i <= 9 ? "text-right" : "text-left")}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <PagedTbody className="divide-y divide-separator-border" items={journeys}>
                    {(j) => {
                      const open = expanded === j.headTripDbId;
                      return (
                        <Fragment key={j.headTripDbId}>
                          <tr
                            onClick={() => toggle(j)}
                            className={cn("cursor-pointer transition-colors hover:bg-accent-surface-strong/50",
                              j.excludedFromTotals && "bg-warning-surface/60", open && "bg-accent-surface/60")}
                          >
                            <td className="whitespace-nowrap px-4 py-3">
                              <p className="text-caption-1-semibold text-accent-text">
                                {j.tripCode}
                                {j.flags.length > 0 && <span title={j.flags.join("\n")}><AlertCircle className="ml-1 inline h-3.5 w-3.5 text-warning-text" /></span>}
                                {j.legs.some((l) => l.kmIgnored) && (
                                  <span className="ml-1 rounded-full bg-danger-surface px-1.5 py-px text-[9px] font-semibold text-danger-text"
                                    title={j.legs.filter((l) => l.kmIgnored).map((l) => `${l.tripCode}: ${l.kmIgnored!.what} ${l.kmIgnored!.km.toLocaleString("en-IN")} km ignored (${l.kmIgnored!.why})`).join("\n")}>
                                    Approx KM ignored
                                  </span>
                                )}
                              </p>
                              <span className={cn("mt-0.5 inline-block rounded-full px-2 text-caption-2-medium",
                                j.isJourney ? "bg-accent-surface-strong text-accent-text" : "bg-fill-2 text-text-secondary")}>
                                {j.isJourney ? `${j.category} + ${j.trips - 1} Return Trip${j.trips > 2 ? "s" : ""}` : j.category}
                              </span>
                            </td>
                            <td className="whitespace-nowrap px-4 py-3 text-xs text-text-secondary">
                              {fmtDate(j.tripDate)}
                              {j.endDate !== j.tripDate && <p className="text-[11px] text-text-tertiary">to {fmtDate(j.endDate)}</p>}
                            </td>
                            <td className="px-4 py-3">
                              <p className="text-caption-1-semibold text-text-primary">{j.truckId}</p>
                              <p className="text-[11px] text-text-tertiary">{j.registrationNumber}</p>
                            </td>
                            <td className="px-4 py-3"><RouteChain j={j} /></td>
                            <td className="whitespace-nowrap px-4 py-3 text-right">
                              <p className="text-xs text-text-primary">{km(j.km)}</p>
                              {(() => {
                                const a = j.alone;
                                const lines: string[] = [];
                                if (a) lines.push(`${Math.round(a.tripKm)} trip + ${Math.round(j.emptyRun?.km ?? a.emptyKm)} empty`);
                                else if (j.plannedKm != null) lines.push(`planned ${km(j.plannedKm)}`);
                                if (j.gapKm > 0) lines.push(`incl. ${Math.round(j.gapKm).toLocaleString("en-IN")} between sheets`);
                                return lines.map((x) => <p key={x} className="text-[11px] text-text-tertiary">{x}</p>);
                              })()}
                            </td>
                            <td className="whitespace-nowrap px-4 py-3 text-right text-xs text-text-primary" title={fmtFull(j.hire)}>{fmt(j.hire)}</td>
                            <td className="whitespace-nowrap px-4 py-3 text-right text-xs text-text-primary" title={fmtFull(j.tripExpenses)}>{fmt(j.tripExpenses)}</td>
                            <td className="whitespace-nowrap px-4 py-3 text-right text-xs"><Profit v={j.finalProfit} /></td>
                            <td className="whitespace-nowrap px-4 py-3 text-right text-xs text-text-primary">{j.profitPerKm != null ? `₹${j.profitPerKm.toFixed(2)}` : "—"}</td>
                            <td className="whitespace-nowrap px-4 py-3 text-right text-xs text-text-primary">{j.marginPct != null ? `${j.marginPct.toFixed(1)}%` : "—"}</td>
                            <td className="px-3 py-3"><ChevronDown className="h-4 w-4 -rotate-90 text-text-tertiary" /></td>
                          </tr>
                        </Fragment>
                      );
                    }}
                  </PagedTbody>
                </table>
              </div>
            )}
          </div>
          {t.flagged > 0 && (
            <p className="text-[11px] text-warning-text">
              {t.flagged} journey{t.flagged === 1 ? " has a trip" : "s have trips"} under review, left out of the totals.
            </p>
          )}
        </>
      )}

      {(() => {
        const j = expanded != null ? data?.journeys.find((x) => x.headTripDbId === expanded) ?? null : null;
        return (
          <Dialog
            open={j != null}
            // Esc on the trip's own breakdown (opened from here) closes just that one.
            onClose={() => { if (breakdownTripId == null && reportOf == null) setExpanded(null); }}
            title={j ? `${j.isJourney ? "Journey" : "Trip"} ${j.tripCode} · ${j.truckId}${j.registrationNumber ? ` · ${j.registrationNumber}` : ""}` : "Journey"}
            className="max-w-6xl"
          >
            {j && isAdmin && j.category === "OUTSTATION" && (
              <div className="-mt-1 mb-3 flex justify-end">
                <button type="button" onClick={() => setReportOf(j.tripCode)}
                  className="flex items-center gap-1.5 rounded-lg border border-border-button-default px-3 py-1.5 text-caption-1-semibold text-text-primary hover:bg-fill-2">
                  <FilePdf className="size-4 text-accent-text" /> Journey Overview Report
                </button>
              </div>
            )}
            {j && <JourneyDetail key={j.headTripDbId} j={j} measured={measured[j.headTripDbId]} mode={mode} onOpenTrip={setBreakdownTripId} />}
          </Dialog>
        );
      })()}

      <TripBreakdownDialog open={breakdownTripId != null} onClose={() => setBreakdownTripId(null)} tripId={breakdownTripId} mode={mode} />
      {reportOf && <JourneyOverviewReportDialog trip={reportOf} onClose={() => setReportOf(null)} />}
    </div>
  );
}
