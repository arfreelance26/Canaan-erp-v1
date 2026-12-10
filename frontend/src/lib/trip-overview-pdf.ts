/**
 * Trip Overview Report (Reports Center) — one trip from booking to profit, as a
 * designed PDF:
 *   cover dashboard (route, result, where the hire went, how the trip moved
 *   through the office, points to check) → timeline → booking → distance check →
 *   closing → trip sheet (hand-over, diesel, driver settlement) → repairs →
 *   verification & invoice → km & journey (odometer strip) → profit (waterfall,
 *   per km, vs the same route) → documents (Invoice, CAB, DAB, LR, each on its
 *   own page). Data: backend/trip_overview.py. Drawn with jsPDF (A4 portrait).
 */
import { createElement } from "react";
import type { jsPDF } from "jspdf";
import type { Trip } from "@/types/trip";
import type { TripClosureData } from "@/types/trip-closure";
import type { TripSheetData } from "@/types/trip-sheet";
import type { Customer } from "@/types/customer";
import type { TripOverview, TripOverviewEvent } from "@/types/trip-overview";
import { clean, dmy } from "./report-pdf-kit";
import { TRIP_FORM_GROUPS, CLOSE_TRIP_GROUPS, TRIP_SHEET_GROUPS, fieldLabel, type FieldGroup } from "./trip-overview-fields";

export type OverviewDocsInput = {
  trip: Trip | null;
  closure: TripClosureData | null;
  sheet: TripSheetData | null;
  customer: Customer | undefined;
  invoiceRaw: Record<string, unknown> | null;
};

// The look and the values: the Overview Reports' shared kit.
import { C, TONE, COST_COLORS, SMALL_GAP_KM, rs, n0, pct, f, toDate, when, gap, days, type RGB, type Tone } from "./overview-pdf-kit";
import { trackExport } from "@/hooks/useActivityTracking";
import { tripCustomerName } from "@/lib/trip-data";
export { when };

const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}(T|$)/.test(s);
const MONEY_KEYS = /(amount|advance|expense|expenses|charges|pay|balance|cost|rate|compensation|hire)(_|$)|_total$|^total_expense$/;
const KM_KEYS = /(^|_)km($|_)|odometer/;
const isNum = (v: unknown) => typeof v === "number" || /^-?\d+(\.\d+)?$/.test(String(v).trim());

/** A saved value as the report shows it; "" = empty (not listed). */
export function show(key: string, v: unknown, ov: TripOverview): string {
  if (v === null || v === undefined || v === "") return "";
  if (key === "vehicle_id") return ov.names.truck && v === ov.fields.trip.vehicle_id ? ov.names.truck : String(v);
  if (key === "driver_id") return ov.names.driver && v === ov.fields.trip.driver_id ? ov.names.driver : String(v);
  if (key === "customer_id") return ov.names.customer || String(v);
  if (key === "return_of_trip_id") {
    const j = ov.journey?.trips.find((t) => t.id === Number(v));
    return j ? j.trip_id : `Trip #${v}`;
  }
  if (typeof v === "boolean") return v ? "Yes" : "No";
  if (MONEY_KEYS.test(key) && isNum(v)) {
    const x = Number(v);
    return `Rs. ${x.toLocaleString("en-IN", { minimumFractionDigits: Number.isInteger(x) ? 0 : 2, maximumFractionDigits: 2 })}`;
  }
  if (KM_KEYS.test(key) && isNum(v)) return Number(v).toLocaleString("en-IN", { maximumFractionDigits: 1 });
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/\.?0+$/, "");
  if (Array.isArray(v) || typeof v === "object") return "";
  const s = String(v).trim();
  if (/^-?\d+\.\d+$/.test(s)) return String(Number(s));
  if (isDate(s)) return s.length > 10 ? when(s) : dmy(s);
  return s;
}
function showChange(key: string, v: string, ov: TripOverview): string {
  if (!v) return "(empty)";
  if (v.startsWith("[") || v.startsWith("{")) return "(list changed)";
  return show(key, v, ov) || v;
}

// ============================================================== derived facts
export type Step = { label: string; at: string | null; by: string | null; done: boolean };

/** The trip's road through the office: booked → … → invoiced. */
export function lifecycle(ov: TripOverview): Step[] {
  const firstOf = (w: string) => ov.timeline.find((e) => e.what === w) ?? null;
  const cl = ov.fields.closure, sh = ov.fields.sheet;
  const completed = String(sh?.trip_completed_date ?? cl?.trip_completed_date ?? "") || null;
  const closed = firstOf("Trip Closed");
  const entered = firstOf("Trip Sheet Saved");
  const verified = [...ov.verification.decisions].reverse().find((d) => d.what === "Verification Confirmed") ?? null;
  const h = ov.sheet_handover, inv = ov.invoice, v = ov.verification;
  const billed = inv.state === "invoiced" ? { at: inv.made_at ?? inv.invoice_date, by: inv.made_by, label: "Invoiced" }
    : inv.state === "waived" ? { at: inv.waived_at, by: inv.waived_by, label: "Invoice waived" }
      : { at: null, by: null, label: inv.state === "not_required" ? "No invoice needed" : "Invoiced" };
  return [
    { label: "Booked", at: ov.booking.created_at, by: ov.booking.created_by, done: true },
    { label: "Trip completed", at: completed, by: null, done: Boolean(completed) },
    { label: "Trip closed", at: closed?.at ?? (cl ? String(cl.created_at ?? "") || null : null), by: closed?.who ?? null, done: Boolean(cl) },
    { label: "Sheet delivered", at: h.collected_at, by: h.collected_by, done: h.collected },
    { label: "Sheet received", at: h.received_at, by: h.received_by, done: h.received },
    { label: "Sheet entered", at: entered?.at ?? (sh ? String(sh.created_at ?? "") || null : null), by: entered?.who ?? null, done: Boolean(sh) },
    { label: "Verified", at: verified?.at ?? (v.status === "verified" ? v.decided_at : null),
      by: verified?.who ?? (v.status === "verified" ? v.decided_by : null), done: v.status === "verified" },
    { label: billed.label, at: billed.at, by: billed.by, done: inv.state !== "pending" },
  ];
}

type Money = {
  hire: number; tripExp: number; lines: { label: string; short: string; amount: number; rate: number | null }[];
  totalExp: number; profit: number | null; margin: number | null; km: number;
};
function moneyOf(ov: TripOverview): Money | null {
  const pl = ov.pl;
  if (!pl) return null;
  const lines: Money["lines"] = [{ label: "Trip expenses (Trip Sheet)", short: "Trip exp.", amount: pl.trip_expense, rate: null }];
  if (pl.diesel != null) lines.push({ label: "Diesel", short: "Diesel", amount: pl.diesel, rate: pl.diesel_rate });
  const parts: [string, string, string][] = [["tyre", "Tyres", "Tyres"], ["maintenance", "Maintenance", "Maint."],
    ["emi", "EMI", "EMI"], ["adblue", "AdBlue", "AdBlue"], ["compliance", "Documents", "Docs"]];
  if (pl.split) {
    for (const [k, label, short] of parts) {
      const a = pl.split[k];
      if (a != null && a > 0) lines.push({ label, short, amount: a, rate: pl.split_rates?.[k] ?? null });
    }
  } else if (pl.truck_expenses != null) {
    lines.push({ label: "Truck running cost", short: "Truck", amount: pl.truck_expenses, rate: pl.cost_per_km });
  }
  const totalExp = lines.reduce((s, l) => s + l.amount, 0);
  const profit = pl.final_profit;
  return { hire: pl.hire, tripExp: pl.trip_expense, lines, totalExp, profit,
    margin: profit != null && pl.hire > 0 ? (profit * 100) / pl.hire : null, km: pl.km };
}

export function dieselLitres(ov: TripOverview): number {
  const e = (ov.fields.sheet?.diesel_entries as Record<string, unknown>[] | undefined) ?? [];
  return e.reduce((s, x) => s + f(x.litres), 0) || f(ov.fields.sheet?.diesel_litres);
}

type Point = { tone: Tone; title: string; text: string };
/** Plain-words notes on anything unusual about the trip. */
function pointsToCheck(ov: TripOverview, m: Money | null): Point[] {
  const out: Point[] = [];
  const km = ov.km, sh = ov.fields.sheet, b = ov.benchmark;
  if (m?.profit != null && m.profit < 0)
    out.push({ tone: "bad", title: "Loss-making trip", text: `It lost ${rs(-m.profit)} after the truck's running cost.` });
  if (km.difference_pct != null && Math.abs(km.difference_pct) > 15)
    out.push({ tone: "warn", title: "Approx KM vs the map", text: `Approx KM is ${pct(km.difference_pct)} off the map's ${n0(km.api_km)} km.` });
  const sheetKm = f(sh?.total_km), approx = km.approx_km ?? 0;
  if (sheetKm > 0 && approx > 0 && Math.abs(sheetKm - approx) / approx > 0.15)
    out.push({ tone: "warn", title: "Sheet km vs Approx KM", text: `The sheet ran ${n0(sheetKm)} km against ${n0(approx)} km planned (${pct(((sheetKm - approx) * 100) / approx)}).` });
  const litres = dieselLitres(ov);
  const mileage = sheetKm > 0 && litres > 0 ? sheetKm / litres : null;
  if (mileage != null && b?.mileage && mileage < b.mileage * 0.85)
    out.push({ tone: "warn", title: "Low mileage", text: `${mileage.toFixed(2)} km/litre, while this route usually gets ${b.mileage.toFixed(2)}.` });
  if (b && b.count > 0 && b.hire && m && m.hire < b.hire * 0.85)
    out.push({ tone: "warn", title: "Hire below the route's usual", text: `Hire ${rs(m.hire)} vs about ${rs(b.hire)} on ${b.count} similar trips.` });
  if (b && b.count > 0 && b.trip_expense && m && m.tripExp > b.trip_expense * 1.25)
    out.push({ tone: "warn", title: "High trip expenses", text: `Trip expenses ${rs(m.tripExp)} vs about ${rs(b.trip_expense)} usually.` });
  const nb = ov.neighbours;
  if (nb.before && Math.abs(nb.before.gap_km) >= SMALL_GAP_KM)
    out.push({ tone: nb.before.gap_km < 0 ? "bad" : "info", title: "Km before this trip",
      text: nb.before.gap_km < 0 ? `Start km overlaps ${nb.before.trip_id}'s End km by ${n0(-nb.before.gap_km)} km.`
        : `${n0(nb.before.gap_km)} km ran between ${nb.before.trip_id} and this trip.` });
  const rej = ov.verification.decisions.filter((d) => d.what === "Verification Rejected").length;
  if (rej) out.push({ tone: "warn", title: "Sent back by Accounts", text: `The trip sheet was rejected ${rej} time${rej > 1 ? "s" : ""} before it was right.` });
  if (ov.invoice.state === "pending" && ov.verification.status === "verified") {
    const d = days(ov.verification.decided_at, new Date().toISOString());
    if (d != null && d > 7) out.push({ tone: "warn", title: "Not invoiced", text: `Verified ${Math.round(d)} days ago and still not invoiced.` });
  }
  const halt = f(ov.fields.closure?.company_halt_days) + f(ov.fields.closure?.party_halt_days);
  if (halt > 0) out.push({ tone: "info", title: "Halt days", text: `${n0(halt)} halt day${halt > 1 ? "s" : ""} on this trip.` });
  if (ov.in_trip.total_cost > 0) out.push({ tone: "info", title: "In-trip repairs", text: `${ov.in_trip.repair_count} repair(s) costing ${rs(ov.in_trip.total_cost)}.` });
  if (ov.pl?.empty_km) out.push({ tone: "info", title: "Empty running", text: `${n0(ov.pl.empty_km)} km run empty on this sheet.` });
  const bal = sh?.driver_balance != null ? f(sh.driver_balance) : 0;
  if (bal < 0) out.push({ tone: "info", title: "Driver settlement", text: `The driver holds ${rs(-bal)} more than earned.` });
  if (!ov.timeline.some((e) => e.kind === "edit"))
    out.push({ tone: "grey", title: "Older trip", text: "Saved before the app kept a history: some names and times are not recorded." });
  return out;
}

// ============================================================== the PDF
export async function buildTripOverviewPdf(ov: TripOverview, docs: OverviewDocsInput,
  deliver?: (pdf: jsPDF, name: string) => void) {
  const { default: JsPDF } = await import("jspdf");
  const pdf: jsPDF = new JsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
  const W = 210, H = 297, M = 14, FULL = W - M * 2, TOP = 22, BOTTOM = H - 16;
  const code = ov.trip.trip_id;

  // ------------------------------------------------ primitives
  const font = (size: number, bold = false, color: RGB = C.ink) => {
    pdf.setFont("helvetica", bold ? "bold" : "normal"); pdf.setFontSize(size); pdf.setTextColor(...color);
  };
  const fitText = (t: string, w: number) => {
    if (pdf.getTextWidth(t) <= w) return t;
    let c = t;
    while (c.length > 1 && pdf.getTextWidth(`${c}...`) > w) c = c.slice(0, -1);
    return `${c}...`;
  };
  type TOpts = { size?: number; bold?: boolean; color?: RGB; align?: "left" | "right" | "center"; w?: number };
  const T = (s: string, x: number, y: number, o: TOpts = {}) => {
    font(o.size ?? 8, o.bold, o.color ?? C.ink);
    let t = clean(s);
    if (o.w) t = fitText(t, o.w);
    pdf.text(t, x, y, { align: o.align ?? "left" });
  };
  const lines = (s: string, w: number, size: number, bold = false) => {
    font(size, bold);
    return pdf.splitTextToSize(clean(s), w) as string[];
  };
  const fill = (c: RGB) => pdf.setFillColor(...c);
  const stroke = (c: RGB, w = 0.25) => { pdf.setDrawColor(...c); pdf.setLineWidth(w); };
  const box = (x: number, y: number, w: number, h: number, bg: RGB, border?: RGB, r = 2.2) => {
    fill(bg);
    if (border) { stroke(border); pdf.roundedRect(x, y, w, h, r, r, "FD"); } else pdf.roundedRect(x, y, w, h, r, r, "F");
  };
  const chip = (x: number, y: number, label: string, tone: Tone, size = 7) => {
    const [fg, bg] = TONE[tone];
    font(size, true);
    const w = pdf.getTextWidth(clean(label)) + 5;
    fill(bg); pdf.roundedRect(x, y - size * 0.36 - 1.2, w, size * 0.36 + 2.6, 1.6, 1.6, "F");
    T(label, x + 2.5, y, { size, bold: true, color: fg });
    return w;
  };
  const dot = (x: number, y: number, r: number, c: RGB, ring?: RGB) => {
    fill(c);
    if (ring) { stroke(ring, 0.6); pdf.circle(x, y, r, "FD"); } else pdf.circle(x, y, r, "F");
  };
  const arrow = (x1: number, y: number, x2: number, c: RGB) => {
    stroke(c, 0.4); pdf.line(x1, y, x2 - 1.2, y);
    fill(c); pdf.triangle(x2, y, x2 - 1.8, y - 1.1, x2 - 1.8, y + 1.1, "F");
  };
  const dashed = (x1: number, y1: number, x2: number, y2: number, c: RGB) => {
    stroke(c, 0.2); pdf.setLineDashPattern([0.8, 0.8], 0); pdf.line(x1, y1, x2, y2); pdf.setLineDashPattern([], 0);
  };

  // ------------------------------------------------ pages
  let y = TOP;
  let pageTitle = "";
  const chrome = () => {
    fill(C.brand); pdf.rect(0, 0, W, 2.2, "F");
    T("CANAAN GLOBAL INTERNATIONAL", M, 9.5, { size: 6.5, bold: true, color: C.muted });
    T(`Trip Overview  |  ${code}`, W - M, 9.5, { size: 6.5, color: C.muted, align: "right" });
    stroke(C.line); pdf.line(M, 12, W - M, 12);
  };
  const addPage = () => { pdf.addPage(); chrome(); y = TOP; };
  const room = (h: number) => {
    if (y + h <= BOTTOM) return;
    addPage();
    if (pageTitle) { T(`${pageTitle} (continued)`, M, y, { size: 9, bold: true, color: C.muted }); y += 6; }
  };
  let secNo = 0;
  /** A numbered section heading: a fresh page, unless `inline` and `need` mm fit here. */
  const section = (title: string, subtitle: string, inline = false, need = 40) => {
    secNo += 1;
    if (!inline || y + need > BOTTOM) addPage(); else y += 6;
    pageTitle = title;
    dot(M + 4, y + 1.2, 4, C.brand);
    T(String(secNo), M + 4, y + 2.6, { size: 9, bold: true, color: C.white, align: "center" });
    T(title, M + 11, y + 3, { size: 14, bold: true, color: C.ink });
    y += 8;
    for (const l of lines(subtitle, FULL - 11, 8)) { T(l, M + 11, y, { size: 8, color: C.muted }); y += 3.8; }
    y += 3;
  };
  const sub = (label: string, color: RGB = C.brand) => {
    room(26);   // never a heading alone at the foot of a page
    const L = label.toUpperCase();
    T(L, M, y + 2, { size: 7.5, bold: true, color });
    font(7.5, true);
    stroke(C.line); pdf.line(M + pdf.getTextWidth(clean(L)) + 3, y + 1, W - M, y + 1);
    y += 6.5;
  };
  const note = (s: string, color: RGB = C.muted, size = 7.5) => {
    for (const l of lines(s, FULL, size)) { room(4); T(l, M, y, { size, color }); y += size * 0.45; }
    y += 1.5;
  };
  const emptyState = (s: string) => {
    room(12);
    box(M, y, FULL, 10, C.soft, C.line);
    T(s, M + FULL / 2, y + 6.2, { size: 8, color: C.muted, align: "center", w: FULL - 6 });
    y += 14;
  };
  const banner = (s: string, tone: Tone, right?: string) => {
    const [fg, bg] = TONE[tone];
    const ls = lines(s, FULL - (right ? 50 : 10), 8.5, true);
    const h = 6 + ls.length * 3.8;
    room(h + 4);
    box(M, y, FULL, h, bg);
    fill(fg); pdf.roundedRect(M, y, 1.6, h, 0.8, 0.8, "F");
    ls.forEach((l, i) => T(l, M + 5, y + 5.4 + i * 3.8, { size: 8.5, bold: true, color: fg }));
    if (right) T(right, W - M - 4, y + 5.4, { size: 8.5, bold: true, color: fg, align: "right" });
    y += h + 4;
  };

  /** Label / value pairs in a card, two columns; long values take the full width. */
  const fieldCard = (title: string, rows: [string, string][], tone: Tone = "brand") => {
    if (!rows.length) return;
    const colW = (FULL - 12) / 2;
    type R = { l: string; v: string[]; full: boolean };
    const laid: R[] = rows.map(([l, v]) => {
      const full = v.length > 44;
      return { l, v: lines(v, full ? FULL - 8 : colW, 8.5, true), full };
    });
    const bands: R[][] = [];
    for (let i = 0; i < laid.length; i++) {
      if (!laid[i].full && laid[i + 1] && !laid[i + 1].full) { bands.push([laid[i], laid[i + 1]]); i++; } else bands.push([laid[i]]);
    }
    const bandH = (b: R[]) => 4 + Math.max(...b.map((r) => r.v.length)) * 3.8 + 2.4;
    const h = 8 + bands.reduce((s, b) => s + bandH(b), 0) + 1.5;
    room(Math.min(h, 120));
    const [fg, bg] = TONE[tone];
    box(M, y, FULL, h, C.white, C.line);
    fill(bg); pdf.roundedRect(M, y, FULL, 7, 2.2, 2.2, "F"); pdf.rect(M, y + 4, FULL, 3, "F");
    T(title, M + 4, y + 4.8, { size: 8, bold: true, color: fg });
    T(`${rows.length} field${rows.length > 1 ? "s" : ""}`, W - M - 4, y + 4.8, { size: 6.5, color: fg, align: "right" });
    let by = y + 8 + 3.2;
    bands.forEach((b, bi) => {
      b.forEach((r, i) => {
        const x = M + 4 + (r.full ? 0 : i * (colW + 4));
        T(r.l, x, by, { size: 6.8, color: C.muted, w: r.full ? FULL - 8 : colW });
        r.v.forEach((l, li) => T(l, x, by + 4 + li * 3.8, { size: 8.5, bold: true, color: C.ink }));
      });
      by += bandH(b);
      if (bi < bands.length - 1) { stroke(C.line, 0.15); pdf.line(M + 4, by - 3.2, W - M - 4, by - 3.2); }
    });
    y += h + 4;
  };
  const formCards = (groups: FieldGroup[], values: Record<string, unknown> | null) => {
    if (!values) { emptyState("Not filled in yet."); return; }
    for (const g of groups) {
      const rows = g.fields.map(([k, l]) => [l, show(k, values[k], ov)] as [string, string]).filter(([, v]) => v);
      fieldCard(g.title, rows);
    }
  };

  /** A plain table that flows over pages. */
  type Col<R> = { h: string; w: number; a?: "left" | "right" | "center"; v: (r: R) => string; c?: (r: R) => RGB | undefined; b?: (r: R) => boolean };
  function table<R>(rows: R[], cols: Col<R>[], total?: string[]) {
    const sum = cols.reduce((s, c) => s + c.w, 0);
    const ws = cols.map((c) => (c.w * FULL) / sum);
    const ax = (x: number, i: number, a: "left" | "right" | "center") => (a === "right" ? x + ws[i] - 2 : a === "center" ? x + ws[i] / 2 : x + 2);
    const head = () => {
      fill(C.brandTint); pdf.roundedRect(M, y, FULL, 6.5, 1.5, 1.5, "F");
      let x = M;
      cols.forEach((c, i) => {
        const a = c.a ?? "left";
        T(c.h.toUpperCase(), ax(x, i, a), y + 4.3, { size: 6.2, bold: true, color: C.brand, align: a, w: ws[i] - 3 });
        x += ws[i];
      });
      y += 7.5;
    };
    // Keep a short table on one page.
    room(Math.min(8 + rows.length * 6.2 + (total ? 8 : 0), 70)); head();
    rows.forEach((r, ri) => {
      if (y + 6.2 > BOTTOM) { addPage(); head(); }
      if (ri % 2) { fill(C.soft); pdf.rect(M, y - 1, FULL, 6.2, "F"); }
      let x = M;
      cols.forEach((c, i) => {
        const a = c.a ?? "left";
        T(c.v(r), ax(x, i, a), y + 3.2, { size: 7.5, bold: c.b?.(r), color: c.c?.(r) ?? C.body, align: a, w: ws[i] - 3 });
        x += ws[i];
      });
      y += 6.2;
    });
    if (total) {
      room(8);
      stroke(C.brand, 0.4); pdf.line(M, y - 0.6, W - M, y - 0.6);
      let x = M;
      cols.forEach((c, i) => {
        const a = c.a ?? "left";
        if (total[i]) T(total[i], ax(x, i, a), y + 3.6, { size: 7.8, bold: true, color: C.ink, align: a, w: a === "left" ? FULL : ws[i] - 3 });
        x += ws[i];
      });
      y += 7;
    }
    y += 3;
  }

  /** Who saved a form and which fields each save changed. */
  const changeLog = (events: TripOverviewEvent[], title: string) => {
    sub(title, C.warn);
    if (!events.length) { emptyState("No saves recorded for this form (saved before the app kept a history)."); return; }
    for (const e of events) {
      const head = `${when(e.at)}   |   ${e.what}   |   ${e.who}${e.role ? ` (${e.role})` : ""}`;
      const rows = e.changes.map((c) => ({ field: fieldLabel(c.field), old: showChange(c.field, c.old, ov), now: showChange(c.field, c.new, ov) }));
      room(8 + Math.min(Math.max(rows.length, 1), 4) * 5.6);
      fill(C.warnTint); pdf.roundedRect(M, y, FULL, 6, 1.5, 1.5, "F");
      dot(M + 3, y + 3, 1.1, C.warn);
      T(head, M + 6, y + 4, { size: 7.3, bold: true, color: C.ink, w: FULL - 8 });
      y += 7.5;
      if (!rows.length) {
        const first = e.what === "Booking Created" || (e.what === "Trip Closed" && !e.remark);
        T(first ? "First entry of this form." : e.remark || "Saved; the fields it changed were not recorded (older save).", M + 6, y + 2, { size: 7.3, color: C.muted, w: FULL - 8 });
        y += 6;
        continue;
      }
      for (const r of rows) {
        room(6);
        T(r.field, M + 6, y + 2.6, { size: 7.3, color: C.body, w: 50 });
        T(r.old, M + 60, y + 2.6, { size: 7.3, color: C.faint, w: 52 });
        arrow(M + 114, y + 1.7, M + 120, C.faint);
        T(r.now, M + 123, y + 2.6, { size: 7.5, bold: true, color: C.ink, w: FULL - 125 });
        y += 5.4;
      }
      y += 1.5;
    }
    y += 2;
  };

  /** Horizontal bars to compare a few figures. */
  const bars = (items: { label: string; value: number | null; color: RGB; text?: string }[]) => {
    const max = Math.max(1, ...items.map((i) => i.value ?? 0));
    const lw = 44, bw = FULL - lw - 30;
    for (const it of items) {
      room(8);
      T(it.label, M, y + 3.6, { size: 7.5, color: C.body, w: lw - 2 });
      fill(C.greyTint); pdf.roundedRect(M + lw, y, bw, 5, 1.2, 1.2, "F");
      if (it.value) { fill(it.color); pdf.roundedRect(M + lw, y, Math.max(2, (bw * it.value) / max), 5, 1.2, 1.2, "F"); }
      T(it.text ?? (it.value != null ? n0(it.value) : "-"), W - M, y + 3.8, { size: 8, bold: true, color: C.ink, align: "right" });
      y += 7.5;
    }
    y += 3;
  };

  /** Small figure tiles in a row. */
  const tiles = (items: { label: string; value: string; tone?: Tone; hint?: string }[], h = 18) => {
    room(h + 3);
    const gapX = 3, w = (FULL - gapX * (items.length - 1)) / items.length;
    items.forEach((t, i) => {
      const x = M + i * (w + gapX);
      const [fg, bg] = t.tone ? TONE[t.tone] : [C.ink, C.soft];
      box(x, y, w, h, t.tone ? bg : C.soft, t.tone ? undefined : C.line);
      T(t.label.toUpperCase(), x + 3, y + 5, { size: 6, bold: true, color: t.tone ? fg : C.muted, w: w - 6 });
      T(t.value, x + 3, y + 11.5, { size: 12, bold: true, color: t.tone ? fg : C.ink, w: w - 6 });
      if (t.hint) T(t.hint, x + 3, y + 15.8, { size: 6.3, color: t.tone ? fg : C.muted, w: w - 6 });
    });
    y += h + 4;
  };

  // ================================================== derived
  const money = moneyOf(ov);
  const steps = lifecycle(ov);
  const points = pointsToCheck(ov, money);
  const sh = ov.fields.sheet, cl = ov.fields.closure;
  const sheetKm = f(sh?.total_km);
  const litres = dieselLitres(ov);
  const mileage = sheetKm > 0 && litres > 0 ? sheetKm / litres : null;
  const result = ov.pl?.result ?? null;
  const resTone: Tone = result === "Profit" ? "good" : result === "Loss" ? "bad" : "grey";
  const km = ov.km;

  // ================================================== cover
  chrome();
  fill(C.brand); pdf.rect(0, 2.2, W, 76, "F");
  T("TRIP OVERVIEW REPORT", M, 16, { size: 7.5, bold: true, color: C.brandSoft });
  T(code, M, 29, { size: 26, bold: true, color: C.white });
  T(ov.names.customer || "Customer not set", M, 36.5, { size: 10, bold: true, color: C.white, w: 120 });
  T([ov.trip.category, ov.trip.status, `Booking ${show("booking_reference_no", ov.fields.trip.booking_reference_no, ov) || "-"}`].filter(Boolean).join("   |   "),
    M, 42, { size: 7.5, color: C.brandSoft, w: 150 });
  // Route strip
  const ry = 58, x1 = M + 4, x2 = W - M - 4;
  pdf.setLineDashPattern([1.4, 1.2], 0); stroke(C.brandSoft, 0.6); pdf.line(x1 + 4, ry, x2 - 4, ry); pdf.setLineDashPattern([], 0);
  dot(x1, ry, 2.6, C.white);
  dot(x2, ry, 2.6, [134, 239, 172]);
  const kmLabel = sheetKm ? `${n0(sheetKm)} km run` : km.approx_km ? `${n0(km.approx_km)} km planned` : "";
  if (kmLabel) {
    font(8, true); const kw = pdf.getTextWidth(kmLabel) + 8;
    fill(C.brand2); pdf.roundedRect(W / 2 - kw / 2, ry - 3.6, kw, 7.2, 3.6, 3.6, "F");
    T(kmLabel, W / 2, ry + 1.2, { size: 8, bold: true, color: C.white, align: "center" });
  }
  T("FROM", x1 - 2.6, ry - 6, { size: 6, bold: true, color: C.brandSoft });
  T(ov.trip.origin || "-", x1 - 2.6, ry + 8, { size: 9, bold: true, color: C.white, w: 80 });
  T("TO", x2 + 2.6, ry - 6, { size: 6, bold: true, color: C.brandSoft, align: "right" });
  T(ov.trip.destination || "-", x2 + 2.6, ry + 8, { size: 9, bold: true, color: C.white, align: "right", w: 80 });
  const sched = show("scheduled_date", ov.fields.trip.scheduled_date, ov);
  const dateLine = [sched && `Scheduled ${sched}`, steps[1].at && `Completed ${dmy(steps[1].at)}`].filter(Boolean).join("     ->     ");
  if (dateLine) T(dateLine, M, ry + 14, { size: 7, color: C.brandSoft });

  y = 86;
  // Result card
  const rh = 30;
  const [rfg, rbg] = TONE[resTone];
  box(M, y, FULL, rh, rbg);
  fill(rfg); pdf.roundedRect(M, y, 3, rh, 1.5, 1.5, "F");
  T(result ? `THIS TRIP MADE A ${result.toUpperCase()}` : "RESULT NOT JUDGED YET", M + 8, y + 8, { size: 7.5, bold: true, color: rfg });
  T(money?.profit != null ? rs(money.profit, 2) : "-", M + 8, y + 19, { size: 22, bold: true, color: rfg });
  T(money ? (money.margin != null ? `${money.margin.toFixed(1)}% of the hire kept, after every cost` : "")
    : (ov.trip.has_sheet ? "Not in Profitability for its day" : "No trip sheet yet, so it can't be costed"),
    M + 8, y + 25.5, { size: 7.5, color: rfg, w: 95 });
  if (money && money.km > 0) {
    const cx = M + 112, cw = (FULL - 116) / 3;
    const per: [string, string][] = [
      ["EARNED / KM", rs(money.hire / money.km, 2)], ["COST / KM", rs(money.totalExp / money.km, 2)],
      ["PROFIT / KM", money.profit != null ? rs(money.profit / money.km, 2) : "-"],
    ];
    per.forEach(([l, v], i) => {
      const x = cx + i * (cw + 2);
      box(x, y + 5, cw, rh - 10, C.white);
      T(l, x + cw / 2, y + 11, { size: 5.8, bold: true, color: C.muted, align: "center" });
      T(v, x + cw / 2, y + 18.5, { size: 8.5, bold: true, color: i === 2 ? rfg : C.ink, align: "center", w: cw - 2 });
    });
  }
  y += rh + 6;

  // Where the hire went
  if (money && money.hire > 0) {
    T("WHERE THE HIRE WENT", M, y + 2, { size: 7.5, bold: true, color: C.brand });
    T(`Hire ${rs(money.hire)}   |   Costs ${rs(money.totalExp)}`, W - M, y + 2, { size: 7.5, color: C.muted, align: "right" });
    y += 5;
    const base = Math.max(money.hire, money.totalExp), bh = 8;
    let x = M;
    fill(C.greyTint); pdf.roundedRect(M, y, FULL, bh, 2, 2, "F");
    money.lines.forEach((l, i) => {
      const w = (FULL * l.amount) / base;
      if (w <= 0) return;
      fill(COST_COLORS[i % COST_COLORS.length]); pdf.rect(x, y, w, bh, "F");
      x += w;
    });
    if (money.profit != null && money.profit > 0) { fill(C.good); pdf.rect(x, y, (FULL * money.profit) / base, bh, "F"); }
    if (money.totalExp > money.hire) {
      const hx = M + (FULL * money.hire) / base;
      stroke(C.bad, 0.6); pdf.line(hx, y - 1.5, hx, y + bh + 1.5);
      T("HIRE ENDS", hx - 1.2, y + 5.3, { size: 5.5, bold: true, color: C.white, align: "right" });
    }
    y += bh + 4;
    const legend = [...money.lines.map((l, i) => ({ label: l.short, amount: l.amount, c: COST_COLORS[i % COST_COLORS.length] })),
      ...(money.profit != null && money.profit > 0 ? [{ label: "Profit", amount: money.profit, c: C.good }] : [])];
    let lx = M, ly = y;
    legend.forEach((g) => {
      const label = `${g.label} ${Math.round((g.amount * 100) / money.hire)}%`;
      font(6.8); const lw = pdf.getTextWidth(label) + 7;
      if (lx + lw > W - M) { lx = M; ly += 4.6; }
      fill(g.c); pdf.roundedRect(lx, ly - 2.3, 2.6, 2.6, 0.6, 0.6, "F");
      T(label, lx + 3.8, ly, { size: 6.8, color: C.body });
      lx += lw + 2;
    });
    y = ly + 7;
  }

  // How the trip moved through the office (stepper)
  T("HOW THE TRIP MOVED THROUGH THE OFFICE", M, y + 2, { size: 7.5, bold: true, color: C.brand });
  const last = steps[steps.length - 1];
  const span = gap(steps[1].at ?? steps[0].at, last.done ? last.at : null);
  if (span) T(`Trip completed to ${last.label.toLowerCase()}: ${span}`, W - M, y + 2, { size: 7.5, bold: true, color: C.ink, align: "right" });
  y += 10;
  const sx = M + 8, sw = (FULL - 16) / (steps.length - 1);
  stroke(C.line, 0.8); pdf.line(sx, y, sx + sw * (steps.length - 1), y);
  const lastDone = steps.map((s) => s.done).lastIndexOf(true);
  if (lastDone > 0) { stroke(C.good, 0.8); pdf.line(sx, y, sx + sw * lastDone, y); }
  steps.forEach((s, i) => {
    const x = sx + sw * i;
    if (s.done) dot(x, y, 2.4, C.good, C.white); else dot(x, y, 2.4, C.white, C.faint);
    if (s.done) { stroke(C.white, 0.5); pdf.line(x - 1, y, x - 0.3, y + 0.8); pdf.line(x - 0.3, y + 0.8, x + 1.1, y - 0.8); }
    lines(s.label, sw - 1, 6.6, true).slice(0, 2)
      .forEach((t, li) => T(t, x, y + 6.5 + li * 2.9, { size: 6.6, bold: true, color: s.done ? C.ink : C.faint, align: "center" }));
    T(s.at ? dmy(s.at) : s.done ? "date n/a" : "pending", x, y + 13, { size: 6, color: C.muted, align: "center" });
    if (i > 0 && s.done && steps[i - 1].done) {
      const g = gap(steps[i - 1].at, s.at);
      if (g) T(g, x - sw / 2, y - 2.2, { size: 5.6, color: C.faint, align: "center" });
    }
  });
  y += 18;

  // Key facts
  const tr = ov.truck;
  const t0 = ov.fields.trip;
  const container = show("container_number", t0.container_number, ov)
    || [t0.container_number_1, t0.container_number_2].filter(Boolean).map(String).join(" / ") || "-";
  const facts: [string, string][] = [
    ["Truck", [ov.names.truck, tr ? [tr.make, tr.model].filter(Boolean).join(" ") : ""].filter(Boolean).join("  |  ") || "-"],
    ["Driver", ov.names.driver || "-"],
    ["Container", container],
    ["Container type", show("container_specification", t0.container_specification, ov) || "-"],
    ["Booked", `${when(ov.booking.created_at)}${ov.booking.created_by ? ` by ${ov.booking.created_by}` : ""}`],
    ["Invoice", ov.invoice.state === "invoiced" ? `${ov.invoice.invoice_no ?? ""}${ov.invoice.amount ? `  |  ${rs(ov.invoice.amount)}` : ""}`
      : ov.invoice.state === "waived" ? "Waived" : ov.invoice.state === "not_required" ? "Not needed" : "Not invoiced yet"],
  ];
  const fw = (FULL - 6) / 3;
  facts.forEach(([l, v], i) => {
    const x = M + (i % 3) * (fw + 3), fy = y + Math.floor(i / 3) * 13;
    box(x, fy, fw, 11, C.soft);
    T(l.toUpperCase(), x + 3, fy + 4.2, { size: 5.8, bold: true, color: C.muted });
    T(v, x + 3, fy + 8.6, { size: 8, bold: true, color: C.ink, w: fw - 6 });
  });
  y += 29;

  // Points to check
  if (y < BOTTOM - 20) {
    T("POINTS TO CHECK", M, y + 2, { size: 7.5, bold: true, color: C.brand });
    y += 5.5;
    if (!points.length) {
      box(M, y, FULL, 10.5, C.goodTint);
      T("Nothing unusual: km, money and paperwork all look normal for this trip.", M + 4, y + 6.5, { size: 7.8, bold: true, color: C.good });
    } else {
      const pw = (FULL - 3) / 2;
      const fits = Math.max(1, Math.floor((BOTTOM - y + 1.5) / 12)) * 2;
      const shown = points.slice(0, fits);
      shown.forEach((p, i) => {
        const x = M + (i % 2) * (pw + 3), py = y + Math.floor(i / 2) * 12;
        const [fg, bg] = TONE[p.tone];
        box(x, py, pw, 10.5, bg);
        fill(fg); pdf.roundedRect(x, py, 1.6, 10.5, 0.8, 0.8, "F");
        T(p.title, x + 4, py + 4.2, { size: 7.3, bold: true, color: fg, w: pw - 6 });
        T(p.text, x + 4, py + 8.3, { size: 6.6, color: C.body, w: pw - 6 });
      });
    }
  }

  // ================================================== 1 timeline
  section("Timeline", "Everything that happened to this trip, in order, and who did it.");
  const tl: { at: string | null; what: string; who: string; tone: Tone; detail: string }[] = [];
  for (const e of ov.timeline) {
    const tone: Tone = e.what.includes("Rejected") ? "bad" : e.what.includes("Confirmed") || e.what.startsWith("Invoice") ? "good"
      : e.kind === "audit" ? "warn" : e.kind === "work" ? "info" : "brand";
    const names = e.changes.slice(0, 4).map((c) => fieldLabel(c.field)).join(", ");
    tl.push({ at: e.at, what: e.what, who: `${e.who}${e.role ? ` (${e.role})` : ""}`, tone,
      detail: e.changes.length ? `${e.changes.length} field${e.changes.length > 1 ? "s" : ""} changed: ${names}${e.changes.length > 4 ? "..." : ""}` : e.remark });
  }
  // Moments known only from the trip itself (older trips have few events).
  const have = (re: RegExp) => tl.some((x) => re.test(x.what));
  if (!have(/^Booking Created$/) && ov.booking.created_at) tl.push({ at: ov.booking.created_at, what: "Booking Created", who: ov.booking.created_by ?? "Not recorded", tone: "brand", detail: "" });
  if (ov.sheet_handover.collected && ov.sheet_handover.collected_at && !have(/collected|delivered/i)) tl.push({ at: ov.sheet_handover.collected_at, what: "Trip sheet delivered", who: ov.sheet_handover.collected_by ?? "Not recorded", tone: "info", detail: "" });
  if (ov.sheet_handover.received && ov.sheet_handover.received_at && !have(/received/i)) tl.push({ at: ov.sheet_handover.received_at, what: "Trip sheet received", who: ov.sheet_handover.received_by ?? "Not recorded", tone: "info", detail: "" });
  if (ov.invoice.state === "invoiced" && ov.invoice.made_at && !have(/invoice generated|invoice made/i)) tl.push({ at: ov.invoice.made_at, what: "Invoice made", who: ov.invoice.made_by ?? "Not recorded", tone: "good", detail: ov.invoice.invoice_no ?? "" });
  if (ov.invoice.state === "waived" && ov.invoice.waived_at && !have(/waived/i)) tl.push({ at: ov.invoice.waived_at, what: "Invoice waived", who: ov.invoice.waived_by ?? "Not recorded", tone: "warn", detail: ov.invoice.waived_reason ?? "" });
  tl.sort((a, b) => (toDate(a.at)?.getTime() ?? 0) - (toDate(b.at)?.getTime() ?? 0));
  if (!tl.length) emptyState("Nothing recorded.");
  tl.forEach((e, i) => {
    const dl = e.detail ? lines(e.detail, FULL - 46, 7).slice(0, 3) : [];
    const h = 8 + dl.length * 3.2;
    room(h + 1.5);
    const [fg] = TONE[e.tone];
    if (i < tl.length - 1) { stroke(C.line, 0.5); pdf.line(M + 36, y + 2, M + 36, y + h + 3.5); }
    const w = when(e.at);
    T(e.at ? w.slice(0, 10) : "-", M, y + 2.8, { size: 7.5, bold: true, color: C.ink });
    if (e.at && w.length > 10) T(w.slice(11), M, y + 6.2, { size: 6.8, color: C.muted });
    dot(M + 36, y + 2, 1.9, fg, C.white);
    T(e.what, M + 42, y + 2.8, { size: 8.5, bold: true, color: C.ink, w: FULL - 44 });
    T(e.who, M + 42, y + 6.3, { size: 7, color: C.muted, w: FULL - 44 });
    dl.forEach((l, li) => T(l, M + 42, y + 9.6 + li * 3.2, { size: 7, color: C.body }));
    y += h + 1.5;
  });

  // ================================================== 2 booking
  section("Booking & Trip Form", "Every value entered on the Trip Form, then who saved or changed each field.", true, 80);
  const booked = when(ov.booking.created_at);
  tiles([
    { label: "Booked on", value: booked.slice(0, 10), hint: booked.slice(11) || undefined },
    { label: "Booked by", value: ov.booking.created_by ?? "Not recorded", hint: ov.booking.created_role ?? undefined },
    { label: "Hire agreed", value: show("transport_hire_amount", t0.transport_hire_amount, ov) || "-" },
    { label: "Driver advance", value: show("driver_advance", t0.driver_advance, ov) || "-" },
  ]);
  formCards(TRIP_FORM_GROUPS, t0);
  changeLog(ov.timeline.filter((e) => ["Booking Created", "Booking Edited", "Trip Updated"].includes(e.what)), "Entered and changed by");

  // ================================================== 3 distance
  section("Distance check", "The road distance the map gives for this route, next to the km planned and the km the truck ran.", true, 70);
  const verdict: [string, Tone] = km.difference_pct == null ? [km.api_error ? "The map couldn't be reached" : "Nothing to compare", "grey"]
    : Math.abs(km.difference_pct) <= 5 ? ["Approx KM matches the map", "good"]
      : Math.abs(km.difference_pct) <= 15 ? [`Approx KM is ${pct(km.difference_pct)} off the map`, "warn"]
        : [`Approx KM is ${pct(km.difference_pct)} off the map: please check it`, "bad"];
  chip(M, y + 2, verdict[0], verdict[1], 8);
  y += 8;
  bars([
    { label: "Estimated Km by the API", value: km.api_km, color: C.info, text: km.api_km != null ? `${n0(km.api_km)} km${km.round_trip ? " (round trip)" : ""}` : (km.api_error ? "Not available" : "-") },
    { label: "Actual Approx Km", value: km.approx_km, color: C.brand, text: km.approx_km != null ? `${n0(km.approx_km)} km${km.round_trip ? " (round trip)" : ""}` : "-" },
    { label: "Km on the trip sheet", value: sheetKm || null, color: C.good, text: sheetKm ? `${n0(sheetKm)} km` : "-" },
    ...(ov.benchmark?.km ? [{ label: "Usual on this route", value: ov.benchmark.km, color: C.faint, text: `${n0(ov.benchmark.km)} km` }] : []),
  ]);
  if (km.api_error && km.api_km == null) note(`Map: ${km.api_error}`, C.warn);
  for (const w of km.api_warnings) note(`Map note: ${w}`, C.warn);
  note(`${km.round_trip ? "Export trip, there and back: the API km is Origin to Destination by truck road, × 2 for the round trip" : "The API km is one way, Origin to Destination, by truck road"}${km.api_minutes ? ` (about ${Math.round(km.api_minutes / 60)} h of driving)` : ""}. It is worked out for this report only.${km.approx_km_by ? ` Approx KM entered by ${km.approx_km_by}.` : ""}`);

  // ================================================== 4 closing
  section("Trip Closing", "Every value entered on Close Trip, then who closed it or changed a field.", true, 80);
  const haltDays = f(cl?.company_halt_days) + f(cl?.party_halt_days);
  tiles([
    { label: "Completed on", value: show("trip_completed_date", cl?.trip_completed_date, ov) || "-" },
    { label: "Billing amount", value: show("billing_amount", cl?.billing_amount, ov) || show("hire_amount", cl?.hire_amount, ov) || "-" },
    { label: "Halt days", value: n0(haltDays), tone: haltDays > 0 ? "warn" : undefined,
      hint: haltDays > 0 ? `Driver halt pay ${show("driver_halt_compensation", cl?.driver_halt_compensation, ov) || "-"}` : undefined },
    { label: "Payment type", value: show("payment_type", t0.payment_type, ov) || "-" },
  ]);
  formCards(CLOSE_TRIP_GROUPS, cl);
  changeLog(ov.timeline.filter((e) => e.what === "Trip Closed"), "Closed and changed by");

  // ================================================== 5 sheet
  section("Trip Sheet", "The trip sheet's hand-over, every value entered on it, diesel, the driver's settlement, and who changed it.", true, 80);
  sub("Hand-over");
  const h = ov.sheet_handover;
  const hand = [
    { l: "Trip closed", at: steps[2].at, by: steps[2].by, done: steps[2].done },
    { l: "Delivered by Yard", at: h.collected_at, by: h.collected_by, done: h.collected },
    { l: "Received by Trip Sheet desk", at: h.received_at, by: h.received_by, done: h.received },
    { l: "Entered", at: steps[5].at, by: steps[5].by, done: steps[5].done },
  ];
  room(28);
  const hw = (FULL - 9) / 4;
  hand.forEach((s, i) => {
    const x = M + i * (hw + 3);
    box(x, y, hw, 20, s.done ? C.goodTint : C.soft, s.done ? undefined : C.line);
    T(s.l.toUpperCase(), x + 3, y + 4.6, { size: 5.8, bold: true, color: s.done ? C.good : C.muted, w: hw - 6 });
    T(s.done ? (s.at ? when(s.at) : "Done") : "Not yet", x + 3, y + 10.5, { size: 8, bold: true, color: C.ink, w: hw - 6 });
    T(s.by ? `by ${s.by}` : s.done ? "name not recorded" : "", x + 3, y + 15, { size: 6.6, color: C.muted, w: hw - 6 });
    if (i > 0) {
      const g = gap(hand[i - 1].at, s.at);
      if (g) T(`+${g}`, x - 1.5, y + 24, { size: 6, color: C.faint, align: "center" });
    }
  });
  y += 28;
  if (sh) {
    tiles([
      { label: "Sheet km", value: sheetKm ? `${n0(sheetKm)} km` : "-", hint: `${show("start_km", sh.start_km, ov) || "-"} to ${show("end_km", sh.end_km, ov) || "-"}` },
      { label: "Diesel filled", value: litres ? `${n0(litres, 1)} L` : "-", hint: show("diesel_total", sh.diesel_total, ov) || undefined },
      { label: "Mileage", value: mileage ? `${mileage.toFixed(2)} km/L` : "-",
        tone: mileage && ov.benchmark?.mileage ? (mileage < ov.benchmark.mileage * 0.85 ? "warn" : "good") : undefined,
        hint: ov.benchmark?.mileage ? `Route usual ${ov.benchmark.mileage.toFixed(2)} km/L` : undefined },
      { label: "Trip expenses", value: show("total_expense", sh.total_expense, ov) || "-" },
    ]);
  }
  formCards(TRIP_SHEET_GROUPS.filter((g) => g.title !== "Driver Settlement"), sh);
  const diesel = (sh?.diesel_entries as Record<string, unknown>[] | undefined) ?? [];
  if (diesel.length) {
    sub("Diesel entries");
    const g = (r: Record<string, unknown>, ...keys: string[]) => String(keys.map((x) => r[x]).find((v) => v != null && v !== "") ?? "");
    table(diesel, [
      { h: "Date", w: 20, v: (r) => dmy(g(r, "date")) },
      { h: "Odometer", w: 20, a: "right", v: (r) => (g(r, "odometer") ? n0(Number(g(r, "odometer"))) : "-") },
      { h: "Litres", w: 16, a: "right", v: (r) => (g(r, "litres") ? n0(Number(g(r, "litres")), 2) : "-") },
      { h: "Rs. / L", w: 16, a: "right", v: (r) => g(r, "cost_per_litre", "costPerLitre") || "-" },
      { h: "Total", w: 22, a: "right", v: (r) => (g(r, "total_cost", "totalCost") ? rs(Number(g(r, "total_cost", "totalCost")), 2) : "-"), b: () => true },
      { h: "Fuel station", w: 42, v: (r) => g(r, "fuel_station", "fuelStation") || "-" },
    ], ["Total", "", n0(litres, 2), "", rs(diesel.reduce((s, r) => s + f(r.total_cost ?? r.totalCost), 0), 2), ""]);
  }
  if (sh) {
    sub("Driver settlement");
    const parts: [string, unknown, Tone][] = [
      ["Batta", sh.driver_pay, "brand"], ["Halt pay", sh.halt_pay, "brand"], ["Driver expenses", sh.driver_expenses_total, "brand"],
      ["Advance given", sh.driver_advance_amount ?? sh.driver_advance, "warn"], ["Additional advance", sh.additional_driver_advance, "warn"],
    ];
    room(32);
    const sw2 = (FULL - 12) / 5;
    parts.forEach(([l, v, t], i) => {
      const x = M + i * (sw2 + 3);
      box(x, y, sw2, 14, TONE[t][1]);
      T(l.toUpperCase(), x + 2.5, y + 4.5, { size: 5.6, bold: true, color: TONE[t][0], w: sw2 - 4 });
      T(`${t === "warn" && f(v) ? "- " : ""}${rs(f(v))}`, x + 2.5, y + 10.5, { size: 8.5, bold: true, color: C.ink, w: sw2 - 4 });
    });
    y += 18;
    if (sh.driver_balance != null && sh.driver_balance !== "") {
      const bal = f(sh.driver_balance);
      banner(bal < 0 ? `The driver holds ${rs(-bal, 2)} more than earned: recover it or adjust on the next trip`
        : bal > 0 ? `The company owes the driver ${rs(bal, 2)}` : "The driver is settled exactly",
      bal < 0 ? "warn" : bal > 0 ? "info" : "good", `Balance ${rs(bal, 2)}`);
    }
    note(`Driver Compensation Type: ${show("driver_compensation_type", sh.driver_compensation_type, ov) || "-"}.`);
  }
  changeLog(ov.timeline.filter((e) => e.what === "Trip Sheet Saved"), "Saved and changed by");

  // ================================================== 6 repairs
  section("In-Trip Repairs", "Repairs done on the truck during this trip (entered from Truck Maintenance).", true, 50);
  const it = ov.in_trip;
  const itLabel: Record<string, [string, Tone]> = {
    unchecked: ["Not checked yet", "grey"], none: ["No in-trip repair", "good"], repairs: ["Repairs entered, not marked complete", "warn"],
    complete: ["Marked complete, waiting for verification", "warn"], verified: ["Verified", "good"], returned: ["Sent back", "bad"],
  };
  const [itText, itTone] = itLabel[it.status] ?? [it.status, "grey"];
  chip(M, y + 2, itText, itTone, 8);
  if (it.total_cost) T(`Total ${rs(it.total_cost, 2)}`, W - M, y + 2, { size: 9, bold: true, color: C.ink, align: "right" });
  y += 8;
  [
    it.status === "none" && it.marked_by ? `Checked by ${it.marked_by} on ${when(it.marked_at)}: nothing was repaired.` : "",
    it.completed_by ? `Marked complete by ${it.completed_by} on ${when(it.completed_at)}.` : "",
    it.decided_by ? `${it.status === "returned" ? "Sent back" : "Verified"} by ${it.decided_by} on ${when(it.decided_at)}.` : "",
    it.return_reason ? `Reason: ${it.return_reason}` : "",
  ].filter(Boolean).forEach((s) => note(s, C.body, 7.8));
  if (it.repairs.length) {
    table(it.repairs, [
      { h: "Date", w: 16, v: (r) => dmy(r.date) },
      { h: "Repair", w: 44, v: (r) => (r.items.length ? r.items.map((x) => x.repair_type).join(", ") : r.repair_type || r.maintenance_type), b: () => true },
      { h: "Done by", w: 26, v: (r) => r.by || "-" },
      { h: "Bill no.", w: 16, v: (r) => r.invoice_number || "-" },
      { h: "Entered by", w: 22, v: (r) => r.entered_by || "-" },
      { h: "Status", w: 16, v: (r) => (r.rejected ? "Rejected" : r.status), c: (r) => (r.rejected ? C.bad : r.status === "Recorded" ? C.good : C.warn) },
      { h: "Cost", w: 18, a: "right", v: (r) => rs(r.cost, 2), c: (r) => (r.rejected ? C.faint : undefined) },
    ], ["Total (rejected not counted)", "", "", "", "", "", rs(it.total_cost, 2)]);
    for (const r of it.repairs.filter((x) => x.rejected && x.reject_reason)) note(`Rejected${r.rejected_by ? ` by ${r.rejected_by}` : ""}: ${r.reject_reason}`, C.bad);
  } else if (it.status !== "none") {
    emptyState("No in-trip repairs entered.");
  }

  // ================================================== 7 verification & invoice
  section("Verification & Invoice", "Who checked the trip sheet, what they decided, what happened after a rejection, and how the trip was billed.", true, 80);
  const v = ov.verification;
  const vt: [string, string, Tone] = v.status === "verified" ? ["Verified", "Everything correct", "good"]
    : v.status === "rejected" ? ["Rejected", "Waiting for a fix", "bad"] : v.status === "flagged" ? ["Flagged", "", "warn"] : ["Waiting", "Not verified yet", "warn"];
  tiles([
    { label: "Verification", value: vt[0], tone: vt[2], hint: vt[1] || undefined },
    { label: "Decided by", value: v.decided_by ?? (v.status === "pending" ? "-" : "Not recorded") },
    { label: "Decided on", value: v.decided_at ? when(v.decided_at) : (v.status === "pending" ? "-" : "Not recorded") },
    { label: "Times sent back", value: String(v.decisions.filter((d) => d.what === "Verification Rejected").length) },
  ]);
  if (v.status === "rejected" && v.rejection_reason) banner(`Reason: ${v.rejection_reason}`, "bad");
  v.rejections.forEach((r, i) => {
    sub(`Rejection ${i + 1}: what happened next`, C.bad);
    const story = [
      { at: r.rejected_at, t: `Rejected by ${r.rejected_by}`, tone: "bad" as Tone },
      ...r.fixes.map((x) => ({ at: x.at, t: `${x.what} by ${x.who}`, tone: "brand" as Tone })),
      r.then ? { at: r.then.at, t: `${r.then.what} by ${r.then.who}`, tone: "good" as Tone } : { at: null, t: "Not verified again yet", tone: "grey" as Tone },
    ];
    story.forEach((s, si) => {
      room(7);
      if (si < story.length - 1) { stroke(C.line, 0.5); pdf.line(M + 3, y + 1, M + 3, y + 7.5); }
      dot(M + 3, y + 1, 1.6, TONE[s.tone][0]);
      T(s.t, M + 8, y + 2, { size: 8, bold: si === story.length - 1, color: C.ink, w: FULL - 50 });
      T(s.at ? when(s.at) : "", W - M, y + 2, { size: 7.3, color: C.muted, align: "right" });
      if (si > 0) { const g = gap(story[si - 1].at, s.at); if (g) T(`+${g}`, W - M - 30, y + 2, { size: 6.5, color: C.faint, align: "right" }); }
      y += 6.5;
    });
    y += 2;
  });
  if (v.audit.length) {
    sub("Audit re-check", C.warn);
    table(v.audit, [
      { h: "When", w: 26, v: (r) => when(r.at) }, { h: "Action", w: 30, v: (r) => r.what, b: () => true },
      { h: "By", w: 28, v: (r) => r.who }, { h: "Remark", w: 70, v: (r) => r.remark || "-" },
    ]);
  }
  sub("Invoice");
  const inv = ov.invoice;
  if (inv.state === "invoiced") {
    const billGap = gap(v.decided_at, inv.made_at);
    tiles([
      { label: "Invoice no", value: inv.invoice_no ?? "-", tone: "good", hint: inv.invoice_type ?? undefined },
      { label: "Invoice date", value: dmy(inv.invoice_date) },
      { label: "Amount", value: inv.amount != null ? rs(inv.amount) : "-",
        hint: money && inv.amount ? (Math.abs(inv.amount - money.hire) < 1 ? "Same as the hire" : `Hire was ${rs(money.hire)}`) : undefined },
      { label: "Made by", value: inv.made_by ?? "Not recorded", hint: inv.made_at ? `${when(inv.made_at)}${billGap ? `, ${billGap} after verifying` : ""}` : undefined },
    ]);
    if (inv.is_combined) note("This trip is billed on a combined invoice with other trips.", C.info);
  } else if (inv.state === "waived") {
    tiles([
      { label: "Invoice", value: "Waived", tone: "warn" },
      { label: "Waived by", value: inv.waived_by ?? "Not recorded" },
      { label: "Waived on", value: inv.waived_at ? when(inv.waived_at) : "Not recorded" },
    ]);
    banner(`Reason: ${inv.waived_reason ?? "-"}`, "warn");
  } else {
    emptyState(inv.state === "not_required" ? "No invoice is needed for this trip." : "Not invoiced yet.");
  }

  // ================================================== 8 km & journey
  section("Km & Journey", "Where this trip sits on the truck's odometer, its Return Loads and any empty running.", true, 80);
  sub("The truck's odometer");
  const nb = ov.neighbours;
  if (sh && f(sh.start_km) > 0) {
    room(36);
    const yy = y + 12;
    const segs: { label: string; from: number; to: number; route: string; me: boolean }[] = [];
    if (nb.before) segs.push({ label: `Before: ${nb.before.trip_id}`, from: nb.before.start_km, to: nb.before.end_km, route: `${nb.before.origin} - ${nb.before.destination}`, me: false });
    segs.push({ label: `This trip: ${code}`, from: f(sh.start_km), to: f(sh.end_km), route: `${ov.trip.origin} - ${ov.trip.destination}`, me: true });
    if (nb.after) segs.push({ label: `After: ${nb.after.trip_id}`, from: nb.after.start_km, to: nb.after.end_km, route: `${nb.after.origin} - ${nb.after.destination}`, me: false });
    const n = segs.length, gapW = 24, segW = (FULL - gapW * (n - 1)) / n;
    segs.forEach((s, i) => {
      const x = M + i * (segW + gapW);
      box(x, yy - 5, segW, 10, s.me ? C.brand : C.greyTint);
      T(s.label, x + segW / 2, yy - 7.5, { size: 7.3, bold: true, color: s.me ? C.brand : C.muted, align: "center", w: segW });
      T(`${n0(s.from)}  to  ${n0(s.to)}`, x + segW / 2, yy + 1.2, { size: 7.8, bold: true, color: s.me ? C.white : C.grey, align: "center", w: segW - 4 });
      T(`${n0(s.to - s.from)} km  |  ${s.route}`, x + segW / 2, yy + 9.5, { size: 6.3, color: C.muted, align: "center", w: segW + 2 });
      if (i < n - 1) {
        const gkm = segs[i + 1].from - s.to;
        const gc = gkm < 0 ? C.bad : gkm >= SMALL_GAP_KM ? C.warn : C.good;
        arrow(x + segW + 2, yy, x + segW + gapW - 2, gc);
        T(gkm === 0 ? "no gap" : `${gkm > 0 ? "+" : ""}${n0(gkm)} km`, x + segW + gapW / 2, yy - 2.2, { size: 6.3, bold: true, color: gc, align: "center" });
      }
    });
    y = yy + 15;
    if (!nb.before && !nb.after) note("No other trip sheet for this truck sits next to this one yet.");
    else note("Between two trips: \"no gap\" means the odometer carries straight on, a + gap is km run with no trip, and a - gap means the readings overlap.");
  } else {
    emptyState(ov.journey && !ov.journey.trips.find((t) => t.id === ov.trip.id)?.start_km && ov.journey.head !== code
      ? `This Return Load's km are on ${ov.journey.head}'s sheet (the whole journey).` : "No trip sheet km yet.");
  }
  tiles([
    { label: "Km charged in P&L", value: ov.pl ? `${n0(ov.pl.km)} km` : "-", hint: ov.pl ? `from ${ov.pl.km_source || "the sheet"}` : undefined },
    { label: "Empty running", value: ov.pl?.empty_km ? `${n0(ov.pl.empty_km)} km` : "None", tone: ov.pl?.empty_km ? "warn" : undefined,
      hint: ov.pl?.empty_km && ov.pl.empty_cost != null ? `${rs(ov.pl.empty_cost)} on its own P&L line` : undefined },
    { label: "Approx KM", value: km.approx_km != null ? `${n0(km.approx_km)} km` : "-" },
  ]);
  const j = ov.journey;
  if (j) {
    sub(j.has_return ? `Journey of ${j.head}: Outstation + Return Loads` : "Outstation trip with no Return Load");
    if (!j.has_return && j.no_return_confirmed_by) note(`"No Return Load" confirmed by ${j.no_return_confirmed_by}.`);
    table(j.trips, [
      { h: "Trip", w: 24, v: (r) => r.trip_id, b: (r) => r.id === ov.trip.id, c: (r) => (r.id === ov.trip.id ? C.brand : undefined) },
      { h: "Category", w: 18, v: (r) => r.category },
      { h: "From", w: 30, v: (r) => r.origin }, { h: "To", w: 30, v: (r) => r.destination },
      { h: "Empty", w: 12, a: "right", v: (r) => (r.empty_km_before ? n0(r.empty_km_before) : "-") },
      { h: "Approx", w: 12, a: "right", v: (r) => (r.approx_km ? n0(r.approx_km) : "-") },
      { h: "Start", w: 14, a: "right", v: (r) => (r.start_km ? n0(r.start_km) : "-") },
      { h: "End", w: 14, a: "right", v: (r) => (r.end_km ? n0(r.end_km) : "-") },
      { h: "Km", w: 12, a: "right", v: (r) => (r.sheet_km ? n0(r.sheet_km) : "on head"), b: () => true },
    ]);
    if (j.has_return || j.home_km) tiles([
      { label: "Journey planned", value: j.planned_km != null ? `${n0(j.planned_km)} km` : "-" },
      { label: "Journey on the sheet", value: j.sheet_km != null ? `${n0(j.sheet_km)} km` : "-" },
      { label: "Run back home", value: j.home_km ? `${n0(j.home_km)} km` : "-" },
    ]);
  }

  // ================================================== 9 profit
  section("Profit & Loss", "How the hire turned into profit: trip expenses from the sheet, then the truck's running cost for the km it ran.", true, 80);
  if (!money || !ov.pl) {
    emptyState(ov.trip.has_sheet ? "This trip isn't in Trip Profitability for its day (no truck on the sheet, or flagged)." : "No trip sheet yet, so the trip can't be costed.");
  } else {
    const pl = ov.pl;
    const perKm = money.km > 0 ? money.totalExp / money.km : null;
    tiles([
      { label: "Hire", value: rs(money.hire), tone: "brand" },
      { label: "Total costs", value: rs(money.totalExp), hint: perKm != null ? `${n0(money.km)} km at ${rs(perKm, 2)}/km` : undefined },
      { label: result ?? "Result", value: money.profit != null ? rs(money.profit, 2) : "-", tone: resTone },
      { label: "Margin", value: money.margin != null ? `${money.margin.toFixed(1)}%` : "-", tone: resTone, hint: "of the hire" },
    ]);
    // Waterfall: hire, each cost stepping down, then the result.
    if (money.profit == null) {
      banner("The truck's running cost for this month isn't set up, so there's no final profit yet: only the trip expenses are counted below.", "warn");
    } else {
    sub("From hire to profit");
    type St = { l: string; v: number; kind: "up" | "down" | "end" };
    const st: St[] = [{ l: "Hire", v: money.hire, kind: "up" }, ...money.lines.map((l) => ({ l: l.short, v: -l.amount, kind: "down" as const })),
      { l: result ?? "Result", v: money.profit ?? 0, kind: "end" }];
    const ch = 56;
    room(ch + 16);
    const top = y + 5, baseY = top + ch;
    const maxV = Math.max(money.hire, money.totalExp, 1);
    const minV = Math.min(0, money.profit ?? 0);
    const scale = ch / (maxV - minV);
    const zeroY = top + maxV * scale;
    const cw = FULL / st.length;
    stroke(C.line, 0.3); pdf.line(M, zeroY, W - M, zeroY);
    let run = 0;
    st.forEach((s, i) => {
      const x = M + i * cw + cw * 0.18, bw = cw * 0.64;
      let from = 0, to = s.v, color: RGB = C.brand;
      if (s.kind === "up") run = s.v;
      else if (s.kind === "down") { from = run; to = run + s.v; color = COST_COLORS[(i - 1) % COST_COLORS.length]; run = to; }
      else color = s.v >= 0 ? C.good : C.bad;
      const yA = zeroY - from * scale, yB = zeroY - to * scale;
      fill(color); pdf.rect(x, Math.min(yA, yB), bw, Math.max(0.6, Math.abs(yA - yB)), "F");
      if (s.kind !== "end" && i < st.length - 1) dashed(x + bw, yB, x + cw, yB, C.faint);
      const label = s.kind === "down" ? `-${n0(Math.abs(s.v))}` : n0(s.v);
      T(label, x + bw / 2, Math.min(yA, yB) - 1.5, { size: 6.4, bold: s.kind !== "down", color: s.kind === "down" ? C.body : color, align: "center" });
      T(s.l, x + bw / 2, Math.max(baseY, zeroY) + 5, { size: 6.6, bold: s.kind !== "down", color: C.body, align: "center", w: cw - 1 });
    });
    y = Math.max(baseY, zeroY) + 10;
    }
    // Every line
    sub("Every line");
    type Ln = { label: string; how: string; amount: number | null; perKm: number | null; share: number | null; bold?: boolean; color?: RGB };
    const k = Math.max(1, money.km);
    const rows: Ln[] = [
      { label: "Hire", how: "From the trip sheet", amount: money.hire, perKm: money.hire / k, share: 100, bold: true },
      ...money.lines.map((l) => ({ label: l.label,
        how: l.rate != null ? `${n0(money.km)} km x Rs. ${l.rate.toFixed(2)}/km` : l.label.startsWith("Trip") ? "Port pass, mamol, toll, batta and the rest" : "",
        amount: -l.amount, perKm: l.amount / k, share: money.hire ? (l.amount * 100) / money.hire : null })),
      { label: "Total costs", how: "", amount: -money.totalExp, perKm: money.totalExp / k, share: money.hire ? (money.totalExp * 100) / money.hire : null, bold: true },
      { label: result ? `Final ${result}` : "Final", how: "", amount: money.profit, perKm: money.profit != null ? money.profit / k : null,
        share: money.margin, bold: true, color: TONE[resTone][0] },
    ];
    table(rows, [
      { h: "Line", w: 44, v: (r) => r.label, b: (r) => Boolean(r.bold), c: (r) => r.color },
      { h: "How", w: 56, v: (r) => r.how, c: () => C.muted },
      { h: "Per km", w: 20, a: "right", v: (r) => (r.perKm != null ? rs(Math.abs(r.perKm), 2) : "-") },
      { h: "% of hire", w: 18, a: "right", v: (r) => (r.share != null ? `${r.share.toFixed(1)}%` : "-") },
      { h: "Amount", w: 26, a: "right", v: (r) => (r.amount == null ? "-" : rs(r.amount, 2)), b: (r) => Boolean(r.bold),
        c: (r) => r.color ?? (r.amount != null && r.amount < 0 ? C.bad : C.ink) },
    ]);
    const tripLines = Object.entries(pl.expense_lines || {}).filter(([, a]) => a > 0).sort((a, b) => b[1] - a[1]);
    if (tripLines.length) {
      sub("Trip expenses in detail");
      bars(tripLines.slice(0, 10).map(([key, a], i) => ({ label: clean(fieldLabel(key)).replace(/ \(Rs\.\)$/, ""), value: a, color: COST_COLORS[i % COST_COLORS.length], text: rs(a) })));
    }
    note(`Counted on ${dmy(pl.day)} in ${pl.mode} mode: the same figures as Trip Profitability. Truck running cost = km x the truck's cost per km for that month (diesel at the month's price and mileage; EMI, documents and maintenance spread over the month's km).`);
    if (pl.excluded) note("This trip is flagged for audit re-check, so Profitability leaves it out of the totals.", C.warn);

    // Compared with the same route
    const b = ov.benchmark;
    sub("Compared with the same route");
    if (!b || !b.count) {
      emptyState(`No other ${ov.trip.category || ""} trip from ${ov.trip.origin} to ${ov.trip.destination} in the 6 months before this one.`);
    } else {
      note(`${b.count} other ${ov.trip.category} trip${b.count > 1 ? "s" : ""} from ${ov.trip.origin} to ${ov.trip.destination} since ${dmy(b.since)} (averages).`, C.body);
      const cmp = [
        { l: "Hire", mine: money.hire as number | null, avg: b.hire ?? null, up: true, fmt: (x: number) => rs(x) },
        { l: "Trip expenses", mine: money.tripExp as number | null, avg: b.trip_expense ?? null, up: false, fmt: (x: number) => rs(x) },
        { l: "Km on the sheet", mine: sheetKm || null, avg: b.km ?? null, up: false, fmt: (x: number) => `${n0(x)} km` },
        { l: "Diesel", mine: litres || null, avg: b.litres ?? null, up: false, fmt: (x: number) => `${n0(x, 1)} L` },
        { l: "Mileage", mine: mileage, avg: b.mileage ?? null, up: true, fmt: (x: number) => `${x.toFixed(2)} km/L` },
      ];
      table(cmp, [
        { h: "", w: 40, v: (r) => r.l, b: () => true },
        { h: "This trip", w: 32, a: "right", v: (r) => (r.mine != null ? r.fmt(r.mine) : "-"), b: () => true },
        { h: "Route usual", w: 32, a: "right", v: (r) => (r.avg != null ? r.fmt(r.avg) : "-") },
        { h: "Difference", w: 26, a: "right", b: () => true,
          v: (r) => (r.mine != null && r.avg ? pct(((r.mine - r.avg) * 100) / r.avg) : "-"),
          c: (r) => {
            if (r.mine == null || !r.avg) return undefined;
            const d = (r.mine - r.avg) / r.avg;
            if (Math.abs(d) < 0.05) return C.muted;
            return (d > 0) === r.up ? C.good : C.bad;
          } },
      ]);
      note("Green is better than usual, red is worse.");
    }
  }

  // ================================================== 10 documents
  // The documents go after a list page saying which exist; the list is drawn
  // last (a capture can fail) and moved in front of them.
  const before = pdf.getNumberOfPages();
  const docsDone = await addDocuments(pdf, { M, BOTTOM, chrome, T }, ov, docs);
  section("Documents", "The trip's documents follow, each on a page of its own, exactly as they print.");
  const dw = (FULL - 3) / 2;
  docsDone.forEach((d, i) => {
    const x = M + (i % 2) * (dw + 3), dy = y + Math.floor(i / 2) * 22;
    box(x, dy, dw, 19, d.ok ? C.goodTint : C.soft, d.ok ? undefined : C.line);
    T(d.label, x + 4, dy + 7, { size: 9.5, bold: true, color: d.ok ? C.good : C.muted, w: dw - 8 });
    T(d.ok ? "Attached on the following pages" : d.status, x + 4, dy + 13.5, { size: 7.3, color: d.ok ? C.good : C.muted, w: dw - 8 });
  });
  const listPage = pdf.getNumberOfPages();
  if (listPage > before + 1) pdf.movePage(listPage, before + 1);

  // ================================================== footer
  const total = pdf.getNumberOfPages();
  const made = when(new Date().toISOString());
  for (let i = 1; i <= total; i++) {
    pdf.setPage(i);
    stroke(C.line); pdf.line(M, H - 11, W - M, H - 11);
    T(`Canaan Global International   |   Trip Overview Report   |   ${code}   |   made ${made}`, M, H - 6.5, { size: 6.3, color: C.faint });
    T(`${i} / ${total}`, W - M, H - 6.5, { size: 7, bold: true, color: C.muted, align: "right" });
  }
  const name = `Trip_Overview_${code}.pdf`;
  if (deliver) deliver(pdf, name); else { trackExport(name); pdf.save(name); }
}

// ============================================================== documents
type DocKit = { M: number; BOTTOM: number; chrome: () => void;
  T: (s: string, x: number, y: number, o?: { size?: number; bold?: boolean; color?: RGB; align?: "left" | "right" | "center"; w?: number }) => void };

/** The trip's Invoice, CAB, DAB and LR, each on a page of its own (exactly as
 *  they print). `prefix` names the trip on each page (the Journey Overview). */
export async function addDocuments(pdf: jsPDF, k: DocKit, ov: TripOverview, d: OverviewDocsInput, prefix = "") {
  const out: { label: string; status: string; ok: boolean }[] = [];
  const trip = d.trip;
  if (!trip) return [{ label: "Documents", status: "The trip couldn't be loaded", ok: false }];
  const { addImagePage, captureHtml, captureReact, companyLogo } = await import("./doc-capture");
  const page = async (label: string, make: () => Promise<HTMLCanvasElement | null>) => {
    try {
      const canvas = await make();
      if (!canvas) { out.push({ label, status: "Couldn't be drawn", ok: false }); return; }
      pdf.addPage();
      k.chrome();
      k.T(`${prefix}${label}`.toUpperCase(), k.M, 18, { size: 8, bold: true, color: C.brand });
      addImagePage(pdf, canvas, 21, k.BOTTOM);
      out.push({ label, status: "Attached", ok: true });
    } catch {
      out.push({ label, status: "Couldn't be drawn", ok: false });
    }
  };
  const invNo = ov.invoice.invoice_no ?? "";
  const voucher = trip.tripId.split("-").pop() || trip.tripId;
  const truckNo = trip.truckRegistration ?? ov.names.truck ?? "";

  // 1. Invoice
  if (ov.invoice.state !== "invoiced" || !d.invoiceRaw || !d.closure) {
    out.push({ label: "Invoice", status: ov.invoice.state === "waived" ? "None: the invoice was waived" : "None: not invoiced", ok: false });
  } else if (ov.invoice.is_combined) {
    out.push({ label: "Invoice", status: `Combined invoice ${invNo}: print it from Verification`, ok: false });
  } else {
    const saved = savedInvoice(d.invoiceRaw);
    const type = saved.invoiceType;
    const ib = await import("./invoice-builder");
    await page(`Invoice (${type})`, async () => {
      const node = type === "Transport Memo"
        ? createElement((await import("@/components/invoices/TransportMemoInvoice")).TransportMemoInvoice,
          ib.buildTransportMemo(trip, d.closure!, d.sheet ?? undefined, d.customer, saved))
        : type === "Tax Invoice"
          ? createElement((await import("@/components/invoices/TaxInvoice")).TaxInvoice,
            ib.buildTaxInvoice(trip, d.closure!, d.sheet ?? undefined, d.customer, saved))
          : createElement((await import("@/components/invoices/BillOfSupplyInvoice")).BillOfSupplyInvoice,
            ib.buildBillOfSupply(trip, d.closure!, d.sheet ?? undefined, d.customer, saved));
      return captureReact(node);
    });
  }

  const logo = await companyLogo().catch(() => "/companylogo.png");
  // 2. CAB — customer cash advance (as Verification offers it)
  if (parseFloat(trip.customerCashAdvance || "0") > 0 && (trip.paymentType === "Cash" || trip.paymentType === "Credit")) {
    const { buildCABHtml } = await import("./generate-cab");
    await page("CAB (Customer Advance Bill)", () => captureHtml(buildCABHtml({
      customerName: tripCustomerName(trip, d.customer), vehicleNo: truckNo, tripId: trip.tripId,
      bookingDate: trip.bookingCreatedDate ?? "", voucherNo: voucher, refNo: invNo, amount: trip.customerCashAdvance ?? "",
      paymentType: trip.paymentType === "Credit" ? "Credit" : "Cash", logoSrc: logo,
    }), ".voucher-card"));
  } else {
    out.push({ label: "CAB", status: "None: no customer cash advance", ok: false });
  }

  // 3. DAB — customer fuel (diesel) advance
  if (parseFloat(trip.customerFuelAdvanceAmount || "0") > 0) {
    const { buildDABHtml } = await import("./generate-dab");
    await page("DAB (Diesel Advance Bill)", () => captureHtml(buildDABHtml({
      customerName: tripCustomerName(trip, d.customer), vehicleNo: truckNo, tripId: trip.tripId, bookingDate: trip.bookingCreatedDate ?? "",
      voucherNo: voucher, refNo: invNo, litres: trip.customerFuelAdvanceLitres ?? "", amount: trip.customerFuelAdvanceAmount ?? "",
      logoSrc: logo,
    }), ".voucher-card"));
  } else {
    out.push({ label: "DAB", status: "None: no customer fuel advance", ok: false });
  }

  // 4. LR — once it has been saved
  const t = ov.fields.trip;
  if (t.lr_saved_at) {
    const { buildLRHtml } = await import("./generate-lr-consignment");
    const s = (key: string) => (t[key] == null ? "" : String(t[key]));
    const container = trip.containerSpecification === "2 X 20 FEET CONTAINERS"
      ? [trip.containerNumber1, trip.containerNumber2].filter(Boolean).join(" / ") : (trip.containerNumber || "");
    const dmyDate = (x?: string) => (x && x.split("-").length === 3 ? x.split("-").reverse().join("-") : x ?? "");
    await page("LR (Lorry Receipt)", () => captureHtml(buildLRHtml({
      no: trip.tripId, date: dmyDate(trip.bookingCreatedDate), source: trip.origin || "", destination: trip.destination || "",
      truckNo, consignor: s("lr_consignor"), consignee: s("lr_consignee"), refNo: s("lr_ref_no"),
      descriptionOfGoods: s("lr_description_of_goods"), invoiceNo: invNo || s("lr_invoice_no"), sbBeNo: s("lr_sb_be_no"),
      containerNo: container, sealNoOfPackages: s("lr_seal_no_packages"), tare: s("lr_tare"), weight: s("lr_weight"),
      value: s("lr_value"), toPay: Boolean(t.lr_to_pay), toBeBilled: Boolean(t.lr_to_be_billed),
    }, logo), ".form-container"));
  } else {
    out.push({ label: "LR", status: "None: no LR saved", ok: false });
  }
  return out;
}

/** The saved invoice row → the invoice builders' shape (as Verification's preview does). */
function savedInvoice(raw: Record<string, unknown>) {
  const s = (v: unknown) => (v != null ? String(v) : "");
  const yn = (v: unknown): "Yes" | "No" => (String(v) === "Yes" ? "Yes" : "No");
  return {
    invoiceNo: s(raw.invoice_no), invoiceDate: s(raw.invoice_date),
    invoiceType: (s(raw.invoice_type) || "Bill of Supply") as "Bill of Supply" | "Transport Memo" | "Tax Invoice",
    billTo: s(raw.bill_to), gstNumber: s(raw.gst_number), modeOfShipment: s(raw.mode_of_shipment),
    containerType: s(raw.container_type), cfs: s(raw.cfs), shippingLine: s(raw.shipping_line), vesselName: s(raw.vessel_name),
    from: s(raw.origin), to: s(raw.destination), containerNo: s(raw.container_no), consignee: s(raw.consignee),
    services: Array.isArray(raw.services) ? raw.services : [],
    bankName: s(raw.bank_name), branchName: s(raw.branch_name), accountNumber: s(raw.account_number),
    ifscCode: s(raw.ifsc_code), contactPerson: s(raw.contact_person), email: s(raw.email), contact: s(raw.contact),
    narration: s(raw.narration), gstApplicable: yn(raw.gst_applicable), igstApplicable: yn(raw.igst_applicable),
  };
}
